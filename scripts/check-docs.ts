// check:docs — the install-doc gate for the v1.2.0 contract.
//
// The docs must describe ONE production file, no .env, and secrets that are
// generated into a volume. Every rule below exists because a doc already
// drifted the other way at least once:
//   - "first account … owner" (registration is not the first-run path);
//   - "builds locally" (the install path only pulls the published image);
//   - recommending the v1.0.0 pin;
//   - `TRUST_PROXY=true` (the web role refuses to start with it — a hop count
//     or an address list is the documented value);
//   - a `.env` instruction in a compose doc (there is no .env any more; only
//     UPGRADING may mention the old one, and only to move away from it);
//   - stale compose variables and the removed tunnel overlay.
// Run: npx tsx scripts/check-docs.ts

import { existsSync, readFileSync } from 'node:fs';

const DOC_FILES = [
  'README.md',
  'docs/DOCKER_COMPOSE.md',
  'docs/QUICK_START.md',
  'docs/INSTALLATION.md',
  'docs/UPGRADING.md',
  'docs/BACKUP_RESTORE.md',
  'docs/CONFIGURATION.md',
  'docs/TROUBLESHOOTING.md',
  'docs/DEPLOYMENT.md',
  'docs/SECURITY.md',
  'docs/TESLA_SETUP.md',
];

// UPGRADING explains the old .env and the old file name; nothing else may.
const MAY_MENTION_ENV = new Set(['docs/UPGRADING.md']);
// The bare-metal guide uses systemd's EnvironmentFile, which is not the
// compose path; it is exempt from the .env rule only (INSTALLATION.md says so).
const MAY_MENTION_ENV_FILES = new Set(['docs/UPGRADING.md', 'docs/INSTALLATION.md']);

interface Rule {
  label: string;
  re: RegExp;
  /** Lines matching this are exempt (e.g. the migration paragraph). */
  except?: RegExp;
  /** Files this rule does not apply to (relative path). */
  skip?: Set<string>;
}

const RULES: Rule[] = [
  {
    label: 'first account becomes the owner',
    re: /first\s+account[^\n]{0,80}(becomes?\s+(the\s+)?owner|owner)/i,
    // UPGRADING describes the old flow in order to retire it.
    skip: MAY_MENTION_ENV,
  },
  { label: 'builds locally in an install path', re: /build(s|ing)?\s+locally|local build/i },
  {
    label: 'v1.0.0 recommended as a pin',
    re: /(pin|pinning|recommend\w*|use)[^\n]{0,60}v1\.0\.0/i,
  },
  { label: 'TRUST_PROXY=true (the web role refuses to start)', re: /TRUST_PROXY\s*=\s*true/ },
  {
    label: 'a .env instruction (there is no .env any more)',
    re: /\.env\b/,
    // Saying there is NO .env is the point; importing an old one is the
    // documented migration. Only instructions to create/use one are stale.
    except: /(import|migrat|old|v1\.1|previously|used to|\bno\b|never|without|not )/i,
    skip: MAY_MENTION_ENV,
  },
  {
    label: 'removed tunnel overlay (its settings are the defaults now)',
    re: /docker-compose\.tunnel\.yml/,
    skip: MAY_MENTION_ENV,
  },
  {
    label: 'removed compose variable (the file has literal values now)',
    re: /\b(COMPOSE_FILE|VOLTLINK_IMAGE_TAG|VOLTLINK_IMAGE_DIGEST|VOLTLINK_BIND_ADDRESS|VOLTLINK_STATUS_PORT|VOLTLINK_DATABASE_URL)\b/,
    skip: MAY_MENTION_ENV,
  },
  {
    label: '.env.example (deleted with the .env flow)',
    re: /\.env\.example\b/,
    except: /(import|migrat|old|v1\.1)/i,
    skip: MAY_MENTION_ENV,
  },
  {
    label: 'compose.production.yml as the production file',
    re: /compose\.production\.yml/,
    except: /(shim|include|compatibility|one release|-f compose)/i,
    skip: MAY_MENTION_ENV,
  },
];

let failed = false;

for (const file of DOC_FILES) {
  if (!existsSync(file)) continue;
  const lines = readFileSync(file, 'utf8').split('\n');
  for (const [i, line] of lines.entries()) {
    for (const rule of RULES) {
      if (rule.skip?.has(file)) continue;
      if (rule.label.startsWith('a .env') && MAY_MENTION_ENV_FILES.has(file)) continue;
      if (!rule.re.test(line)) continue;
      if (rule.except?.test(line)) continue;
      failed = true;
      console.error(
        `✖ ${file}:${i + 1} stale phrase '${rule.label}': ${line.trim().slice(0, 110)}`,
      );
    }
  }
}

if (failed) process.exit(1);
console.log('✓ install docs match the v1.2.0 contract (one file, no .env, no stale variables).');
