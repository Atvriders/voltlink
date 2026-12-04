// Partner registration + public key hosting (guide 01 §2, P-TESLASIGN).
// The public key is served from /.well-known (wired in app.ts) and registered
// in each region with a partner token (never persisted).

import crypto from 'node:crypto';
import fs from 'node:fs';
import { setSetting } from '../../core/settings';
import { regionBase, teslaConfig } from './config';
import { classify } from './classify';

let cachedKey: { pem: string; hex: string } | undefined;

export function teslaPublicKey(): { pem: string; hex: string } | null {
  if (cachedKey !== undefined) return cachedKey;
  try {
    const pem = fs.readFileSync(teslaConfig().publicKeyFile, 'utf8');
    const k = crypto.createPublicKey(pem);
    if (k.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
      throw new Error('Tesla needs a prime256v1 key');
    }
    const jwk = k.export({ format: 'jwk' }) as { x: string; y: string };
    const hex =
      '04' +
      Buffer.from(jwk.x, 'base64url').toString('hex') +
      Buffer.from(jwk.y, 'base64url').toString('hex');
    cachedKey = { pem, hex };
    return cachedKey;
  } catch {
    // Review B7: only a key that LOADED is cached. A missing or malformed key
    // used to be remembered as `null` for the life of the process, so the
    // install answered 404 on /.well-known forever after the file appeared —
    // and the live path that matters is exactly that: the first boot has no
    // key (the volume is created empty), the owner mounts one, and Tesla asks
    // for it minutes later. Retry on the next request instead; this endpoint
    // is rare, and a `stat` plus a small read is cheaper than a restart.
    return null;
  }
}

export async function partnerToken(base: string): Promise<{ accessToken: string }> {
  const cfg = teslaConfig();
  // The token comes from the AUTH host, not the Fleet API host. Posting to
  // `${base}/oauth2/v3/token` asked https://fleet-api.prd.<region>.vn.cloud.tesla.com
  // for a token, and that host answers 404 with an HTML page — so partner
  // registration could never succeed, on v1.2.0 or on main (review B1). The
  // audience stays the region's Fleet API base; that is what the token is for.
  const res = await fetch(cfg.tokenUrl, {
    method: 'POST',
    signal: AbortSignal.timeout(20_000),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      // No offline_access: this is a server-to-server token used once, not a
      // refreshable user grant. The rest is what Fleet API authorises.
      scope: 'openid vehicle_device_data vehicle_cmds vehicle_charging_cmds',
      audience: base,
    }),
  });
  const text = await res.text().catch(() => '');
  if (!res.ok) throw classify(res.status, text, res.headers);
  const body = JSON.parse(text) as { access_token: string };
  if (!body.access_token) throw new Error('Partner token response has no access_token');
  return { accessToken: body.access_token };
}

export async function registerPartner(
  region: 'na' | 'eu',
): Promise<{ region: string; ok: boolean }> {
  const cfg = teslaConfig();
  const base = regionBase(region);
  const { accessToken } = await partnerToken(base);
  const headers = { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' };
  const reg = await fetch(`${base}/api/1/partner_accounts`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ domain: cfg.partnerDomain }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!reg.ok) throw classify(reg.status, await reg.text().catch(() => ''), reg.headers);
  const chk = await fetch(
    `${base}/api/1/partner_accounts/public_key?${new URLSearchParams({ domain: cfg.partnerDomain })}`,
    { headers, signal: AbortSignal.timeout(20_000) },
  );
  if (!chk.ok) throw classify(chk.status, await chk.text().catch(() => ''), chk.headers);
  const hex = String(
    ((await chk.json()) as { response?: { public_key?: string } }).response?.public_key ?? '',
  ).toLowerCase();
  const ok = hex === teslaPublicKey()?.hex;
  await setSetting(
    `tesla.partner.${region}`,
    JSON.stringify({ domain: cfg.partnerDomain, ok, at: new Date().toISOString() }),
  );
  return { region, ok };
}
