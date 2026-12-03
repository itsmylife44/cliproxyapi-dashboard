import { NextRequest, NextResponse } from "next/server";
import { verifySession } from "@/lib/auth/session";
import { validateOrigin } from "@/lib/auth/origin";
import { checkRateLimitWithPreset } from "@/lib/auth/rate-limit";
import { Errors } from "@/lib/errors";
import { prisma } from "@/lib/db";
import { isPerplexityEnabled, syncPerplexityProvider } from "@/lib/providers/perplexity";
import { logger } from "@/lib/logger";

const REQUIRED_COOKIE_KEYS = ["next-auth.session-token"];

function isValidCookieJson(raw: string): { valid: boolean; error?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { valid: false, error: "Invalid JSON" };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { valid: false, error: "Must be a JSON object" };
  }

  const obj = parsed as Record<string, unknown>;
  const missing = REQUIRED_COOKIE_KEYS.filter(
    (key) => typeof obj[key] !== "string" || !(obj[key] as string).trim()
  );

  if (missing.length > 0) {
    return { valid: false, error: `Missing required keys: ${missing.join(", ")}` };
  }

  return { valid: true };
}

// The sidecar uses one cookie for the whole instance, so only admins may change it.
async function isAdmin(userId: string): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { isAdmin: true },
  });
  return user?.isAdmin === true;
}

export async function GET() {
  const session = await verifySession();
  if (!session) return Errors.unauthorized();

  // Feature not enabled — tell the frontend so it can hide the section
  if (!isPerplexityEnabled()) {
    return NextResponse.json({ enabled: false, cookies: [] });
  }

  try {
    const cookies = await prisma.perplexityCookie.findMany({
      where: (await isAdmin(session.userId)) ? {} : { userId: session.userId },
      select: {
        id: true,
        label: true,
        isActive: true,
        lastUsedAt: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: { createdAt: "desc" },
    });

    return NextResponse.json({ enabled: true, cookies });
  } catch (error) {
    return Errors.internal("fetch perplexity cookies", error);
  }
}

export async function POST(request: NextRequest) {
  const session = await verifySession();
  if (!session) return Errors.unauthorized();
  if (!(await isAdmin(session.userId))) return Errors.forbidden();

  if (!isPerplexityEnabled()) {
    return NextResponse.json(
      { error: "Perplexity Sidecar is not enabled on this instance" },
      { status: 404 }
    );
  }

  const originError = validateOrigin(request);
  if (originError) return originError;

  const rateLimit = checkRateLimitWithPreset(request, "perplexity-cookie", "PERPLEXITY_COOKIE");
  if (!rateLimit.allowed) {
    return Errors.rateLimited(rateLimit.retryAfterSeconds);
  }

  try {
    const body: unknown = await request.json();

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return Errors.validation("Invalid request body");
    }

    const { cookieData, label } = body as Record<string, unknown>;

    if (typeof cookieData !== "string" || !cookieData.trim()) {
      return Errors.missingFields(["cookieData"]);
    }

    const cookieValidation = isValidCookieJson(cookieData);
    if (!cookieValidation.valid) {
      return Errors.validation(`Invalid cookie data: ${cookieValidation.error}`);
    }

    // Keep a single active row instance-wide; /current picks it for the sidecar.
    await prisma.perplexityCookie.updateMany({
      where: { isActive: true },
      data: { isActive: false },
    });

    const cookie = await prisma.perplexityCookie.create({
      data: {
        userId: session.userId,
        cookieData: cookieData.trim(),
        label: typeof label === "string" && label.trim() ? label.trim() : "Default",
        isActive: true,
      },
      select: {
        id: true,
        label: true,
        isActive: true,
        createdAt: true,
      },
    });

    let providerProvisioned = false;
    let modelsUpdated = 0;
    let sync: { syncStatus: string; syncMessage?: string } = { syncStatus: "failed", syncMessage: "Perplexity sidecar unavailable" };

    try {
      const result = await syncPerplexityProvider(session.userId);
      if (result.status === "foreign" || result.status === "missing") {
        sync = { syncStatus: "failed", syncMessage: "The Perplexity Pro provider belongs to another user" };
      } else {
        sync = { syncStatus: result.syncStatus, syncMessage: result.reason };
        const held = result.syncStatus === "ok";
        providerProvisioned = held && result.status === "created";
        modelsUpdated = held && result.status !== "unchanged" ? result.models.length : 0;
      }
    } catch (error) {
      logger.error(
        { err: error, userId: session.userId },
        "Failed to sync perplexity-pro custom provider"
      );
    }

    return NextResponse.json({ cookie, providerProvisioned, modelsUpdated, ...sync }, { status: 201 });
  } catch (error) {
    return Errors.internal("save perplexity cookie", error);
  }
}

export async function DELETE(request: NextRequest) {
  const session = await verifySession();
  if (!session) return Errors.unauthorized();
  if (!(await isAdmin(session.userId))) return Errors.forbidden();

  if (!isPerplexityEnabled()) {
    return NextResponse.json(
      { error: "Perplexity Sidecar is not enabled on this instance" },
      { status: 404 }
    );
  }

  const originError = validateOrigin(request);
  if (originError) return originError;

  try {
    const body: unknown = await request.json();

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return Errors.validation("Invalid request body");
    }

    const { id } = body as Record<string, unknown>;

    if (typeof id !== "string") {
      return Errors.missingFields(["id"]);
    }

    const existing = await prisma.perplexityCookie.findFirst({
      where: { id },
    });

    if (!existing) {
      return Errors.notFound("Perplexity cookie");
    }

    await prisma.perplexityCookie.delete({ where: { id } });

    return NextResponse.json({ success: true });
  } catch (error) {
    return Errors.internal("delete perplexity cookie", error);
  }
}
