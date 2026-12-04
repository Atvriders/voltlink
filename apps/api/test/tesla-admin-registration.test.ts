// B2: a failed "Register with Tesla" has to say what Tesla said.
//
// The route used to answer `{region, ok:false}` for every error, and the audit
// entry carried no result at all. On the live install that is what the owner
// saw: a 403 and nothing else — no status, no error text, nothing to act on.
// The fix returns Tesla's status and body and records them in the audit entry.
//
// The fake answers the token host with a real token and the Fleet API's
// partner endpoint with Tesla's 403 body, so the test runs the real
// `registerPartner` and the real `classify`, not a stub.
process.env.NODE_ENV = 'test';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import type { Server } from 'node:http';
import { buildApp } from '../src/app';
import { prisma } from '../src/core/db';
import { initRedis } from '../src/core/redis';
import { randomId } from '../src/core/crypto';
import { createSession } from '../src/auth/service';

const TESLA_BODY = JSON.stringify({
  error: 'not_registered',
  error_description: 'The public key has not been registered for this domain.',
});

let fake: http.Server;
let app: Server;
let base = '';

beforeAll(async () => {
  await initRedis();

  // One fake serving both hosts, the way the real config splits them: the
  // token comes from the auth host, everything else from the region base.
  fake = http.createServer((req, res) => {
    if (req.url?.startsWith('/oauth2/v3/token')) {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'fake-partner-token', expires_in: 3600 }));
      });
      return;
    }
    // Everything Tesla refuses: the registration POST, and the check after it.
    res.writeHead(403, { 'content-type': 'application/json' });
    res.end(TESLA_BODY);
  });
  fake.listen(0);
  await new Promise<void>((resolve) => fake.once('listening', resolve));
  const fakeBase = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;

  process.env.TESLA_ALLOW_TEST_ENDPOINTS = 'true';
  process.env.TESLA_TOKEN_URL = `${fakeBase}/oauth2/v3/token`;
  process.env.TESLA_FLEET_BASE_NA = fakeBase;
  process.env.TESLA_FLEET_BASE_EU = fakeBase;
  process.env.TESLA_CLIENT_ID = 'test-client';
  process.env.TESLA_CLIENT_SECRET = 'test-secret';
  process.env.TESLA_PARTNER_DOMAIN = 'voltlink.example.com';

  app = buildApp({ serveSpa: false }).listen(0);
  await new Promise<void>((resolve) => app.once('listening', resolve));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
}, 30_000);

afterAll(async () => {
  await new Promise<void>((resolve) => app.close(() => resolve()));
  await new Promise<void>((resolve) => fake.close(() => resolve()));
  await prisma.$disconnect();
});

describe('POST /admin/tesla/partner-registration reports what Tesla said (B2)', () => {
  it('returns the status and the error text, and audits both', async () => {
    const admin = await prisma.user.create({
      data: {
        email: `b2-${Date.now()}-${randomId()}@example.invalid`,
        name: 'Admin',
        passwordHash: 'x',
        webauthnUserId: randomId(),
        isInstanceAdmin: true,
      },
    });
    const session = await createSession(admin.id, '127.0.0.1');
    await prisma.userSession.update({
      where: { id: session.sessionId },
      data: { stepUpAt: new Date(), stepUpMethod: 'totp' },
    });

    const agent = request.agent(base).set('Cookie', `vl_session=${session.token}`);
    const body = { regions: 'na' };
    let res = await agent.post('/api/v1/admin/tesla/partner-registration').send(body);
    if (res.status === 403 && res.body?.error?.code === 'CSRF') {
      const cookies = (res.headers['set-cookie'] ?? []) as unknown as string[];
      const csrf = cookies
        .map((c) => (c ?? '').split(';')[0])
        .find((c) => c?.startsWith('vl_csrf='))
        ?.split('=')[1];
      res = await agent
        .post('/api/v1/admin/tesla/partner-registration')
        .set('Cookie', `vl_session=${session.token}; vl_csrf=${csrf ?? ''}`)
        .set('x-vl-csrf', String(csrf ?? ''))
        .send(body);
    }

    expect(res.status).toBe(200);
    const result = res.body?.data?.results?.[0];
    expect(result.region).toBe('na');
    // The bug: everything below `ok` was missing, so the admin had nothing to
    // act on but "it failed".
    expect(result.ok).toBe(false);
    expect(result.status).toBe(403);
    expect(result.category).toBe('missing_scope');
    expect(result.detail).toContain('public key has not been registered');

    // And the audit entry carries the same result, so the failure can be read
    // back after the browser tab is gone.
    const entry = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'tesla.partner_registration', actorId: admin.id },
      orderBy: { createdAt: 'desc' },
    });
    const details = entry.details as { results?: { status?: number; detail?: string }[] };
    expect(details.results?.[0]?.status).toBe(403);
    expect(details.results?.[0]?.detail).toContain('public key has not been registered');

    // Never a token: the access token this run used must not be anywhere in
    // the response or the audit row.
    expect(JSON.stringify(res.body)).not.toContain('fake-partner-token');
    expect(JSON.stringify(entry.details)).not.toContain('fake-partner-token');

    await prisma.auditLog.deleteMany({ where: { actorId: admin.id } });
    await prisma.userSession.deleteMany({ where: { userId: admin.id } });
    await prisma.user.delete({ where: { id: admin.id } });
  });
});
