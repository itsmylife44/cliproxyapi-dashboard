import { NextRequest, NextResponse } from "next/server";
import { verifySession } from "@/lib/auth/session";
import { validateOrigin } from "@/lib/auth/origin";
import { z } from "zod";
import { checkRateLimitWithPreset } from "@/lib/auth/rate-limit";
import { FetchModelsSchema } from "@/lib/validation/schemas";
import { listProviderModels, type ModelListResult } from "@/lib/providers/model-discovery";
import { apiError, Errors, ERROR_CODE } from "@/lib/errors";

function listingError(result: Extract<ModelListResult, { ok: false }>) {
  switch (result.reason) {
    case "rejected_url": return Errors.validation(result.message);
    case "invalid_credentials": return Errors.invalidCredentials();
    case "not_found": return Errors.notFound("Models");
    case "timeout": return Errors.gatewayTimeout(result.message);
    case "unreachable": return apiError(ERROR_CODE.UPSTREAM_ERROR, result.message, 503);
    case "upstream": return apiError(ERROR_CODE.UPSTREAM_ERROR, result.message, 502);
    // The upstream sent something unusable (too large, wrong shape); that is a 502 with the
    // message, not an internal server error: the user can act on it.
    case "invalid_response": return apiError(ERROR_CODE.UPSTREAM_ERROR, result.message, 502);
  }
}

export async function POST(request: NextRequest) {
  const rateLimit = checkRateLimitWithPreset(request, "custom-providers-fetch-models", "CUSTOM_PROVIDERS");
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
    const validated = FetchModelsSchema.parse(await request.json());
    const result = await listProviderModels(
      { baseUrl: validated.baseUrl, apiKey: validated.apiKey || undefined, headers: validated.headers },
      session.userId
    );
    if (!result.ok) return listingError(result);
    return NextResponse.json({ models: result.modelIds.map((id) => ({ id, name: id })) });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return Errors.zodValidation(error.issues);
    }
    return Errors.internal("POST /api/custom-providers/fetch-models error", error);
  }
}
