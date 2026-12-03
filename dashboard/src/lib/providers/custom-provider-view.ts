import type { Prisma } from "@/generated/prisma/client";

export const CUSTOM_PROVIDER_VIEW_INCLUDE = {
  models: true,
  excludedModels: true,
  user: { select: { id: true, username: true } },
} satisfies Prisma.CustomProviderInclude;

type CustomProviderRecord = Prisma.CustomProviderGetPayload<{ include: typeof CUSTOM_PROVIDER_VIEW_INCLUDE }>;

/** The client view of a custom provider; strips key material and redacts secrets from non-owner, non-admin viewers. */
export function toCustomProviderView(p: CustomProviderRecord, viewerUserId: string, isAdmin: boolean) {
  const isOwn = p.userId === viewerUserId;
  return {
    id: p.id,
    name: p.name,
    providerId: p.providerId,
    baseUrl: p.baseUrl,
    prefix: p.prefix,
    proxyUrl: p.proxyUrl,
    sortOrder: p.sortOrder,
    models: p.models,
    excludedModels: p.excludedModels,
    isShared: p.isShared,
    isActive: p.isActive,
    autoDiscoverModels: p.autoDiscoverModels,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    // Non-owners see shared providers as ungrouped: the group belongs to the owner.
    groupId: isOwn ? p.groupId : null,
    // Headers can carry Authorization tokens; admins keep them to edit shared providers they don't own.
    headers: isOwn || isAdmin ? p.headers : {},
    hasHeaders: Object.keys((p.headers ?? {}) as Record<string, string>).length > 0,
    hasEncryptedKey: p.apiKeyEncrypted !== null,
    isOwn,
    ownerId: p.user.id,
    ownerUsername: p.user.username,
  };
}
