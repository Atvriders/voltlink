// N-STATUSFALSE: two probes reported outages that were not outages (report §5).
//
//   scheduler - the probe asked `poller.isRunning()`, which is local to the
//               process. runStatusChecks runs in web, in the status server and
//               in the scheduler, and only the scheduler has a poller, so every
//               other process wrote major_outage at boot.
//   telemetry - the probe required a snapshot younger than 15 minutes, so a new
//               install with no vehicle, and any parked or asleep car, reported
//               an outage. After POLL-01/POLL-02 the quiet and suspended states
//               are by design, which would have made it permanent.
process.env.NODE_ENV = 'test';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prisma } from '../src/core/db';
import { initRedis } from '../src/core/redis';
import { setSetting } from '../src/core/settings';
import { checkComponent, ensureComponents } from '../src/status/service';

let orgId = '';
let accountId = '';
const madeVehicles: string[] = [];

beforeAll(async () => {
  await initRedis();
  await ensureComponents();
  const user = await prisma.user.create({
    data: {
      email: `status-${Date.now()}@example.test`,
      name: 'Status Tester',
      passwordHash: 'x',
      webauthnUserId: `status-${Date.now()}`,
    },
  });
  const org = await prisma.organization.create({
    data: {
      kind: 'PERSONAL',
      name: 'status org',
      createdById: user.id,
      memberships: { create: { userId: user.id, role: 'OWNER' } },
    },
  });
  orgId = org.id;
  const account = await prisma.providerAccount.create({
    data: { organizationId: org.id, provider: 'demo', label: 'Demo', status: 'connected' },
  });
  accountId = account.id;
}, 30_000);

afterAll(async () => {
  for (const id of madeVehicles) {
    await prisma.vehiclePollState.deleteMany({ where: { vehicleId: id } });
    await prisma.vehicleSnapshot.deleteMany({ where: { vehicleId: id } });
  }
  await prisma.vehicle.deleteMany({ where: { id: { in: madeVehicles } } });
  await prisma.providerAccount.deleteMany({ where: { id: accountId } });
  await prisma.organization.deleteMany({ where: { id: orgId } });
  await prisma.$disconnect();
});

async function addVehicle(nextPollAt: Date): Promise<string> {
  const vehicle = await prisma.vehicle.create({
    data: {
      organizationId: orgId,
      providerAccountId: accountId,
      provider: 'demo',
      providerVehicleId: `VIN${madeVehicles.length}${Date.now()}`,
      displayName: 'Probe car',
    },
  });
  madeVehicles.push(vehicle.id);
  await prisma.vehiclePollState.create({
    data: { vehicleId: vehicle.id, connectivity: 'asleep', nextPollAt },
  });
  return vehicle.id;
}

describe('the scheduler probe believes a beat, not a local loop', () => {
  it('is operational in a process that has no poller but a fresh beat', async () => {
    await setSetting('schedulerBeat', String(Date.now()));
    const result = await checkComponent('scheduler');
    expect(result.ok).toBe(true);
  });

  it('reports an outage when the beat is stale', async () => {
    await setSetting('schedulerBeat', String(Date.now() - 10 * 60_000));
    const result = await checkComponent('scheduler');
    expect(result.ok).toBe(false);
  });
});

describe('the telemetry probe reports a stalled poller, not a quiet car', () => {
  it('is operational on an install with no vehicles', async () => {
    for (const id of madeVehicles.splice(0)) {
      await prisma.vehiclePollState.deleteMany({ where: { vehicleId: id } });
      await prisma.vehicle.delete({ where: { id } });
    }
    const result = await checkComponent('telemetry');
    expect(result.ok).toBe(true);
  });

  it('is operational while every car is asleep and the next poll is in the future', async () => {
    await addVehicle(new Date(Date.now() + 2 * 60_000));
    const result = await checkComponent('telemetry');
    expect(result.ok).toBe(true);
  });

  it('reports an outage when a due poll never ran', async () => {
    await addVehicle(new Date(Date.now() - 10 * 60_000));
    const result = await checkComponent('telemetry');
    expect(result.ok).toBe(false);
  });

  it('ignores a vehicle whose account needs re-linking (review 2.5)', async () => {
    // The scheduler plans only connected accounts, so this vehicle is never
    // planned and its nextPollAt stays in the past forever. Counting it here
    // made one user's expired token a public Telemetry outage.
    const id = await addVehicle(new Date(Date.now() - 10 * 60_000));
    await prisma.providerAccount.update({
      where: { id: accountId },
      data: { status: 'reauth_required' },
    });
    try {
      const result = await checkComponent('telemetry');
      expect(result.ok).toBe(true);
    } finally {
      await prisma.providerAccount.update({
        where: { id: accountId },
        data: { status: 'connected' },
      });
      await prisma.vehiclePollState.deleteMany({ where: { vehicleId: id } });
      await prisma.vehicle.delete({ where: { id } });
    }
  });
});
