// POLL-01 / POLL-02: the poller across many steps, not one decision.
//
// The single-step planner tests could not see either defect: a suspension that
// never ends looks identical to a suspension in its first plan, and a wake is
// only distinguishable from the step before it. This file replays days through
// the real planner while mirroring what apps/api/src/telemetry/poller.ts writes
// back (suspendField's "undefined leaves the column alone, null clears it", the
// lastActivityAt rule, and the daily allowance downgrade).
//
// Car model, deliberately simple: the car is online while driving and while
// the phone key has woken it, and it falls asleep 15 minutes after its last
// drive or last BILLED read. A billed read keeps a car awake; a free probe does
// not. It wakes to drive (and, in the phone-key variant, `wakeLeadMin` earlier).
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { planNextPoll, DEFAULT_TUNING } from '../../src/telemetry/teslaPollPlanner';
import type { PlannerInput, PlannerOutput } from '../../src/telemetry/teslaPollPlanner';

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 4);
const ALLOWANCE = Math.floor(0.3 / 0.002); // TESLA_DAILY_BUDGET_USD default / $0.002

// The planner jitters ±10 %. Pin Math.random so a minute boundary cannot decide
// whether a drive is covered — otherwise this test is a coin flip.
beforeAll(() => {
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
});
afterAll(() => {
  vi.restoreAllMocks();
});

interface Row {
  connectivity: string;
  activity: Record<string, unknown> | null;
  lastVehicleDataAt: number | null;
  lastActivityAt: number | null;
  suspendedUntil: number | null;
  nextPollAt: number;
}

interface Step {
  t: number;
  action: PlannerOutput['action'];
  mode: string;
  quietForMin: number;
}

interface Day {
  billedAt: number[];
  steps: Step[];
}

const PARKED = { status: 'parked', chargingState: 'disconnected', sentryMode: false };

// poller.ts suspendField: only a plan that CARRIES suspendUntil writes it, and
// an explicit null clears the stored value.
function writeSuspension(row: Row, plan: PlannerOutput): void {
  if (plan.suspendUntil !== undefined) row.suspendedUntil = plan.suspendUntil;
}

// poller.ts isBusy()
function busy(activity: Record<string, unknown>): boolean {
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

function simulate(
  drives: [number, number][],
  wakeLeadMin = 0,
  opts: { alwaysOnline?: boolean; sentry?: boolean } = {},
): Day {
  const parkedActivity = opts.sentry === true ? { ...PARKED, sentryMode: true } : PARKED;
  const driving = (t: number) => drives.some(([s, e]) => t >= s * MIN && t < e * MIN);
  const waking = (t: number) => drives.some(([s]) => t >= (s - wakeLeadMin) * MIN && t < s * MIN);
  const base = { pendingCommandUntil: null, userActiveUntil: null, backoffUntil: null };
  const row: Row = {
    connectivity: 'online',
    activity: parkedActivity,
    lastVehicleDataAt: null,
    lastActivityAt: null,
    suspendedUntil: null,
    nextPollAt: T0,
  };
  const billedAt: number[] = [];
  const steps: Step[] = [];
  let asleep = false;
  let lastKeepAwake = 0;

  for (let t = 0; t < 24 * 60 * MIN; t += 15_000) {
    const now = T0 + t;
    if (driving(t) || waking(t)) {
      asleep = false;
      lastKeepAwake = t;
    } else if (!opts.alwaysOnline && !asleep && t - lastKeepAwake >= 15 * MIN) {
      asleep = true;
    }
    if (now < row.nextPollAt) continue;

    const quietForMin = row.lastActivityAt === null ? Infinity : (now - row.lastActivityAt) / MIN;
    // Scheduler tick: plans from the stored row, so previous == stored.
    const tick = planNextPoll(
      {
        ...base,
        connectivity: row.connectivity,
        previousConnectivity: row.connectivity,
        activity: row.activity,
        lastVehicleDataAt: row.lastVehicleDataAt,
        lastActivityAt: row.lastActivityAt,
        suspendedUntil: row.suspendedUntil,
        now,
      } as PlannerInput,
      DEFAULT_TUNING,
    );
    if (tick.action === 'none') continue;
    row.nextPollAt = tick.nextAt;
    steps.push({ t, action: tick.action, mode: tick.mode, quietForMin });

    // processTelemetryJob: an over-budget billed job becomes a free probe.
    let action = tick.action;
    let budgetExhausted = false;
    if (action === 'vehicle_data' && billedAt.length >= ALLOWANCE) {
      action = 'state';
      budgetExhausted = true;
    }

    if (action === 'state') {
      const conn = asleep ? 'asleep' : 'online';
      const plan = planNextPoll(
        {
          ...base,
          connectivity: conn,
          previousConnectivity: row.connectivity,
          activity: null,
          lastVehicleDataAt: row.lastVehicleDataAt,
          lastActivityAt: row.lastActivityAt,
          suspendedUntil: row.suspendedUntil,
          budgetExhausted,
          now,
        } as PlannerInput,
        DEFAULT_TUNING,
      );
      row.connectivity = conn;
      // poller.ts writes the activity clock only when the plan carries one.
      if (plan.activityAt !== undefined) row.lastActivityAt = plan.activityAt;
      row.nextPollAt = plan.nextAt;
      writeSuspension(row, plan);
      continue;
    }

    billedAt.push(t);
    row.lastVehicleDataAt = now;
    const conn = asleep ? 'asleep' : 'online';
    const activity: Record<string, unknown> = asleep
      ? (row.activity ?? PARKED)
      : driving(t)
        ? { status: 'driving', shift_state: 'D', speedKmh: 50 }
        : parkedActivity;
    if (!asleep) lastKeepAwake = t;
    if (busy(activity) || row.lastActivityAt === null) row.lastActivityAt = now;
    // The job re-plans after the fetch and writes the row.
    const plan = planNextPoll(
      {
        ...base,
        connectivity: conn,
        previousConnectivity: conn,
        activity,
        lastVehicleDataAt: now,
        lastActivityAt: row.lastActivityAt,
        suspendedUntil: asleep ? null : row.suspendedUntil,
        budgetExhausted,
        now,
      } as PlannerInput,
      DEFAULT_TUNING,
    );
    row.connectivity = conn;
    row.activity = activity;
    row.nextPollAt = plan.nextAt;
    if (!asleep) writeSuspension(row, plan);
  }

  return { billedAt, steps };
}

const DRIVES: [number, number][] = [
  [180, 200], // 03:00-03:20
  [840, 865], // 14:00-14:25
];

function firstBilledReadMinAfterDrive(day: Day, drive: [number, number]): number | null {
  const hit = day.billedAt.find((t) => t >= drive[0] * MIN && t < drive[1] * MIN);
  return hit === undefined ? null : (hit - drive[0] * MIN) / MIN;
}

describe('POLL-01/POLL-02: a day of polling', () => {
  it('POLL-02: every drive is read within 10 minutes of its start', () => {
    for (const lead of [0, 2]) {
      const day = simulate(DRIVES, lead);
      for (const drive of DRIVES) {
        const first = firstBilledReadMinAfterDrive(day, drive);
        expect(
          first,
          `wake lead ${lead}: drive at ${drive[0] / 60}h first billed read after ${first} min`,
        ).not.toBeNull();
        expect(first).toBeLessThanOrEqual(10);
      }
    }
  });

  it('POLL-01: no two consecutive plans are a suspension re-check', () => {
    const day = simulate(DRIVES);
    for (let i = 1; i < day.steps.length; i++) {
      const prev = day.steps[i - 1]!;
      const cur = day.steps[i]!;
      expect(
        prev.mode === 'suspend_recheck' && cur.mode === 'suspend_recheck',
        `consecutive re-checks at ${Math.round((cur.t - T0) / MIN)} min`,
      ).toBe(false);
    }
  });

  it('POLL-01: once quiet for 15 minutes, only a re-check may be billed', () => {
    const day = simulate(DRIVES);
    const quietBilled = day.steps.filter(
      // The very first read has no activity clock yet (first_fetch), so it is
      // not "quiet" — it is the read that starts the day.
      (s) => s.action === 'vehicle_data' && Number.isFinite(s.quietForMin) && s.quietForMin >= 15,
    );
    expect(quietBilled.map((step) => step.mode)).toEqual(quietBilled.map(() => 'suspend_recheck'));
  });

  it('POLL-01: at most one re-check per suspension', () => {
    const day = simulate(DRIVES);
    let sinceSuspended = -1;
    for (const s of day.steps) {
      if (s.mode === 'suspended') sinceSuspended = 0;
      if (s.mode === 'suspend_recheck') {
        sinceSuspended += 1;
        expect(sinceSuspended, `re-check ${sinceSuspended} in one suspension`).toBeLessThanOrEqual(
          1,
        );
      }
    }
  });

  // The day above ends with the car asleep, and a sleeping car never reaches the
  // suspension's expiry: the asleep plan wins first. That made the re-check
  // assertions vacuous until this scenario existed — a car that stays online
  // (plugged in, weak sleep policy) is the case that actually loops.
  it('POLL-01: a car that never sleeps is re-checked once per suspension, then re-suspended', () => {
    const day = simulate([], 0, { alwaysOnline: true });
    const modes = day.steps.map((s) => s.mode);
    expect(modes.filter((m) => m === 'suspended').length).toBeGreaterThanOrEqual(2);
    expect(modes.filter((m) => m === 'suspend_recheck').length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < modes.length; i++) {
      expect(
        modes[i - 1] === 'suspend_recheck' && modes[i] === 'suspend_recheck',
        `consecutive re-checks at index ${i}`,
      ).toBe(false);
    }
    // One billed read per 30-minute suspension is 48 in a day, plus the first
    // read and the couple of wake-window reads at the start. The point is that
    // it is bounded and linear, not a 60-second loop.
    expect(day.billedAt.length).toBeLessThanOrEqual(52);
  });

  // Review 2.7(b): the free probe cannot see a drive, so a car that stays
  // awake while parked is only read at the 30-minute re-check. That is a
  // behaviour change from v1.2.0, which read an awake car every 5 minutes, so
  // it is pinned here: the bound cannot silently get worse.
  // The cadences TESLA_SETUP §7 and the CHANGELOG's "Changed" line describe,
  // as LITERALS. The bound below is computed from these, not from
  // DEFAULT_TUNING: a bound written in the constant it is meant to pin moves
  // with the constant and proves nothing — widening suspendSec to 45 minutes
  // left the earlier version of this test green.
  //
  // If one of these has to change, it is an owner decision (review 5.1): the
  // cost table in review 2.7 is the argument for 30 minutes.
  const SUSPEND_SEC = 30 * 60;
  const ASLEEP_SEC = 2 * 60;
  const SENTRY_SEC = 30 * 60;

  it('POLL-01: the awake-car cadence is the documented one', () => {
    expect(DEFAULT_TUNING.suspendSec).toBe(SUSPEND_SEC);
    expect(DEFAULT_TUNING.sentrySec).toBe(SENTRY_SEC);
    expect(DEFAULT_TUNING.asleepSec).toBe(ASLEEP_SEC);
    // The free probe is free in both senses: it neither bills nor keeps the
    // car awake, so it must stay faster than the billed re-check.
    expect(DEFAULT_TUNING.asleepSec).toBeLessThan(DEFAULT_TUNING.suspendSec);
  });

  it('POLL-01: an always-online car is read at most once per suspension plus one probe', () => {
    const day = simulate([], 0, { alwaysOnline: true });
    // The invariant, and the reason the earlier version of this test was
    // vacuous: a drive start is not an event the planner can see. An
    // always-online car is never "woken", so nothing happens at the drive's
    // first tick — the drive is DETECTED by the next scheduled read. A
    // "first read after the drive" assertion therefore passes whenever a
    // cadence read happens to land just after the drive start; it stayed
    // green with the suspension widened to 45 minutes.
    //
    // What the review's table actually measures is the gap between reads, so
    // that is what is pinned: one billed re-check per suspension, ±10 %
    // jitter, plus the free probe that decides whether to read at all.
    // Steady state only: the first 90 minutes are the idle window followed by
    // the initial `suspendMin` suspension, which is a warm-up, not the cadence.
    const window = day.billedAt.filter((t) => t >= 120 * MIN && t < 12 * 60 * MIN);
    expect(window.length).toBeGreaterThan(10);
    const gaps = window.slice(1).map((t, i) => (t - window[i]!) / 1000);
    const boundSec = SUSPEND_SEC * 1.1 + ASLEEP_SEC;
    expect(
      Math.max(...gaps),
      `longest gap ${Math.round(Math.max(...gaps) / 60)} min (bound ${Math.round(boundSec / 60)} min)`,
    ).toBeLessThanOrEqual(boundSec);
    // And the drive is still seen: every drive has a billed read after it.
    for (const at of [180, 840]) {
      const first = day.billedAt.find((t) => t >= at * MIN);
      expect(first, `no billed read after ${at / 60}h`).toBeDefined();
    }
  });

  it('POLL-01: a Sentry car is read at most once per Sentry interval', () => {
    // A "first read after the drive" bound proves nothing for a Sentry car:
    // the drive's first tick already takes the Sentry branch and reads
    // immediately, so the assertion passed even with the interval doubled.
    // The property that is actually true — and that the review's table
    // depends on — is the CADENCE: a parked Sentry car is read once per
    // sentrySec, and never more often, while it is awake anyway.
    const day = simulate([], 0, { alwaysOnline: true, sentry: true });
    // Steady state only: the first 90 minutes are the idle window followed by
    // the initial `suspendMin` suspension, which is a warm-up, not the cadence.
    const window = day.billedAt.filter((t) => t >= 120 * MIN && t < 12 * 60 * MIN);
    expect(window.length).toBeGreaterThan(10);
    const gaps = window.slice(1).map((t, i) => (t - window[i]!) / 1000);
    // +1 minute of tick granularity: the next scheduler tick is 15 s away.
    const boundSec = SENTRY_SEC * 1.1 + 60;
    expect(
      Math.max(...gaps),
      `longest gap ${Math.round(Math.max(...gaps) / 60)} min`,
    ).toBeLessThanOrEqual(boundSec);
  });

  it('the replayed day stays well under the daily allowance', () => {
    const day = simulate(DRIVES);
    expect(day.billedAt.length).toBeLessThan(ALLOWANCE / 2);
  });

  it('POLL-02: a wake plans an immediate billed read and clears the suspension', () => {
    const now = Date.now();
    const plan = planNextPoll({
      connectivity: 'online',
      previousConnectivity: 'asleep',
      activity: null,
      lastVehicleDataAt: now - 60 * 60_000,
      lastActivityAt: now - 3 * 60 * 60_000,
      pendingCommandUntil: null,
      userActiveUntil: null,
      suspendedUntil: now + 10 * 60_000,
      backoffUntil: null,
      now,
    });
    expect(plan.action).toBe('vehicle_data');
    expect(plan.mode).toBe('wake');
    expect(plan.suspendUntil).toBeNull();
  });
});
