import { env } from "@/lib/env";
import { isUserAdmin } from "@/lib/auth/admin";
import { providerUrlPolicyFor, type ProviderUrlPolicy } from "@/lib/security/outbound-url";

/** Resolve the custom provider URL policy for a user from their role and env config. */
export async function getProviderUrlPolicy(userId: string): Promise<ProviderUrlPolicy> {
  const isAdmin = await isUserAdmin(userId);
  return providerUrlPolicyFor(isAdmin, {
    allowLocalProviderUrls: env.ALLOW_LOCAL_PROVIDER_URLS,
    allowedLocalProviderHosts: env.ALLOWED_LOCAL_PROVIDER_HOSTS,
  });
}
