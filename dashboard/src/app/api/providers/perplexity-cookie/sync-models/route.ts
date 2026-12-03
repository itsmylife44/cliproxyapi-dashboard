import { NextRequest, NextResponse } from "next/server";
import { verifySession } from "@/lib/auth/session";
import { validateOrigin } from "@/lib/auth/origin";
import { Errors } from "@/lib/errors";
import { env } from "@/lib/env";
import { isUserAdmin } from "@/lib/auth/admin";
import { isPerplexityEnabled, syncPerplexityProvider, type PerplexitySyncResult } from "@/lib/providers/perplexity";
import { logger } from "@/lib/logger";

function verifyInternalAuth(request: NextRequest): boolean {
  const authHeader = request.headers.get("authorization") ?? "";
  const token = authHeader.replace("Bearer ", "");
  if (!token) return false;
  const validTokens = [env.MANAGEMENT_API_KEY];
  if (env.PERPLEXITY_SIDECAR_SECRET) validTokens.push(env.PERPLEXITY_SIDECAR_SECRET);
  return validTokens.includes(token);
}

function toResponseBody(result: PerplexitySyncResult | { status: "missing" }) {
  if (result.status === "missing") {
    return { synced: true, created: false, modelCount: 0, skipped: true, message: "No provider configured yet" };
  }
  return {
    synced: result.syncStatus === "ok",
    syncStatus: result.syncStatus,
    syncMessage: result.reason,
    created: result.status === "created",
    modelCount: result.models.length,
    models: result.models,
    added: result.added,
    removed: result.removed,
    ...(result.status === "unchanged" ? { message: "Models already up to date" } : {}),
  };
}

// PUT: internal endpoint for sidecar auto-sync (key auth, no session/origin required)
export async function PUT(request: NextRequest) {
  if (!isPerplexityEnabled()) {
    return NextResponse.json({ error: "Perplexity Sidecar is not enabled" }, { status: 404 });
  }
  if (!verifyInternalAuth(request)) return Errors.unauthorized();

  try {
    const result = await syncPerplexityProvider(null);
    if (result.status === "foreign") return Errors.forbidden();
    const body = toResponseBody(result);
    logger.info({ result: body }, "Sidecar-triggered model sync completed");
    return NextResponse.json(body);
  } catch (error) {
    return Errors.internal("sidecar-triggered sync perplexity models", error);
  }
}

export async function POST(request: NextRequest) {
  const session = await verifySession();
  if (!session) return Errors.unauthorized();
  // The sidecar serves the whole instance, like its cookie: only admins provision it.
  if (!(await isUserAdmin(session.userId))) return Errors.forbidden();

  if (!isPerplexityEnabled()) {
    return NextResponse.json({ error: "Perplexity Sidecar is not enabled" }, { status: 404 });
  }

  const originError = validateOrigin(request);
  if (originError) return originError;

  try {
    const result = await syncPerplexityProvider(session.userId);
    if (result.status === "foreign") return Errors.forbidden();
    return NextResponse.json(toResponseBody(result));
  } catch (error) {
    return Errors.internal("sync perplexity models", error);
  }
}
