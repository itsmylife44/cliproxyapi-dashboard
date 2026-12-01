import { NextRequest, NextResponse } from "next/server";
import { verifySession } from "@/lib/auth/session";
import { validateOrigin } from "@/lib/auth/origin";
import { prisma } from "@/lib/db";
import { hashProviderKey } from "@/lib/providers/hash";
import { encryptProviderKey } from "@/lib/providers/encrypt";
import { z } from "zod";
import { checkRateLimitWithPreset } from "@/lib/auth/rate-limit";
import { AUDIT_ACTION, extractIpAddress, logAuditAsync } from "@/lib/audit";
import { ensureForceModelPrefix, syncCustomProviderToProxy } from "@/lib/providers/custom-provider-sync";
import { CreateCustomProviderSchema } from "@/lib/validation/schemas";
import { Errors } from "@/lib/errors";
import { logger } from "@/lib/logger";
import { isUserAdmin } from "@/lib/auth/admin";
import { validateProviderEndpointUrls } from "@/lib/security/outbound-url";
import { effectiveProviderPrefix, hasPrefixConflict } from "@/lib/providers/model-prefix";
import { CUSTOM_PROVIDER_VIEW_INCLUDE, toCustomProviderView } from "@/lib/providers/custom-provider-view";
import { discoverModelsForProvider } from "@/lib/providers/model-auto-discovery";

export async function GET() {
  const session = await verifySession();
  if (!session) {
    return Errors.unauthorized();
  }

  try {
    const isAdmin = await isUserAdmin(session.userId);
    const providers = await prisma.customProvider.findMany({
      where: {
        OR: [
          { userId: session.userId },
          { isShared: true }
        ]
      },
      include: CUSTOM_PROVIDER_VIEW_INCLUDE,
      orderBy: { sortOrder: "asc" }
    });

    return NextResponse.json({ providers: providers.map(p => toCustomProviderView(p, session.userId, isAdmin)) });
  } catch (error) {
    return Errors.internal("GET /api/custom-providers error", error);
  }
}

export async function POST(request: NextRequest) {
  const rateLimit = checkRateLimitWithPreset(request, "custom-providers", "CUSTOM_PROVIDERS");
  if (!rateLimit.allowed) {
    return Errors.rateLimited(rateLimit.retryAfterSeconds);
  }

  const session = await verifySession();
  if (!session) {
    return Errors.unauthorized();
  }

  const originError = validateOrigin(request);
  if (originError) return originError;

  try {
    const body = await request.json();
    const validated = CreateCustomProviderSchema.parse(body);

    // Admins may reach local endpoints (Ollama, LM Studio); everyone else only public ones.
    const ownerIsAdmin = await isUserAdmin(session.userId);
    const urlError = await validateProviderEndpointUrls(
      { baseUrl: validated.baseUrl, proxyUrl: validated.proxyUrl },
      ownerIsAdmin
    );
    if (urlError) {
      logger.warn({ userId: session.userId, baseUrl: validated.baseUrl }, "Rejected custom provider URL");
      return Errors.validation(urlError);
    }

    if (validated.isShared === true && !ownerIsAdmin) {
      return Errors.forbidden();
    }

    const existingName = await prisma.customProvider.findFirst({
      where: { 
        userId: session.userId,
        name: validated.name
      }
    });

    if (existingName) {
      return Errors.conflict("Provider name already exists");
    }

    const existingId = await prisma.customProvider.findUnique({
      where: { providerId: validated.providerId }
    });

    if (existingId) {
      return Errors.conflict("Provider ID already taken");
    }

    // Non-admin providers are always namespaced under their providerId so they
    // cannot capture requests for model names served by other providers.
    const prefix = effectiveProviderPrefix({
      ownerIsAdmin,
      providerId: validated.providerId,
      requestedPrefix: validated.prefix,
    });
    if (prefix && (await hasPrefixConflict(prefix))) {
      return Errors.conflict("Model prefix already used by another provider");
    }

    const initialModels = validated.autoDiscoverModels === true
      ? (await discoverModelsForProvider({
          providerId: validated.providerId,
          baseUrl: validated.baseUrl,
          apiKey: validated.apiKey,
          ownerUserId: session.userId,
          currentModels: validated.models,
          excludedPatterns: validated.excludedModels ?? [],
        })) ?? validated.models
      : validated.models;

    const provider = await prisma.customProvider.create({
      data: {
        userId: session.userId,
        name: validated.name,
        providerId: validated.providerId,
        baseUrl: validated.baseUrl,
        apiKeyHash: validated.apiKey ? hashProviderKey(validated.apiKey) : null,
        apiKeyEncrypted: validated.apiKey ? (encryptProviderKey(validated.apiKey) ?? undefined) : null,
        prefix,
        proxyUrl: validated.proxyUrl,
        headers: validated.headers ? (validated.headers as Record<string, string>) : {},
        isShared: validated.isShared === true,
        autoDiscoverModels: validated.autoDiscoverModels === true,
        models: {
          create: initialModels.map(m => ({
            upstreamName: m.upstreamName,
            alias: m.alias
          }))
        },
        excludedModels: {
          create: validated.excludedModels?.map(p => ({ pattern: p })) || []
        }
      },
      include: {
        models: true,
        excludedModels: true
      }
    });

    logAuditAsync({
      userId: session.userId,
      action: AUDIT_ACTION.CUSTOM_PROVIDER_CREATED,
      target: validated.providerId,
      metadata: {
        providerId: provider.id,
        name: validated.name,
        baseUrl: validated.baseUrl,
        modelCount: initialModels.length,
      },
      ipAddress: extractIpAddress(request),
    });

    // Prefix isolation only holds when CLIProxyAPI enforces prefixes; never push
    // a non-admin provider before that is guaranteed.
    if (!ownerIsAdmin && !(await ensureForceModelPrefix())) {
      return NextResponse.json(
        {
          provider,
          syncStatus: "failed",
          syncMessage: "Backend sync failed - could not enable model prefix isolation",
        },
        { status: 201 }
      );
    }

    const { syncStatus, syncMessage } = await syncCustomProviderToProxy({
      providerId: provider.providerId,
      prefix: provider.prefix,
      baseUrl: provider.baseUrl,
      apiKey: validated.apiKey ?? "",
      proxyUrl: provider.proxyUrl,
      headers: provider.headers as Record<string, string> | null,
      models: provider.models,
      excludedModels: provider.excludedModels
    }, "create");

    return NextResponse.json({ provider, syncStatus, syncMessage }, { status: 201 });

  } catch (error) {
    if (error instanceof z.ZodError) {
      return Errors.zodValidation(error.issues);
    }
    return Errors.internal("POST /api/custom-providers error", error);
  }
}
