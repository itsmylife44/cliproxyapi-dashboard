import { NextRequest } from "next/server";
import { timingSafeEqual } from "crypto";
import { verifySession } from "@/lib/auth/session";
import { validateOrigin } from "@/lib/auth/origin";
import { prisma } from "@/lib/db";
import { Errors } from "@/lib/errors";
import { runUsageCollection } from "@/lib/usage/collect";

export async function POST(request: NextRequest) {
  const managementKey = process.env.MANAGEMENT_API_KEY;
  const collectorKey = process.env.COLLECTOR_API_KEY;
  const authHeader = request.headers.get("authorization");
  const internalKeyHeader = request.headers.get("x-internal-key");
  const matchesSecret = (header: string | null, expected: string | undefined) => {
    if (!header || !expected || header.length !== expected.length) return false;
    try {
      return timingSafeEqual(Buffer.from(header), Buffer.from(expected));
    } catch {
      return false;
    }
  };
  const isCronAuth =
    matchesSecret(authHeader, collectorKey ? `Bearer ${collectorKey}` : undefined) ||
    matchesSecret(internalKeyHeader, managementKey);

  if (!isCronAuth) {
    const session = await verifySession();
    if (!session) {
      return Errors.unauthorized();
    }

    const user = await prisma.user.findUnique({
      where: { id: session.userId },
      select: { isAdmin: true },
    });

    if (!user?.isAdmin) {
      return Errors.forbidden();
    }

    const originError = validateOrigin(request);
    if (originError) return originError;
  }

  return runUsageCollection();
}
