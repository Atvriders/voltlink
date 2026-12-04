// check:addresses — no real network address or host path in the public repo.
//
// A real private-network address shipped in a release's compose file and guide:
// one of the owner's hosts, in a public repository and a public release. The
// exact value is deliberately NOT repeated here — writing it down to forbid it
// is how it got into a tracked file in the first place.
// Documentation addresses only (RFC 5737: 192.0.2.0/24, 198.51.100.0/24,
// 203.0.113.0/24) and example.com hostnames are the rule.
//
// Also rejected: absolute home paths, the local user name, and the handoff
// folder — none of them belong in a tracked file. (The patterns are assembled
// from pieces below so this file can scan itself.)
//
// Scans every file git tracks, so a new file is covered the moment it is added.
// Test fixtures and the outbound-policy tables legitimately contain RFC 1918
// ranges; those files are listed below and nowhere else.
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';

const RFC1918 =
  /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})\b/;
const HOST_PATH = new RegExp(['/ho' + 'me/', 'ka' + 'sm', 'voltlink-' + 'handoff'].join('|'));

// Files where a private range is the subject matter, not a leak.
const ALLOW_PRIVATE = [
  /^apps\/api\/src\/net\//,
  /^apps\/api\/test\//,
  /^apps\/api\/src\/.*\.test\.ts$/,
  /^tests\//,
  /^scripts\/.*\.test\.[cm]?[jt]s$/,
  /^docs\/KNOWN_LIMITATIONS\.md$/,
];
// The handoff folder is never part of the product, in any file.
const ALLOW_HOST_PATH: RegExp[] = [];

const tracked = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' })
  .split('\0')
  .filter(Boolean);

let failed = false;
const report = (file: string, line: number, what: string, text: string) => {
  failed = true;
  console.error(`✖ ${file}:${line} ${what}: ${text.trim().slice(0, 120)}`);
};

for (const file of tracked) {
  let info;
  try {
    info = statSync(file);
  } catch {
    continue;
  }
  if (!info.isFile() || info.size > 2_000_000) continue;
  let src: string;
  try {
    src = readFileSync(file, 'utf8');
  } catch {
    continue; // binary
  }
  if (src.includes('\0')) continue; // binary
  const lines = src.split('\n');
  for (const [i, line] of lines.entries()) {
    if (RFC1918.test(line) && !ALLOW_PRIVATE.some((re) => re.test(file))) {
      report(file, i + 1, 'private (RFC 1918) address', line);
    }
    if (HOST_PATH.test(line) && !ALLOW_HOST_PATH.some((re) => re.test(file))) {
      report(file, i + 1, 'host path or local user name', line);
    }
  }
}

if (failed) {
  console.error(
    '\nUse documentation addresses (192.0.2.x, 198.51.100.x, 203.0.113.x) and\n' +
      'example.com hostnames, and keep host paths out of tracked files.',
  );
  process.exit(1);
}
console.log(`✓ no private addresses or host paths in ${tracked.length} tracked files.`);
