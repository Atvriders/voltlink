// Secret values VoltLink has published as compose defaults, per release.
//
// They are kept ONLY so the product can recognise them:
//
//   - an install migrated from one of those releases may still be running on
//     them, and the web role refuses to boot off-localhost with any of them
//     (core/env.ts);
//   - the one-shot `secrets` role adopts the v1.2.0 set when a database already
//     exists and the secrets volume is empty, so the database still opens
//     (cli/secrets.ts).
//
// Nothing here is configuration. The install path generates real secrets on
// first start and never writes a secret into a compose file.
//
// Never add a value here without a matching entry in the rotation guide: the
// boot refusal names that command.

export interface PublishedDefaultSet {
  /** Shown in the boot refusal, so the operator knows which release to read. */
  release: string;
  POSTGRES_PASSWORD: string;
  JWT_SECRET: string;
  VL_MASTER_KEY: string;
}

export const PUBLISHED_DEFAULT_SETS: readonly PublishedDefaultSet[] = [
  {
    release: 'v1.1.0–v1.1.2',
    POSTGRES_PASSWORD: '0273562be8b07bd887cce80c59cc66e4',
    JWT_SECRET: 'c4ed0b963a2d89dad3387e59110914f76b9b48dc02864964559a4eb37a277049',
    VL_MASTER_KEY: '7lJee8kLzmhXwiZ4unoDcNovLtdFe0kupkb3xXqTiRg=',
  },
  {
    // v1.2.0 shipped its secrets as literals in docker-compose.yml. This is the
    // set `secrets generate` adopts when it finds a database but no volume.
    release: 'v1.2.0',
    POSTGRES_PASSWORD: '34049cde44baaf9b32d03fb3451a074d5296e1c1b4d53494',
    JWT_SECRET: '16b1a24949f59ffa8c4cbab4f1e8b139bf49fdcfe12c0decb4a2d01ae4ebd755',
    VL_MASTER_KEY: 'dGVyHf+zCuu/LPxgyDKn5tE5fbvDnVKDoKG850Mm3IA=',
  },
];

/** The set a v1.2.0 install ran on: the one an existing database is adopted from. */
export const PUBLISHED_DEFAULTS: PublishedDefaultSet = PUBLISHED_DEFAULT_SETS[1]!;

export type PublishedDefaultName = 'POSTGRES_PASSWORD' | 'JWT_SECRET' | 'VL_MASTER_KEY';

/**
 * The published defaults among the given secret values, labelled with the
 * release that published them ("POSTGRES_PASSWORD (v1.2.0)").
 */
export function publishedDefaultsInUse(values: {
  POSTGRES_PASSWORD?: string | undefined;
  JWT_SECRET?: string | undefined;
  VL_MASTER_KEY?: string | undefined;
}): string[] {
  const hits: string[] = [];
  for (const name of ['POSTGRES_PASSWORD', 'JWT_SECRET', 'VL_MASTER_KEY'] as const) {
    const value = values[name];
    if (!value) continue;
    const set = PUBLISHED_DEFAULT_SETS.find((candidate) => candidate[name] === value);
    if (set) hits.push(`${name} (${set.release})`);
  }
  return hits;
}
