// `secrets` role — the one-shot service that owns the secrets volume.
//
// VoltLink's install path keeps no secret in a compose file and needs no .env:
// this role creates the three secrets on first start and never prints them.
//
//   generate          (default) create what is missing, never overwrite
//   import            take the three from the environment (one-time .env move)
//   rotate            new database password (ALTER ROLE), new master key as the
//                     next version (old key kept), new JWT secret
//   rotate-postgres   only the database password
//
// Files, all 0400 and owned by the app uid (root may still read them, which is
// how the postgres entrypoint picks up its password):
//
//   postgres_password    hex, 24 random bytes
//   jwt_secret           hex, 32 random bytes
//   master_key           standard base64 of 32 random bytes
//   master_key_version   decimal, the active VL_MASTER_KEY_VERSION
//   master_key_v<N>      previous master keys, kept for decryption
//
// An install that already has a database but no secrets volume (it ran on the
// v1.1.x published defaults) gets those defaults written instead, with a loud
// warning: the database must still open. The web role then refuses to boot
// off-localhost until `rotate` has run.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PUBLISHED_DEFAULTS, PUBLISHED_DEFAULT_SETS } from '../core/publishedDefaults';

export const APP_UID = 10001;
export const SECRETS_DIR = process.env.SECRETS_DIR || '/run/voltlink/secrets';
export const PGDATA_DIR = process.env.PGDATA_DIR || '/var/lib/postgresql/data';

export type SecretName = 'postgres_password' | 'jwt_secret' | 'master_key';
export const SECRET_FILES: SecretName[] = ['postgres_password', 'jwt_secret', 'master_key'];

const FILE_MODE = 0o400;
const DEFAULT_VERSION = 1;

export function hex(bytes: number): string {
  return crypto.randomBytes(bytes).toString('hex');
}

/** 32 random bytes in standard base64 — what VL_MASTER_KEY expects. */
export function base64Key(): string {
  return crypto.randomBytes(32).toString('base64');
}

/** Writes a secret file without ever letting another uid read it. */
export function writeSecretFile(dir: string, name: string, value: string): void {
  const target = path.join(dir, name);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // 'wx' refuses to clobber: a concurrent or repeated run can never replace a
  // live key, and callers that DO want rotation remove the file explicitly.
  const fd = fs.openSync(target, 'wx', FILE_MODE);
  try {
    fs.writeSync(fd, value);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(target, FILE_MODE);
  try {
    fs.chownSync(target, APP_UID, APP_UID);
  } catch {
    // Not root (tests, a developer run): mode 0400 still keeps it private.
  }
}

export function readSecretFile(dir: string, name: string): string | null {
  try {
    return fs.readFileSync(path.join(dir, name), 'utf8').trim();
  } catch {
    return null;
  }
}

export function replaceSecretFile(dir: string, name: string, value: string): void {
  const existing = path.join(dir, name);
  fs.rmSync(existing, { force: true });
  writeSecretFile(dir, name, value);
}

/** True when the pgdata volume already holds an initialised cluster. */
export function databaseExists(pgdata = PGDATA_DIR): boolean {
  return fs.existsSync(path.join(pgdata, 'PG_VERSION'));
}

export interface GenerateResult {
  created: SecretName[];
  /** True when the published defaults had to be used (database already there). */
  usedPublishedDefaults: boolean;
  alreadyPresent: SecretName[];
}

/**
 * Creates the three secrets when the volume is empty. Never overwrites: a
 * second start is a no-op, which is what makes `up` safe to repeat.
 */
export function generateSecrets(dir: string, databaseAlreadyExists: boolean): GenerateResult {
  const alreadyPresent = SECRET_FILES.filter((n) => readSecretFile(dir, n) !== null);
  const missing = SECRET_FILES.filter((n) => !alreadyPresent.includes(n));
  if (missing.length === 0) {
    writeVersionFileIfMissing(dir, DEFAULT_VERSION);
    return { created: [], usedPublishedDefaults: false, alreadyPresent };
  }

  // A database that predates the secrets volume was created with one of the
  // published sets. Wiping it is not an option and the volume is empty, so
  // adopt the v1.2.0 values to keep the data reachable, and say so loudly.
  // (A v1.1.x install should have used `import` from its .env instead — its
  // password is 32 hex chars and cannot be told apart from v1.2.0's 48 in
  // pgdata, which stores only a hash.)
  const adoptPublished = databaseAlreadyExists && alreadyPresent.length === 0;
  const values: Record<SecretName, string> = adoptPublished
    ? {
        postgres_password: PUBLISHED_DEFAULTS.POSTGRES_PASSWORD,
        jwt_secret: PUBLISHED_DEFAULTS.JWT_SECRET,
        master_key: PUBLISHED_DEFAULTS.VL_MASTER_KEY,
      }
    : {
        postgres_password: hex(24),
        jwt_secret: hex(32),
        master_key: base64Key(),
      };

  for (const name of missing) writeSecretFile(dir, name, values[name]);
  for (const name of missing) recordOrigin(dir, name, adoptPublished ? 'adopted' : 'generated');
  writeVersionFileIfMissing(dir, DEFAULT_VERSION);

  if (adoptPublished) {
    console.warn(
      '[voltlink] WARNING: a database already exists but the secrets volume is\n' +
        `[voltlink] empty, so the published ${PUBLISHED_DEFAULTS.release} default secrets were\n` +
        '[voltlink] written to it: that is the only password it can open with.\n' +
        '[voltlink] The web role will refuse to start off-localhost until they are\n' +
        '[voltlink] replaced:  docker compose run --rm secrets rotate\n' +
        '[voltlink] If this install predates v1.2.0, stop, then import the values\n' +
        '[voltlink] from its old .env instead:\n' +
        '[voltlink]   docker compose run --rm -e POSTGRES_PASSWORD=... \\\n' +
        '[voltlink]     -e JWT_SECRET=... -e VL_MASTER_KEY=... secrets import',
    );
  }
  return { created: missing, usedPublishedDefaults: adoptPublished, alreadyPresent };
}

function writeVersionFileIfMissing(dir: string, version: number): void {
  if (readSecretFile(dir, 'master_key_version') === null) {
    writeSecretFile(dir, 'master_key_version', String(version));
  }
}

export function currentKeyVersion(dir: string): number {
  const raw = readSecretFile(dir, 'master_key_version');
  const n = Number(raw);
  return raw !== null && Number.isInteger(n) && n >= 1 ? n : DEFAULT_VERSION;
}

/** Previous master keys as `v<N>:<base64>` entries, for VL_MASTER_KEYS. */
export function previousKeys(dir: string): string[] {
  const entries: string[] = [];
  for (const name of fs.readdirSync(dir)) {
    const m = name.match(/^master_key_v(\d+)$/);
    if (!m) continue;
    const value = readSecretFile(dir, name);
    if (value) entries.push(`v${m[1]}:${value}`);
  }
  return entries.sort();
}

export interface ImportResult {
  written: SecretName[];
  replaced: SecretName[];
  skipped: SecretName[];
}

/**
 * Where a secret file came from. The point is `import`: it is a one-time move
 * of a *user's* values, so it may overwrite a value this role guessed (an
 * adopted published default) or an earlier import — but never one that
 * `generate` or `rotate` created, because that value exists nowhere else and
 * overwriting it locks the install out of its own database.
 *
 * Without this, running `up` before `import` (which UPGRADING used to tell
 * everyone to do) left the volume holding the adopted v1.2.0 defaults, and the
 * warning's own remedy answered "kept existing" for all three.
 */
export type SecretOrigin = 'generated' | 'adopted' | 'imported' | 'rotated';
export const ORIGIN_FILE = 'origin';

export function readOrigins(dir: string): Map<string, SecretOrigin> {
  const origins = new Map<string, SecretOrigin>();
  const raw = readSecretFile(dir, ORIGIN_FILE);
  if (!raw) return origins;
  for (const line of raw.split('\n')) {
    const [name, origin] = line.split('=');
    if (name && origin) origins.set(name.trim(), origin.trim() as SecretOrigin);
  }
  return origins;
}

export function recordOrigin(dir: string, name: SecretName, origin: SecretOrigin): void {
  const origins = readOrigins(dir);
  origins.set(name, origin);
  const body = [...origins.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([n, o]) => `${n}=${o}`)
    .join('\n');
  replaceSecretFile(dir, ORIGIN_FILE, body);
}

/**
 * True when `import` may overwrite this file: it holds a value this role
 * guessed (adopted published defaults) or an earlier import, and never a
 * generated or rotated value.
 *
 * A volume written before this record existed has no origin file, so fall back
 * to recognising the published defaults by value — that is exactly what
 * `generate` adopts when it finds a database and no secrets.
 */
export function importMayReplace(dir: string, name: SecretName, current: string | null): boolean {
  const origin = readOrigins(dir).get(name);
  if (origin) return origin === 'adopted' || origin === 'imported';
  if (current === null) return true;
  return isPublishedDefault(name, current);
}

function isPublishedDefault(name: SecretName, value: string): boolean {
  const key =
    name === 'postgres_password'
      ? 'POSTGRES_PASSWORD'
      : name === 'jwt_secret'
        ? 'JWT_SECRET'
        : 'VL_MASTER_KEY';
  return PUBLISHED_DEFAULT_SETS.some((set) => set[key] === value);
}

/** One-time migration from a v1.1.x `.env`; the values arrive as env vars. */
export function importSecrets(dir: string, source: Partial<Record<string, string>>): ImportResult {
  const written: SecretName[] = [];
  const replaced: SecretName[] = [];
  const skipped: SecretName[] = [];
  const mapping: Record<SecretName, string | undefined> = {
    postgres_password: source.POSTGRES_PASSWORD,
    jwt_secret: source.JWT_SECRET,
    master_key: source.VL_MASTER_KEY,
  };
  for (const name of SECRET_FILES) {
    const value = mapping[name]?.trim();
    if (!value) continue;
    if (name === 'master_key' && Buffer.from(value, 'base64').length !== 32) {
      throw new Error('VL_MASTER_KEY must be 32 bytes when base64-decoded; nothing was imported.');
    }
    const current = readSecretFile(dir, name);
    if (current !== null) {
      if (!importMayReplace(dir, name, current)) {
        skipped.push(name);
        continue;
      }
      if (current === value) {
        recordOrigin(dir, name, 'imported');
        continue;
      }
      replaceSecretFile(dir, name, value);
      recordOrigin(dir, name, 'imported');
      replaced.push(name);
      continue;
    }
    writeSecretFile(dir, name, value);
    recordOrigin(dir, name, 'imported');
    written.push(name);
  }
  if (readSecretFile(dir, 'master_key_version') === null) {
    writeSecretFile(dir, 'master_key_version', String(DEFAULT_VERSION));
  }
  return { written, replaced, skipped };
}

export interface RotateResult {
  databasePassword: boolean;
  masterKeyVersion: number;
  jwtSecret: boolean;
}

/**
 * Replaces all three secrets. The database password is changed with ALTER ROLE
 * first, so the file and the cluster never disagree: a failure there aborts
 * before anything is written.
 */
export async function rotateSecrets(
  dir: string,
  alterRole: (newPassword: string) => Promise<void>,
): Promise<RotateResult> {
  const newPassword = hex(24);
  await alterRole(newPassword);
  replaceSecretFile(dir, 'postgres_password', newPassword);
  recordOrigin(dir, 'postgres_password', 'rotated');

  const oldVersion = currentKeyVersion(dir);
  const oldKey = readSecretFile(dir, 'master_key');
  if (oldKey) writeSecretFile(dir, `master_key_v${oldVersion}`, oldKey);
  replaceSecretFile(dir, 'master_key', base64Key());
  recordOrigin(dir, 'master_key', 'rotated');
  const newVersion = oldVersion + 1;
  replaceSecretFile(dir, 'master_key_version', String(newVersion));

  replaceSecretFile(dir, 'jwt_secret', hex(32));
  recordOrigin(dir, 'jwt_secret', 'rotated');
  return { databasePassword: true, masterKeyVersion: newVersion, jwtSecret: true };
}

/** Only the database password: ALTER ROLE, then the file. */
export async function rotateDatabasePassword(
  dir: string,
  alterRole: (newPassword: string) => Promise<void>,
): Promise<void> {
  const newPassword = hex(24);
  await alterRole(newPassword);
  replaceSecretFile(dir, 'postgres_password', newPassword);
  recordOrigin(dir, 'postgres_password', 'rotated');
}

async function alterRoleWithPassword(newPassword: string): Promise<void> {
  // Imported lazily: this is the only path that needs a database, and the role
  // must work (generate/import) before postgres is reachable.
  const { Client } = await import('pg');
  const current =
    readSecretFile(SECRETS_DIR, 'postgres_password') ?? PUBLISHED_DEFAULTS.POSTGRES_PASSWORD;
  const client = new Client({
    host: process.env.POSTGRES_HOST || 'postgres',
    port: Number(process.env.POSTGRES_PORT || 5432),
    user: 'voltlink',
    password: current,
    database: process.env.POSTGRES_DB || 'voltlink',
  });
  await client.connect();
  try {
    // Identifiers and literals are fixed/escaped here: the password is hex.
    await client.query(`ALTER ROLE voltlink WITH PASSWORD '${newPassword}'`);
  } finally {
    await client.end();
  }
}

async function main(): Promise<void> {
  const mode = process.argv[2] || 'generate';
  switch (mode) {
    case 'generate': {
      const result = generateSecrets(SECRETS_DIR, databaseExists());
      const summary = result.usedPublishedDefaults
        ? 'adopted the published defaults (database present, secrets volume empty)'
        : result.created.length === 0
          ? 'secrets already present, nothing written'
          : `created ${result.created.join(', ')}`;
      console.log(`[voltlink] secrets: ${summary}`);
      return;
    }
    case 'import': {
      const result = importSecrets(SECRETS_DIR, process.env);
      // This line is what an operator reads while recovering from a wrong-order
      // upgrade, so it says what happened rather than "imported nothing" next
      // to a list of three values that were just replaced.
      const parts: string[] = [];
      if (result.written.length > 0) parts.push(`imported ${result.written.join(', ')}`);
      if (result.replaced.length > 0)
        parts.push(`replaced the adopted defaults for ${result.replaced.join(', ')}`);
      if (result.skipped.length > 0)
        parts.push(`kept the live values ${result.skipped.join(', ')}`);
      console.log(
        `[voltlink] secrets: ${parts.length > 0 ? parts.join('; ') : 'nothing to import'}`,
      );
      if (result.skipped.length > 0) {
        console.log(
          '[voltlink] those values were created here and exist nowhere else, so import ' +
            'keeps them. To change them deliberately, use: docker compose run --rm secrets rotate',
        );
      }
      return;
    }
    case 'rotate': {
      const result = await rotateSecrets(SECRETS_DIR, alterRoleWithPassword);
      console.log(
        `[voltlink] secrets: rotated the database password, JWT_SECRET and ` +
          `VL_MASTER_KEY (now version ${result.masterKeyVersion}); everyone is signed out. ` +
          'Recreate the app roles so they pick the new values up: ' +
          'docker compose up -d --wait --force-recreate',
      );
      return;
    }
    case 'rotate-postgres': {
      await rotateDatabasePassword(SECRETS_DIR, alterRoleWithPassword);
      console.log(
        '[voltlink] secrets: rotated the database password; recreate the app roles: ' +
          'docker compose up -d --wait --force-recreate',
      );
      return;
    }
    default:
      console.error(
        `[voltlink] unknown secrets mode '${mode}' (generate|import|rotate|rotate-postgres)`,
      );
      process.exit(64);
  }
}

if (process.argv[1] && /cli[/\\]secrets/.test(process.argv[1])) {
  main().catch((err: unknown) => {
    console.error(`[voltlink] secrets fatal: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
