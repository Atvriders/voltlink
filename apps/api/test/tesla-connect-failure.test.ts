// B5: a failed connect has to leave evidence.
//
// The callback's `catch {}` redirected with `tesla_error=exchange_failed` and
// logged nothing, so the live install's failed connect produced no log line, no
// audit row and a redirect code that names no cause. This drives the real
// authorize → callback flow with a token endpoint that refuses, and checks all
// three: the code in the redirect, the audit row, and one log line with Tesla's
// status — and that no token or verifier leaks into any of them.
process.env.NODE_ENV = 'test';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// core/env parses these ONCE, when the module is first imported, and every
// static import above has already run by the time a test body executes. So the
// values the authorize route checks have to be set before the imports run —
// which is what vi.hoisted is for. The two URLs are read lazily by
// teslaConfig() and are pointed at the fake in beforeAll instead.
const RESTORE = vi.hoisted(() => {
  const keys = ['TESLA_CLIENT_ID', 'TESLA_CLIENT_SECRET', 'TESLA_REDIRECT_URI'] as const;
  const before: Record<string, string | undefined> = {};
  for (const k of keys) {
    before[k] = process.env[k];
    process.env[k] =
      k === 'TESLA_REDIRECT_URI'
        ? 'http://127.0.0.1:3110/api/v1/providers/tesla/callback'
        : k === 'TESLA_CLIENT_ID'
          ? 'test-client'
          : 'test-secret';
  }
  return before;
});
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import type { Server } from 'node:http';
import { buildApp } from '../src/app';
import { prisma } from '../src/core/db';
import { initRedis } from '../src/core/redis';
import { randomId } from '../src/core/crypto';
import { createSession } from '../src/auth/service';

let fake: http.Server;
let app: Server;
let base = '';

beforeAll(async () => {
  await initRedis();
  fake = http.createServer((req, res) => {
    // The authorize code exchange is the first thing the callback does; a 400
    // here is "Tesla refused the code", which is the common real failure.
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'bad code' }));
  });
  fake.listen(0);
  await new Promise<void>((resolve) => fake.once('listening', resolve));
  const fakeBase = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;

  process.env.TESLA_ALLOW_TEST_ENDPOINTS = 'true';
  process.env.TESLA_TOKEN_URL = `${fakeBase}/oauth2/v3/token`;
  process.env.TESLA_AUTHORIZE_URL = `${fakeBase}/oauth2/v3/authorize`;
  process.env.TESLA_FLEET_BASE_NA = fakeBase;

  app = buildApp({ serveSpa: false }).listen(0);
  await new Promise<void>((resolve) => app.once('listening', resolve));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
}, 30_000);

afterAll(async () => {
  await new Promise<void>((resolve) => app.close(() => resolve()));
  await new Promise<void>((resolve) => fake.close(() => resolve()));
  // vitest isolates modules per file but NOT process.env: without this, every
  // later file in the same fork inherits "Tesla is configured" and speaks to a
  // fake that is already closed. webhooks.test.ts's OAuth-state test asserts the
  // generic exchange_failed code, which only happens when nothing is configured
  // — it failed in run 47385230362 for exactly this reason.
  for (const [k, v] of Object.entries(RESTORE)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const k of ['TESLA_TOKEN_URL', 'TESLA_AUTHORIZE_URL', 'TESLA_FLEET_BASE_NA']) {
    delete process.env[k];
  }
  await prisma.$disconnect();
});

describe('a failed Tesla connect leaves a trace (B5)', () => {
  it('keeps the redirect code, audits the failure, and logs Tesla’s status', async () => {
    const user = await prisma.user.create({
      data: {
        email: `b5-${Date.now()}-${randomId()}@example.invalid`,
        name: 'Connect Tester',
        passwordHash: 'x',
        webauthnUserId: randomId(),
        emailVerifiedAt: new Date(),
      },
    });
    const org = await prisma.organization.create({
      data: {
        kind: 'PERSONAL',
        name: 'b5 org',
        createdById: user.id,
        memberships: { create: { userId: user.id, role: 'OWNER' } },
      },
    });
    const session = await createSession(user.id, '127.0.0.1');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const agent = request.agent(base).set('Cookie', `vl_session=${session.token}`);
      // 1) authorize: the server stores the state and answers the URL.
      let res = await agent.get('/api/v1/providers/tesla/authorize');
      if (res.status === 403 && res.body?.error?.code === 'CSRF') {
        const cookies = (res.headers['set-cookie'] ?? []) as unknown as string[];
        const csrf = cookies
          .map((c) => (c ?? '').split(';')[0])
          .find((c) => c?.startsWith('vl_csrf='))
          ?.split('=')[1];
        res = await agent
          .get('/api/v1/providers/tesla/authorize')
          .set('Cookie', `vl_session=${session.token}; vl_csrf=${csrf ?? ''}`)
          .set('x-vl-csrf', String(csrf ?? ''));
      }
      expect(res.status).toBe(200);
      const url = new URL(res.body.data.url as string);
      const state = url.searchParams.get('state') ?? '';
      expect(state).not.toBe('');

      // 2) the callback with a code Tesla will refuse.
      const cb = await agent.get(
        `/api/v1/providers/tesla/callback?code=auth-code&state=${encodeURIComponent(state)}`,
      );
      expect(cb.status).toBe(302);
      const location = String(cb.headers.location ?? '');
      // The URL keeps the contract it had (the SPA and Z-TESLASTATE depend on
      // it); the category is what the log line and the audit row carry.
      expect(location).toContain('tesla_error=exchange_failed');

      // 3) one log line, with the status, and no secret in it.
      const lines = warn.mock.calls.map((c) => String(c[0]));
      const line = lines.find((l) => l.includes('tesla connect callback failed'));
      expect(line, 'the callback logged nothing').toBeDefined();
      expect(line).toContain('status=400');
      expect(line).not.toContain('test-secret');
      expect(line).not.toContain('auth-code');

      // 4) an audit row that says why.
      const entry = await prisma.auditLog.findFirstOrThrow({
        where: { action: 'provider.connect_tesla_failed', actorId: user.id },
        orderBy: { createdAt: 'desc' },
      });
      const details = entry.details as { reason?: string };
      expect(details.reason).toContain('status=400');
      expect(JSON.stringify(entry.details)).not.toContain('test-secret');

      // 5) and no account was created by the failure.
      expect(await prisma.providerAccount.count({ where: { organizationId: org.id } })).toBe(0);
    } finally {
      warn.mockRestore();
      await prisma.auditLog.deleteMany({ where: { actorId: user.id } });
      await prisma.oAuthState.deleteMany({ where: { userId: user.id } });
      await prisma.userSession.deleteMany({ where: { userId: user.id } });
      await prisma.organization.delete({ where: { id: org.id } });
      await prisma.user.delete({ where: { id: user.id } });
    }
  });
});
