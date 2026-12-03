import { NextRequest } from "next/server";
import { verifySession } from "@/lib/auth/session";
import { validateOrigin } from "@/lib/auth/origin";
import { prisma } from "@/lib/db";
import { hashProviderKey } from "@/lib/providers/hash";
import { encryptProviderKey } from "@/lib/providers/encrypt";
import { z } from "zod";
import { checkRateLimitWithPreset } from "@/lib/auth/rate-limit";
import { AUDIT_ACTION, extractIpAddress, logAuditAsync } from "@/lib/audit";
import { applyProviderChanges, withProviderListLock } from "@/lib/providers/custom-provider-sync";
import { effectiveProviderPrefix, hasPrefixConflict } from "@/lib/providers/model-prefix";
import { ERROR_CODE, Errors, apiError, apiSuccess } from "@/lib/errors";
import { isUserAdmin } from "@/lib/auth/admin";
import { validateProviderEndpointUrls } from "@/lib/security/outbound-url";
import { ExcludedModelPatternsSchema, HttpUrlSchema, ProviderModelMappingsSchema } from "@/lib/validation/schemas";
import { pushedModels, pushStoredProviders, resolveStoredProviderKey, STORED_PROVIDER_INCLUDE } from "@/lib/providers/resync";
import { AutoDiscoveryCapError, checkAutoDiscoverySlot, claimAutoDiscoverySlot, discoverModelsForProvider } from "@/lib/providers/model-auto-discovery";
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
  autoDiscoverModels: z.boolean().optional(),
  /** The `updatedAt` the editor loaded; an edit made against an older row is refused. Defaults to the row this request read. */
  updatedAt: z.coerce.date().optional(),
});

type StatusChangeOutcome =
  | { outcome: "missing" }
  | { outcome: "ok" | "unverified" | "failed"; from: boolean; reason?: string };

/**
 * Turns a provider on or off in the database and CLIProxyAPI as one step. The row is read under the list
 * lock, which every writer of the row's CLIProxyAPI entry (including DELETE) holds, so nothing changes it
 * between the write and the check. A change CLIProxyAPI did not keep is reverted. One whose outcome could
 * not be read back keeps the new value; asking for the same status again pushes again, so it can be retried.
 */
function applyStatusChange(id: string, to: boolean): Promise<StatusChangeOutcome> {
  return withProviderListLock(async () => {
    const row = await prisma.customProvider.findUnique({ where: { id }, select: { isActive: true, providerId: true } });
    if (!row) return { outcome: "missing" };

    if (row.isActive !== to) await prisma.customProvider.update({ where: { id }, data: { isActive: to } });
    const [push] = await pushStoredProviders({ id });
    if (push?.status === "ok" || push?.status === "unverified") return { outcome: push.status, from: row.isActive, reason: push.reason };
    // An inactive row is `skipped` only when resync removed its entry for an unsafe URL, and a provider
    // with no entry is off.
    if (!to && push?.status === "skipped") return { outcome: "ok", from: row.isActive };

    await prisma.customProvider.update({ where: { id }, data: { isActive: row.isActive } });
    logger.warn({ providerId: row.providerId, reason: push?.reason }, "CLIProxyAPI did not apply provider status change");
    return { outcome: "failed", from: row.isActive, reason: push?.reason };
  });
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

    if (validated.isActive !== undefined) {
      // A status change is applied and verified on its own, so a failure leaves nothing half-applied.
      if (Object.keys(validated).length !== 1) return Errors.validation("Change isActive in a request of its own");
      const to = validated.isActive;
      const change = await applyStatusChange(id, to);
      if (change.outcome === "missing") return Errors.notFound("Provider");
      const stored = change.outcome === "failed" ? change.from : to;

      logAuditAsync({
        userId: session.userId,
        action: AUDIT_ACTION.CUSTOM_PROVIDER_UPDATED,
        target: existingProvider.providerId,
        metadata: {
          providerId: id,
          name: existingProvider.name,
          updatedFields: ["isActive"],
          ownerUserId: existingProvider.userId,
          actedAsAdmin: !isOwner,
          isActive: stored,
          syncStatus: change.outcome,
        },
        ipAddress: extractIpAddress(request),
      });

      if (change.outcome === "failed") {
        return apiError(
          ERROR_CODE.UPSTREAM_ERROR,
          `CLIProxyAPI did not apply the status change, so the provider stays ${change.from ? "enabled" : "disabled"}${change.reason ? ` (${change.reason})` : ""}`,
          502
        );
      }
      return apiSuccess({
        provider: { ...existingProvider, isActive: stored },
        syncStatus: change.outcome,
        syncMessage: change.outcome === "unverified" ? change.reason : undefined,
      });
    }

    // Status changes are not rate-limited: only edits can make the dashboard list an upstream.
    const rateLimit = checkRateLimitWithPreset(request, "custom-providers", "CUSTOM_PROVIDERS");
    if (!rateLimit.allowed) {
      return Errors.rateLimited(rateLimit.retryAfterSeconds);
    }
    const loadedAt = validated.updatedAt ?? existingProvider.updatedAt;
    if (loadedAt.getTime() !== existingProvider.updatedAt.getTime()) {
      return apiError(ERROR_CODE.RESOURCE_CHANGED, "Provider changed since it was opened; reload and try again", 409);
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
    // Every edit pushes the stored row to CLIProxyAPI, so the URLs it keeps are checked as well:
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
      return Errors.validation(urlError.message);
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

    const turningDiscoveryOn = validated.autoDiscoverModels === true && !existingProvider.autoDiscoverModels;
    // Checked before listing so a capped owner never triggers an upstream fetch; the claim below is authoritative.
    if (turningDiscoveryOn) await checkAutoDiscoverySlot(prisma, existingProvider.userId, ownerIsAdmin);

    const autoDiscover = validated.autoDiscoverModels ?? existingProvider.autoDiscoverModels;
    const excludedPatterns = validated.excludedModels ?? existingProvider.excludedModels.map((entry) => entry.pattern);
    const excludedModels = excludedPatterns.map((pattern) => ({ pattern }));
    const storedModels = validated.models ?? existingProvider.models.map(({ upstreamName, alias }) => ({ upstreamName, alias }));
    let models = storedModels;
    const storedKey = resolveStoredProviderKey(existingProvider);
    // Discovery reruns only when an input it depends on actually changed versus what is stored;
    // a modal that echoes current values back must not trigger an upstream fetch.
    const discoveryInputsChanged =
      turningDiscoveryOn ||
      (validated.baseUrl !== undefined && validated.baseUrl !== existingProvider.baseUrl) ||
      (validated.apiKey !== undefined && validated.apiKey !== (storedKey.ok ? storedKey.apiKey : undefined)) ||
      (validated.headers !== undefined && JSON.stringify(validated.headers) !== JSON.stringify(existingProvider.headers)) ||
      (validated.excludedModels !== undefined && validated.excludedModels.join("\u0000") !== existingProvider.excludedModels.map((entry) => entry.pattern).join("\u0000"));
    let listingError: string | undefined;
    if (autoDiscover && discoveryInputsChanged) {
      const discovered = await discoverModelsForProvider({
        providerId: existingProvider.providerId,
        endpoint: {
          baseUrl: validated.baseUrl ?? existingProvider.baseUrl,
          apiKey: validated.apiKey ?? (storedKey.ok ? storedKey.apiKey : undefined),
          headers: validated.headers ?? (existingProvider.headers as Record<string, string> | null),
        },
        ownerUserId: existingProvider.userId,
        currentModels: storedModels,
        excludedPatterns,
      });
      if (discovered.ok) models = discovered.models;
      else listingError = discovered.message;
    }
    if (pushedModels({ models, excludedModels }).length === 0) {
      return Errors.validation(
        listingError
          ? `The model listing failed (${listingError}) and no stored model is left to serve`
          : models.length === 0
            ? "At least one model mapping is required"
            : "Excluded patterns would remove every model"
      );
    }
    const modelsChanged = validated.models !== undefined || models !== storedModels;

    const provider = await prisma.$transaction(async (tx) => {
      // Claims the row only if it is still the version the editor loaded; every write to the row,
      // including the hourly pass adding models, bumps updatedAt, so nothing written meanwhile is lost.
      const claim = await tx.customProvider.updateMany({ where: { id, updatedAt: loadedAt }, data: { updatedAt: new Date() } });
      if (claim.count === 0) return null;
      if (turningDiscoveryOn) await claimAutoDiscoverySlot(tx, existingProvider.userId, ownerIsAdmin);
      if (modelsChanged) {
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
          } : {}),
          prefix,
          proxyUrl: validated.proxyUrl,
          groupId: validated.groupId,
          ...(validated.isShared !== undefined ? { isShared: validated.isShared } : {}),
          autoDiscoverModels: validated.autoDiscoverModels,
          headers: validated.headers,
          models: modelsChanged ? { create: models } : undefined,
          excludedModels: validated.excludedModels !== undefined ? {
            create: validated.excludedModels.map(p => ({ pattern: p }))
          } : undefined
        },
        include: STORED_PROVIDER_INCLUDE,
      });
    });
    if (!provider) {
      return apiError(ERROR_CODE.RESOURCE_CHANGED, "Provider changed since it was opened; reload and try again", 409);
    }

    const [push] = await pushStoredProviders(
      { id },
      validated.apiKey !== undefined ? new Map([[provider.providerId, validated.apiKey]]) : undefined
    );
    const syncStatus = push?.status === "ok" || push?.status === "unverified" ? push.status : "failed";
    const syncMessage = syncStatus === "ok" ? undefined : push?.reason;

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
        syncStatus,
      },
      ipAddress: extractIpAddress(request),
    });

    return apiSuccess({ provider, syncStatus, syncMessage, listingError });

  } catch (error) {
    if (error instanceof z.ZodError) {
      return Errors.zodValidation(error.issues);
    }
    if (error instanceof AutoDiscoveryCapError) {
      return Errors.validation(error.message);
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

    // Under the list lock, so a status change in flight never sees the row vanish mid-step.
    const { syncStatus, syncMessage } = await withProviderListLock(async () => {
      await prisma.customProvider.delete({ where: { id } });
      return applyProviderChanges({ remove: [existingProvider.providerId] });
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

    return apiSuccess({ syncStatus, syncMessage });

  } catch (error) {
    return Errors.internal("DELETE /api/custom-providers/[id] error", error);
  }
}
