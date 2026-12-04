// test/scheduler.test.ts — polling planner decisions (guide 08 §7 scheduler
// minimum): sleep-aware planning, activity-driven urgency, backoff.
import { describe, expect, it } from 'vitest';
import { planNextPoll, DEFAULT_TUNING } from '../src/telemetry/teslaPollPlanner';

const base = {
  connectivity: 'online',
  activity: {},
  lastVehicleDataAt: Date.now() - 60_000,
  // Outside the 5-minute wake window, so this is the plain idle branch. Inside
  // it the planner reads every 60 s by design (POLL-02).
  lastActivityAt: Date.now() - 8 * 60_000,
  pendingCommandUntil: null,
  userActiveUntil: null,
  suspendedUntil: null,
  backoffUntil: null,
  now: Date.now(),
};

describe('scheduler polling plan', () => {
  it('only plans free state checks for a suspended vehicle', () => {
    const plan = planNextPoll({ ...base, suspendedUntil: Date.now() + 60_000 }, DEFAULT_TUNING);
    expect(plan.action).toBe('state');
    expect(plan.mode).toBe('suspended');
  });

  it('honours provider backoff', () => {
    const plan = planNextPoll({ ...base, backoffUntil: Date.now() + 60_000 }, DEFAULT_TUNING);
    expect(plan.action).toBe('none');
  });

  it('plans a vehicle_data fetch for an online idle vehicle', () => {
    const plan = planNextPoll(base, DEFAULT_TUNING);
    expect(plan.action).toBe('vehicle_data');
    expect(plan.nextAt).toBeGreaterThan(base.now);
  });

  it('polls driving vehicles sooner than idle ones', () => {
    const driving = planNextPoll(
      { ...base, activity: { shift_state: 'D', speedKmh: 40 } },
      DEFAULT_TUNING,
    );
    const idle = planNextPoll(base, DEFAULT_TUNING);
    expect(driving.mode).toBe('driving');
    expect(idle.nextAt).toBeGreaterThan(driving.nextAt);
  });
});

describe('parked cars stop costing money and stop staying awake', () => {
  const park = (idleMin: number, extra: Record<string, unknown> = {}) => ({
    connectivity: 'online',
    activity: { status: 'parked', chargingState: 'disconnected', sentryMode: false },
    lastVehicleDataAt: Date.now() - (idleMin + 1) * 60_000,
    lastActivityAt: Date.now() - idleMin * 60_000,
    pendingCommandUntil: null,
    userActiveUntil: null,
    suspendedUntil: null,
    backoffUntil: null,
    now: Date.now(),
    ...extra,
  });

  it('a car used 2 minutes ago is read every minute, inside the wake window', () => {
    const plan = planNextPoll(park(2), DEFAULT_TUNING);
    expect(plan.action).toBe('vehicle_data');
    expect(plan.mode).toBe('wake_window');
    // 60 s cadence with -10% jitter.
    expect(plan.nextAt - Date.now()).toBeGreaterThanOrEqual(54_000);
  });

  it('a car used 8 minutes ago is still billed, at the 10-minute idle cadence', () => {
    const plan = planNextPoll(park(8), DEFAULT_TUNING);
    expect(plan.action).toBe('vehicle_data');
    expect(plan.mode).toBe('idle');
    expect(plan.nextAt - Date.now()).toBeGreaterThanOrEqual(9 * 60_000);
  });

  it('after 15 quiet minutes it only gets free connectivity probes', () => {
    const plan = planNextPoll(park(20), DEFAULT_TUNING);
    expect(plan.action).toBe('state');
    expect(plan.mode).toBe('quiet');
  });

  it('after an hour of quiet it suspends itself and says until when', () => {
    const plan = planNextPoll(park(65), DEFAULT_TUNING);
    expect(plan.action).toBe('state');
    expect(plan.mode).toBe('suspended');
    expect(plan.suspendUntil).toBeGreaterThan(Date.now() + 25 * 60_000);
  });

  it('a suspended car is never billed while the suspension runs', () => {
    for (const mins of [1, 10, 29]) {
      const plan = planNextPoll({
        ...park(120, { suspendedUntil: Date.now() + mins * 60_000 }),
      });
      expect(plan.action).not.toBe('vehicle_data');
      expect(plan.mode).toBe('suspended');
    }
  });

  it('a car awake again after the suspension gets exactly one billed re-check', () => {
    const plan = planNextPoll(park(120, { suspendedUntil: Date.now() - 1000 }));
    expect(plan.action).toBe('vehicle_data');
    expect(plan.mode).toBe('suspend_recheck');
  });

  it('a moving car is billed even while a suspension would otherwise apply', () => {
    const plan = planNextPoll(park(120, { activity: { status: 'driving', speedKmh: 30 } }));
    expect(plan.mode).toBe('driving');
  });

  it('charging is detected from the normalised lower-case state', () => {
    // mapVehicleData emits 'charging'/'starting', not Tesla's 'Charging'.
    const plan = planNextPoll(park(2, { activity: { chargingState: 'charging' } }));
    expect(plan.mode).toBe('charging');
  });

  it('never bills twice inside the minimum spacing, whatever the state', () => {
    const now = Date.now();
    const lastFetch = now - 5_000;
    const freshlyFetched = {
      ...park(2, { lastVehicleDataAt: lastFetch, now }),
      activity: { status: 'driving' },
      // A command would normally poll in 15 s; the floor wins.
      pendingCommandUntil: now + 30_000,
    };
    const plan = planNextPoll(freshlyFetched, DEFAULT_TUNING);
    expect(plan.action).toBe('vehicle_data');
    expect(plan.nextAt - lastFetch).toBeGreaterThanOrEqual(DEFAULT_TUNING.minVehicleDataSec * 1000);
  });

  it('an exhausted daily budget removes billing entirely', () => {
    const plan = planNextPoll(park(2, { budgetExhausted: true }));
    expect(plan.action).toBe('state');
    expect(plan.mode).toBe('budget_exhausted');
  });
});
