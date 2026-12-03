import { NextRequest, NextResponse } from "next/server";
import { verifySession } from "@/lib/auth/session";
import { validateOrigin } from "@/lib/auth/origin";
import { prisma } from "@/lib/db";
import { Errors } from "@/lib/errors";
import { ReorderCustomProvidersSchema } from "@/lib/validation/schemas";
import { AUDIT_ACTION, extractIpAddress, logAuditAsync } from "@/lib/audit";
import { isUserAdmin } from "@/lib/auth/admin";
import { reorderProviderEntries } from "@/lib/providers/custom-provider-sync";
import { z } from "zod";

export async function PUT(request: NextRequest) {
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
    const validated = ReorderCustomProvidersSchema.parse(body);
    const uniqueProviderIds = new Set(validated.providerIds);

    if (uniqueProviderIds.size !== validated.providerIds.length) {
      return Errors.validation("providerIds must not contain duplicates");
    }

    const isAdmin = await isUserAdmin(session.userId);
    // Reorder is intentionally scoped to the viewer's own providers plus
    // shared providers, even for admins. Admins can edit/delete any custom
    // provider for cleanup purposes (matching the existing OAuth admin
    // convention), but rearranging private providers a user cannot see has
    // no UI surface and would be a surprising side effect.
    const providers = await prisma.customProvider.findMany({
      where: {
        id: { in: validated.providerIds },
        OR: [
          { userId: session.userId },
          { isShared: true },
        ],
      },
      select: {
        id: true,
        providerId: true,
        userId: true,
        isShared: true,
      },
    });

    if (providers.length !== validated.providerIds.length) {
      return Errors.validation("One or more providers were not found");
    }

    if (!isAdmin) {
      const writable = providers.every(p => p.userId === session.userId);
      if (!writable) {
        return Errors.forbidden();
      }
    }

    await prisma.$transaction(
      validated.providerIds.map((providerId, index) =>
        prisma.customProvider.update({
          where: { id: providerId },
          data: { sortOrder: index },
        })
      )
    );

    const providerIdById = new Map(providers.map((provider) => [provider.id, provider.providerId]));
    const { syncStatus, syncMessage } = await reorderProviderEntries(
      validated.providerIds.flatMap((id) => providerIdById.get(id) ?? [])
    );

    logAuditAsync({
      userId: session.userId,
      action: AUDIT_ACTION.CUSTOM_PROVIDER_REORDERED,
      target: session.userId,
      metadata: {
        providerIds: validated.providerIds,
      },
      ipAddress: extractIpAddress(request),
    });

    return NextResponse.json({ success: true, syncStatus, syncMessage });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return Errors.zodValidation(error.issues);
    }
    return Errors.internal("PUT /api/custom-providers/reorder", error);
  }
}
