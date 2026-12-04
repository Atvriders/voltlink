// Providers page: account list, provider-readiness diagnostics, demo mode,
// Tesla OAuth flow, optional Tessie token, vehicle import, disconnection.

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, FlaskConical, Import, PlugZap, Send, Trash2, XCircle } from 'lucide-react';
import { api, ApiError } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { Badge, Button, Card, EmptyState, Field, Input, Modal, Spinner } from '../components/ui';
import type { ProviderInfo, ProviderReadiness } from '@voltlink/shared';

// Review B5: the callback redirects here with `connected=tesla` or
// `tesla_error=<code>`, and this page read neither — so a failed connect looked
// exactly like a page that had simply reloaded. The codes the callback can
// produce are mapped to what the owner can do about them.
const TESLA_ERROR_TEXT: Record<string, string> = {
  invalid_state:
    'The connection attempt expired or came from another browser. Start again from this page.',
  exchange_failed: 'Tesla refused the authorization code. Start the connection again.',
  invalid_request: 'Tesla rejected the request. Check the developer app’s redirect URI.',
  missing_scope:
    'The developer app is missing a scope. Add vehicle_device_data and vehicle_cmds in the Tesla developer portal.',
  partner_not_registered:
    'This install is not registered with Tesla in this region — use “Register with Tesla” above, and make sure the public key is served first (docs/TESLA_SETUP.md §4).',
  billing_required:
    'Tesla requires a payment method and a non-zero billing limit on the developer app.',
  legal_region: 'Tesla does not allow Fleet API access in this region.',
  rate_limited: 'Tesla is rate limiting this app. Wait a minute and try again.',
};

interface ConnectNotice {
  kind: 'ok' | 'error';
  text: string;
}

export default function ProvidersPage() {
  const qc = useQueryClient();
  const { user } = useAuth();
  // Read once, then strip the query string so a refresh does not repeat the
  // banner and a shared URL does not carry a failure code around.
  const [notice] = useState<ConnectNotice | null>(() => {
    const params = new URLSearchParams(window.location.search);
    const err = params.get('tesla_error');
    const ok = params.get('connected');
    if (!err && !ok) return null;
    window.history.replaceState({}, '', window.location.pathname);
    if (err) {
      return {
        kind: 'error',
        text: TESLA_ERROR_TEXT[err] ?? `Tesla connection failed (${err}).`,
      };
    }
    return {
      kind: 'ok',
      text: 'Tesla account connected. Import its vehicles below — a connected account with no vehicles shows no data.',
    };
  });
  const { data: accounts, isLoading } = useQuery({
    queryKey: ['providers'],
    queryFn: () => api<ProviderInfo[]>('/api/v1/providers'),
  });
  const { data: readiness, isLoading: readinessLoading } = useQuery({
    queryKey: ['provider-readiness'],
    queryFn: () => api<ProviderReadiness[]>('/api/v1/providers/readiness'),
  });
  const [tessieOpen, setTessieOpen] = useState(false);
  const [tessieToken, setTessieToken] = useState('');
  const [error, setError] = useState('');
  const [registerResults, setRegisterResults] = useState<
    { region: string; ok: boolean; status?: number; detail?: string }[] | null
  >(null);

  const connectDemo = useMutation({
    mutationFn: () =>
      api<{ vehiclesImported: number }>('/api/v1/providers/demo/connect', { method: 'POST' }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['providers'] });
      setTimeout(() => {
        qc.invalidateQueries({ queryKey: ['vehicles'] });
      }, 1500);
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'Demo connect failed'),
  });

  const importVehicles = useMutation({
    mutationFn: (accountId: string) =>
      api<{ imported: number }>(`/api/v1/providers/${accountId}/import`, { method: 'POST' }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['providers'] });
      setTimeout(() => qc.invalidateQueries({ queryKey: ['vehicles'] }), 1200);
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'Import failed'),
  });

  const disconnect = useMutation({
    mutationFn: (accountId: string) =>
      api(`/api/v1/providers/${accountId}/disconnect`, { method: 'POST' }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['providers'] });
      qc.invalidateQueries({ queryKey: ['vehicles'] });
    },
  });

  const tessieConnect = useMutation({
    mutationFn: () =>
      api('/api/v1/providers/tessie/connect', {
        method: 'POST',
        body: { token: tessieToken, label: 'Tessie' },
      }),
    onSuccess: () => {
      setTessieOpen(false);
      setTessieToken('');
      qc.invalidateQueries({ queryKey: ['providers'] });
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'Tessie connect failed'),
  });

  const startTesla = async () => {
    try {
      const { url } = await api<{ url: string }>('/api/v1/providers/tesla/authorize');
      window.location.href = url;
    } catch (e) {
      setError(
        e instanceof ApiError && e.status === 503
          ? 'Tesla isn’t configured on this server (TESLA_CLIENT_ID).'
          : e instanceof ApiError
            ? e.message
            : 'Could not start Tesla connection',
      );
    }
  };

  // Review B3: POST /admin/tesla/partner-registration existed with no way to
  // reach it from the UI. Registering is per region, and since B2 the answer
  // carries Tesla's own status and error text — so show it as-is rather than
  // reducing a refusal to "failed".
  const registerPartner = useMutation({
    mutationFn: () =>
      api<{ results: { region: string; ok: boolean; status?: number; detail?: string }[] }>(
        '/api/v1/admin/tesla/partner-registration',
        { method: 'POST', body: { regions: 'na,eu' } },
      ),
    onSuccess: (data) => setRegisterResults(data.results),
    onError: (e) =>
      setError(
        e instanceof ApiError && e.status === 403
          ? 'Only an instance administrator can register this install with Tesla.'
          : e instanceof ApiError
            ? e.message
            : 'Registration failed',
      ),
  });

  const demo = accounts?.find((a) => a.provider === 'demo');

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <h1 className="text-lg font-extrabold">Providers</h1>
        <span className="text-xs text-faint">
          Connect real vehicles or explore with the fictional demo fleet
        </span>
      </div>

      {notice && (
        <div
          className={
            notice.kind === 'ok'
              ? 'rounded-lg border border-ok/40 bg-ok/10 px-3 py-2 text-sm text-ok'
              : 'rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-sm text-danger'
          }
          role={notice.kind === 'ok' ? 'status' : 'alert'}
        >
          {notice.text}
        </div>
      )}

      {error && (
        <div
          className="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-sm text-danger"
          role="alert"
        >
          {error}
        </div>
      )}

      {isLoading ? (
        <div className="flex h-40 items-center justify-center">
          <Spinner size={22} />
        </div>
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          <Card
            title="Demo fleet"
            subtitle="Fictional data — clearly labeled, never contacts real services"
          >
            <p className="text-sm text-subtle">
              Explore VoltLink with five fictional vehicles (parked, driving, charging, sleeping,
              offline), 30 days of drives, charging sessions, automations, and fleet data.
            </p>
            <div className="mt-3 flex items-center gap-2">
              <Button loading={connectDemo.isPending} onClick={() => connectDemo.mutate()}>
                <FlaskConical size={14} /> {demo ? 'Refresh demo fleet' : 'Enable demo mode'}
              </Button>
              {demo && <Badge tone="ok">{demo.vehicleCount} demo vehicles</Badge>}
            </div>
          </Card>

          <Card
            title="Tesla (official API)"
            subtitle="OAuth via developer.tesla.com — supported authorization path"
          >
            <p className="text-sm text-subtle">
              Connects through Tesla's official Fleet API with vehicle device data and command
              scopes. VoltLink never asks for your account password.
            </p>
            <div className="mt-3 flex items-center gap-2">
              <Button onClick={startTesla}>
                <PlugZap size={14} /> Connect with Tesla
              </Button>
              <Button variant="secondary" onClick={() => setTessieOpen(true)}>
                Connect with Tessie token
              </Button>
            </div>
            {/* Review B3: instance admins register the install itself with
                Tesla, per region. Everyone else never needs this. */}
            {user?.isInstanceAdmin && (
              <div className="mt-4 border-t border-line pt-3">
                <p className="text-xs text-faint">
                  Instance administrator: register <b>{window.location.host}</b> with Tesla's Fleet
                  API once per region. The public key must already be served — check it first
                  (docs/TESLA_SETUP.md §4).
                </p>
                <div className="mt-2 flex items-center gap-2">
                  <Button
                    variant="secondary"
                    loading={registerPartner.isPending}
                    onClick={() => registerPartner.mutate()}
                  >
                    <Send size={14} /> Register with Tesla
                  </Button>
                </div>
                {registerResults && (
                  <ul className="mt-2 space-y-1 text-xs" role="status">
                    {registerResults.map((r) => (
                      <li key={r.region} className={r.ok ? 'text-ok' : 'text-danger'}>
                        {r.region.toUpperCase()}: {r.ok ? 'registered' : 'not registered'}
                        {r.status !== undefined && ` (Tesla ${r.status})`}
                        {r.detail && !r.ok && ` — ${r.detail}`}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </Card>
        </div>
      )}

      <Card
        title="Provider-readiness diagnostics"
        subtitle="What each provider needs before it can connect"
      >
        {readinessLoading ? (
          <div className="flex h-24 items-center justify-center">
            <Spinner size={20} />
          </div>
        ) : (
          <ul className="space-y-3">
            {(readiness ?? []).map((r) => (
              <li key={r.provider} className="rounded-xl border border-line bg-panel2 p-3">
                <div className="flex items-center gap-2">
                  <span className="font-semibold capitalize">{r.provider}</span>
                  {r.ok ? (
                    <Badge tone="ok">ready</Badge>
                  ) : (
                    <Badge tone="warn">needs configuration</Badge>
                  )}
                  {r.configured && <Badge tone="info">account connected</Badge>}
                </div>
                <ul className="mt-2 space-y-1">
                  {r.checks.map((c, i) => (
                    <li key={i} className="flex items-start gap-1.5 text-xs">
                      {c.ok ? (
                        <CheckCircle2 size={13} className="mt-0.5 shrink-0 text-ok" />
                      ) : (
                        <XCircle size={13} className="mt-0.5 shrink-0 text-danger" />
                      )}
                      <span className="text-subtle">{c.detail}</span>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card
        title="Connected accounts"
        subtitle="Disconnecting removes the stored (encrypted) credentials"
      >
        {(accounts ?? []).length === 0 ? (
          <EmptyState
            icon={<PlugZap size={26} className="text-faint" />}
            title="No provider accounts"
          />
        ) : (
          <ul className="space-y-2">
            {accounts!.map((a) => (
              <li
                key={a.id}
                className="flex flex-wrap items-center gap-3 rounded-lg border border-line bg-panel2 px-3 py-2.5 text-sm"
              >
                <span className="font-semibold capitalize">{a.provider}</span>
                <span className="text-subtle">{a.label}</span>
                {a.demo && <Badge tone="accent">demo</Badge>}
                {a.status === 'connected' ? (
                  <Badge tone="ok">connected</Badge>
                ) : a.status === 'error' ? (
                  <Badge tone="danger">error</Badge>
                ) : (
                  <Badge tone="neutral">{a.status}</Badge>
                )}
                <span className="text-xs text-faint">{a.vehicleCount} vehicles</span>
                {a.lastSyncAt && (
                  <span className="text-xs text-faint">
                    synced {new Date(a.lastSyncAt).toLocaleString()}
                  </span>
                )}
                {a.lastError && (
                  <span className="max-w-xs truncate text-xs text-danger">{a.lastError}</span>
                )}
                <div className="ml-auto flex gap-2">
                  {a.status === 'connected' && (
                    <Button
                      variant="secondary"
                      className="px-2 py-1 text-xs"
                      loading={importVehicles.isPending}
                      onClick={() => importVehicles.mutate(a.id)}
                    >
                      <Import size={12} /> Import
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    className="px-2 py-1 text-xs text-danger"
                    onClick={() => {
                      if (confirm(`Disconnect ${a.provider}? Stored credentials will be removed.`))
                        disconnect.mutate(a.id);
                    }}
                  >
                    <Trash2 size={12} /> Disconnect
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Modal
        open={tessieOpen}
        onClose={() => setTessieOpen(false)}
        title="Connect Tessie (optional)"
      >
        <div className="space-y-3">
          <p className="text-sm text-subtle">
            Paste your Tessie API token (from tessie.com). It is stored with authenticated
            encryption and never sent to your browser after submission. See
            docs/OPTIONAL_TESSIE_PROVIDER.md.
          </p>
          <Field label="Tessie API token">
            <Input
              type="password"
              value={tessieToken}
              onChange={(e) => setTessieToken(e.target.value)}
            />
          </Field>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setTessieOpen(false)}>
              Cancel
            </Button>
            <Button
              loading={tessieConnect.isPending}
              disabled={tessieToken.length < 8}
              onClick={() => tessieConnect.mutate()}
            >
              Connect
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
