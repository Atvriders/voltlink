// "Which vehicles does the poller actually poll?" — one definition, two users.
//
// The scheduler plans a vehicle only when its account is connected, so a
// vehicle whose account needs re-linking is never planned. The telemetry status
// probe used to count EVERY active vehicle, so each such vehicle sat with a
// `nextPollAt` in the past and the public status page reported a Telemetry
// outage caused by one user's expired token (review 2.5).
//
// Anything that asks the question "should this vehicle have been read?" has to
// ask it the way the scheduler does, which is what this module is for.

import type { Prisma } from '@prisma/client';

/** The vehicle-side filter the scheduler plans with. */
export const POLLABLE_VEHICLE = {
  active: true,
  providerAccount: { status: 'connected' },
} satisfies Prisma.VehicleWhereInput;

/** The full poll-state filter: due now, and pollable. */
export function duePollableNow(now: Date): Prisma.VehiclePollStateWhereInput {
  return { nextPollAt: { lte: now }, vehicle: POLLABLE_VEHICLE };
}

/** Overdue by more than `graceMs`, and pollable. */
export function overduePollable(now: Date, graceMs: number): Prisma.VehiclePollStateWhereInput {
  return { nextPollAt: { lt: new Date(now.getTime() - graceMs) }, vehicle: POLLABLE_VEHICLE };
}
