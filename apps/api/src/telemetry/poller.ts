// Provider polling scheduler: sleep-aware, jittered, rate-limited, and
// backoff-aware. Runs in the scheduler process; never ties ingestion to a
// browser session.

import { METRICS, metricInc, metricObserve, metricSet } from '../core/metrics';
import { prisma } from '../core/db';
import { getQueue } from '../core/queue';
import { getProvider } from '../providers/registry';
import { buildContext } from '../providers/registry';
import { seededRng, hashString } from '../providers/types';
import { planNextPoll, DEFAULT_TUNING } from './teslaPollPlanner';
import { duePollableNow } from './pollable';
import { TeslaApiError } from '../providers/tesla/classify';
import type { Prisma } from '@prisma/client';

const TICK_MS = 15_000;
const MAX_FETCHES_PER_ACCOUNT_PER_MINUTE = 8;

export class PollingScheduler {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private lastFetches = new Map<string, number[]>(); // accountId -> timestamps
  private failures = new Map<string, { count: number; until: number }>(); // accountId -> backoff
  private pendingCommands = new Map<string, number>(); // vehicleId -> command count

  start(): void {
    if (this.timer) return;
    this.running = true;
    const loop = async () => {
      if (!this.running) return;
      try {
        await this.tick();
      } catch (err) {
        console.error('polling tick failed:', (err as Error).message);
      }
      this.timer = setTimeout(loop, TICK_MS + jitterMs());
    };
    this.timer = setTimeout(loop, 3000);
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  isRunning(): boolean {
    return this.running;
  }

  async tick(): Promise<number> {
    // P-SLEEP / P-SCHED: DB-driven planning with a compare-and-set lease, so
    // two scheduler leaders can never double-plan a vehicle.
    const now = new Date();
    const due = await prisma.vehiclePollState.findMany({
      where: duePollableNow(now),
      select: {
        vehicleId: true,
        nextPollAt: true,
        connectivity: true,
        activity: true,
        lastVehicleDataAt: true,
        lastActivityAt: true,
        pendingCommandUntil: true,
        userActiveUntil: true,
        suspendedUntil: true,
        backoffUntil: true,
        vehicle: {
          select: { id: true, providerAccountId: true, providerVehicleId: true, demo: true },
        },
      },
      orderBy: { nextPollAt: 'asc' },
      take: 200,
    });
    let planned = 0;
    for (const row of due) {
      const accountId = row.vehicle.providerAccountId;
      const fail = this.failures.get(accountId);
      if (fail && Date.now() < fail.until) continue;
      const bucket = (this.lastFetches.get(accountId) ?? []).filter((t) => Date.now() - t < 60_000);
      if (bucket.length >= MAX_FETCHES_PER_ACCOUNT_PER_MINUTE) continue;
      const plan = planNextPoll(
        {
          connectivity: row.connectivity,
          activity: (row.activity ?? {}) as Record<string, unknown>,
          lastVehicleDataAt: row.lastVehicleDataAt?.getTime() ?? null,
          lastActivityAt: row.lastActivityAt?.getTime() ?? null,
          pendingCommandUntil: row.pendingCommandUntil?.getTime() ?? null,
          userActiveUntil: row.userActiveUntil?.getTime() ?? null,
          suspendedUntil: row.suspendedUntil?.getTime() ?? null,
          backoffUntil: row.backoffUntil?.getTime() ?? null,
          now: Date.now(),
        },
        DEFAULT_TUNING,
      );
      if (plan.action === 'none') continue;
      // Lease: only the scheduler that flips nextPollAt plans this vehicle.
      // P-SLEEP: the lease lands on the planned instant, not a fixed
      // 2-minute offset that ignores sleep state.
      const leased = await prisma.vehiclePollState.updateMany({
        where: { vehicleId: row.vehicleId, nextPollAt: row.nextPollAt },
        data: { nextPollAt: new Date(plan.nextAt) },
      });
      if (leased.count !== 1) continue;
      planned++;
      bucket.push(Date.now());
      await getQueue().enqueue(
        'telemetry',
        {
          accountId,
          vehicleId: row.vehicleId,
          providerVehicleId: row.vehicle.providerVehicleId,
          action: plan.action,
        },
        { dedupeKey: `poll:${row.vehicleId}:${Math.floor(Date.now() / 30_000)}` },
      );
      this.lastFetches.set(accountId, bucket);
    }
    return planned;
  }

  /** Sleep-aware polling decisions. */
  private needsPolling(): boolean {
    return true;
  }

  notePendingCommand(vehicleId: string): void {
    this.pendingCommands.set(vehicleId, Date.now());
  }

  async recordFailure(accountId: string, message: string): Promise<void> {
    metricInc(METRICS.providerFetchErrors);
    const f = this.failures.get(accountId) ?? { count: 0, until: 0 };
    f.count += 1;
    f.until = Date.now() + Math.min(2 ** f.count, 30) * 60_000;
    this.failures.set(accountId, f);
    await prisma.providerAccount
      .update({ where: { id: accountId }, data: { lastError: message.slice(0, 500) } })
      .catch(() => undefined);
  }

  async recordSuccess(accountId: string): Promise<void> {
    this.failures.delete(accountId);
    // N-TRIGGERS: provider_reconnected when a reauth_required account works
    // again.
    const account = await prisma.providerAccount.findUnique({
      where: { id: accountId },
      select: {
        status: true,
        organizationId: true,
        vehicles: { select: { id: true, addedById: true } },
      },
    });
    if (account?.status === 'reauth_required') {
      await prisma.providerAccount.update({
        where: { id: accountId },
        data: { status: 'connected', lastError: null },
      });
      const { dispatchTrigger } = await import('../automations/engine');
      for (const v of account.vehicles) {
        void dispatchTrigger({
          type: 'provider_reconnected',
          userId: v.addedById ?? '',
          vehicleId: v.id,
          data: { accountId },
        });
      }
    }
  }
}

export const poller = new PollingScheduler();

function jitterMs(): number {
  const rng = seededRng(hashString(String(Date.now())));
  return Math.floor(rng() * 10_000);
}

/** Process a queued telemetry job: fetch one vehicle's state and ingest. */
export async function processTelemetryJob(payload: {
  accountId: string;
  vehicleId: string;
  providerVehicleId: string;
  action?: 'state' | 'vehicle_data';
}): Promise<void> {
  const vehicle = await prisma.vehicle.findUnique({
    where: { id: payload.vehicleId },
    include: { providerAccount: true, snapshot: true },
  });
  if (!vehicle) return;
  const account = vehicle.providerAccount;
  if (account.status !== 'connected' && account.status !== 'reauth_required') return;
  // L1615: production-provider jobs never touch demo accounts or demo vehicles.
  if (account.demo || (vehicle.demo && account.provider !== 'demo')) return;

  const pollState = await prisma.vehiclePollState.findUnique({
    where: { vehicleId: vehicle.id },
  });
  const now = Date.now();
  const ctx = await buildContext(account);
  const provider = getProvider(account.provider);

  // The daily allowance is on BILLED device_data fetches, per Tesla developer
  // account, because that is how Tesla bills. Once it is spent the job drops
  // to the free probe: the owner keeps a working app, the bill stops growing.
  let action = payload.action ?? 'vehicle_data';
  let budgetExhausted = false;
  if (action === 'vehicle_data') {
    const cap = await deviceDataAllowancePerDay();
    if (cap !== null && (await deviceDataUsedToday(account.id)) >= cap) {
      action = 'state';
      budgetExhausted = true;
    }
  }

  // A free probe is only possible where the provider offers one. Tesla's is
  // GET /vehicles/{vin}: unbilled, and it does not wake the car.
  if (action === 'state' && provider.fetchConnectivity) {
    try {
      const probe = await provider.fetchConnectivity(ctx, payload.providerVehicleId);
      const plan = planNextPoll({
        connectivity: probe.connectivity,
        // A wake is decided by the planner (it owns isWake); this is how it
        // learns the car had been asleep or offline.
        previousConnectivity: pollState?.connectivity,
        // A free probe reads no telemetry, so it has no live activity to act
        // on. Passing the last snapshot here would let a stale "driving" keep
        // billing forever.
        activity: null,
        lastVehicleDataAt: pollState?.lastVehicleDataAt?.getTime() ?? null,
        lastActivityAt: pollState?.lastActivityAt?.getTime() ?? null,
        pendingCommandUntil: pollState?.pendingCommandUntil?.getTime() ?? null,
        userActiveUntil: pollState?.userActiveUntil?.getTime() ?? null,
        suspendedUntil: pollState?.suspendedUntil?.getTime() ?? null,
        backoffUntil: pollState?.backoffUntil?.getTime() ?? null,
        budgetExhausted,
        now,
      });
      await writePollState(vehicle.id, {
        connectivity: probe.connectivity,
        nextPollAt: new Date(plan.nextAt),
        nextAction: plan.action,
        mode: plan.mode,
        ...(plan.activityAt === undefined ? {} : { lastActivityAt: new Date(plan.activityAt) }),
        ...suspendField(plan.suspendUntil),
      });
      poller.recordSuccess(account.id);
      return;
    } catch (err) {
      console.warn(providerFailureLine('state probe', account.id, err));
      await poller.recordFailure(account.id, providerFailureMessage(err));
      return;
    }
  }

  // P-SLEEP: record the vehicle_data time BEFORE the call, so 408s count.
  if (action !== 'state') {
    await prisma.vehiclePollState.upsert({
      where: { vehicleId: vehicle.id },
      update: { lastVehicleDataAt: new Date() },
      create: { vehicleId: vehicle.id, lastVehicleDataAt: new Date() },
    });
  }
  try {
    const t0 = Date.now();
    const result = await provider.fetchState(ctx, payload.providerVehicleId);
    metricObserve(METRICS.providerFetchMs, Date.now() - t0);
    metricSet(METRICS.lastPollSuccessEpoch, Math.floor(Date.now() / 1000));
    const { ingestVehicleState } = await import('./ingest');
    await ingestVehicleState(
      vehicle,
      {
        ...(result.state as Record<string, unknown>),
        vehicleId: vehicle.id,
        provider: account.provider,
        providerVehicleId: payload.providerVehicleId,
        fetchedAt: new Date().toISOString(),
      } as never,
      { live: result.live },
    );
    poller.recordSuccess(account.id);
    await prisma.providerAccount.update({
      where: { id: account.id },
      data: { lastSyncAt: new Date(), lastError: null },
    });
    const st = (result.state as { status?: string }) ?? {};
    const connectivity =
      st.status === 'asleep'
        ? 'asleep'
        : st.status === 'offline'
          ? 'offline'
          : st.status === 'unknown' || !st.status
            ? 'unknown'
            : 'online';
    // `lastActivityAt` means "the car was doing something worth polling for" —
    // NOT "we polled it". Advancing it on every fetch is what previously made
    // the sleep window unreachable.
    const activity = st as Record<string, unknown>;
    const busy = isBusy(activity);
    // The first successful read also starts the quiet clock, so a car that was
    // already parked when it was added does not sit in first_fetch forever.
    const lastActivityAtMs =
      busy || pollState?.lastActivityAt == null ? now : pollState.lastActivityAt.getTime();
    const plan = planNextPoll(
      {
        connectivity,
        activity,
        lastVehicleDataAt: Date.now(),
        lastActivityAt: lastActivityAtMs,
        pendingCommandUntil: pollState?.pendingCommandUntil?.getTime() ?? null,
        userActiveUntil: pollState?.userActiveUntil?.getTime() ?? null,
        suspendedUntil: pollState?.suspendedUntil?.getTime() ?? null,
        backoffUntil: pollState?.backoffUntil?.getTime() ?? null,
        budgetExhausted,
        now,
      },
      DEFAULT_TUNING,
    );
    await writePollState(vehicle.id, {
      connectivity,
      activity: activity as Prisma.InputJsonValue,
      nextPollAt: new Date(plan.nextAt),
      nextAction: plan.action,
      mode: plan.mode,
      lastActivityAt: new Date(lastActivityAtMs),
      ...suspendField(plan.suspendUntil),
    });
  } catch (err) {
    const msg = (err as Error).message;
    if (msg === 'vehicle_asleep') {
      // Mark last-known without an error.
      const snap = vehicle.snapshot?.state as { freshness?: string } | null;
      if (snap) {
        await prisma.vehicleSnapshot.update({
          where: { vehicleId: vehicle.id },
          data: { freshness: 'stale', state: { ...snap, freshness: 'stale', status: 'asleep' } },
        });
      }
      // The car said no: schedule the next free probe. Without this the row
      // stayed due and every scheduler tick re-enqueued the same vehicle.
      const plan = planNextPoll(
        {
          connectivity: 'asleep',
          activity: null,
          lastVehicleDataAt: pollState?.lastVehicleDataAt?.getTime() ?? null,
          lastActivityAt: pollState?.lastActivityAt?.getTime() ?? null,
          pendingCommandUntil: null,
          userActiveUntil: null,
          suspendedUntil: null,
          backoffUntil: null,
          budgetExhausted,
          now,
        },
        DEFAULT_TUNING,
      );
      await writePollState(vehicle.id, {
        connectivity: 'asleep',
        nextPollAt: new Date(plan.nextAt),
        nextAction: plan.action,
        mode: plan.mode,
      });
      return;
    }
    console.warn(providerFailureLine('vehicle_data', account.id, err));
    await poller.recordFailure(account.id, providerFailureMessage(err));
  }
}

/**
 * What to put in `providerAccount.lastError` when a fetch fails.
 *
 * Review B8: this used to be `err.message`, which for a Tesla error is
 * "Tesla 412 partner_not_registered" — accurate, unexplained, and no help at
 * all to the person reading the Providers page. A 412 has exactly one cause on
 * a self-hosted install and exactly one fix, so the message says both, and
 * keeps Tesla's own text after it.
 */
/**
 * One line per failed provider call (review B9).
 *
 * The roles wrote five or six lines in twelve hours on the live install, so a
 * failed poll left no trace at all. A line carries what can be acted on — the
 * status, Tesla's category, the account — and never a token or a header.
 */
export function providerFailureLine(what: string, accountId: string, err: unknown): string {
  const detail =
    err instanceof TeslaApiError
      ? `status=${err.status} category=${err.category}`
      : err instanceof Error
        ? err.message
        : String(err);
  return `[voltlink] provider ${what} failed for account ${accountId}: ${detail}`;
}

export function providerFailureMessage(err: unknown): string {
  if (err instanceof TeslaApiError) {
    if (err.status === 412 || err.category === 'partner_not_registered') {
      return (
        'this install is not registered with Tesla in this region — Providers → Register with Tesla' +
        (err.detail ? ` (Tesla: ${err.detail})` : '')
      ).slice(0, 500);
    }
    return `${err.message}${err.detail ? `: ${err.detail}` : ''}`.slice(0, 500);
  }
  return (err instanceof Error ? err.message : String(err)).slice(0, 500);
}

/**
 * Did this snapshot show the car actually doing something? Driving, charging
 * and sentry are the three states where live data is worth paying for (sentry
 * because the car is awake anyway).
 */
function isBusy(activity: Record<string, unknown>): boolean {
  const charging = String(activity.chargingState ?? '').toLowerCase();
  return (
    activity.status === 'driving' ||
    activity.shift_state === 'D' ||
    activity.shift_state === 'R' ||
    activity.shift_state === 'N' ||
    Number(activity.speedKmh ?? 0) > 0 ||
    charging === 'charging' ||
    charging === 'starting' ||
    activity.sentryMode === true
  );
}

function suspendField(suspendUntil: number | null | undefined): {
  suspendedUntil?: Date | null;
} {
  if (suspendUntil === undefined) return {};
  if (suspendUntil === null) return { suspendedUntil: null };
  return { suspendedUntil: new Date(suspendUntil) };
}

async function writePollState(
  vehicleId: string,
  data: {
    connectivity?: string;
    activity?: Prisma.InputJsonValue;
    nextPollAt?: Date;
    nextAction?: string;
    mode?: string;
    lastActivityAt?: Date;
    suspendedUntil?: Date | null;
  },
): Promise<void> {
  await prisma.vehiclePollState.upsert({
    where: { vehicleId },
    update: data,
    create: { vehicleId, ...data },
  });
}

/** $0.002 is Tesla's list price for one device_data request. */
const USD_PER_DEVICE_DATA = 0.002;
/** ~$9.30 a month, so one car stays inside Tesla's $10 monthly discount. */
const DEFAULT_DAILY_BUDGET_USD = 0.3;

/**
 * Billed device_data requests allowed per account per day, from
 * TESLA_DAILY_BUDGET_USD. Empty ⇒ the safe default; 0 ⇒ unlimited.
 */
async function deviceDataAllowancePerDay(): Promise<number | null> {
  const { teslaConfig } = await import('../providers/tesla/config');
  const configured = teslaConfig().dailyBudgetUsd;
  const usd = configured === undefined ? DEFAULT_DAILY_BUDGET_USD : configured;
  if (!Number.isFinite(usd) || usd <= 0) return null;
  return Math.max(1, Math.floor(usd / USD_PER_DEVICE_DATA));
}

async function deviceDataUsedToday(accountId: string): Promise<number> {
  const day = new Date();
  day.setUTCHours(0, 0, 0, 0);
  const row = await prisma.providerUsageDaily.findUnique({
    where: { accountId_day_category: { accountId, day, category: 'device_data' } },
    select: { count: true },
  });
  return row?.count ?? 0;
}
