/**
 * Node.js-only instrumentation — imported conditionally from instrumentation.ts.
 * Runs a single 1-minute central scheduler that dispatches registered periodic tasks in-process.
 */

import { runAlertCheck, getCheckIntervalMs } from "@/lib/quota-alerts";
import { getQuotaData } from "@/lib/quota/quota-loader";
import { recordQuotaSnapshots, pruneQuotaSnapshotsIfDue, type PreviousSnapshots } from "@/lib/quota/quota-snapshots";
import { evaluateAutoResetsForAccounts } from "@/lib/quota/auto-reset";
import { primeIdleWindows } from "@/lib/quota/auto-prime";
import { runUsageCollection } from "@/lib/usage/collect";
import { resyncCustomProviders } from "@/lib/providers/resync";
import { MODEL_AUTO_DISCOVERY_INTERVAL_MS, runModelAutoDiscovery } from "@/lib/providers/model-auto-discovery";
import { logger } from "@/lib/logger";

const TICK_MS = 60_000;
const FALLBACK_QUOTA_INTERVAL_MS = 5 * 60_000;

interface ScheduledTask {
  name: string;
  getIntervalMs: () => number | Promise<number>;
  run: () => Promise<void>;
  lastRunAt: number;
  running: boolean;
}

// Idempotency guard for HMR in dev — prevents duplicate schedulers
const globalForScheduler = globalThis as typeof globalThis & {
  __quotaSchedulerRegistered?: boolean;
};

const scheduledTasks: ScheduledTask[] = [];

function scheduleTimeout(callback: () => void | Promise<void>, delayMs: number) {
  const timer = setTimeout(callback, delayMs);
  timer.unref?.();
  return timer;
}

/** Registers a periodic task with the central 1-minute scheduler. */
export function scheduleTask(
  name: string,
  intervalMs: number | (() => number | Promise<number>),
  run: () => Promise<void>
): void {
  scheduledTasks.push({
    name,
    getIntervalMs: typeof intervalMs === "function" ? intervalMs : () => intervalMs,
    run,
    lastRunAt: 0,
    running: false,
  });
}

async function runUsageCollector(): Promise<void> {
  if (!process.env.MANAGEMENT_API_KEY && !process.env.COLLECTOR_API_KEY) return;
  const res = await runUsageCollection();
  if (!res.ok) {
    logger.warn({ status: res.status }, "Usage collector returned non-OK");
  }
}

async function runQuotaCycle(): Promise<void> {
  if (!process.env.MANAGEMENT_API_KEY) {
    logger.warn("Quota scheduler: MANAGEMENT_API_KEY not set, skipping");
    return;
  }

  const publicDashboardUrl =
    process.env.NEXTAUTH_URL ?? process.env.DASHBOARD_URL ?? `http://127.0.0.1:${process.env.PORT ?? "3000"}`;

  const quotaObservedAfter = Date.now();
  const quotaData = await getQuotaData(false);

  if (quotaData?.accounts?.length) {
    let previous: PreviousSnapshots = new Map();
    try {
      previous = await recordQuotaSnapshots(quotaData.accounts);
    } catch (err) {
      logger.error({ err }, "Quota scheduler: failed to record quota snapshots");
    }
    try {
      await evaluateAutoResetsForAccounts(quotaData.accounts, publicDashboardUrl);
    } catch (err) {
      logger.error({ err }, "Quota scheduler: failed to evaluate auto-resets");
    }
    try {
      await primeIdleWindows(quotaData.accounts, previous, quotaObservedAfter);
    } catch (err) {
      logger.error({ err }, "Quota scheduler: failed to prime idle windows");
    }
    await pruneQuotaSnapshotsIfDue();
  }

  const result = await runAlertCheck(async () => quotaData, publicDashboardUrl);
  if (result.alertsSent && result.alertsSent > 0) {
    logger.info({ alertsSent: result.alertsSent }, "Scheduled quota alert check: alerts sent");
  }
}

async function dispatch(task: ScheduledTask): Promise<void> {
  let intervalMs = TICK_MS;
  try {
    intervalMs = await task.getIntervalMs();
  } catch {
    intervalMs = FALLBACK_QUOTA_INTERVAL_MS;
  }
  if (task.lastRunAt > 0 && Date.now() - task.lastRunAt < intervalMs) return;

  task.lastRunAt = Date.now();
  try {
    await task.run();
  } catch (err) {
    logger.error({ err, task: task.name }, "Scheduled task failed");
  }
}

/**
 * Every minute, starts each due task that is not already running. Tasks run detached from the
 * tick, so a slow or hung task delays only its own next run, never the other tasks.
 */
function startCentralScheduler(): void {
  const tick = () => {
    for (const task of scheduledTasks) {
      if (task.running) continue;
      task.running = true;
      void dispatch(task).finally(() => {
        task.running = false;
      });
    }
    scheduleTimeout(tick, TICK_MS);
  };

  scheduleTimeout(tick, 10_000);
}

export function registerNodeInstrumentation() {
  if (globalForScheduler.__quotaSchedulerRegistered) return;
  globalForScheduler.__quotaSchedulerRegistered = true;

  scheduleTask("usage-collector", TICK_MS, runUsageCollector);
  scheduleTask(
    "quota-cycle",
    () => getCheckIntervalMs().catch(() => FALLBACK_QUOTA_INTERVAL_MS),
    runQuotaCycle
  );
  scheduleTask("model-auto-discovery", MODEL_AUTO_DISCOVERY_INTERVAL_MS, runModelAutoDiscovery);
  startCentralScheduler();

  scheduleTimeout(() => {
    resyncCustomProviders().catch((err) => {
      logger.error({ err }, "Startup custom provider resync failed");
    });
  }, 15_000);
}
