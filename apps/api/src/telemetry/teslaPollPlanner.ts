// Sleep-aware poll planner (P-SLEEP, guide 01 §11): a pure function that
// decides the next action and time from VehiclePollState + the last snapshot.
//
// The distinction that matters for the owner's wallet and battery:
//   `state`        — a FREE connectivity probe. It never wakes the car, is
//                    never billed, and does not keep the car awake.
//   `vehicle_data` — a BILLED fetch of live telemetry. An online car is held
//                    awake while this happens, so polling a parked car costs
//                    money *and* range.
// The planner therefore moves a parked car to free probes after the sleep
// window and suspends it after an hour of quiet.

export interface PlannerInput {
  connectivity: string; // unknown | online | asleep | offline
  activity: Record<string, unknown> | null;
  lastVehicleDataAt: number | null;
  lastActivityAt: number | null;
  pendingCommandUntil: number | null;
  userActiveUntil: number | null;
  suspendedUntil: number | null;
  backoffUntil: number | null;
  /** True once the account has spent its daily device_data allowance. */
  budgetExhausted?: boolean;
  now: number;
}

export interface PlannerOutput {
  action: 'none' | 'state' | 'vehicle_data';
  nextAt: number;
  mode: string;
  jitterSec: number;
  /** Set when this plan suspends the vehicle; the caller persists it. */
  suspendUntil?: number | null;
}

export interface PollTuning {
  asleepSec: number;
  offlineSec: number;
  pendingSec: number;
  drivingSec: number;
  chargingSec: number;
  sentrySec: number;
  idleSec: number;
  viewingSec: number;
  /** Free-probe cadence once the car has gone quiet. */
  quietStateSec: number;
  idleSleepWindowMin: number;
  /** Minutes of quiet before the car is suspended. */
  suspendMin: number;
  /** Free-probe cadence while suspended. */
  suspendSec: number;
  /** Hard floor between two BILLED fetches, whatever the state. */
  minVehicleDataSec: number;
}

export const DEFAULT_TUNING: PollTuning = {
  asleepSec: 120,
  offlineSec: 300,
  pendingSec: 15,
  drivingSec: 60,
  chargingSec: 180,
  sentrySec: 1800,
  // Parked but recently used: every 10 minutes, not every 5. Together with the
  // quiet window this is what stops a parked car being billed and held awake.
  idleSec: 600,
  viewingSec: 60,
  quietStateSec: 600,
  idleSleepWindowMin: 15,
  suspendMin: 60,
  suspendSec: 1800,
  minVehicleDataSec: 60,
};

function jitter(sec: number): number {
  return sec + Math.round(sec * 0.1 * (Math.random() * 2 - 1));
}

export function planNextPoll(
  input: PlannerInput,
  tuning: PollTuning = DEFAULT_TUNING,
): PlannerOutput {
  const { now } = input;
  const out = (
    action: PlannerOutput['action'],
    nextAt: number,
    mode: string,
    jitterSec = 0,
    suspendUntil: number | null = null,
  ): PlannerOutput => ({
    action,
    nextAt,
    mode,
    jitterSec,
    ...(suspendUntil === null ? {} : { suspendUntil }),
  });

  // Every billed plan goes through here: a hard floor, so no combination of
  // states can schedule two billed fetches closer than minVehicleDataSec.
  const billable = (nextAt: number, mode: string, jitterSec = 0): PlannerOutput => {
    const floor =
      input.lastVehicleDataAt === null
        ? 0
        : input.lastVehicleDataAt + tuning.minVehicleDataSec * 1000;
    return out('vehicle_data', Math.max(nextAt, floor), mode, jitterSec);
  };

  if (input.backoffUntil && now < input.backoffUntil)
    return out('none', input.backoffUntil, 'backoff');
  // Out of budget: free probes only. Money is a hard stop, but the owner can
  // still wake the car from the app (a command sets pendingCommandUntil).
  if (input.budgetExhausted)
    return out('state', now + jitter(tuning.quietStateSec) * 1000, 'budget_exhausted');
  if (input.connectivity === 'asleep')
    return out('state', now + jitter(tuning.asleepSec) * 1000, 'asleep');
  if (input.connectivity === 'offline' || input.connectivity === 'unknown') {
    return out('state', now + jitter(tuning.offlineSec) * 1000, input.connectivity);
  }
  // A command is in flight: the owner asked for something, so bill for it.
  if (input.pendingCommandUntil && now < input.pendingCommandUntil) {
    return billable(now + jitter(tuning.pendingSec) * 1000, 'pending_command');
  }

  const activity = input.activity ?? {};
  const chargingState = String(activity.chargingState ?? '').toLowerCase();
  const moving =
    activity.status === 'driving' ||
    activity.shift_state === 'D' ||
    activity.shift_state === 'R' ||
    activity.shift_state === 'N' ||
    Number(activity.speedKmh ?? 0) > 0;
  if (moving) return billable(now + jitter(tuning.drivingSec) * 1000, 'driving');
  if (chargingState === 'charging' || chargingState === 'starting') {
    return billable(now + jitter(tuning.chargingSec) * 1000, 'charging');
  }
  // Sentry keeps the car awake regardless, so a slow billed poll adds no extra
  // sleep loss — it is the one parked state worth paying for.
  if (activity.sentryMode === true)
    return billable(now + jitter(tuning.sentrySec) * 1000, 'sentry');

  // Someone has the app open on this car right now.
  if (input.userActiveUntil && now < input.userActiveUntil) {
    return billable(now + jitter(tuning.viewingSec) * 1000, 'viewing');
  }

  // An explicit suspension still running: free probes only.
  if (input.suspendedUntil && now < input.suspendedUntil) {
    return out(
      'state',
      Math.min(now + jitter(tuning.asleepSec) * 1000, input.suspendedUntil),
      'suspended',
    );
  }
  // The suspension expired and a free probe found the car awake: one billed
  // re-check decides whether it is being used or merely still awake.
  if (input.suspendedUntil && now >= input.suspendedUntil) {
    return billable(now, 'suspend_recheck');
  }

  if (!input.lastActivityAt) return billable(now, 'first_fetch');

  const idleFor = (now - input.lastActivityAt) / 60_000;
  if (idleFor >= tuning.suspendMin) {
    const until = now + jitter(tuning.suspendSec) * 1000;
    return out('state', until, 'suspended', 0, until);
  }
  // Quiet but not yet suspended: free probes only, so the car is left alone to
  // fall asleep by itself — which is what actually protects the battery.
  if (idleFor >= tuning.idleSleepWindowMin) {
    return out('state', now + jitter(tuning.quietStateSec) * 1000, 'quiet');
  }
  return billable(now + jitter(tuning.idleSec) * 1000, 'idle');
}
