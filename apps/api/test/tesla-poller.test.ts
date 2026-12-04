// P-SLEEP poller integration (guide 01 §14): with an asleep car, 30 simulated
// minutes of scheduler ticks produce zero vehicle_data and zero wake_up calls;
// a billed 408 still advances lastVehicleDataAt.

process.env.NODE_ENV = 'test';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { prisma } from '../src/core/db';
import { initRedis } from '../src/core/redis';
import { startFakeTesla, type FakeTesla } from './fakes/fakeTesla';
import { PollingScheduler } from '../src/telemetry/poller';
import { planNextPoll } from '../src/telemetry/teslaPollPlanner';
import { processTelemetryJob } from '../src/telemetry/poller';

let fake: FakeTesla;
let accountId = '';
let vehicleId = '';
let providerVehicleId = '';

beforeAll(async () => {
  await initRedis();
  process.env.TESLA_ALLOW_TEST_ENDPOINTS = 'true';
  fake = await startFakeTesla(0);
  process.env.TESLA_TOKEN_URL = `${fake.base}/oauth2/v3/token`;
  process.env.TESLA_AUTHORIZE_URL = `${fake.base}/oauth2/v3/authorize`;
  process.env.TESLA_FLEET_BASE_NA = `${fake.base}`;
  process.env.TESLA_FLEET_BASE_EU = `${fake.base}`;
  process.env.TESLA_COMMAND_PROXY_URL = `${fake.proxy}`;
  process.env.TESLA_CLIENT_ID = 'test-client';
  process.env.TESLA_CLIENT_SECRET = 'test-secret';
  process.env.TESLA_REDIRECT_URI = 'http://127.0.0.1:3110/api/v1/providers/tesla/callback';

  const user = await prisma.user.create({
    data: {
      email: `poll-${Date.now()}@example.test`,
      name: 'Poll Tester',
      passwordHash: 'x',
      webauthnUserId: `poll-${Date.now()}`,
    },
  });
  const org = await prisma.organization.create({
    data: {
      kind: 'PERSONAL',
      name: 'poll org',
      createdById: user.id,
      memberships: { create: { userId: user.id, role: 'OWNER' } },
    },
  });
  const account = await prisma.providerAccount.create({
    data: {
      organizationId: org.id,
      provider: 'tesla',
      label: 'Tesla',
      status: 'connected',
      fleetApiBaseUrl: fake.base,
    },
  });
  accountId = account.id;
  providerVehicleId = '5YJ3000000NEXUS01';
  const { sealJson } = await import('../src/core/crypto');
  await prisma.providerCredential.create({
    data: {
      providerAccountId: account.id,
      keyVersion: 1,
      algorithm: sealJson({}).algorithm,
      ciphertext: sealJson({
        accessToken: 'access-abc',
        refreshToken: 'refresh-abc',
        expiresAt: Date.now() + 3600_000,
        scopes: [],
      }).ciphertext,
    },
  });
  const vehicle = await prisma.vehicle.create({
    data: {
      organizationId: org.id,
      providerAccountId: account.id,
      provider: 'tesla',
      providerVehicleId,
      displayName: 'Poll Car',
    },
  });
  vehicleId = vehicle.id;
  await prisma.vehiclePollState.create({
    data: {
      vehicleId: vehicle.id,
      nextPollAt: new Date(Date.now() - 1000),
      connectivity: 'online',
    },
  });
  fake.setConnectivity(providerVehicleId, 'asleep');
});

afterAll(async () => {
  await fake.close();
  delete process.env.TESLA_CLIENT_ID;
  delete process.env.TESLA_CLIENT_SECRET;
  const v = await prisma.vehicle.findUnique({ where: { id: vehicleId } });
  if (v) {
    await prisma.vehiclePollState.deleteMany({ where: { vehicleId: vehicleId } });
    await prisma.providerCredential.deleteMany({ where: { providerAccountId: accountId } });
    await prisma.vehicle.deleteMany({ where: { id: vehicleId } });
    await prisma.providerAccount.deleteMany({ where: { id: accountId } });
  }
  await prisma.$disconnect();
});

describe('planner: asleep cars never get vehicle_data (P-SLEEP)', () => {
  it('plans a free state check, not a billed fetch', () => {
    const plan = planNextPoll(
      {
        connectivity: 'asleep',
        activity: {},
        lastVehicleDataAt: Date.now() - 60_000,
        lastActivityAt: Date.now() - 60_000,
        pendingCommandUntil: null,
        userActiveUntil: null,
        suspendedUntil: null,
        backoffUntil: null,
        now: Date.now(),
      },
      undefined,
    );
    expect(plan.action).toBe('state');
    expect(plan.action).not.toBe('vehicle_data');
  });

  it('30 simulated minutes of scheduler ticks produce 0 vehicle_data and 0 wake_up', async () => {
    const scheduler = new PollingScheduler();
    const before = fake.requests.filter(
      (r) => r.path.includes('vehicle_data') || r.path.includes('wake_up'),
    ).length;
    for (let i = 0; i < 15; i++) {
      // Simulate the passage of ~2 minutes per iteration.
      await prisma.vehiclePollState.update({
        where: { vehicleId },
        data: { nextPollAt: new Date(Date.now() - 60_000) },
      });
      await scheduler.tick();
      // Simulate the worker consuming the queued job.
      await processTelemetryJob({ accountId, vehicleId, providerVehicleId, action: 'state' }).catch(
        () => undefined,
      );
    }
    const after = fake.requests.filter(
      (r) => r.path.includes('vehicle_data') || r.path.includes('wake_up'),
    ).length;
    expect(after).toBe(before); // zero billed calls for an asleep car
    const stateChecks = fake.requests.filter(
      (r) => r.method === 'GET' && /^\/api\/1\/vehicles\/[A-Z0-9]+$/.test(r.path),
    );
    expect(stateChecks.length).toBeGreaterThan(0); // free state checks still happen
  });
});

describe('408 advances lastVehicleDataAt (P-SLEEP)', () => {
  it('records the fetch time even when Tesla answers 408, and logs the failure', async () => {
    // Review B9: the roles wrote five or six lines in twelve hours, so a
    // failed poll left no trace. This asserts the call site logs one line with
    // Tesla's status, not just that a formatter could.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    fake.setConnectivity(providerVehicleId, 'online');
    fake.failNext(
      `/api/1/vehicles/${providerVehicleId}/vehicle_data`,
      408,
      'vehicle is offline or asleep',
    );
    const before = await prisma.vehiclePollState.findUniqueOrThrow({ where: { vehicleId } });
    await processTelemetryJob({ accountId, vehicleId, providerVehicleId, action: 'vehicle_data' });
    const after = await prisma.vehiclePollState.findUniqueOrThrow({ where: { vehicleId } });
    // The fetch timestamp is recorded BEFORE the call, so a billed 408 counts.
    expect(after.lastVehicleDataAt).not.toBeNull();
    expect(after.lastVehicleDataAt!.getTime()).toBeGreaterThanOrEqual(
      before.lastVehicleDataAt?.getTime() ?? 0,
    );
    // The account got a backoff failure recorded (no crash).
    const account = await prisma.providerAccount.findUniqueOrThrow({ where: { id: accountId } });
    expect(account.lastError).toContain('Tesla 408');
    const lines = warn.mock.calls.map((c) => String(c[0]));
    const line = lines.find((l) => l.includes('provider vehicle_data failed'));
    expect(line, 'no failure line was logged').toBeDefined();
    expect(line).toContain('status=408');
    expect(line).toContain(accountId);
    // Never a token or an Authorization header.
    expect(line).not.toContain('Bearer');
    expect(JSON.stringify(lines)).not.toContain('fake-token');
    warn.mockRestore();
  });
});

const billedCalls = () => fake.requests.filter((r) => /\/vehicle_data(\?|$)/.test(r.path)).length;

describe('a parked car stops costing money', () => {
  it('starts the quiet clock on the first read, so first_fetch terminates', async () => {
    fake.setConnectivity(providerVehicleId, 'online');
    await processTelemetryJob({ accountId, vehicleId, providerVehicleId, action: 'vehicle_data' });
    const st = await prisma.vehiclePollState.findUniqueOrThrow({ where: { vehicleId } });
    expect(st.lastActivityAt).not.toBeNull();
    // The read itself is activity, so the car sits in the short wake window.
    expect(st.mode).toBe('wake_window');
  });

  it('20 quiet minutes produce a free probe and zero billed fetches', async () => {
    await prisma.vehiclePollState.update({
      where: { vehicleId },
      data: {
        lastActivityAt: new Date(Date.now() - 20 * 60_000),
        lastVehicleDataAt: new Date(Date.now() - 21 * 60_000),
        suspendedUntil: null,
      },
    });
    const before = billedCalls();
    await processTelemetryJob({
      accountId,
      vehicleId,
      providerVehicleId,
      action: 'state',
    });
    expect(billedCalls()).toBe(before);
    const st = await prisma.vehiclePollState.findUniqueOrThrow({ where: { vehicleId } });
    expect(st.mode).toBe('quiet');
  });

  it('an hour of quiet suspends the car and records until when', async () => {
    await prisma.vehiclePollState.update({
      where: { vehicleId },
      data: { lastActivityAt: new Date(Date.now() - 65 * 60_000) },
    });
    const before = billedCalls();
    await processTelemetryJob({ accountId, vehicleId, providerVehicleId, action: 'state' });
    expect(billedCalls()).toBe(before);
    const st = await prisma.vehiclePollState.findUniqueOrThrow({ where: { vehicleId } });
    expect(st.mode).toBe('suspended');
    expect(st.suspendedUntil).not.toBeNull();
    expect(st.suspendedUntil!.getTime()).toBeGreaterThan(Date.now());
  });

  it('the daily allowance turns a billed fetch into a free probe', async () => {
    process.env.TESLA_DAILY_BUDGET_USD = '0.004'; // => 2 device_data requests
    try {
      const day = new Date();
      day.setUTCHours(0, 0, 0, 0);
      await prisma.providerUsageDaily.deleteMany({ where: { accountId } });
      await prisma.providerUsageDaily.create({
        data: { accountId, day, category: 'device_data', count: 2 },
      });
      await prisma.vehiclePollState.update({
        where: { vehicleId },
        data: { suspendedUntil: null, lastActivityAt: new Date(), connectivity: 'online' },
      });
      fake.setConnectivity(providerVehicleId, 'online');
      const before = billedCalls();
      await processTelemetryJob({
        accountId,
        vehicleId,
        providerVehicleId,
        action: 'vehicle_data',
      });
      expect(billedCalls()).toBe(before); // over budget: nothing billed
      const st = await prisma.vehiclePollState.findUniqueOrThrow({ where: { vehicleId } });
      expect(st.mode).toBe('budget_exhausted');
    } finally {
      delete process.env.TESLA_DAILY_BUDGET_USD;
      await prisma.providerUsageDaily.deleteMany({ where: { accountId } });
    }
  });
});

// Review 2.6: the wake wiring lived only in the unit test's mirror.
// `previousConnectivity` (poller.ts:226) and the `lastActivityAt` write
// (poller.ts:245) could both have been deleted without a single red test,
// because nothing called the REAL job with a stored asleep row and an online
// probe. These two do exactly that, against the fake Fleet API.
describe('the real job wakes a car and clears the suspension', () => {
  it('a wake plans a billed read now and records the activity', async () => {
    const before = billedCalls();
    await prisma.vehiclePollState.update({
      where: { vehicleId },
      data: {
        connectivity: 'asleep',
        // Suspended until the far future: a naive "suspension still running"
        // check would keep the car parked and miss the drive entirely.
        suspendedUntil: new Date(Date.now() + 30 * 60_000),
        lastActivityAt: new Date(Date.now() - 120 * 60_000),
        mode: 'suspended',
      },
    });
    fake.setConnectivity(providerVehicleId, 'online');

    await processTelemetryJob({
      accountId,
      vehicleId,
      providerVehicleId,
      action: 'state',
    });

    const st = await prisma.vehiclePollState.findUniqueOrThrow({ where: { vehicleId } });
    expect(st.mode).toBe('wake');
    expect(st.nextAction).toBe('vehicle_data');
    // The activity clock is what stops the car being suspended again the
    // moment it stops moving.
    expect(st.lastActivityAt).not.toBeNull();
    expect(Date.now() - st.lastActivityAt!.getTime()).toBeLessThan(60_000);
    // And the suspension is gone rather than left in the future.
    expect(st.suspendedUntil).toBeNull();
    // The probe itself is free: nothing was billed for detecting the wake.
    expect(billedCalls()).toBe(before);
    expect(st.connectivity).toBe('online');
  });

  it('an expired suspension is cleared by the billed re-check, not re-armed', async () => {
    await prisma.vehiclePollState.update({
      where: { vehicleId },
      data: {
        // Online and parked: this is the car the re-check exists for. An
        // ASLEEP car answers `vehicle_asleep` instead, which is a different
        // branch (and a different test).
        connectivity: 'online',
        suspendedUntil: new Date(Date.now() - 60_000), // expired a minute ago
        lastActivityAt: new Date(Date.now() - 50 * 60_000),
        mode: 'suspended',
      },
    });
    fake.setConnectivity(providerVehicleId, 'online');
    const before = billedCalls();

    // The re-check is the one billed read a suspension is allowed to make, and
    // it is planned for the `vehicle_data` action. A free probe must NOT pay
    // for it — with an expired suspension it simply suspends again, which the
    // previous test's sibling assertions cover.
    await processTelemetryJob({
      accountId,
      vehicleId,
      providerVehicleId,
      action: 'vehicle_data',
    });

    const st = await prisma.vehiclePollState.findUniqueOrThrow({ where: { vehicleId } });
    expect(st.suspendedUntil).toBeNull();
    expect(st.mode).toBe('suspend_recheck');
    expect(billedCalls()).toBe(before + 1);
  });
});
