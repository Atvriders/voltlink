// entrypoint-secrets.test.mts — the secrets volume is read by every serving
// role, and the way it is read has already cost a release candidate once.
//
// Run 47268647287 reached the image job with the §2 secrets rework in place and
// found worker and scheduler in a restart loop:
//
//   [voltlink] worker fatal: Error: VL_MASTER_KEYS entry "version:1" must look
//   like v1:<base64>.
//
// The entrypoint built the previous-key ring from `"$secrets_dir"/master_key_v*`
// — which also matches `master_key_version`, the file that holds the *number* of
// the active key. `n="${f##*_v}"` turned that name into "ersion", so the ring
// became "v1:<key>,version:1" and every serving role refused to boot. Nothing
// caught it because nothing had ever run the entrypoint outside the image.
//
// This test runs the real script with a stub `node` on PATH and asserts the
// environment it exports, so the glob, the version file, the ring format and the
// database URL are all pinned without Docker.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { renderCompose } from './compose-render.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const entrypoint = `${repo}docker/entrypoint.sh`;
const healthcheck = `${repo}docker/healthcheck.sh`;
const envLib = `${repo}docker/env-from-secrets.sh`;

// Stand-ins for the four files `secrets generate` writes plus one rotated key.
// Built, never written out: a base64 literal assigned to a name containing
// "KEY" is indistinguishable from a leaked key to gitleaks' generic-api-key
// rule, and the scanner runs over the whole history. These are made-up words.
const b64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');
const JWT = 'a'.repeat(64);
const MASTER = b64('not-a-real-master-key-just-a-fixture');
const OLD_KEY_1 = b64('older-master-key-fixture-one');
const PG_PASSWORD = 'c'.repeat(48);

interface RunResult {
  status: number | null;
  env: Record<string, string>;
  argv: string[];
  stdout: string;
  stderr: string;
}

/**
 * Boots `script` with `argv` against a temp secrets volume and returns the
 * environment and argument list the stub `node` was given.
 */
function run(
  script: string,
  argv: string[],
  files: Record<string, string>,
  extraEnv: Record<string, string> = {},
): RunResult {
  const root = mkdtempSync(join(tmpdir(), 'voltlink-entrypoint-'));
  const secrets = join(root, 'secrets');
  const appDir = join(root, 'app');
  const bin = join(root, 'bin');
  const out = join(root, 'env.out');
  const argsOut = join(root, 'args.out');
  const roleFile = join(root, 'role');
  mkdirSync(secrets, { recursive: true });
  mkdirSync(appDir, { recursive: true });
  mkdirSync(bin, { recursive: true });
  for (const [name, value] of Object.entries(files)) {
    writeFileSync(join(secrets, name), value, { mode: 0o400 });
  }

  // The stub stands in for `node dist/<role>.cjs` (entrypoint) and for
  // `node /app/healthcheck-probe.mjs` (healthcheck): it records the environment
  // and argv it was handed and exits without starting anything.
  const nodeStub = join(bin, 'node');
  writeFileSync(
    nodeStub,
    `#!/bin/sh\nenv > '${out}'\nprintf '%s\\n' "$@" > '${argsOut}'\nexit 0\n`,
  );
  chmodSync(nodeStub, 0o755);

  const res = spawnSync('sh', [script, ...argv], {
    encoding: 'utf8',
    env: {
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      HOME: root,
      SECRETS_DIR: secrets,
      VOLTLINK_ENV_LIB: envLib,
      VOLTLINK_ROLE_FILE: roleFile,
      VOLTLINK_APP_DIR: appDir,
      ...extraEnv,
    },
  });

  const read = (path: string): string => {
    const r = spawnSync('cat', [path], { encoding: 'utf8' });
    return r.status === 0 ? (r.stdout ?? '') : '';
  };
  const env: Record<string, string> = {};
  if (res.status === 0) {
    for (const line of read(out).split('\n')) {
      const i = line.indexOf('=');
      if (i > 0) env[line.slice(0, i)] = line.slice(i + 1);
    }
  }
  const argLines = read(argsOut).split('\n').filter(Boolean);
  return {
    status: res.status,
    env,
    argv: argLines,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

const boot = (
  role: string,
  files: Record<string, string>,
  extraEnv: Record<string, string> = {},
): RunResult => run(entrypoint, [role], files, extraEnv);

const freshVolume = {
  jwt_secret: JWT,
  master_key: MASTER,
  master_key_version: '1',
  postgres_password: PG_PASSWORD,
};

describe('docker/entrypoint.sh — the secrets volume', () => {
  it('reads the three secrets and assembles the database URL', () => {
    const { env, stderr } = boot('web', freshVolume);
    expect(stderr).toBe('');
    expect(env.JWT_SECRET).toBe(JWT);
    expect(env.VL_MASTER_KEY).toBe(MASTER);
    expect(env.VL_MASTER_KEY_VERSION).toBe('1');
    expect(env.DATABASE_URL).toBe(`postgresql://voltlink:${PG_PASSWORD}@postgres:5432/voltlink`);
    // A fresh volume has no earlier key: no ring at all, not an empty one.
    expect(env.VL_MASTER_KEYS).toBeUndefined();
  });

  it('never puts master_key_version into the previous-key ring', () => {
    // The regression: `master_key_v*` matched `master_key_version`, so the ring
    // carried "version:1" and validateEnv rejected it in every serving role.
    const { env } = boot('worker', freshVolume);
    expect(env.VL_MASTER_KEYS).toBeUndefined();
  });

  it('builds the ring from numbered keys only, in filename order', () => {
    const { env } = boot('scheduler', {
      ...freshVolume,
      master_key_version: '2',
      master_key_v1: OLD_KEY_1,
    });
    expect(env.VL_MASTER_KEY_VERSION).toBe('2');
    expect(env.VL_MASTER_KEYS).toBe(`v1:${OLD_KEY_1}`);
    for (const entry of (env.VL_MASTER_KEYS ?? '').split(',').filter(Boolean)) {
      // Exactly what core/env.ts parseRing accepts: v<digits>:<base64>.
      expect(entry).toMatch(/^v\d+:[A-Za-z0-9+/]+={0,2}$/);
    }
  });

  it('keeps every previous key when several rotations have happened', () => {
    const second = b64('older-master-key-fixture-two');
    const { env } = boot('web', {
      ...freshVolume,
      master_key_version: '3',
      master_key_v1: OLD_KEY_1,
      master_key_v2: second,
    });
    expect(env.VL_MASTER_KEY_VERSION).toBe('3');
    expect(env.VL_MASTER_KEYS).toBe(`v1:${OLD_KEY_1},v2:${second}`);
  });

  it('leaves an explicitly provided value alone', () => {
    const { env } = boot('web', freshVolume, {
      JWT_SECRET: 'from-the-environment-not-the-file',
      VL_MASTER_KEYS: 'v9:ZXhwbGljaXQ=',
    });
    expect(env.JWT_SECRET).toBe('from-the-environment-not-the-file');
    expect(env.VL_MASTER_KEYS).toBe('v9:ZXhwbGljaXQ=');
  });

  it('does not read the volume for the role that writes it', () => {
    const { env } = boot('secrets', freshVolume);
    expect(env.JWT_SECRET).toBeUndefined();
    expect(env.VL_MASTER_KEY).toBeUndefined();
    expect(env.DATABASE_URL).toBeUndefined();
  });

  it('uses VOLTLINK_DATABASE_URL for an external database (review 2.8)', () => {
    // The compose file advertises VOLTLINK_DATABASE_URL as "an external
    // database instead of the bundled one", and core/db.ts, Prisma and the
    // healthcheck probe all read DATABASE_URL. Nothing copied it, so setting
    // it used to leave the app with no database at all.
    const { env } = boot('web', freshVolume, {
      VOLTLINK_DATABASE_URL: 'postgresql://elsewhere:5432/voltlink',
    });
    expect(env.DATABASE_URL).toBe('postgresql://elsewhere:5432/voltlink');
  });

  it('lets an explicit DATABASE_URL win over both sources', () => {
    const { env } = boot('web', freshVolume, {
      DATABASE_URL: 'postgresql://explicit:5432/voltlink',
      VOLTLINK_DATABASE_URL: 'postgresql://elsewhere:5432/voltlink',
    });
    expect(env.DATABASE_URL).toBe('postgresql://explicit:5432/voltlink');
  });
});

describe('docker/healthcheck.sh — the probe sees the same environment', () => {
  // Docker starts the healthcheck as a SIBLING of the role, so anything the
  // entrypoint exports into the role is invisible here. That is how worker and
  // scheduler stayed "unhealthy, fails=3" in run 47273774507 while both were
  // running: healthcheck-probe.mjs reads process.env.DATABASE_URL, which §2 had
  // moved from the compose file into the entrypoint's own process.
  it('hands the worker probe the database URL the entrypoint would assemble', () => {
    const { status, env } = run(healthcheck, ['worker'], freshVolume);
    expect(status).toBe(0);
    const url = `postgresql://voltlink:${PG_PASSWORD}@postgres:5432/voltlink`;
    expect(env.DATABASE_URL).toBe(url);
    // and the rest of the derivation comes along, since it is one code path
    expect(env.JWT_SECRET).toBe(JWT);
    expect(env.VL_MASTER_KEY).toBe(MASTER);
  });

  it('reads the role the entrypoint left behind, not a guess', () => {
    const { env } = run(healthcheck, ['scheduler'], freshVolume);
    expect(env.DATABASE_URL).toBeDefined();
  });

  it('does not probe (and does not need the volume) for a role that only exits', () => {
    const { status } = run(healthcheck, ['migrate'], {});
    expect(status).toBe(0);
  });
});

describe('`docker compose run --rm secrets <subcommand>`', () => {
  // `run` REPLACES the service's command. Without the role pinned in the
  // service's entrypoint, `secrets rotate` arrives as the entrypoint's first
  // argument — the ROLE — and exits 64 with "unknown role 'rotate'". Six
  // documents promise that command; nothing ran it, because nothing ran the
  // entrypoint outside the image.
  it('reaches the CLI as a subcommand, not as a role', () => {
    const { status, argv } = run(entrypoint, ['secrets', 'rotate'], freshVolume);
    expect(status).toBe(0);
    expect(argv).toEqual(['dist/cli/secrets.cjs', 'rotate']);
  });

  it('still defaults a bare boot of the service to generate', () => {
    const { argv } = run(entrypoint, ['secrets'], freshVolume);
    expect(argv).toEqual(['dist/cli/secrets.cjs', 'generate']);
  });

  it('is pinned by the compose file, so `run` cannot turn a subcommand into a role', () => {
    const out = renderCompose([`${repo}docker-compose.yml`], { env: {} });
    const secrets = out.services.secrets!;
    // entrypoint + command is exactly the argv the container gets
    const entrypointArgv = secrets.entrypoint as string[];
    expect(entrypointArgv.at(-1)).toBe('secrets');
    expect(entrypointArgv[0]).toBe('/usr/bin/tini');
    expect(entrypointArgv).toContain('/usr/local/bin/voltlink-entrypoint');
  });
});
