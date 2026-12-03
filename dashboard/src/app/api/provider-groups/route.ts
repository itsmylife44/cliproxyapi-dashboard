import { NextRequest, NextResponse } from "next/server";
import { verifySession } from "@/lib/auth/session";
import { validateOrigin } from "@/lib/auth/origin";
import { checkRateLimitWithPreset } from "@/lib/auth/rate-limit";
import { prisma } from "@/lib/db";
import { Errors } from "@/lib/errors";
import { AUDIT_ACTION, extractIpAddress, logAuditAsync } from "@/lib/audit";
import { CreateProviderGroupSchema } from "@/lib/validation/schemas";
import { isUserAdmin } from "@/lib/auth/admin";
import { z } from "zod";
import { CUSTOM_PROVIDER_VIEW_INCLUDE, toCustomProviderView } from "@/lib/providers/custom-provider-view";

export async function GET() {
  const session = await verifySession();
  if (!session) {
    return Errors.unauthorized();
  }

  try {
    const isAdmin = await isUserAdmin(session.userId);
    const [groups, sharedInOtherUsersGroups, ungrouped] = await Promise.all([
      prisma.providerGroup.findMany({
        where: { userId: session.userId },
        include: {
          providers: { include: CUSTOM_PROVIDER_VIEW_INCLUDE, orderBy: { sortOrder: "asc" } },
        },
        orderBy: { sortOrder: "asc" },
      }),
      // Shared providers that the owner placed in their own group should still
      // appear for non-owners (treated as ungrouped via toCustomProviderView).
      prisma.customProvider.findMany({
        where: {
          isShared: true,
          groupId: { not: null },
          userId: { not: session.userId },
        },
        include: CUSTOM_PROVIDER_VIEW_INCLUDE,
        orderBy: { sortOrder: "asc" },
      }),
      prisma.customProvider.findMany({
        where: {
          OR: [
            { userId: session.userId, groupId: null },
            { isShared: true, groupId: null, userId: { not: session.userId } },
          ],
        },
        include: CUSTOM_PROVIDER_VIEW_INCLUDE,
        orderBy: { sortOrder: "asc" },
      }),
    ]);

    const safeGroups = groups.map(group => ({
      ...group,
      providers: group.providers.map(p => toCustomProviderView(p, session.userId, isAdmin)),
    }));
    // Merge own ungrouped + shared-in-others' groups and re-sort by sortOrder
    // so the UI sees a single deterministic order.
    const safeUngrouped = [
      ...ungrouped.map(p => toCustomProviderView(p, session.userId, isAdmin)),
      ...sharedInOtherUsersGroups.map(p => toCustomProviderView(p, session.userId, isAdmin)),
    ].sort((a, b) => a.sortOrder - b.sortOrder);

    return NextResponse.json({ groups: safeGroups, ungrouped: safeUngrouped });
  } catch (error) {
    return Errors.internal("GET /api/provider-groups", error);
  }
}

export async function POST(request: NextRequest) {
  const rateLimit = checkRateLimitWithPreset(request, "provider-groups", "CUSTOM_PROVIDERS");
  if (!rateLimit.allowed) {
    return Errors.rateLimited(rateLimit.retryAfterSeconds ?? 60);
  }

  const session = await verifySession();
  if (!session) {
    return Errors.unauthorized();
  }

  const originError = validateOrigin(request);
  if (originError) {
    return originError;
  }

  try {
    const body = await request.json();
    const validated = CreateProviderGroupSchema.parse(body);

    const existing = await prisma.providerGroup.findFirst({
      where: {
        userId: session.userId,
        name: validated.name,
      },
      select: { id: true },
    });

    if (existing) {
      return Errors.conflict("Provider group name already exists");
    }

    const aggregate = await prisma.providerGroup.aggregate({
      where: { userId: session.userId },
      _max: { sortOrder: true },
    });

    const group = await prisma.providerGroup.create({
      data: {
        userId: session.userId,
        name: validated.name,
        color: validated.color,
        sortOrder: (aggregate._max.sortOrder ?? -1) + 1,
      },
    });

    logAuditAsync({
      userId: session.userId,
      action: AUDIT_ACTION.PROVIDER_GROUP_CREATED,
      target: group.id,
      metadata: {
        name: group.name,
        color: group.color,
      },
      ipAddress: extractIpAddress(request),
    });

    return NextResponse.json({ group }, { status: 201 });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return Errors.zodValidation(error.issues);
    }
    return Errors.internal("POST /api/provider-groups", error);
  }
}
