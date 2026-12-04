// Admin routes: users, roles, settings, retention, health, and demo controls.
import { existsSync, readdirSync } from 'node:fs';
import { PATHS } from '../core/paths';

import { policyRouter, sessionActor } from '../authz/policy';
import { prisma } from '../core/db';
import { audit } from '../core/settings';
import { setRegistrationMode } from '../auth/service';
import { AuthError } from '../authz/errors';
import { getSettingsBundle, setSetting, getSetting } from '../core/settings';
import { runRetention } from '../telemetry/retention';
import { getQueue } from '../core/queue';
import { sseCount } from '../core/sse';
import { env } from '../core/env';
import { TeslaApiError } from '../providers/tesla/classify';
import { APP_VERSION } from '@voltlink/shared';

export const adminRouter = policyRouter('/api/v1/admin');

/** One region's outcome, including what Tesla said when it failed (B2). */
interface TeslaRegistrationResult {
  region: string;
  ok: boolean;
  status?: number;
  category?: string;
  detail?: string;
}

adminRouter.post(
  '/tesla/partner-registration',
  { auth: 'session', target: { kind: 'instanceAdmin' } },
  async (req, res) => {
    const { registerPartner } = await import('../providers/tesla/partner');
    const regions = String((req.body as { regions?: string })?.regions ?? 'na,eu')
      .split(',')
      .map((r) => r.trim())
      .filter((r) => r === 'na' || r === 'eu');
    if (!regions.length) {
      res
        .status(400)
        .json({ error: { code: 'VALIDATION', message: "regions must be 'na' and/or 'eu'." } });
      return;
    }
    // Review B2: a failure used to answer `{region, ok:false}` and nothing
    // else, and the audit entry carried no result at all — an admin could see
    // that registration failed but not what Tesla said, which is the only
    // actionable part. Tesla's status and body go back to the caller and into
    // the audit row; a token appears in neither (the body is Tesla's error
    // text, and `classify` already caps it at 300 characters).
    const results: TeslaRegistrationResult[] = [];
    for (const r of regions) {
      try {
        results.push(await registerPartner(r as 'na' | 'eu'));
      } catch (err) {
        results.push({
          region: r,
          ok: false,
          ...(err instanceof TeslaApiError ? { status: err.status, category: err.category } : {}),
          detail:
            err instanceof TeslaApiError
              ? err.detail
              : err instanceof Error
                ? err.message.slice(0, 300)
                : 'unknown error',
        });
      }
    }
    await audit({
      actorId: sessionActor(req).userId,
      action: 'tesla.partner_registration',
      entityType: 'provider',
      entityId: 'tesla',
      details: { results },
    });
    res.json({ data: { results } });
  },
);

// ---- Settings (owner/admin write, others read) ----

adminRouter.get(
  '/settings',
  { auth: 'session', target: { kind: 'instanceAdmin' } },
  async (req, res) => {
    const bundle = await getSettingsBundle();
    res.json({
      data: { ...bundle, appVersion: APP_VERSION, demoDefaultEnabled: env.DEMO_DEFAULT_ENABLED },
    });
  },
);

adminRouter.patch(
  '/settings',
  { auth: 'session', stepUp: {}, target: { kind: 'instanceAdmin' } },
  async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const allowed = ['orgName', 'telemetryRetentionDays', 'locationRetentionDays'];
    for (const key of allowed) {
      if (typeof body[key] === 'string' && body[key]) {
        const v = String(body[key]);
        if (key.endsWith('Days') && (!/^\d+$/.test(v) || Number(v) < 7 || Number(v) > 3650)) {
          res.status(400).json({
            error: {
              code: 'VALIDATION',
              message: `${key} must be a number of days between 7 and 3650.`,
            },
          });
          return;
        }
        await setSetting(key, v.slice(0, 100));
      }
    }
    // R2-24/R2-29: instance admins control registration mode through the API
    // (invite | open | closed). Open requires SMTP, enforced in the service.
    if (body.registrationMode !== undefined) {
      const mode = String(body.registrationMode);
      if (!['invite', 'open', 'closed'].includes(mode)) {
        res.status(400).json({
          error: {
            code: 'VALIDATION',
            message: 'registrationMode must be one of: invite, open, closed.',
          },
        });
        return;
      }
      try {
        await setRegistrationMode(mode as 'invite' | 'open' | 'closed');
      } catch (err) {
        const code = err instanceof AuthError ? err.code : 'VALIDATION';
        res.status(err instanceof AuthError ? err.status : 400).json({
          error: {
            code,
            message: err instanceof Error ? err.message : 'invalid registration mode',
          },
        });
        return;
      }
    }
    res.json({ data: { ok: true } });
  },
);

// ---- Users ----

adminRouter.get(
  '/users',
  { auth: 'session', target: { kind: 'instanceAdmin' } },
  async (req, res) => {
    const users = await prisma.user.findMany({
      where: { deletionRequestedAt: null },
      orderBy: { createdAt: 'desc' },
      include: { _count: { select: { memberships: true } } },
    });
    res.json({
      data: users.map((u) => ({
        id: u.id,
        email: u.email,
        name: u.name,
        isInstanceAdmin: u.isInstanceAdmin,
        suspendedAt: u.suspendedAt?.toISOString() ?? null,
        emailVerified: !!u.emailVerifiedAt,
        totpEnabled: u.totpEnabled,
        membershipCount: u._count.memberships,
        createdAt: u.createdAt.toISOString(),
      })),
    });
  },
);

adminRouter.patch(
  '/users/:id/suspend',
  { auth: 'session', stepUp: {}, target: { kind: 'instanceAdmin' } },
  async (req, res) => {
    const { suspended } = (req.body ?? {}) as { suspended?: boolean };
    if (typeof suspended !== 'boolean') {
      res
        .status(400)
        .json({ error: { code: 'VALIDATION', message: 'suspended boolean required.' } });
      return;
    }
    const target = await prisma.user.findUnique({ where: { id: String(req.params.id) } });
    if (!target) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'User not found.' } });
      return;
    }
    if (target.isInstanceAdmin && suspended) {
      res.status(400).json({
        error: { code: 'VALIDATION', message: 'Instance administrators cannot be suspended.' },
      });
      return;
    }
    await prisma.$transaction([
      prisma.user.update({
        where: { id: target.id },
        data: { suspendedAt: suspended ? new Date() : null },
      }),
      ...(suspended
        ? [
            prisma.userSession.updateMany({
              where: { userId: target.id, revokedAt: null },
              data: { revokedAt: new Date() },
            }),
          ]
        : []),
    ]);
    if (suspended) {
      // A-SSEREVOKE: suspension ends every session and every open stream.
      void (await import('../realtime/bus')).publishSessionRevocation({
        userId: target.id,
        allExcept: null,
      });
    }
    res.json({ data: { ok: true } });
  },
);

adminRouter.patch(
  '/users/:id/role',
  { auth: 'session', stepUp: {}, target: { kind: 'instanceAdmin' } },
  async (req, res) => {
    // R2-22: the admin UI's role change reaches a real endpoint.
    const target = await prisma.user.findUnique({ where: { id: String(req.params.id) } });
    if (!target) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'User not found.' } });
      return;
    }
    const { role } = (req.body ?? {}) as { role?: string };
    if (role !== 'admin' && role !== 'member') {
      res.status(400).json({
        error: { code: 'VALIDATION', message: 'role must be admin or member.' },
      });
      return;
    }
    // TI-48 / R2-78: never demote the last remaining instance admin.
    if (role === 'member' && target.isInstanceAdmin) {
      const adminCount = await prisma.user.count({ where: { isInstanceAdmin: true } });
      if (adminCount <= 1) {
        res.status(409).json({
          error: { code: 'LAST_ADMIN', message: 'The last instance admin cannot be demoted.' },
        });
        return;
      }
    }
    await prisma.user.update({
      where: { id: target.id },
      data: { isInstanceAdmin: role === 'admin' },
    });
    await audit({
      actorId: sessionActor(req).userId,
      action: role === 'admin' ? 'admin.granted' : 'admin.revoked',
      entityType: 'user',
      entityId: target.id,
    });
    res.json({ data: { ok: true } });
  },
);

adminRouter.post(
  '/users/:id/mfa-reset',
  { auth: 'session', stepUp: {}, target: { kind: 'instanceAdmin' } },
  async (req, res) => {
    const target = await prisma.user.findUnique({ where: { id: String(req.params.id) } });
    if (!target) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'User not found.' } });
      return;
    }
    await prisma.$transaction([
      prisma.user.update({
        where: { id: target.id },
        data: {
          totpEnabled: false,
          totpSecretSealed: null,
          totpLastStep: null,
          totpEnabledAt: null,
        },
      }),
      prisma.recoveryCode.deleteMany({ where: { userId: target.id } }),
      prisma.appNotification.create({
        data: {
          userId: target.id,
          event: 'security',
          severity: 'warning',
          title: 'Two-factor authentication reset',
          body: 'An administrator reset your two-factor authentication. Set it up again in Settings.',
          channel: 'in_app',
        },
      }),
    ]);
    await audit({
      actorId: sessionActor(req).userId,
      action: 'admin.mfa_reset',
      entityType: 'user',
      entityId: target.id,
    });
    res.json({ data: { ok: true } });
  },
);

// ---- Health ----

adminRouter.get(
  '/health',
  { auth: 'session', target: { kind: 'instanceAdmin' } },
  async (req, res) => {
    let database: string;
    let migrationsCurrent = false;
    // NEW-10: database reflects ONLY the SELECT 1 probe; a migrations-path
    // or comparison problem must not misreport the database as 'error'.
    try {
      await prisma.$queryRaw`SELECT 1`;
      database = 'ok';
    } catch {
      database = 'error';
    }
    if (database === 'ok') {
      try {
        // NEW-10: the bundled migrations live at PATHS.migrations — never a
        // hard-coded candidate list.
        const dir = PATHS.migrations;
        if (!existsSync(dir)) throw new Error('prisma migrations directory not found');
        const bundled = readdirSync(dir, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => d.name)
          .sort();
        const applied = await prisma.$queryRaw<{ migration_name: string }[]>`
          SELECT migration_name FROM _prisma_migrations
          WHERE rolled_back_at IS NULL AND finished_at IS NOT NULL`;
        const appliedSet = new Set(applied.map((r) => r.migration_name));
        migrationsCurrent =
          bundled.length === appliedSet.size && bundled.every((name) => appliedSet.has(name));
      } catch {
        migrationsCurrent = false;
      }
    }
    const queue = getQueue();
    const depth = await queue.depth('vehicle-commands').catch(() => -1);
    const workerBeat = await getSetting('workerBeat');
    const workersActive = !!workerBeat && Date.now() - new Date(workerBeat).getTime() < 90_000;
    const freshSnap = await prisma.vehicleSnapshot.findFirst({
      where: { fetchedAt: { gt: new Date(Date.now() - 15 * 60000) } },
    });
    res.json({
      data: {
        process: 'web',
        version: APP_VERSION,
        uptimeSec: Math.round(process.uptime()),
        database,
        redis: env.REDIS_URL
          ? (await queue.ping().catch(() => false))
            ? 'ok'
            : 'error'
          : 'unused',
        migrationsCurrent,
        queueDepth: depth,
        workersActive,
        schedulerActive: await (async () => {
          const beat = await getSetting('schedulerBeat').catch(() => null);
          if (!beat) return env.NODE_ENV === 'test';
          const ms = Number(beat);
          const at = Number.isFinite(ms) ? ms : new Date(beat).getTime();
          return Number.isFinite(at) && Date.now() - at < 5 * 60_000;
        })(),
        telemetryFresh: !!freshSnap,
        memoryMb: Math.round(process.memoryUsage().rss / 1048576),
        sseClients: sseCount(),
      },
    });
  },
);

adminRouter.post(
  '/retention/run',
  { auth: 'session', target: { kind: 'instanceAdmin' } },
  async (_req, res) => {
    const result = await runRetention();
    res.json({ data: result });
  },
);

adminRouter.post(
  '/queue/:queueName/flush',
  { auth: 'session', target: { kind: 'instanceAdmin' } },
  async (req, res) => {
    const queueName = String(req.params.queueName).slice(0, 40);
    const { queue } = await import('../jobs/queues');
    const failed = await queue(queueName as never).getFailed(0, 1_000);
    let n = 0;
    for (const job of failed) {
      await job.retry().catch(() => undefined);
      n += 1;
    }
    res.json({ data: { requeued: n } });
  },
);

adminRouter.get(
  '/queue/dead',
  { auth: 'session', target: { kind: 'instanceAdmin' } },
  async (_req, res) => {
    const { queue, QUEUE_DEFAULTS } = await import('../jobs/queues');
    const names = Object.keys(QUEUE_DEFAULTS);
    const rows: {
      id: string;
      queue: string;
      error: string;
      attempts: number;
      doneAt?: string;
      payload: unknown;
    }[] = [];
    for (const name of names) {
      const jobs = await queue(name as never)
        .getFailed(0, 50)
        .catch(() => []);
      for (const job of jobs) {
        rows.push({
          id: String(job.id),
          queue: name,
          error: job.failedReason ?? '',
          attempts: job.attemptsMade,
          doneAt: job.finishedOn ? new Date(job.finishedOn).toISOString() : undefined,
          payload: job.data as unknown,
        });
      }
    }
    rows.sort((a, b) => (b.doneAt ?? '').localeCompare(a.doneAt ?? ''));
    res.json({ data: rows.slice(0, 50) });
  },
);
