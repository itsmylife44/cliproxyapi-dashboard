import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QuotaAccount } from "@/lib/model-first-monitoring";
import { primeIdleWindows } from "../auto-prime";
import type { PreviousSnapshots } from "../quota-snapshots";

const db = vi.hoisted(() => ({ lastEvent: vi.fn(), started: vi.fn(), record: vi.fn() }));
vi.mock("@/lib/db", () => ({
  prisma: { quotaResetEvent: { findFirst: db.lastEvent }, quotaSnapshot: { findFirst: db.started } },
}));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn() } }));
vi.mock("@/lib/model-pricing-catalog", () => ({ getLiveModelPricing: async () => ({}) }));
vi.mock("../quota-snapshots", () => ({
  snapshotKey: (account: string, group: string, model: string) => `${account}|${group}|${model}`,
}));
vi.mock("../auto-reset", () => ({
  loadAutoResetRules: async () => ({ account: { prime: true } }),
  fetchAuthFilesMeta: async () => [{ auth_index: "account", name: "account.json" }],
  bustQuotaCaches: vi.fn(),
  recordQuotaResetEvent: db.record,
}));

const start = Date.parse("2026-11-28T10:00:00Z");
const hours = (count: number) => count * 3_600_000;
const fetchRequest = vi.fn<typeof fetch>();

function account(resetTime: number | null, windowSeconds?: number): QuotaAccount {
  return {
    auth_index: "account", provider: "codex", supported: true,
    groups: [{ id: "main", label: "Main", resetTime: resetTime === null ? null : new Date(resetTime).toISOString(),
      windowSeconds, remainingFraction: 1, models: [] }],
  };
}

function previous(remaining: number, capturedAt: number, resetTime: number): PreviousSnapshots {
  return new Map([["account|main|", { remaining, capturedAt: new Date(capturedAt), resetTime: new Date(resetTime) }]]);
}

function requestsSent() {
  return fetchRequest.mock.calls.filter(([, init]) => init?.method === "POST").length;
}

describe("Auto-prime", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    db.lastEvent.mockResolvedValue(null);
    db.started.mockResolvedValue(null);
    fetchRequest.mockImplementation(async (_, init) => init?.method === "POST"
      ? new Response(null, { status: 204 })
      : Response.json({ models: [] }));
    vi.stubGlobal("fetch", fetchRequest);
  });

  afterEach(() => vi.unstubAllGlobals());

  it("primes a resetless window once, then waits for evidence from a later pass", async () => {
    const accounts = [account(null, 18_000)];
    await primeIdleWindows(accounts, new Map(), start);
    db.lastEvent.mockResolvedValue({ kind: "prime", at: new Date(start + 1) });
    await primeIdleWindows(accounts, new Map(), start + hours(1));
    await primeIdleWindows(accounts, new Map(), start + hours(6));
    expect(requestsSent()).toBe(1);

    db.started.mockResolvedValue({ id: "observed-window" });
    await primeIdleWindows(accounts, new Map(), start + hours(7));
    expect(requestsSent()).toBe(2);
  });

  it("leaves an unused rolling timer alone and primes after an observed expiry", async () => {
    const accounts = [account(start + hours(5), 18_000)];
    await primeIdleWindows(accounts, previous(1, start - hours(1), start + hours(4)), start);
    expect(requestsSent()).toBe(0);
    await primeIdleWindows(accounts, previous(0.5, start - hours(1), start - 1), start);
    expect(requestsSent()).toBe(1);
  });

  it("can re-prime after a refill before the prior window would expire", async () => {
    db.lastEvent.mockResolvedValue({ kind: "prime", at: new Date(start) });
    await primeIdleWindows([account(start + hours(7), 18_000)], previous(0.5, start + hours(1), start + hours(5)), start + hours(2));
    expect(requestsSent()).toBe(1);
  });

  it("waits for the first poll after a dashboard reset, even with no observed depletion", async () => {
    const resetAt = start + hours(2);
    db.lastEvent.mockResolvedValue({ kind: "reset", at: new Date(resetAt) });
    const accounts = [account(start + hours(7), 18_000)];
    await primeIdleWindows(accounts, new Map(), resetAt - 1);
    expect(requestsSent()).toBe(0);
    await primeIdleWindows(accounts, new Map(), resetAt + 1);
    expect(requestsSent()).toBe(1);
  });

  it("does not prime a limit with no known duration", async () => {
    await primeIdleWindows([account(null)], new Map(), start);
    expect(requestsSent()).toBe(0);
  });
});
