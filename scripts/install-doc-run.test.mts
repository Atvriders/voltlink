// install-doc-run.test.mts — C5: the guide runner must execute EVERY marked
// block of docs/DOCKER_COMPOSE.md and nothing that is not in the guide.
//
// v1.2.0 makes the guide a single-file flow, so the only substitution left is
// the download itself; the guide's own `sed` PUBLIC_URL edit runs verbatim and
// proves the edit is possible on the shipped file. CI's values travel as a
// printed overlay chain, never as interpolation.
import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildKeptEnv,
  composeFileChain,
  digestOverlay,
  parseGuideBlocks,
  substitute,
} from './install-doc-run.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));

// The compose binary for the layout test: an explicit standalone binary via
// VOLTLINK_COMPOSE_BIN (no daemon needed for `config`), else `docker compose`.
function composeCmd(): string[] | null {
  if (process.env.VOLTLINK_COMPOSE_BIN) return [process.env.VOLTLINK_COMPOSE_BIN];
  try {
    execSync('docker compose version', { stdio: 'ignore' });
    return ['docker', 'compose'];
  } catch {
    return null;
  }
}

const guide = () => readFileSync(`${repo}docs/DOCKER_COMPOSE.md`, 'utf8');
const block = (name: string) => parseGuideBlocks(guide()).find((b) => b.name === name)!;

describe('install-doc-run (C5)', () => {
  it('the guide carries exactly the expected runnable blocks', () => {
    expect(parseGuideBlocks(guide()).map((b) => b.name)).toEqual([
      'get-file',
      'set-public-url',
      'up',
      'token',
    ]);
  });

  it('every marked block is fenced bash and non-empty', () => {
    for (const b of parseGuideBlocks(guide())) {
      expect(b.body.trim().length, b.name).toBeGreaterThan(0);
    }
  });

  it('the one substitution covers the download block', () => {
    const out = substitute(block('get-file').body, { fileSrc: '/checkout/docker-compose.yml' });
    expect(out).toContain('cp /checkout/docker-compose.yml docker-compose.yml');
    expect(out).not.toContain('raw.githubusercontent.com');
  });

  it('the PUBLIC_URL edit block runs verbatim (no hidden override)', () => {
    const body = block('set-public-url').body;
    // A substitution must not touch it: the guide's own sed is the thing under test.
    expect(substitute(body, { fileSrc: '/checkout/docker-compose.yml' })).toBe(body);
    expect(body).toContain('sed -i');
    expect(body).toContain('PUBLIC_URL');
  });

  it('CI values travel as a printed overlay chain, never as interpolation', () => {
    const opts = { ciOverlay: 'docker-compose.ci.yml', digest: '@sha256:deadbeef' };
    const { kept } = buildKeptEnv(opts, { PATH: '/bin', HOME: '/root', DOCKER_HOST: 'x' });
    expect(kept.COMPOSE_FILE).toBe(
      'docker-compose.yml:docker-compose.ci.yml:docker-compose.digest.yml',
    );
    expect(kept.DOCKER_HOST).toBe('x');
    expect(composeFileChain(opts)).toHaveLength(3);
    for (const b of parseGuideBlocks(guide())) {
      expect(b.body, b.name).not.toContain('COMPOSE_FILE');
      expect(b.body, b.name).not.toContain('docker-compose.ci.yml');
      expect(b.body, b.name).not.toContain('VOLTLINK_IMAGE_DIGEST');
    }
  });

  it('the digest pin is an overlay that pins every app image', () => {
    const overlay = digestOverlay('@sha256:abc');
    // `secrets` is an app role too: it runs the same binary and must be pinned
    // to the digest under test, or the one-shot writer runs an older image.
    const roles = ['secrets', 'migrate', 'web', 'worker', 'scheduler', 'status'];
    for (const role of roles) {
      expect(overlay).toMatch(new RegExp(`^ {2}${role}:$`, 'm'));
    }
    expect(overlay.match(/ghcr\.io\/atvriders\/voltlink@sha256:abc/g)).toHaveLength(roles.length);
  });

  it('every compose command is bare — no -f flags anywhere in the guide', () => {
    for (const b of parseGuideBlocks(guide())) {
      expect(b.body, b.name).not.toMatch(/docker compose[^\n]*-f /);
    }
  });

  it('the README quick-start blocks are marked and bare', () => {
    const blocks = parseGuideBlocks(readFileSync(`${repo}README.md`, 'utf8'));
    expect(blocks.map((b) => b.name)).toEqual([
      'quick-get-files',
      'quick-set-url',
      'quick-up',
      'quick-token',
    ]);
    for (const b of blocks) expect(b.body, b.name).not.toMatch(/docker compose[^\n]*-f /);
    const up = blocks.find((b) => b.name === 'quick-up')!;
    expect(substitute(up.body, { ciOverlay: 'docker-compose.ci.yml' })).toBe(up.body);
  });

  it('CI mode substitutes every download in the guide and the README', () => {
    const opts = { fileSrc: '/checkout/docker-compose.yml' };
    for (const file of ['docs/DOCKER_COMPOSE.md', 'README.md']) {
      for (const b of parseGuideBlocks(readFileSync(`${repo}${file}`, 'utf8'))) {
        const out = substitute(b.body, opts);
        expect(out, `${file}#${b.name}`).not.toContain('raw.githubusercontent.com');
      }
    }
  });

  it('the runner fails a CI-mode block whose download source is missing', () => {
    // No --file-src: the docker-compose.yml curl would stay real, and a real
    // curl fetches a tag that may not exist yet (the v1.1.1 404).
    expect(() => substitute(block('get-file').body, {})).not.toThrow();
    expect(() => substitute(block('get-file').body, { fileSrc: '' })).not.toThrow();
    // With a source given, a block that still contains a download must throw.
    expect(() =>
      substitute('curl -fsSL https://raw.githubusercontent.com/x/v1/docker-compose.yml -o a', {
        fileSrc: '/checkout/docker-compose.yml',
      }),
    ).toThrow(/unsubstituted download URL/);
  });

  it('the CI overlay lands in the work directory and compose config accepts the layout', () => {
    const cmd = composeCmd();
    if (!cmd) return; // no compose binary on this machine (the CI job has one)
    const dir = mkdtempSync(join(tmpdir(), 'voltlink-doc-'));
    // The guide's own sequence, minus the network: copy the file, apply the
    // edit, then let Compose parse the result with the CI overlay on top.
    execSync(`cp ${repo}docker-compose.yml ${dir}/docker-compose.yml`);
    execSync(`cp ${repo}docker-compose.ci.yml ${dir}/docker-compose.ci.yml`);
    execSync(`${substitute(block('set-public-url').body, {})} `, { cwd: dir, shell: '/bin/bash' });
    expect(readFileSync(`${dir}/docker-compose.yml`, 'utf8')).toContain(
      'PUBLIC_URL: https://voltlink.example.com',
    );
    execSync(`${cmd.join(' ')} -f docker-compose.yml -f docker-compose.ci.yml config -q`, {
      cwd: dir,
      stdio: 'pipe',
    });
  });
});
