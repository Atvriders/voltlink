import { describe, expect, it } from 'vitest';
import { authFailureHint, isAuthFailure } from './migrationHints';

describe('migration failure hints', () => {
  it('recognises a Postgres invalid-password failure by SQLSTATE', () => {
    expect(isAuthFailure({ code: '28P01' })).toBe(true);
    expect(isAuthFailure({ code: '28000' })).toBe(true);
  });

  it('recognises it by message when the driver does not pass the code through', () => {
    expect(
      isAuthFailure({ message: 'error: password authentication failed for user "voltlink"' }),
    ).toBe(true);
  });

  it('leaves every other failure alone', () => {
    expect(isAuthFailure({ code: '42P01', message: 'relation does not exist' })).toBe(false);
    expect(isAuthFailure(undefined)).toBe(false);
  });

  it('points at the volume, the case table and the destructive option last', () => {
    const hint = authFailureHint();
    expect(hint).toContain('secrets` volume');
    expect(hint).toContain('docs/UPGRADING.md');
    expect(hint).toContain('--force-recreate');
    expect(hint).toContain('down -v');
    // The password is not in the compose file any more; saying so is what stops
    // the old "make DATABASE_URL match" advice from being followed.
    expect(hint).toContain('nothing in docker-compose.yml holds it');
    // down -v is the last resort, and it says what it destroys.
    expect(hint.indexOf('down -v')).toBeGreaterThan(hint.indexOf('docs/UPGRADING.md'));
    expect(hint).toContain('DELETES');
    // No secret and no stack trace: this string is printed to the operator.
    expect(hint).not.toMatch(/at \/app|28P01/);
  });
});
