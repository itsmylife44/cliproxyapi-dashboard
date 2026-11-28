import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { getManagementUrl, getProxyBaseUrl } from "@/lib/management-url";
import { normalizeFraction, type QuotaAccount } from "@/lib/model-first-monitoring";
import { resolveModelPrice } from "@/lib/model-pricing";
import { getLiveModelPricing } from "@/lib/model-pricing-catalog";
import { bustQuotaCaches, fetchAuthFilesMeta, loadAutoResetRules, recordQuotaResetEvent } from "@/lib/quota/auto-reset";
import { primeableWindows } from "@/lib/quota/auto-reset-rules";
import { snapshotKey, type PreviousSnapshots } from "@/lib/quota/quota-snapshots";

const FULL_EPSILON = 1e-9;

async function hasWindowToPrime(account: QuotaAccount, previous: PreviousSnapshots, nowMs: number): Promise<boolean> {
  const full = primeableWindows(account).filter((group) => {
    const remaining = normalizeFraction(group.remainingFraction);
    return remaining !== null && remaining >= 1 - FULL_EPSILON;
  });
  if (full.length === 0) return false;

  const authIndex = account.auth_index;
  const lastEvent = await prisma.quotaResetEvent.findFirst({
    where: { authIndex, kind: { in: ["prime", "reset"] } },
    orderBy: [{ at: "desc" }, { kind: "asc" }],
    select: { kind: true, at: true },
  });
  if (lastEvent && lastEvent.at.getTime() >= nowMs) return false;
  if (lastEvent?.kind === "reset") return true;
  const resetless = [];
  for (const group of full) {
    const modelId = group.models[0]?.id ?? "";
    const stored = previous.get(snapshotKey(authIndex, group.id, modelId));
    if (stored && (!lastEvent || stored.capturedAt > lastEvent.at) && stored.remaining < 1 - FULL_EPSILON) return true;
    const expiry = stored?.resetTime?.getTime();
    if (stored && expiry !== undefined && expiry <= nowMs && (!lastEvent || stored.capturedAt > lastEvent.at)) return true;
    if (!group.resetTime) resetless.push({ groupId: group.id, modelId });
  }
  if (resetless.length === 0) return false;
  if (!lastEvent) return true;

  // An unchanged full, resetless reading cannot distinguish idle from unobservable.
  // Rearm only after observing that this meter started since the last successful prime.
  return Boolean(await prisma.quotaSnapshot.findFirst({
    where: {
      authIndex,
      capturedAt: { gt: lastEvent.at },
      AND: [
        { OR: resetless },
        { OR: [{ remaining: { lt: 1 - FULL_EPSILON } }, { resetTime: { not: null } }] },
      ],
    },
    select: { id: true },
  }));
}

async function cheapestModel(authFileName: string): Promise<string | undefined> {
  const res = await fetch(`${getManagementUrl()}/auth-files/models?name=${encodeURIComponent(authFileName)}`, {
    headers: { Authorization: `Bearer ${process.env.MANAGEMENT_API_KEY}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) return undefined;
  const { models = [] } = (await res.json()) as { models?: Array<{ id: string }> };
  const livePricing = await getLiveModelPricing();
  let best: { id: string; cost: number } | undefined;
  for (const { id } of models) {
    const price = resolveModelPrice(id, undefined, livePricing);
    const cost = price ? price.inputPer1M + price.outputPer1M : Infinity;
    if (!best || cost < best.cost) best = { id, cost };
  }
  return best?.id;
}

/** Sends the smallest account-pinned request the proxy supports. */
async function primeAccount(authIndex: string, model: string | undefined): Promise<boolean> {
  const res = await fetch(`${getProxyBaseUrl()}/v8/management/credentials/verify`, {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.MANAGEMENT_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ auth_index: authIndex, ...(model ? { model } : {}) }),
    signal: AbortSignal.timeout(60_000),
  });
  if (res.ok) {
    await res.body?.cancel().catch(() => undefined);
    return true;
  }
  logger.warn({ authIndex, model, status: res.status, body: (await res.text()).slice(0, 300) }, "Quota window prime rejected by proxy");
  return false;
}

export async function primeIdleWindows(
  accounts: QuotaAccount[],
  previous: PreviousSnapshots,
  nowMs = Date.now()
): Promise<number> {
  const rules = await loadAutoResetRules();
  const optedIn = accounts.filter((account) => rules[account.auth_index]?.prime);
  if (optedIn.length === 0) return 0;

  let files: Map<string, { name?: string; disabled?: boolean }> | undefined;
  let primed = 0;
  for (const account of optedIn) {
    try {
      if (!(await hasWindowToPrime(account, previous, nowMs))) continue;
      files ??= new Map((await fetchAuthFilesMeta()).map((file) => [String(file.auth_index), file]));
      const file = files.get(account.auth_index);
      if (!file?.name || file.disabled) continue;
      if (!(await primeAccount(account.auth_index, await cheapestModel(file.name)))) continue;
      bustQuotaCaches(account.auth_index);
      await recordQuotaResetEvent(account.auth_index, "prime");
      primed++;
    } catch (error) {
      logger.warn({ error, authIndex: account.auth_index }, "Failed to prime quota windows");
    }
  }
  return primed;
}
