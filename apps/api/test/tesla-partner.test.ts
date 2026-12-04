// Partner registration talks to two different Tesla hosts, and getting that
// wrong is invisible until someone tries it on their own install:
//
//   POST https://fleet-api.prd.na.vn.cloud.tesla.com/oauth2/v3/token -> 404 HTML
//   POST https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token  -> the endpoint
//
// `partnerToken` posted to `${base}/oauth2/v3/token`, i.e. the Fleet API host,
// so `registerPartner` could never succeed on v1.2.0 or on main (review B1).
// The fake server serves both hosts on the same paths, so the only way to catch
// this is two servers: the token must arrive at the auth one.
process.env.NODE_ENV = 'test';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initRedis } from '../src/core/redis';
import { startFakeTesla, type FakeTesla } from './fakes/fakeTesla';
import { registerPartner, teslaPublicKey } from '../src/providers/tesla/partner';

let auth: FakeTesla;
let fleet: FakeTesla;

beforeAll(async () => {
  await initRedis();
  auth = await startFakeTesla(0);
  fleet = await startFakeTesla(0);
  process.env.TESLA_ALLOW_TEST_ENDPOINTS = 'true';
  process.env.TESLA_CLIENT_ID = 'test-client';
  process.env.TESLA_CLIENT_SECRET = 'test-secret';
  process.env.TESLA_TOKEN_URL = `${auth.base}/oauth2/v3/token`;
  process.env.TESLA_FLEET_BASE_NA = fleet.base;
  process.env.TESLA_FLEET_BASE_EU = fleet.base;
  process.env.PUBLIC_URL = 'https://voltlink.example.com';
});

afterAll(async () => {
  await auth.close();
  await fleet.close();
  delete process.env.TESLA_TOKEN_URL;
  delete process.env.TESLA_FLEET_BASE_NA;
  delete process.env.TESLA_FLEET_BASE_EU;
  delete process.env.PUBLIC_URL;
});

describe('partner registration uses the auth host for the token', () => {
  it('asks the token URL, never the Fleet API host, for a partner token', async () => {
    auth.requests.length = 0;
    fleet.requests.length = 0;

    // `ok` comes back false because the fake's public_key answer is empty —
    // the point of this test is WHERE the two calls went, not what Tesla said.
    const result = await registerPartner('na');
    expect(result.region).toBe('na');

    const tokenPaths = (server: FakeTesla) =>
      server.requests.filter((r) => r.path === '/oauth2/v3/token');

    expect(tokenPaths(auth), 'the token request must reach the auth host').toHaveLength(1);
    expect(tokenPaths(fleet), 'the Fleet API host must not be asked for a token').toHaveLength(0);
    // The registration call itself belongs on the Fleet API host.
    expect(fleet.requests.some((r) => r.path === '/api/1/partner_accounts')).toBe(true);
  });

  it('does not ask for offline_access in a client_credentials token', async () => {
    auth.requests.length = 0;
    await registerPartner('na');
    const body = auth.requests.find((r) => r.path === '/oauth2/v3/token')?.body as
      Record<string, unknown> | undefined;
    expect(body?.grant_type).toBe('client_credentials');
    expect(String(body?.scope)).not.toContain('offline_access');
  });
});

// Review B7: the key file is mounted AFTER the first boot on a real install
// (the volume starts empty), so a missing key must not be remembered. The
// cached `null` meant /.well-known answered 404 until the process restarted.
describe('the public key is read again once it appears (B7)', () => {
  it('stops answering null when the file arrives later', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tesla-key-'));
    const file = path.join(dir, 'public-key.pem');
    process.env.TESLA_PUBLIC_KEY_FILE = file;
    try {
      expect(teslaPublicKey(), 'no key file yet').toBeNull();
      const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      fs.writeFileSync(file, publicKey.export({ type: 'spki', format: 'pem' }) as string);
      const key = teslaPublicKey();
      expect(key, 'the key appeared and was never read').not.toBeNull();
      expect(key!.hex.startsWith('04')).toBe(true);
      expect(key!.hex).toHaveLength(130); // uncompressed P-256 point
      // A key that loaded stays cached: the point of the fix is that only
      // FAILURES are retried, not that every request re-reads the file.
      expect(teslaPublicKey()).toEqual(key);
    } finally {
      delete process.env.TESLA_PUBLIC_KEY_FILE;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
