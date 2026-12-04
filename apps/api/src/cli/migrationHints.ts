// Migration failure hints. Kept separate from the CLI so it can be tested
// without Prisma or a database: the CLI entry runs on import.
//
// The first real-world v1.2.0 install failure was `password authentication
// failed for user "voltlink"` — a raw driver dump that says nothing about the
// two places the password lives or about the volume that already has one.

export interface MigrationFailure {
  code?: string | undefined;
  message?: string | undefined;
}

/** SQLSTATE 28P01 (invalid_password) / 28000 (invalid_authorization). */
export function isAuthFailure(err: MigrationFailure | undefined): boolean {
  if (!err) return false;
  if (err.code === '28P01' || err.code === '28000') return true;
  return /password authentication failed|authentication failed/i.test(err.message ?? '');
}

/**
 * The actionable text for an authentication failure, or null when the error is
 * something else. The causes are indistinguishable from the client side, so the
 * fixes are listed in the order they are most likely.
 *
 * The password lives in the `secrets` volume now, not in `DATABASE_URL` in
 * docker-compose.yml, and the most common cause is an upgrade that ran `up`
 * before its case's `import`: the volume then holds the published defaults,
 * which the existing database cannot open.
 */
export function authFailureHint(): string {
  return [
    '[voltlink] migration failed: the database rejected the password.',
    '[voltlink] The password lives in the `secrets` volume, and the connection string',
    '[voltlink] is assembled from it at start — nothing in docker-compose.yml holds it.',
    '[voltlink]  - just upgraded? the volume has the published defaults, which this',
    '[voltlink]    database cannot open. Import your own values: docs/UPGRADING.md has a',
    '[voltlink]    case table (a, b, c or d) and says what to run first. `secrets import`',
    '[voltlink]    replaces an adopted default; it only refuses to overwrite a value that',
    '[voltlink]    generate or rotate created, because that one exists nowhere else.',
    '[voltlink]  - rotated just now? the roles kept the old values: docker compose up -d',
    '[voltlink]    --wait --force-recreate',
    '[voltlink]  - database and secrets both disposable? docker compose down -v DELETES',
    '[voltlink]    the database and the secrets; the next `up` starts clean.',
  ].join('\n');
}
