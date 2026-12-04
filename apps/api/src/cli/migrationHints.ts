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
 * something else. The three causes are indistinguishable from the client side,
 * so all three fixes are listed in the order they are most likely.
 */
export function authFailureHint(): string {
  return [
    '[voltlink] migration failed: the database rejected the password.',
    '[voltlink] POSTGRES_PASSWORD and the password inside DATABASE_URL must be the same',
    '[voltlink] value, and the pgdata volume must have been created with it.',
    '[voltlink]  - edited the password in docker-compose.yml? put the same value in DATABASE_URL.',
    '[voltlink]  - upgrading from v1.1.x? that volume kept its old password: carry the old',
    '[voltlink]    values in (docs/UPGRADING.md, case a or b).',
    '[voltlink]  - data is disposable? docker compose down -v && docker compose up -d --wait',
  ].join('\n');
}
