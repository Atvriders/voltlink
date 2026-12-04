// check:version — the version the binary reports must be the version that was
// released.
//
// `APP_VERSION` is compiled into the shared package and ends up in /healthz,
// the OpenAPI document, the status role and the admin panel. Nothing else bumps
// it, so it drifted: v1.2.0 shipped an image whose /healthz said 1.1.1 (report
// §4). This gate makes that drift a red build instead of a live surprise.
//
// It cross-checks, for every package that carries a version:
//   packages/shared/src/index.ts  APP_VERSION
//   every workspace package.json  version
//   the root package.json         version
// and, when TAG is set (the tag-release job), that the release tag matches.
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

let failed = false;
const fail = (message: string): void => {
  failed = true;
  console.error(`✖ ${message}`);
};

const read = (path: string): string => readFileSync(path, 'utf8');

// 1. APP_VERSION in the shared package.
const sharedSrc = 'packages/shared/src/index.ts';
const appVersion = /export const APP_VERSION = '([^']+)'/.exec(read(sharedSrc))?.[1];
if (!appVersion) fail(`${sharedSrc}: APP_VERSION is missing or not a string literal`);

// 2. Every package.json in the repo (root + workspaces).
const root = JSON.parse(read('package.json')) as { version: string; workspaces?: string[] };
const packages: { path: string; name: string; version: string }[] = [
  { path: 'package.json', name: 'root', version: root.version },
];
for (const workspace of root.workspaces ?? []) {
  const dir = workspace.replace(/\/\*$/, '');
  if (!existsSync(dir)) continue;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(dir, entry.name, 'package.json');
    if (!existsSync(path)) continue;
    const pkg = JSON.parse(read(path)) as { name?: string; version?: string };
    packages.push({ path, name: pkg.name ?? entry.name, version: pkg.version ?? '' });
  }
}
for (const pkg of packages) {
  if (!pkg.version) fail(`${pkg.path}: no version`);
  else if (pkg.version !== root.version) {
    fail(`${pkg.path}: version ${pkg.version} != root ${root.version}`);
  }
}

// 3. APP_VERSION must equal the release version.
if (appVersion && appVersion !== root.version) {
  fail(
    `${sharedSrc}: APP_VERSION is ${appVersion} but package.json is ${root.version} — ` +
      'bump it with the release (it is what /healthz reports)',
  );
}

// 4. When a tag is being released, the tag must be that version.
const tag = process.env.TAG;
if (tag && tag !== `v${root.version}`) {
  fail(`TAG ${tag} != v${root.version}`);
}

if (failed) process.exit(1);
console.log(
  `✓ versions agree: APP_VERSION ${appVersion}, packages ${root.version}${tag ? `, tag ${tag}` : ''}`,
);
