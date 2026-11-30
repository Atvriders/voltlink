// The secret values VoltLink published as compose defaults in v1.1.0–v1.1.2.
//
// They are kept ONLY so the product can recognise them: an install migrated
// from those releases may still be running on them, and the web role refuses
// to boot off-localhost with any of them (core/env.ts). Nothing reads these as
// configuration — the install path generates real secrets on first start
// (cli/secrets.ts) and never writes a secret into a compose file.
//
// Never add a value here without a matching entry in the rotation guide: the
// boot refusal names that command.

export const PUBLISHED_DEFAULTS = {
  POSTGRES_PASSWORD: '0273562be8b07bd887cce80c59cc66e4',
  JWT_SECRET: 'c4ed0b963a2d89dad3387e59110914f76b9b48dc02864964559a4eb37a277049',
  VL_MASTER_KEY: '7lJee8kLzmhXwiZ4unoDcNovLtdFe0kupkb3xXqTiRg=',
} as const;

export type PublishedDefaultName = keyof typeof PUBLISHED_DEFAULTS;

/** Names of the published defaults among the given secret values. */
export function publishedDefaultsInUse(values: {
  POSTGRES_PASSWORD?: string | undefined;
  JWT_SECRET?: string | undefined;
  VL_MASTER_KEY?: string | undefined;
}): PublishedDefaultName[] {
  const hits: PublishedDefaultName[] = [];
  for (const name of Object.keys(PUBLISHED_DEFAULTS) as PublishedDefaultName[]) {
    const value = values[name];
    if (value && value === PUBLISHED_DEFAULTS[name]) hits.push(name);
  }
  return hits;
}
