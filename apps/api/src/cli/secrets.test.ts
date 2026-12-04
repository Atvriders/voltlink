// The secrets role is the only thing that ever creates VoltLink's secrets.
// These tests run it against a temporary directory: no Docker, no Postgres.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  currentKeyVersion,
  databaseExists,
  generateSecrets,
  importSecrets,
  previousKeys,
  readSecretFile,
  rotateDatabasePassword,
  rotateSecrets,
  writeSecretFile,
} from './secrets';
import { PUBLISHED_DEFAULTS } from '../core/publishedDefaults';

let dir: string;
let pgdata: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voltlink-secrets-'));
  pgdata = fs.mkdtempSync(path.join(os.tmpdir(), 'voltlink-pgdata-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(pgdata, { recursive: true, force: true });
});

describe('secrets generate', () => {
  it('creates all three secrets on a fresh install and nothing is a published default', () => {
    const result = generateSecrets(dir, false);
    expect(result.created.sort()).toEqual(['jwt_secret', 'master_key', 'postgres_password']);
    expect(result.usedPublishedDefaults).toBe(false);

    const pg = readSecretFile(dir, 'postgres_password')!;
    const jwt = readSecretFile(dir, 'jwt_secret')!;
    const master = readSecretFile(dir, 'master_key')!;
    expect(pg).toMatch(/^[0-9a-f]{48}$/); // 24 bytes, hex
    expect(jwt).toMatch(/^[0-9a-f]{64}$/); // 32 bytes, hex
    expect(Buffer.from(master, 'base64')).toHaveLength(32);
    expect([pg, jwt, master]).not.toContain(PUBLISHED_DEFAULTS.POSTGRES_PASSWORD);
    expect([pg, jwt, master]).not.toContain(PUBLISHED_DEFAULTS.JWT_SECRET);
    expect([pg, jwt, master]).not.toContain(PUBLISHED_DEFAULTS.VL_MASTER_KEY);
    expect(currentKeyVersion(dir)).toBe(1);
  });

  it('is idempotent: a second start never replaces a live secret', () => {
    generateSecrets(dir, false);
    const before = readSecretFile(dir, 'master_key');
    const again = generateSecrets(dir, false);
    expect(again.created).toEqual([]);
    expect(readSecretFile(dir, 'master_key')).toBe(before);
  });

  it('adopts the v1.2.0 published defaults when a database already exists', () => {
    fs.writeFileSync(path.join(pgdata, 'PG_VERSION'), '17');
    expect(databaseExists(pgdata)).toBe(true);
    const result = generateSecrets(dir, databaseExists(pgdata));
    expect(result.usedPublishedDefaults).toBe(true);
    // The database can only open with the password it was created with.
    expect(readSecretFile(dir, 'postgres_password')).toBe(PUBLISHED_DEFAULTS.POSTGRES_PASSWORD);
    expect(readSecretFile(dir, 'master_key')).toBe(PUBLISHED_DEFAULTS.VL_MASTER_KEY);
    expect(PUBLISHED_DEFAULTS.release).toBe('v1.2.0');
  });

  it('writes each file 0400', () => {
    generateSecrets(dir, false);
    for (const name of ['postgres_password', 'jwt_secret', 'master_key']) {
      expect(fs.statSync(path.join(dir, name)).mode & 0o777).toBe(0o400);
    }
  });
});

describe('secrets import (one-time .env migration)', () => {
  it('writes what the old .env provided, and a later import may update it', () => {
    const result = importSecrets(dir, {
      POSTGRES_PASSWORD: 'old-db-password',
      JWT_SECRET: 'j'.repeat(48),
      VL_MASTER_KEY: Buffer.alloc(32, 7).toString('base64'),
    });
    expect(result.written.sort()).toEqual(['jwt_secret', 'master_key', 'postgres_password']);
    expect(readSecretFile(dir, 'postgres_password')).toBe('old-db-password');

    // An earlier import is the user's own value, not one this role invented:
    // a correction must be possible.
    const second = importSecrets(dir, { POSTGRES_PASSWORD: 'corrected-db-password' });
    expect(second.replaced).toEqual(['postgres_password']);
    expect(second.skipped).toEqual([]);
    expect(readSecretFile(dir, 'postgres_password')).toBe('corrected-db-password');
  });

  it('refuses a master key that is not 32 base64 bytes', () => {
    expect(() => importSecrets(dir, { VL_MASTER_KEY: 'a'.repeat(32) })).toThrow(/32 bytes/);
  });

  it('never replaces a value generate created: that value exists nowhere else', () => {
    generateSecrets(dir, false);
    const before = readSecretFile(dir, 'postgres_password');

    const result = importSecrets(dir, {
      POSTGRES_PASSWORD: 'from-an-old-env',
      JWT_SECRET: 'j'.repeat(48),
      VL_MASTER_KEY: Buffer.alloc(32, 7).toString('base64'),
    });

    expect(result.written).toEqual([]);
    expect(result.replaced).toEqual([]);
    expect(result.skipped.sort()).toEqual(['jwt_secret', 'master_key', 'postgres_password']);
    expect(readSecretFile(dir, 'postgres_password')).toBe(before);
  });

  it('replaces the published defaults generate adopted (the wrong-order upgrade)', () => {
    // `up` before `import`: pgdata exists, the volume is empty, so generate
    // adopts the v1.2.0 published values — and migrate then fails with 28P01.
    // The warning's own remedy has to work from here.
    const adopted = generateSecrets(dir, true);
    expect(adopted.usedPublishedDefaults).toBe(true);
    expect(readSecretFile(dir, 'postgres_password')).toBe(PUBLISHED_DEFAULTS.POSTGRES_PASSWORD);

    const mine = {
      POSTGRES_PASSWORD: 'the-password-this-cluster-was-created-with',
      JWT_SECRET: 'j'.repeat(48),
      VL_MASTER_KEY: Buffer.alloc(32, 9).toString('base64'),
    };
    const result = importSecrets(dir, mine);

    expect(result.replaced.sort()).toEqual(['jwt_secret', 'master_key', 'postgres_password']);
    expect(result.skipped).toEqual([]);
    expect(readSecretFile(dir, 'postgres_password')).toBe(mine.POSTGRES_PASSWORD);
    expect(readSecretFile(dir, 'jwt_secret')).toBe(mine.JWT_SECRET);
  });

  it('replaces a published default in a volume written before the origin record', () => {
    // Every install that already ran the wrong order has no `origin` file.
    writeSecretFile(dir, 'postgres_password', PUBLISHED_DEFAULTS.POSTGRES_PASSWORD);
    writeSecretFile(dir, 'jwt_secret', PUBLISHED_DEFAULTS.JWT_SECRET);
    writeSecretFile(dir, 'master_key', PUBLISHED_DEFAULTS.VL_MASTER_KEY);
    expect(fs.existsSync(path.join(dir, 'origin'))).toBe(false);

    const result = importSecrets(dir, {
      POSTGRES_PASSWORD: 'mine',
      JWT_SECRET: 'mine'.repeat(12),
      VL_MASTER_KEY: Buffer.alloc(32, 3).toString('base64'),
    });

    expect(result.replaced.sort()).toEqual(['jwt_secret', 'master_key', 'postgres_password']);
    expect(readSecretFile(dir, 'postgres_password')).toBe('mine');
  });

  it('never replaces a rotated value', async () => {
    generateSecrets(dir, false);
    await rotateSecrets(dir, async () => undefined);
    const rotated = readSecretFile(dir, 'postgres_password');

    const result = importSecrets(dir, { POSTGRES_PASSWORD: 'stale-env-value' });

    expect(result.replaced).toEqual([]);
    expect(result.skipped).toEqual(['postgres_password']);
    expect(readSecretFile(dir, 'postgres_password')).toBe(rotated);
  });
});

describe('secrets rotate', () => {
  it('ALTERs the role first, then replaces all three and bumps the key version', async () => {
    generateSecrets(dir, false);
    const oldMaster = readSecretFile(dir, 'master_key')!;
    const oldJwt = readSecretFile(dir, 'jwt_secret')!;
    let altered = '';
    const result = await rotateSecrets(dir, async (pw) => {
      altered = pw;
    });
    expect(altered).toMatch(/^[0-9a-f]{48}$/);
    expect(readSecretFile(dir, 'postgres_password')).toBe(altered);
    expect(readSecretFile(dir, 'jwt_secret')).not.toBe(oldJwt);
    expect(readSecretFile(dir, 'master_key')).not.toBe(oldMaster);
    expect(result.masterKeyVersion).toBe(2);
    expect(currentKeyVersion(dir)).toBe(2);
    // The old key stays available so existing envelopes still decrypt.
    expect(readSecretFile(dir, 'master_key_v1')).toBe(oldMaster);
    expect(previousKeys(dir)).toEqual([`v1:${oldMaster}`]);
  });

  it('does not write anything when the database refuses the new password', async () => {
    generateSecrets(dir, false);
    const before = readSecretFile(dir, 'postgres_password');
    await expect(
      rotateSecrets(dir, async () => {
        throw new Error('ALTER ROLE failed');
      }),
    ).rejects.toThrow(/ALTER ROLE failed/);
    expect(readSecretFile(dir, 'postgres_password')).toBe(before);
    expect(currentKeyVersion(dir)).toBe(1);
  });

  it('rotates only the database password on request', async () => {
    generateSecrets(dir, false);
    const oldJwt = readSecretFile(dir, 'jwt_secret');
    const oldMaster = readSecretFile(dir, 'master_key');
    await rotateDatabasePassword(dir, async () => undefined);
    expect(readSecretFile(dir, 'jwt_secret')).toBe(oldJwt);
    expect(readSecretFile(dir, 'master_key')).toBe(oldMaster);
  });
});

describe('secret files', () => {
  it('never overwrites through writeSecretFile', () => {
    writeSecretFile(dir, 'jwt_secret', 'first');
    expect(() => writeSecretFile(dir, 'jwt_secret', 'second')).toThrow();
    expect(readSecretFile(dir, 'jwt_secret')).toBe('first');
  });
});
