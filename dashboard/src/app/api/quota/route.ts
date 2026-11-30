import { after, NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "crypto";
import { verifySession } from "@/lib/auth/session";
import { logger } from "@/lib/logger";
import { quotaCache } from "@/lib/cache";
import { Errors } from "@/lib/errors";
import { refreshQuotaData } from "@/lib/quota/quota-loader";

export async function GET(request: NextRequest) {
  const managementKey = process.env.MANAGEMENT_API_KEY;
  const internalKey = request.headers.get("x-internal-key");
  const isInternalCall = (() => {
    if (!internalKey || !managementKey) return false;
    if (internalKey.length !== managementKey.length) return false;
    try {
      return timingSafeEqual(Buffer.from(internalKey), Buffer.from(managementKey));
    } catch {
      return false;
    }
  })();

  if (!isInternalCall) {
    const session = await verifySession();
    if (!session) {
      return Errors.unauthorized();
    }
  }

  if (!managementKey) {
    logger.error("MANAGEMENT_API_KEY is not configured");
    return Errors.internal("Server configuration error");
  }

  const bust = request.nextUrl?.searchParams?.has("bust") ?? new URL(request.url).searchParams.has("bust");
  const CACHE_KEY = "quota:all";
  if (!bust) {
    const cached = quotaCache.get(CACHE_KEY);
    if (cached) {
      return NextResponse.json(cached);
    }
    if (!isInternalCall) {
      const previous = quotaCache.get("quota:previous");
      if (previous) {
        after(async () => { await refreshQuotaData(false); });
        return NextResponse.json(previous);
      }
    }
  }

  const result = await refreshQuotaData(bust);
  if (!result.ok) {
    return result.status === 502
      ? Errors.badGateway(result.error)
      : Errors.internal(result.error);
  }
  return NextResponse.json(result.data);
}
