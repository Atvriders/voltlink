// compose-render.test.mts — C3: the compose renderer must model VoltLink's
// files (anchors, merges, include, multi-file overlays and the interpolation
// forms Compose still supports for fixtures).
//
// v1.2.0 changed the production file: docker-compose.yml is self-contained and
// holds literal values, so most of these tests pin the NEW contract — no
// interpolation, the shipped secrets present, the shim rendering the same
// services — while the model's interpolation support stays pinned for the
// overlays and the test fixtures.
import { fileURLToPath } from 'node:url';
import { unlinkSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { renderCompose } from './compose-render.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const production = `${repo}docker-compose.yml`;
const shim = `${repo}compose.production.yml`;
const buildOverlay = `${repo}docker-compose.build.yml`;
const ciOverlay = `${repo}docker-compose.ci.yml`;

const ROLES = ['migrate', 'web', 'worker', 'scheduler', 'status'];

describe('compose-render (C3)', () => {
  it('resolves anchors and merges: every role inherits the shared app environment', () => {
    const out = renderCompose([production], { env: {} });
    for (const role of ['migrate', 'web', 'worker', 'scheduler']) {
      const svc = out.services[role]!;
      expect(svc, role).toBeDefined();
      expect(svc.environment.NODE_ENV, role).toBe('production');
      expect(svc.environment.VL_QUEUE_PREFIX, role).toBe('voltlink');
      expect(svc.environment.REDIS_URL, role).toBe('redis://redis:6379');
    }
    expect(out.services.web!.environment.VL_ROLE).toBe('web');
  });

  it('renders NO secret and wires the secrets volume instead', () => {
    const out = renderCompose([production], { env: {} });
    const web = out.services.web!.environment;
    for (const key of ['POSTGRES_PASSWORD', 'JWT_SECRET', 'VL_MASTER_KEY', 'DATABASE_URL']) {
      expect(web[key], `${key} must not be in the file`).toBeUndefined();
    }
    // The password only exists as a file, owned by the one-shot writer.
    expect(out.services.postgres!.environment.POSTGRES_PASSWORD_FILE).toBe(
      '/run/voltlink/secrets/postgres_password',
    );
    expect(out.services.postgres!.environment.POSTGRES_PASSWORD).toBeUndefined();
    expect(out.services.secrets!.environment.VL_ROLE).toBe('secrets');
    for (const role of ['migrate', 'web', 'worker', 'scheduler']) {
      const mounts = out.services[role]!.volumes ?? [];
      expect(
        mounts.some((v) => String(v).startsWith('secrets:')),
        role,
      ).toBe(true);
    }
  });

  it('nothing in the production file is interpolated, so an env file cannot change it', () => {
    const withEnv = renderCompose([production], {
      env: { PUBLIC_URL: 'https://evil.example.com', JWT_SECRET: 'x'.repeat(64) },
    });
    const without = renderCompose([production], { env: {} });
    expect(withEnv.services.web!.environment).toEqual(without.services.web!.environment);
    expect(without.services.web!.environment.PUBLIC_URL).toBe('https://voltlink.example.com');
  });

  it('ships the documented client-facing defaults', () => {
    const out = renderCompose([production], { env: {} });
    const web = out.services.web!.environment;
    expect(web.TRUST_PROXY).toBe('1');
    expect(web.VL_ALLOW_INSECURE_HTTP).toBe('false');
    expect(web.VL_WEBAUTHN_RP_ID).toBe('');
    // The master-key ring is the entrypoint's, read from the volume.
    expect(web.VL_MASTER_KEY_VERSION).toBeUndefined();
    expect(web.VL_MASTER_KEYS).toBeUndefined();
  });

  it('the shim renders exactly the same services as the production file', () => {
    const a = renderCompose([shim], { env: {} });
    const b = renderCompose([production], { env: {} });
    expect(Object.keys(a.services).sort()).toEqual(Object.keys(b.services).sort());
    expect(a.services.web!.environment).toEqual(b.services.web!.environment);
    expect(a.services.web!.ports).toEqual(b.services.web!.ports);
  });

  it('supports every interpolation form (overlays and fixtures still use it)', () => {
    const file = `${repo}scripts/compose-render.test-fixture.yml`;
    writeFileSync(
      file,
      [
        'services:',
        '  probe:',
        '    environment:',
        "      UNUSED: '${MISSING:-def}'",
        "      SET: '${SET_ME:-def}'",
        "      EMPTY: '${EMPTY_ME:-def}'",
        '      A: "cost $$5"',
        '',
      ].join('\n'),
    );
    try {
      const out = renderCompose([file], {
        env: { SET_ME: 'value', EMPTY_ME: '' },
        envFile: undefined,
      });
      const e = out.services.probe!.environment;
      expect(e.UNUSED).toBe('def'); // unset -> default
      expect(e.SET).toBe('value'); // set -> value
      expect(e.EMPTY).toBe('def'); // empty -> default (compose semantics)
      expect(e.A).toBe('cost $5'); // $$ escape
    } finally {
      unlinkSync(file);
    }
  });

  it('still throws for a `${VAR:?msg}` fail-fast (the model keeps the form)', () => {
    const file = `${repo}scripts/compose-render.test-fixture.yml`;
    writeFileSync(file, "services:\n  probe:\n    environment:\n      A: '${REQ:?need REQ}'\n");
    try {
      expect(() => renderCompose([file], { env: {} })).toThrow(/Required variable REQ is not set/);
    } finally {
      unlinkSync(file);
    }
  });

  it('merges multiple -f files: the build overlay swaps in a local build', () => {
    const out = renderCompose([production, buildOverlay], { env: {} });
    expect(out.services.web!.build).toBe('.');
    expect(out.services.web!.image).toBe('voltlink:local');
    expect(out.services.web!.environment.VL_ROLE).toBe('web');
    expect(out.services.postgres!.image).toBe('postgres:17-alpine');
  });

  it('merges the CI overlay: image swap plus the CI-only values as an override', () => {
    const out = renderCompose([production, ciOverlay], { env: {} });
    expect(out.services.web!.image).toBe('voltlink:ci');
    expect(out.services.web!.environment.PUBLIC_URL).toBe('http://localhost:3110');
    expect(out.services.web!.environment.TRUST_PROXY).toBe('false');
    // Untouched keys survive the overlay.
    expect(out.services.web!.environment.NODE_ENV).toBe('production');
  });

  it('every role carries every ENV_SPEC key, minus those the entrypoint injects', async () => {
    const { ENV_KEYS } = await import('../apps/api/src/core/env-spec');
    const out = renderCompose([production], { env: {}, profiles: ['status'] });
    // These five are never in the file: the entrypoint reads them from the
    // secrets volume (or the operator sets VOLTLINK_DATABASE_URL for an
    // external database).
    const injected = new Set([
      'DATABASE_URL',
      'JWT_SECRET',
      'VL_MASTER_KEY',
      'VL_MASTER_KEYS',
      'VL_MASTER_KEY_VERSION',
    ]);
    for (const role of ROLES) {
      const env = out.services[role]!.environment;
      const missing = ENV_KEYS.filter((k) => !injected.has(k) && !(k in env));
      expect(missing, `role ${role} missing`).toEqual([]);
    }
  });
});
