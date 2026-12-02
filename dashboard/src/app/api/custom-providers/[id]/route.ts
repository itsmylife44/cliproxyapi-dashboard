import { NextRequest } from "next/server";
import { verifySession } from "@/lib/auth/session";
import { validateOrigin } from "@/lib/auth/origin";
import { prisma } from "@/lib/db";
import { hashProviderKey } from "@/lib/providers/hash";
import { encryptProviderKey } from "@/lib/providers/encrypt";
import { z } from "zod";
import { AUDIT_ACTION, extractIpAddress, logAuditAsync } from "@/lib/audit";
import { applyProviderChanges, readLiveProviderKey } from "@/lib/providers/custom-provider-sync";
import { effectiveProviderPrefix, hasPrefixConflict } from "@/lib/providers/model-prefix";
import { ERROR_CODE, Errors, apiError, apiSuccess } from "@/lib/errors";
import { isUserAdmin } from "@/lib/auth/admin";
import { validateProviderEndpointUrls } from "@/lib/security/outbound-url";
import { ExcludedModelPatternsSchema, HttpUrlSchema, ProviderModelMappingsSchema } from "@/lib/validation/schemas";
import { discoverModelsForProvider } from "@/lib/providers/model-auto-discovery";
import { pushStoredProviders, resolveStoredProviderKey, STORED_PROVIDER_INCLUDE } from "@/lib/providers/resync";
import { logger } from "@/lib/logger";

const UpdateCustomProviderSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  baseUrl: HttpUrlSchema.optional(),
  apiKey: z.string().min(1).optional(),
  prefix: z.string().optional(),
  proxyUrl: z.string().optional(),
  groupId: z.string().nullable().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  models: ProviderModelMappingsSchema.optional(),
  excludedModels: ExcludedModelPatternsSchema.optional(),
  isShared: z.boolean().optional(),
  isActive: z.boolean().optional(),
  autoDiscoverModels: z.boolean().optional()
});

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
      include: STORED_PROVIDER_INCLUDE,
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

    const effective = {
      baseUrl: validated.baseUrl ?? existingProvider.baseUrl,
      proxyUrl: validated.proxyUrl !== undefined ? validated.proxyUrl : existingProvider.proxyUrl,
      headers: validated.headers ?? (existingProvider.headers as Record<string, string> | null),
      isActive: validated.isActive ?? existingProvider.isActive,
      autoDiscoverModels: validated.autoDiscoverModels ?? existingProvider.autoDiscoverModels,
      excludedPatterns: validated.excludedModels ?? existingProvider.excludedModels.map((entry) => entry.pattern),
    };

    // Resolve the API key before mutating Postgres so DB state and CLIProxyAPI
    // cannot drift if a keyed provider has no recoverable key.
    let apiKey: string | undefined = validated.apiKey;
    let recoveredEncryptedKey: string | undefined;
    if (apiKey === undefined) {
      const stored = resolveStoredProviderKey(existingProvider);
      if (stored.ok) {
        apiKey = stored.apiKey;
      } else {
        const live = await readLiveProviderKey(existingProvider.providerId);
        if (live !== null) {
          apiKey = live;
          recoveredEncryptedKey = encryptProviderKey(live) ?? undefined;
        }
      }
    }
    if (effective.isActive && apiKey === undefined) {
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
    // The stored row is what gets pushed, so the URLs it keeps are checked as well:
    // otherwise any edit would restore a provider that resync evicted as unsafe.
    const urlError = await validateProviderEndpointUrls(
      { baseUrl: effective.baseUrl, proxyUrl: effective.proxyUrl },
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

    // Discovery runs when what it depends on changed, or when the provider has no models yet.
    const currentModels = validated.models ?? existingProvider.models.map(({ upstreamName, alias }) => ({ upstreamName, alias }));
    let models = validated.models;
    if (
      effective.isActive &&
      effective.autoDiscoverModels &&
      (validated.autoDiscoverModels !== undefined ||
        validated.baseUrl !== undefined ||
        validated.apiKey !== undefined ||
        validated.headers !== undefined ||
        validated.excludedModels !== undefined ||
        currentModels.length === 0)
    ) {
      const discovered = await discoverModelsForProvider({
        providerId: existingProvider.providerId,
        endpoint: { baseUrl: effective.baseUrl, apiKey, headers: effective.headers },
        ownerUserId: existingProvider.userId,
        currentModels,
        excludedPatterns: effective.excludedPatterns,
      });
      if (discovered && discovered.length > 0) models = discovered;
    }
    if (effective.isActive && (models ?? currentModels).length === 0) {
      return Errors.validation(
        effective.autoDiscoverModels
          ? "No models could be discovered; check the base URL and API key, or add models manually"
          : "At least one model mapping is required"
      );
    }

    const provider = await prisma.$transaction(async (tx) => {
      if (models) {
        await tx.customProviderModel.deleteMany({ where: { customProviderId: id } });
      }
      if (validated.excludedModels !== undefined) {
        await tx.customProviderExcludedModel.deleteMany({ where: { customProviderId: id } });
      }

      return tx.customProvider.update({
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
          headers: validated.headers,
          models: models ? { create: models } : undefined,
          excludedModels: validated.excludedModels !== undefined ? {
            create: validated.excludedModels.map(p => ({ pattern: p }))
          } : undefined
        },
        include: STORED_PROVIDER_INCLUDE,
      });
    });

    const [push] = await pushStoredProviders(
      [provider],
      apiKey !== undefined ? new Map([[provider.providerId, apiKey]]) : undefined
    );
    const syncStatus = push?.status === "failed" ? "failed" : "ok";

    // Enabling or disabling is only real once CLIProxyAPI applied it: on failure the stored
    // status goes back, so the dashboard never shows a provider as off while the proxy serves it.
    if (syncStatus === "failed" && validated.isActive !== undefined && validated.isActive !== existingProvider.isActive) {
      await prisma.customProvider.update({ where: { id }, data: { isActive: existingProvider.isActive } });
      return apiError(ERROR_CODE.UPSTREAM_ERROR, "CLIProxyAPI did not apply the status change; it is unchanged", 502);
    }

    logAuditAsync({
      userId: session.userId,
      action: AUDIT_ACTION.CUSTOM_PROVIDER_UPDATED,
      target: provider.providerId,
      metadata: {
        providerId: id,
        name: provider.name,
        updatedFields: Object.keys(validated),
        ownerUserId: existingProvider.userId,
        actedAsAdmin: !isOwner,
      },
      ipAddress: extractIpAddress(request),
    });

    return apiSuccess({ provider, syncStatus, syncMessage: syncStatus === "failed" ? push?.reason : undefined });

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

    const { syncStatus, syncMessage } = await applyProviderChanges({ remove: [existingProvider.providerId] });
    return apiSuccess({ syncStatus, syncMessage });

  } catch (error) {
    return Errors.internal("DELETE /api/custom-providers/[id] error", error);
  }
}
