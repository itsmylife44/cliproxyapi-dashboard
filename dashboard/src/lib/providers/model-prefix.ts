import { prisma } from "@/lib/db";

/**
 * Model prefix isolation for custom providers.
 *
 * CLIProxyAPI pools every openai-compatibility entry into one global model
 * list. Without isolation, a non-admin user could register a provider exposing
 * a popular model name (e.g. `gpt-4o`) and receive a share of other users'
 * requests for that model, prompts included. Non-admin providers therefore
 * always get their providerId as prefix (models become `<providerId>/<alias>`),
 * and CLIProxyAPI runs with `force-model-prefix: true` so prefixed providers
 * never serve unprefixed model names.
 */
export function effectiveProviderPrefix(options: {
  ownerIsAdmin: boolean;
  providerId: string;
  requestedPrefix?: string | null;
}): string | null {
  if (!options.ownerIsAdmin) return options.providerId;
  const requested = options.requestedPrefix?.trim();
  return requested ? requested : null;
}

/**
 * Returns true when `prefix` would collide with another provider's namespace:
 * either another provider already uses it as prefix, or another provider's
 * providerId equals it (non-admin providers are always prefixed by their id).
 */
export async function hasPrefixConflict(prefix: string, excludeProviderId?: string): Promise<boolean> {
  const conflict = await prisma.customProvider.findFirst({
    where: {
      OR: [{ prefix }, { providerId: prefix }],
      ...(excludeProviderId ? { NOT: { providerId: excludeProviderId } } : {}),
    },
    select: { id: true },
  });
  return conflict !== null;
}
