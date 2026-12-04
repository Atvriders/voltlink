// B8: a 412 from the Fleet API is the one failure whose cause and fix are
// unambiguous on a self-hosted install, and `lastError` used to carry only
// "Tesla 412 partner_not_registered" — accurate, and no help to the person
// reading the Providers page.
import { describe, expect, it } from 'vitest';
import { providerFailureMessage } from '../../src/telemetry/poller';
import { TeslaApiError } from '../../src/providers/tesla/classify';

describe('the message recorded for a failed provider fetch (B8)', () => {
  it('tells the owner to register the install when Tesla answers 412', () => {
    const msg = providerFailureMessage(
      new TeslaApiError(412, 'partner_not_registered', 'public key has not been paired'),
    );
    expect(msg).toContain('not registered with Tesla');
    expect(msg).toContain('Providers → Register with Tesla');
    // Tesla's own text is kept, but after the instruction.
    expect(msg).toContain('public key has not been paired');
  });

  it('treats the category as a 412 too', () => {
    // The proxy answers 500 with Tesla's text for the same condition (v0.4.1),
    // so the category alone has to be enough.
    const msg = providerFailureMessage(
      new TeslaApiError(500, 'partner_not_registered', 'The public key has not been paired'),
    );
    expect(msg).toContain('Providers → Register with Tesla');
  });

  it('keeps Tesla’s detail for every other classified error', () => {
    const msg = providerFailureMessage(new TeslaApiError(403, 'missing_scope', 'bad scope'));
    expect(msg).toContain('Tesla 403 missing_scope');
    expect(msg).toContain('bad scope');
  });

  it('never returns more than the column holds, and handles plain errors', () => {
    expect(
      providerFailureMessage(new TeslaApiError(429, 'rate_limited', 'x'.repeat(900))),
    ).toHaveLength(500);
    expect(providerFailureMessage(new Error('boom'))).toBe('boom');
    expect(providerFailureMessage('a string')).toBe('a string');
  });
});
