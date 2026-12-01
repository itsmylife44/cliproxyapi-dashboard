import "server-only";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { Prisma } from "@/generated/prisma/client";
import { canonicalizeOAuthProvider, type OAuthProvider } from "./constants";
import { normalizeImportedOAuthCredential } from "./oauth-import-normalization";
import { invalidateUsageCaches, invalidateProviderSetCaches } from "@/lib/cache";
import { isRecord } from "@/lib/utils";
import {
  fetchWithTimeout,
  MANAGEMENT_BASE_URL,
  MANAGEMENT_API_KEY,
  FETCH_TIMEOUT_MS,
  type RemoveOAuthResult,
  type ListOAuthResult,
  type ImportOAuthResult,
  type ToggleOAuthResult,
  type OAuthAccountWithOwnership,
} from "./management-api";

export async function importOAuthCredential(
  userId: string,
  provider: string,
  fileName: string,
  fileContent: string
): Promise<ImportOAuthResult> {
  if (!MANAGEMENT_API_KEY) {
    return { ok: false, error: "Management API key not configured" };
  }

  try {
    const normalizedCredential = normalizeImportedOAuthCredential(
      provider as OAuthProvider,
      fileContent
    );
    if (!normalizedCredential.ok) {
      return { ok: false, error: normalizedCredential.error };
    }

    // Build multipart form data to upload to CLIProxyAPI
    const blob = new Blob([normalizedCredential.normalizedContent], { type: "application/json" });
    const formData = new FormData();
    formData.append("file", blob, fileName);

    const endpoint = `${MANAGEMENT_BASE_URL}/auth-files`;

    // Snapshot existing auth file names before upload: used to refuse overwrites
    // and to diff later. Without it the existence check is impossible, so refuse.
    const preExistingNames = new Set<string>();
    let snapshotOk = false;
    try {
      const snapshotRes = await fetchWithTimeout(endpoint, {
        method: "GET",
        headers: { Authorization: `Bearer ${MANAGEMENT_API_KEY}` },
      });
      if (snapshotRes.ok) {
        const snapshotData = await snapshotRes.json();
        snapshotOk = true;
        if (isRecord(snapshotData) && Array.isArray(snapshotData.files)) {
          for (const f of snapshotData.files) {
            if (isRecord(f) && typeof f.name === "string") {
              preExistingNames.add(f.name);
            }
          }
        }
      } else {
        await snapshotRes.body?.cancel();
      }
    } catch (snapshotError) {
      logger.warn({ err: snapshotError, provider }, "importOAuthCredential: snapshot failed");
    }
    if (!snapshotOk) {
      return { ok: false, error: "Failed to list existing credential files; import refused" };
    }

    // CLIProxyAPI stores the upload as filepath.Base(name) and silently overwrites
    // an existing file, so refuse names that already exist (possibly another user's).
    const targetName = fileName.replace(/\/+$/, "").split("/").pop() ?? fileName;
    if (preExistingNames.has(targetName)) {
      return { ok: false, error: "Credential file already exists" };
    }

    let uploadRes: Response;
    try {
      uploadRes = await fetchWithTimeout(endpoint, {
        method: "POST",
        headers: { Authorization: `Bearer ${MANAGEMENT_API_KEY}` },
        body: formData,
      });
    } catch (fetchError) {
      if (fetchError instanceof Error && fetchError.name === "AbortError") {
        logger.error({
          err: fetchError,
          endpoint,
          provider,
          timeoutMs: FETCH_TIMEOUT_MS,
        }, "Fetch timeout - importOAuthCredential POST");
        return { ok: false, error: "Request timeout uploading credential file" };
      }
      throw fetchError;
    }

    if (!uploadRes.ok) {
      const errorText = await uploadRes.text().catch(() => "");
      await uploadRes.body?.cancel();
      logger.warn(
        { provider, status: uploadRes.status, errorText },
        "importOAuthCredential: upload failed"
      );
      if (uploadRes.status === 409) {
        return { ok: false, error: "Credential file already exists" };
      }
      return { ok: false, error: `Failed to upload credential file: HTTP ${uploadRes.status}${errorText ? ` - ${errorText}` : ""}` };
    }

    // Poll auth-files to find the newly created file and claim ownership
    const MAX_RETRIES = 8;
    const RETRY_DELAY_MS = 1500;
    let claimedAccountName: string | null = null;
    let claimedEmail: string | null = null;

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));

      let getRes: Response;
      try {
        getRes = await fetchWithTimeout(`${endpoint}`, {
          method: "GET",
          headers: { Authorization: `Bearer ${MANAGEMENT_API_KEY}` },
        });
      } catch {
        continue;
      }

      if (!getRes.ok) {
        await getRes.body?.cancel();
        continue;
      }

      const getData = await getRes.json();
      if (!isRecord(getData) || !Array.isArray(getData.files)) {
        continue;
      }

      const files = getData.files as Array<{
        name: string;
        provider?: string;
        type?: string;
        email?: string;
      }>;

      // Only consider files that did NOT exist before our upload
      const newFiles = files.filter((file) => !preExistingNames.has(file.name));

      // Primary: match new files by filename
      const matchingFile = newFiles.find((file) => {
        return file.name === fileName ||
          file.name.includes(fileName.replace(/\.json$/i, ""));
      });

      // Fallback: if snapshot was available and there's exactly one new file
      // matching the provider, use it (refuse if ambiguous)
      let fallbackFile: (typeof newFiles)[number] | null = null;
      if (!matchingFile && preExistingNames.size > 0) {
        const providerMatches = newFiles.filter((file) => {
          const fileProvider = (file.provider || file.type || "").toLowerCase();
          return fileProvider === provider.toLowerCase();
        });
        if (providerMatches.length === 1) {
          fallbackFile = providerMatches[0] ?? null;
        }
      }

      const resolvedFile = matchingFile || fallbackFile;

      if (resolvedFile) {
        claimedAccountName = resolvedFile.name;
        claimedEmail = resolvedFile.email || null;
        break;
      }
    }

    if (!claimedAccountName) {
      // Upload succeeded but we couldn't find the file to claim
      // This is not a hard failure — the credential was imported
      logger.warn(
        { provider, fileName },
        "importOAuthCredential: uploaded but could not find file to claim ownership"
      );
      invalidateUsageCaches();
      invalidateProviderSetCaches();
      return { ok: true, accountName: fileName };
    }

    // Create ownership record in dashboard DB
    try {
      const ownership = await prisma.providerOAuthOwnership.create({
        data: {
          userId,
          provider,
          accountName: claimedAccountName,
          accountEmail: claimedEmail,
        },
      });
      invalidateUsageCaches();
      invalidateProviderSetCaches();
      return { ok: true, id: ownership.id, accountName: claimedAccountName };
    } catch (e) {
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === "P2002"
      ) {
        return { ok: false, error: "Credential already imported and claimed" };
      }
      throw e;
    }
  } catch (error) {
    logger.error({ err: error, provider, fileName }, "importOAuthCredential error");
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Unknown error during credential import",
    };
  }
}

export async function listOAuthWithOwnership(
  userId: string,
  isAdmin: boolean = false
): Promise<ListOAuthResult> {
  if (!MANAGEMENT_API_KEY) {
    return { ok: false, error: "Management API key not configured" };
  }

   try {
     const endpoint = `${MANAGEMENT_BASE_URL}/auth-files`;

     let getRes: Response;
     try {
       getRes = await fetchWithTimeout(endpoint, {
         method: "GET",
         headers: { Authorization: `Bearer ${MANAGEMENT_API_KEY}` },
       });
} catch (fetchError) {
        if (fetchError instanceof Error && fetchError.name === "AbortError") {
          logger.error({
            err: fetchError,
            endpoint,
            timeoutMs: FETCH_TIMEOUT_MS,
          }, "Fetch timeout - listOAuthWithOwnership GET");
         return { ok: false, error: "Request timeout fetching OAuth accounts" };
       }
       throw fetchError;
     }

      if (!getRes.ok) {
        await getRes.body?.cancel();
        return { ok: false, error: `Failed to fetch OAuth accounts: HTTP ${getRes.status}` };
      }

     const getData = await getRes.json();

    if (!isRecord(getData) || !Array.isArray(getData.files)) {
      return { ok: false, error: "Invalid Management API response for OAuth accounts" };
    }

    const authFiles = getData.files as Array<{
      id: string;
      name: string;
      provider?: string;
      type?: string;
      email?: string;
      status?: string;
      status_message?: string;
      unavailable?: boolean;
    }>;

    // Build ownership lookup rows using canonical provider identifiers. Every
    // write path (claim route, cascade, migration) canonicalizes before insert,
    // so an auth file whose raw provider does not canonicalize cannot have an
    // ownership row. Skipping such files from the DB query is therefore lossless:
    // the `ownership` lookup would return undefined anyway, and the UI already
    // renders the raw provider string verbatim (see `provider` field below).
    const authFileLookups = authFiles.map((file) => {
      const rawProvider = file.provider || file.type || "";
      const canonical = canonicalizeOAuthProvider(rawProvider);
      return { file, canonical };
    });

    const ownershipFilters = authFileLookups
      .filter((entry): entry is { file: typeof entry.file; canonical: OAuthProvider } => entry.canonical !== null)
      .map(({ file, canonical }) => ({ provider: canonical, accountName: file.name }));

    const ownerships = ownershipFilters.length === 0
      ? []
      : await prisma.providerOAuthOwnership.findMany({
          where: { OR: ownershipFilters },
          include: { user: { select: { id: true, username: true } } },
        });

    const ownershipMap = new Map(
      ownerships.map((o) => [`${o.provider}:${o.accountName}`, o] as const)
    );

     const accountsWithOwnership: OAuthAccountWithOwnership[] = authFileLookups.map(({ file, canonical }, index) => {
       const ownership = canonical ? ownershipMap.get(`${canonical}:${file.name}`) : undefined;
       const isOwn = ownership?.userId === userId;
       const canSeeDetails = isOwn || isAdmin;

       return {
         id: canSeeDetails ? file.id : `account-${index + 1}`,
         authId: canSeeDetails ? file.id : null,
         accountName: canSeeDetails ? file.name : `Account ${index + 1}`,
         accountEmail: canSeeDetails ? file.email || null : null,
         provider: file.provider || file.type || "unknown",
         ownerUsername: canSeeDetails ? ownership?.user.username || null : null,
         ownerUserId: canSeeDetails ? ownership?.user.id || null : null,
         isOwn,
         status: file.status || "active",
         statusMessage: file.status_message || null,
         unavailable: file.unavailable ?? false,
       };
     });

    return { ok: true, accounts: accountsWithOwnership };
  } catch (error) {
    logger.error({ err: error }, "listOAuthWithOwnership error");
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Unknown error during OAuth listing",
    };
  }
}

interface ResolveOAuthResult {
  accountName: string | null;
  ownership: { id: string; userId: string } | null;
}

/**
 * Looks up an auth file by name in the Management API. Returns null when no such
 * file exists; `provider` is null when the file's provider has no canonical form
 * (such a file can never have an ownership row).
 */
async function findAuthFile(name: string): Promise<{ provider: OAuthProvider | null } | null> {
  const res = await fetchWithTimeout(`${MANAGEMENT_BASE_URL}/auth-files`, {
    method: "GET",
    headers: { Authorization: `Bearer ${MANAGEMENT_API_KEY}` },
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`Failed to fetch OAuth accounts: HTTP ${res.status}`);
  }
  const data = await res.json();
  const files = (isRecord(data) && Array.isArray(data.files) ? data.files : []) as Array<{
    name?: string;
    provider?: string;
    type?: string;
  }>;
  const file = files.find((f) => f.name === name);
  if (!file) return null;
  return { provider: canonicalizeOAuthProvider(file.provider || file.type) };
}

async function resolveOAuthAccountByIdOrName(
  idOrName: string
): Promise<ResolveOAuthResult> {
  // idOrName is an ownership row id (CUID) or a management file name.
  const byId = await prisma.providerOAuthOwnership.findUnique({
    where: { id: idOrName },
    select: { accountName: true },
  });
  const accountName = byId?.accountName ?? idOrName;

  const file = await findAuthFile(accountName);
  if (!file) {
    return { accountName: null, ownership: null };
  }

  // The Management API acts on the file name alone, so only the row for the
  // file's real (provider, name) may authorize it. A row registered for the same
  // name under another provider must not (GHSA-6mf3-mmf8-6jxj).
  const ownership = file.provider
    ? await prisma.providerOAuthOwnership.findUnique({
        where: { provider_accountName: { provider: file.provider, accountName } },
        select: { id: true, userId: true },
      })
    : null;

  return { accountName, ownership };
}

export async function removeOAuthAccount(
  userId: string,
  provider: string,
  accountName: string,
  isAdmin: boolean
): Promise<RemoveOAuthResult> {
  if (!MANAGEMENT_API_KEY) {
    return { ok: false, error: "Management API key not configured" };
  }

  try {
    const ownership = await prisma.providerOAuthOwnership.findUnique({
      where: { provider_accountName: { provider, accountName } },
    });

    if (ownership && !isAdmin && ownership.userId !== userId) {
      return { ok: false, error: "Access denied" };
    }

    // The DELETE below is by name only: skip it unless the file really belongs
    // to this provider, and just drop the row.
    const file = await findAuthFile(accountName);
    if (file?.provider !== provider) {
      if (ownership) {
        await prisma.providerOAuthOwnership.delete({
          where: { provider_accountName: { provider, accountName } },
        });
      }
      return { ok: true };
    }

     const endpoint = `${MANAGEMENT_BASE_URL}/auth-files?name=${encodeURIComponent(accountName)}`;

     let deleteRes: Response;
     try {
       deleteRes = await fetchWithTimeout(endpoint, {
         method: "DELETE",
         headers: { Authorization: `Bearer ${MANAGEMENT_API_KEY}` },
       });
} catch (fetchError) {
        if (fetchError instanceof Error && fetchError.name === "AbortError") {
          logger.error({
            err: fetchError,
            endpoint,
            accountName,
            timeoutMs: FETCH_TIMEOUT_MS,
          }, "Fetch timeout - removeOAuthAccount DELETE");
         return { ok: false, error: "Request timeout removing OAuth account" };
       }
       throw fetchError;
     }

      if (!deleteRes.ok) {
        await deleteRes.body?.cancel();
        return { ok: false, error: `Failed to remove OAuth account: HTTP ${deleteRes.status}` };
      }

    if (ownership) {
      await prisma.providerOAuthOwnership.delete({
        where: { provider_accountName: { provider, accountName } },
      });
    }

    return { ok: true };
  } catch (error) {
    logger.error({ err: error, accountName }, "removeOAuthAccount error");
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Unknown error during OAuth removal",
    };
  }
}

export async function removeOAuthAccountByIdOrName(
  userId: string,
  idOrName: string,
  isAdmin: boolean
): Promise<RemoveOAuthResult> {
  if (!MANAGEMENT_API_KEY) {
    return { ok: false, error: "Management API key not configured" };
  }

  try {
    const resolved = await resolveOAuthAccountByIdOrName(idOrName);

    if (!resolved.accountName) {
      return { ok: false, error: "OAuth account not found" };
    }

    // Check ownership - if we have DB ownership, validate auth
    if (resolved.ownership) {
      if (!isAdmin && resolved.ownership.userId !== userId) {
        return { ok: false, error: "Access denied" };
      }
    } else {
      // No DB ownership - only admin can delete
      if (!isAdmin) {
        return { ok: false, error: "Access denied" };
      }
    }

     const endpoint = `${MANAGEMENT_BASE_URL}/auth-files?name=${encodeURIComponent(resolved.accountName)}`;

     let deleteRes: Response;
     try {
       deleteRes = await fetchWithTimeout(endpoint, {
         method: "DELETE",
         headers: { Authorization: `Bearer ${MANAGEMENT_API_KEY}` },
       });
} catch (fetchError) {
        if (fetchError instanceof Error && fetchError.name === "AbortError") {
          logger.error({
            err: fetchError,
            endpoint,
            accountName: resolved.accountName,
            timeoutMs: FETCH_TIMEOUT_MS,
          }, "Fetch timeout - removeOAuthAccountByIdOrName DELETE");
         return { ok: false, error: "Request timeout removing OAuth account" };
       }
       throw fetchError;
     }

      if (!deleteRes.ok) {
        await deleteRes.body?.cancel();
        return { ok: false, error: `Failed to remove OAuth account: HTTP ${deleteRes.status}` };
      }

    // Clean up DB record if it exists
    if (resolved.ownership) {
      try {
        await prisma.providerOAuthOwnership.delete({
          where: { id: resolved.ownership.id },
        });
      } catch (e) {
        logger.error({ err: e, ownershipId: resolved.ownership.id }, "Failed to delete ownership record");
      }
    }

    return { ok: true };
  } catch (error) {
    logger.error({ err: error, idOrName }, "removeOAuthAccountByIdOrName error");
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Unknown error during OAuth removal",
    };
  }
}

export async function toggleOAuthAccountByIdOrName(
  userId: string,
  idOrName: string,
  disabled: boolean,
  isAdmin: boolean
): Promise<ToggleOAuthResult> {
  if (!MANAGEMENT_API_KEY) {
    return { ok: false, error: "Management API key not configured" };
  }

  try {
    const resolved = await resolveOAuthAccountByIdOrName(idOrName);

    if (!resolved.accountName) {
      return { ok: false, error: "OAuth account not found" };
    }

    // Check ownership - if we have DB ownership, validate auth
    if (resolved.ownership) {
      if (!isAdmin && resolved.ownership.userId !== userId) {
        return { ok: false, error: "Access denied" };
      }
    } else {
      // No DB ownership - only admin can toggle
      if (!isAdmin) {
        return { ok: false, error: "Access denied" };
      }
    }

    // A plain POST /auth-files is an upload and would overwrite the token file
    // with this body; the status route only flips the disabled flag.
    const endpoint = `${MANAGEMENT_BASE_URL}/auth-files/status`;

    let postRes: Response;
    try {
      postRes = await fetchWithTimeout(endpoint, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${MANAGEMENT_API_KEY}`,
        },
        body: JSON.stringify({
          name: resolved.accountName,
          disabled,
        }),
      });
    } catch (fetchError) {
      if (fetchError instanceof Error && fetchError.name === "AbortError") {
        logger.error({
          err: fetchError,
          endpoint,
          accountName: resolved.accountName,
          timeoutMs: FETCH_TIMEOUT_MS,
        }, "Fetch timeout - toggleOAuthAccountByIdOrName PATCH");
        return { ok: false, error: "Request timeout toggling OAuth account" };
      }
      throw fetchError;
    }

    if (!postRes.ok) {
      const errorBody = await postRes.text().catch(() => "");
      await postRes.body?.cancel();
      return { ok: false, error: `Failed to toggle OAuth account: HTTP ${postRes.status}${errorBody ? ` - ${errorBody}` : ""}` };
    }

    return { ok: true, disabled };
  } catch (error) {
    logger.error({ err: error, idOrName, disabled }, "toggleOAuthAccountByIdOrName error");
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Unknown error during OAuth toggle",
    };
  }
}
