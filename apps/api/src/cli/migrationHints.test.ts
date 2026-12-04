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

  it('names the two places the password lives, the volume and the fresh start', () => {
    const hint = authFailureHint();
    expect(hint).toContain('POSTGRES_PASSWORD');
    expect(hint).toContain('DATABASE_URL');
    expect(hint).toContain('pgdata');
    expect(hint).toContain('docs/UPGRADING.md');
    expect(hint).toContain('down -v');
    // No secret and no stack trace: this string is printed to the operator.
    expect(hint).not.toMatch(/at \/app|28P01/);
  });
});
