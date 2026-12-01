import { NextRequest } from "next/server";
import { verifySession } from "@/lib/auth/session";
import { validateOrigin } from "@/lib/auth/origin";
import { prisma } from "@/lib/db";
import { hashProviderKey } from "@/lib/providers/hash";
import { encryptProviderKey, decryptProviderKey } from "@/lib/providers/encrypt";
import { z } from "zod";
import { invalidateProviderSetCaches } from "@/lib/cache";
import { AUDIT_ACTION, extractIpAddress, logAuditAsync } from "@/lib/audit";
import { env } from "@/lib/env";
import { getManagementUrl } from "@/lib/management-url";
import { logger } from "@/lib/logger";
import { ensureForceModelPrefix, syncCustomProviderToProxy } from "@/lib/providers/custom-provider-sync";
import { effectiveProviderPrefix, hasPrefixConflict } from "@/lib/providers/model-prefix";
import { Errors, apiSuccess } from "@/lib/errors";
import { isUserAdmin } from "@/lib/auth/admin";
import { validateProviderEndpointUrls } from "@/lib/security/outbound-url";
import { HttpUrlSchema } from "@/lib/validation/schemas";
import { discoverModelsForProvider, modelMappingsEqual } from "@/lib/providers/model-auto-discovery";

const FETCH_TIMEOUT_MS = 10_000;

async function fetchWithTimeout(url: string, options: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: controller.signal, cache: "no-store" });
  } finally {
    clearTimeout(timeoutId);
  }
}

const UpdateCustomProviderSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  baseUrl: HttpUrlSchema.optional(),
  apiKey: z.string().min(1).optional(),
  prefix: z.string().optional(),
  proxyUrl: z.string().optional(),
  groupId: z.string().nullable().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  models: z.array(z.object({
    upstreamName: z.string().min(1),
    alias: z.string().min(1)
  })).optional(),
  excludedModels: z.array(z.string()).optional(),
  isShared: z.boolean().optional(),
  isActive: z.boolean().optional(),
  autoDiscoverModels: z.boolean().optional()
});

interface ManagementApiKeyEntry {
  "api-key"?: string;
}

interface ManagementProviderEntry {
  name?: string;
  "api-key-entries"?: ManagementApiKeyEntry[];
  [key: string]: unknown;
}

function isManagementProviderEntry(value: unknown): value is ManagementProviderEntry {
  return typeof value === "object" && value !== null;
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const session = await verifySession();
  if (!session) {
    return Errors.unauthorized();
  }

  const originError = validateOrigin(request);
  if (originError) return originError;

  try {
    const body = await request.json();
    const validated = UpdateCustomProviderSchema.parse(body);

    const existingProvider = await prisma.customProvider.findUnique({
      where: { id },
      include: { models: true, excludedModels: true }
    });

    if (!existingProvider) {
      return Errors.notFound("Provider");
    }

    const isAdmin = await isUserAdmin(session.userId);
    const isOwner = existingProvider.userId === session.userId;

    // Admins can edit any custom provider (shared or private), matching the
    // existing OAuth admin convention in `lib/providers/oauth-ops.ts` where
    // `isAdmin` bypasses ownership checks. This supports operational cleanup
    // (stale users, broken configs) without requiring a separate admin tool.
    // Cross-owner admin edits are recorded in the audit log via `actedAsAdmin`
    // and `ownerUserId` metadata below.
    if (!isOwner && !isAdmin) {
      return Errors.forbidden();
    }

    if (validated.isShared !== undefined && validated.isShared !== existingProvider.isShared && !isAdmin) {
      return Errors.forbidden();
    }

    const effectiveAutoDiscover = validated.autoDiscoverModels ?? existingProvider.autoDiscoverModels;
    if (
      !effectiveAutoDiscover &&
      (validated.models !== undefined || validated.autoDiscoverModels === false) &&
      (validated.models ?? existingProvider.models).length === 0
    ) {
      return Errors.validation("At least one model mapping is required");
    }

    // Resolve the API key before mutating Postgres so DB state and CLIProxyAPI
    // cannot drift if a keyed provider has no recoverable key.
    let resolvedApiKey: string | undefined = validated.apiKey;
    let keyResolved = resolvedApiKey !== undefined;
    let recoveredEncryptedKey: string | undefined;
    let prefetchedConfig: ManagementProviderEntry[] | undefined;

    if (!keyResolved) {
      if (existingProvider.apiKeyEncrypted) {
        const decrypted = decryptProviderKey(existingProvider.apiKeyEncrypted);
        if (decrypted !== null) {
          resolvedApiKey = decrypted;
          keyResolved = true;
        } else {
          logger.error({ providerId: existingProvider.providerId }, "Failed to decrypt stored API key");
        }
      } else if (existingProvider.apiKeyHash === null) {
        // Provider was intentionally created without an API key (e.g. Ollama).
        resolvedApiKey = "";
        keyResolved = true;
      }

      if (!keyResolved) {
        const managementUrl = getManagementUrl();
        const secretKey = env.MANAGEMENT_API_KEY;

        if (secretKey) {
          try {
            const getRes = await fetchWithTimeout(`${managementUrl}/openai-compatibility`, {
              headers: { "Authorization": `Bearer ${secretKey}` }
            });

            if (getRes.ok) {
              const configData = (await getRes.json()) as Record<string, unknown>;
              const openAiCompatibility = configData["openai-compatibility"];
              const currentList: ManagementProviderEntry[] = Array.isArray(openAiCompatibility)
                ? openAiCompatibility.filter(isManagementProviderEntry)
                : [];

              prefetchedConfig = currentList;

              const currentEntry = currentList.find((entry) => entry.name === existingProvider.providerId);
              const apiKeyEntries = currentEntry?.["api-key-entries"];
              if (Array.isArray(apiKeyEntries) && apiKeyEntries.length > 0) {
                const firstEntry = apiKeyEntries[0];
                if (firstEntry && typeof firstEntry["api-key"] === "string") {
                  resolvedApiKey = firstEntry["api-key"];
                  keyResolved = true;
                  if (resolvedApiKey) {
                    recoveredEncryptedKey = encryptProviderKey(resolvedApiKey) ?? undefined;
                  }
                }
              }
            } else {
              await getRes.body?.cancel();
            }
          } catch (err) {
            logger.error({ err }, "Failed to retrieve existing API key from live proxy");
          }
        }
      }
    }

    const effectiveIsActive = validated.isActive ?? existingProvider.isActive;
    if (effectiveIsActive && !keyResolved) {
      return Errors.validation("API key could not be retrieved; please re-enter the API key");
    }

    // The prefix follows the provider OWNER's role, not the editor's: a
    // non-admin's provider stays namespaced even when an admin edits it.
    const ownerIsAdmin = isOwner ? isAdmin : await isUserAdmin(existingProvider.userId);
    const prefix = effectiveProviderPrefix({
      ownerIsAdmin,
      providerId: existingProvider.providerId,
      requestedPrefix: validated.prefix !== undefined ? validated.prefix : existingProvider.prefix,
    });
    if (prefix && prefix !== existingProvider.prefix && (await hasPrefixConflict(prefix, existingProvider.providerId))) {
      return Errors.conflict("Model prefix already used by another provider");
    }

    // Endpoints follow the OWNER's role too: only admin-owned providers may target local addresses.
    // Every PATCH pushes the stored row to CLIProxyAPI, so the URLs it keeps are checked as well:
    // otherwise any edit would restore a provider that resync evicted as unsafe.
    const urlError = await validateProviderEndpointUrls(
      {
        baseUrl: validated.baseUrl ?? existingProvider.baseUrl,
        proxyUrl: validated.proxyUrl !== undefined ? validated.proxyUrl : existingProvider.proxyUrl,
      },
      ownerIsAdmin
    );
    if (urlError) {
      logger.warn({ userId: session.userId, baseUrl: validated.baseUrl }, "Rejected custom provider URL");
      return Errors.validation(urlError);
    }

    if (validated.name) {
      const nameConflict = await prisma.customProvider.findFirst({
        where: {
          userId: existingProvider.userId,
          name: validated.name,
          id: { not: id }
        }
      });

      if (nameConflict) {
        return Errors.conflict("Provider name already exists");
      }
    }

    if (validated.groupId !== undefined && validated.groupId !== null) {
      const groupExists = await prisma.providerGroup.findFirst({
        where: { id: validated.groupId, userId: existingProvider.userId },
        select: { id: true },
      });
      if (!groupExists) {
        return Errors.notFound("Provider group");
      }
    }

    const provider = await prisma.$transaction(async (tx) => {
      if (validated.models) {
        await tx.customProviderModel.deleteMany({
          where: { customProviderId: id }
        });
      }
      
      if (validated.excludedModels !== undefined) {
        await tx.customProviderExcludedModel.deleteMany({
          where: { customProviderId: id }
        });
      }

      return await tx.customProvider.update({
        where: { id },
        data: {
          name: validated.name,
          baseUrl: validated.baseUrl,
          ...(validated.apiKey ? {
            apiKeyHash: hashProviderKey(validated.apiKey),
            apiKeyEncrypted: encryptProviderKey(validated.apiKey) ?? undefined,
          } : recoveredEncryptedKey ? {
            apiKeyEncrypted: recoveredEncryptedKey,
          } : {}),
          prefix,
          proxyUrl: validated.proxyUrl,
          groupId: validated.groupId,
          ...(validated.isShared !== undefined ? { isShared: validated.isShared } : {}),
          ...(validated.isActive !== undefined ? { isActive: validated.isActive } : {}),
          ...(validated.autoDiscoverModels !== undefined ? { autoDiscoverModels: validated.autoDiscoverModels } : {}),
          headers: validated.headers ? (validated.headers as Record<string, string>) : undefined,
          models: validated.models ? {
            create: validated.models.map(m => ({
              upstreamName: m.upstreamName,
              alias: m.alias
            }))
          } : undefined,
          excludedModels: validated.excludedModels !== undefined ? {
            create: validated.excludedModels.map(p => ({ pattern: p }))
          } : undefined
        },
        include: {
          models: true,
          excludedModels: true
        }
      });
    });

    let syncedProvider = provider;
    if (
      provider.autoDiscoverModels &&
      provider.isActive &&
      keyResolved &&
      (validated.autoDiscoverModels !== undefined ||
        validated.baseUrl !== undefined ||
        validated.apiKey !== undefined ||
        validated.excludedModels !== undefined ||
        provider.models.length === 0)
    ) {
      const current = provider.models.map(({ upstreamName, alias }) => ({ upstreamName, alias }));
      const discovered = await discoverModelsForProvider({
        providerId: provider.providerId,
        baseUrl: provider.baseUrl,
        apiKey: resolvedApiKey,
        ownerUserId: provider.userId,
        currentModels: current,
        excludedPatterns: provider.excludedModels.map((entry) => entry.pattern),
      });
      if (discovered && discovered.length > 0 && !modelMappingsEqual(discovered, current)) {
        syncedProvider = await prisma.$transaction(async (tx) => {
          await tx.customProviderModel.deleteMany({ where: { customProviderId: id } });
          return tx.customProvider.update({
            where: { id },
            data: { models: { create: discovered } },
            include: { models: true, excludedModels: true },
          });
        });
      }
    }

    let syncStatus: "ok" | "failed" = "ok";
    let syncMessage: string | undefined;

    if (!ownerIsAdmin && !(await ensureForceModelPrefix())) {
      syncStatus = "failed";
      syncMessage = "Backend sync failed - could not enable model prefix isolation";
    } else if (keyResolved || !syncedProvider.isActive) {
      const syncResult = await syncCustomProviderToProxy({
        providerId: syncedProvider.providerId,
        prefix: syncedProvider.prefix,
        baseUrl: syncedProvider.baseUrl,
        apiKey: resolvedApiKey ?? "",
        proxyUrl: syncedProvider.proxyUrl,
        headers: syncedProvider.headers as Record<string, string> | null,
        models: syncedProvider.models,
        excludedModels: syncedProvider.excludedModels,
        isActive: syncedProvider.isActive,
      }, "update", prefetchedConfig);

      syncStatus = syncResult.syncStatus;
      syncMessage = syncResult.syncMessage;
    }

    logAuditAsync({
      userId: session.userId,
      action: AUDIT_ACTION.CUSTOM_PROVIDER_UPDATED,
      target: syncedProvider.providerId,
      metadata: {
        providerId: id,
        name: syncedProvider.name,
        updatedFields: Object.keys(validated),
        ownerUserId: existingProvider.userId,
        actedAsAdmin: !isOwner,
      },
      ipAddress: extractIpAddress(request),
    });

    return apiSuccess({ provider: syncedProvider, syncStatus, syncMessage });

  } catch (error) {
    if (error instanceof z.ZodError) {
      return Errors.zodValidation(error.issues);
    }
    return Errors.internal("PATCH /api/custom-providers/[id] error", error);
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const session = await verifySession();
  if (!session) {
    return Errors.unauthorized();
  }

  const originError = validateOrigin(request);
  if (originError) return originError;

  try {
    const existingProvider = await prisma.customProvider.findUnique({
      where: { id }
    });

    if (!existingProvider) {
      return Errors.notFound("Provider");
    }

    const isAdmin = await isUserAdmin(session.userId);
    const isOwner = existingProvider.userId === session.userId;

    // Admins can delete any custom provider (shared or private), matching
    // the existing OAuth admin convention. The audit log records ownerUserId
    // and actedAsAdmin so cross-owner deletions are traceable.
    if (!isOwner && !isAdmin) {
      return Errors.forbidden();
    }

    await prisma.customProvider.delete({
      where: { id }
    });

    logAuditAsync({
      userId: session.userId,
      action: AUDIT_ACTION.CUSTOM_PROVIDER_DELETED,
      target: existingProvider.providerId,
      metadata: {
        deletedProviderId: id,
        name: existingProvider.name,
        ownerUserId: existingProvider.userId,
        actedAsAdmin: !isOwner,
      },
      ipAddress: extractIpAddress(request),
    });

    const managementUrl = getManagementUrl();
    const secretKey = env.MANAGEMENT_API_KEY;

    let syncStatus: "ok" | "failed" = "ok";
    let syncMessage: string | undefined;

    if (secretKey) {
      try {
        const getRes = await fetchWithTimeout(`${managementUrl}/openai-compatibility`, {
          headers: { "Authorization": `Bearer ${secretKey}` }
        });
        
        if (getRes.ok) {
          const configData = (await getRes.json()) as Record<string, unknown>;
          const openAiCompatibility = configData["openai-compatibility"];
          const currentList: ManagementProviderEntry[] = Array.isArray(openAiCompatibility)
            ? openAiCompatibility.filter(isManagementProviderEntry)
            : [];

          const newList = currentList.filter((entry) => entry.name !== existingProvider.providerId);

          const putRes = await fetchWithTimeout(`${managementUrl}/openai-compatibility`, {
            method: "PUT",
            headers: { 
              "Content-Type": "application/json",
              "Authorization": `Bearer ${secretKey}` 
            },
            body: JSON.stringify(newList)
          });

          if (!putRes.ok) {
            await putRes.body?.cancel();
            syncStatus = "failed";
            syncMessage = "Backend sync failed - provider deleted but may still work temporarily";
            logger.error({ statusCode: putRes.status }, "Failed to sync deleted custom provider to Management API");
          } else {
            invalidateProviderSetCaches();
          }
        } else {
          await getRes.body?.cancel();
          syncStatus = "failed";
          syncMessage = "Backend sync failed - provider deleted but may still work temporarily";
          logger.error({ statusCode: getRes.status }, "Failed to fetch current config from Management API");
        }
      } catch (syncError) {
        syncStatus = "failed";
        syncMessage = "Backend sync failed - provider deleted but may still work temporarily";
        logger.error({ err: syncError }, "Failed to sync deleted custom provider to Management API");
      }
    } else {
      syncStatus = "failed";
      syncMessage = "Backend sync unavailable - management API key not configured";
    }

    return apiSuccess({ syncStatus, syncMessage });

  } catch (error) {
    return Errors.internal("DELETE /api/custom-providers/[id] error", error);
  }
}
