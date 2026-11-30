import { NextRequest, NextResponse } from "next/server";
import { verifySession } from "@/lib/auth/session";
import { validateOrigin } from "@/lib/auth/origin";
import { z } from "zod";
import { checkRateLimitWithPreset } from "@/lib/auth/rate-limit";
import { logger } from "@/lib/logger";
import { FetchModelsSchema } from "@/lib/validation/schemas";
import {
  checkOutboundUrl,
  describeOutboundUrlRejection,
  getFetchNetworkErrorMessage,
} from "@/lib/security/outbound-url";
import { getProviderUrlPolicy } from "@/lib/security/provider-url-policy";
import { apiError, Errors, ERROR_CODE } from "@/lib/errors";

interface OpenAIModel {
  id: string;
  object?: string;
  created?: number;
  owned_by?: string;
}

interface OpenAIModelsResponse {
  data?: OpenAIModel[];
  models?: OpenAIModel[];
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
    const body = await request.json();
    const validated = FetchModelsSchema.parse(body);

    const normalizedBaseUrl = validated.baseUrl.replace(/\/+$/, "");

    // SSRF protection: scheme allowlist, private/internal host block, DNS rebinding check
    const urlCheck = await checkOutboundUrl(`${normalizedBaseUrl}/models`, {
      ...(await getProviderUrlPolicy(session.userId)),
      rejectQueryAndFragment: true,
    });
    if (!urlCheck.ok) {
      logger.warn(
        { hostname: urlCheck.hostname, resolvedIp: urlCheck.resolvedIp, reason: urlCheck.reason },
        "Blocked outbound provider URL"
      );
      return Errors.validation(describeOutboundUrlRejection(urlCheck.reason));
    }
    const parsedUrl = urlCheck.url;

    const modelsEndpoint = parsedUrl.toString();

    // Create abort controller for timeout
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);

    try {
      const requestHeaders: Record<string, string> = {
        "Content-Type": "application/json"
      };
      if (validated.apiKey && validated.apiKey.length > 0) {
        requestHeaders["Authorization"] = `Bearer ${validated.apiKey}`;
      }

      const response = await fetch(modelsEndpoint, {
        method: "GET",
        headers: requestHeaders,
        signal: controller.signal,
        redirect: "error"
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 401 || response.status === 403) {
          return Errors.invalidCredentials();
        }
        if (response.status === 404) {
          return Errors.notFound("Models endpoint");
        }
        logger.error({ status: response.status, url: modelsEndpoint }, "Failed to fetch models from provider");
        return Errors.badGateway(`Failed to fetch models (HTTP ${response.status})`);
      }

      const responseData: OpenAIModelsResponse = await response.json();

      const modelList = responseData.data || responseData.models || [];

      if (!Array.isArray(modelList)) {
        logger.error({ responseData }, "Invalid models response format");
        return Errors.internal("Invalid response format from provider");
      }

      if (modelList.length === 0) {
        return Errors.notFound("Models");
      }

      const models = modelList.map(model => ({
        id: model.id,
        name: model.id
      }));

      return NextResponse.json({ models });

    } catch (fetchError) {
      clearTimeout(timeoutId);

      if (fetchError instanceof Error) {
        if (fetchError.name === "AbortError") {
          logger.error({ url: modelsEndpoint }, "Fetch models request timed out");
          return Errors.gatewayTimeout("Request timed out. The provider may be unreachable.");
        }

        logger.error({ err: fetchError, url: modelsEndpoint }, "Failed to fetch models from provider");
        return apiError(
          ERROR_CODE.UPSTREAM_ERROR,
          getFetchNetworkErrorMessage(fetchError, parsedUrl.hostname),
          503
        );
      }

      return Errors.internal("Failed to fetch models from provider", fetchError);
    }

  } catch (error) {
    if (error instanceof z.ZodError) {
      return Errors.zodValidation(error.issues);
    }
    return Errors.internal("POST /api/custom-providers/fetch-models error", error);
  }
}
