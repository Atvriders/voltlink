// Visual regression: key pages snapshotted on desktop. Mobile and tablet
// snapshots live in visual-mobile.spec.ts under their real projects.
//
// R2-35 / C-VISUAL fixes applied here:
//  - full-page tolerance is maxDiffPixels: 25 (a pixel budget, not the old
//    0.04 ratio that let unrelated pages pass); the 3D viewer element shot
//    keeps maxDiffPixelRatio 0.01 for WebGL variance;
//  - every snapshot is preceded by content assertions on the page's own data
//    (the demo seed's five vehicles, rate names, automation names, drives,
//    notifications, status components — the same values the baselines show);
//  - dynamic regions (account chip, tabular numbers such as relative times
//    and odometers) are masked;
//  - the admin page is snapshotted as the instance admin; a non-admin must
//    see a 403 card and no administration nav (expected red until the step-5
//    product fix);
//  - baselines regenerate in R6, reviewed by eye (ROUND2_PLAN §R6).
//
// Snapshots live next to this file; regenerate only in R6 with
// --update-snapshots and review every diff image.

import { expect, test, type Page } from '@playwright/test';
import { DEMO_VEHICLES, enableDemo, register } from './helpers';

// Guide 08 §11.3: the browser clock is frozen to the scripted visual instant
// before ANY navigation, so relative and wall-clock timestamps are
// pixel-stable on any day of the year.
const FROZEN = new Date('2026-06-15T15:30:00Z');

async function freezeClock(page: Page): Promise<void> {
  await page.clock.setFixedTime(FROZEN);
}

const T = { maxDiffPixels: 25, fullPage: true };

// Dynamic regions: the account chip and every [data-relative-time] element
// the product marks are masked in every logged-in snapshot. No month or
// format regexes: the frozen clock keeps every timestamp stable.
function maskDynamic(page: Page) {
  return [page.getByRole('button', { name: /Account menu/ }), page.locator('[data-relative-time]')];
}

async function loginAsInstanceAdmin(page: Page): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('Email').fill(process.env.E2E_ADMIN_EMAIL ?? 'admin@voltlink-e2e.test');
  await page
    .getByLabel('Password')
    .fill(process.env.E2E_ADMIN_PASSWORD ?? 'e2e-admin-password-123');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: /Account menu/ })).toBeVisible({
    timeout: 20000,
  });
}

async function assertDemoFleetOn(page: Page): Promise<void> {
  for (const name of DEMO_VEHICLES) {
    await expect(page.getByText(name, { exact: true }).first()).toBeVisible({
      timeout: 30000,
    });
  }
}

// Register a fresh user, enable the demo fleet and assert every promised
// vehicle is rendered. This is the content gate that a 0-vehicle user can
// never pass (the C-VISUAL / VIS-01 failure mode).
async function registerWithDemoFleet(page: Page): Promise<void> {
  await register(page, `e2e-vis-${Date.now()}@voltlink.test`);
  await enableDemo(page);
  await page.goto('/');
  await assertDemoFleetOn(page);
}

test('sign-in page', async ({ page }) => {
  await freezeClock(page);
  await page.goto('/login');
  await expect(page.getByRole('heading', { name: 'VoltLink' })).toBeVisible();
  await page.waitForTimeout(1000);
  await expect(page).toHaveScreenshot('signin.png', T);
});

test('overview desktop with demo fleet', async ({ page }) => {
  await freezeClock(page);
  await registerWithDemoFleet(page);
  await assertDemoFleetOn(page);
  await page.waitForTimeout(1500);
  await expect(page).toHaveScreenshot('overview.png', {
    ...T,
    mask: maskDynamic(page),
  });
});

test('live vehicle controls panel', async ({ page }) => {
  await freezeClock(page);
  await registerWithDemoFleet(page);
  await page.getByRole('button', { name: 'Live vehicle' }).first().click();
  await expect(page.getByText('Remote controls')).toBeVisible({ timeout: 20000 });
  // The panel renders the real command buttons, never an empty shell.
  await expect(page.getByRole('button', { name: 'Honk horn', exact: true })).toBeVisible();
  await page.waitForTimeout(1500);
  await expect(page).toHaveScreenshot('live-vehicle.png', {
    ...T,
    mask: maskDynamic(page),
    timeout: 60000,
  });
});

test('drives page', async ({ page }) => {
  await freezeClock(page);
  await registerWithDemoFleet(page);
  await page.goto('/drives');
  await expect(page.getByRole('heading', { name: 'Drives' })).toBeVisible({
    timeout: 20000,
  });
  // Content: the seeded history renders drive rows with distances; the empty
  // state must not be what we snapshot.
  await expect(page.getByText('No drives found')).toHaveCount(0);
  await expect(page.getByText(/km/).first()).toBeVisible({ timeout: 20000 });
  await page.waitForTimeout(1500);
  await expect(page).toHaveScreenshot('drives.png', {
    ...T,
    mask: maskDynamic(page),
  });
});

test('charging page', async ({ page }) => {
  await freezeClock(page);
  await registerWithDemoFleet(page);
  await page.goto('/charging');
  await expect(page.getByText('Electricity rates')).toBeVisible({ timeout: 20000 });
  // Content: the seeded rate rules are listed.
  await expect(page.getByText('Home TOU', { exact: true }).first()).toBeVisible({
    timeout: 20000,
  });
  await page.waitForTimeout(1500);
  await expect(page).toHaveScreenshot('charging.png', {
    ...T,
    mask: maskDynamic(page),
  });
});

test('automations page', async ({ page }) => {
  await freezeClock(page);
  await registerWithDemoFleet(page);
  await page.goto('/automations');
  await expect(page.getByRole('heading', { name: 'Automations' })).toBeVisible({ timeout: 20000 });
  // Content: the seeded automation is listed.
  await expect(page.getByText('Charge-complete notification', { exact: true })).toBeVisible({
    timeout: 20000,
  });
  await page.waitForTimeout(1500);
  await expect(page).toHaveScreenshot('automations.png', {
    ...T,
    mask: maskDynamic(page),
  });
});

test('fleet page', async ({ page }) => {
  await freezeClock(page);
  await registerWithDemoFleet(page);
  await page.goto('/fleet');
  await expect(page.getByText('Fleet status')).toBeVisible({ timeout: 20000 });
  // Content: the seeded counts, then the vehicle rows themselves.
  await expect(page.getByText('5 vehicles · 1 charging · 1 offline')).toBeVisible({
    timeout: 20000,
  });
  await expect(page.getByRole('cell', { name: /Aurora/ }).first()).toBeVisible();
  await expect(page.getByRole('cell', { name: /Bison/ }).first()).toBeVisible();
  await page.waitForTimeout(1500);
  await expect(page).toHaveScreenshot('fleet.png', {
    ...T,
    mask: maskDynamic(page),
  });
});

test('public status page', async ({ page }) => {
  await freezeClock(page);
  await page.goto('/status');
  await expect(page.getByText(/operational|degraded|outage|maintenance/i).first()).toBeVisible({
    timeout: 20000,
  });
  // Content: the component list renders (never an empty banner).
  await expect(page.getByRole('listitem').first()).toBeVisible({
    timeout: 20000,
  });
  await page.waitForTimeout(1500);
  await expect(page).toHaveScreenshot('public-status.png', {
    ...T,
    // live instance status: the incident 'Updated' stamp and the rolling
    // 30-day uptime percentages advance with the wall clock
    mask: [page.getByText(/^Updated /), page.getByText(/uptime/i)],
  });
});

test('settings security tab', async ({ page }) => {
  await freezeClock(page);
  await register(page, `e2e-vis-${Date.now()}@voltlink.test`);
  await page.goto('/settings/security');
  await expect(page.getByText('Two-factor authentication (TOTP)', { exact: true })).toBeVisible({
    timeout: 20000,
  });
  await page.waitForTimeout(1200);
  await expect(page).toHaveScreenshot('settings-security.png', {
    ...T,
    mask: maskDynamic(page),
  });
});

test('admin page as instance admin', async ({ page }) => {
  await freezeClock(page);
  await loginAsInstanceAdmin(page);
  await page.goto('/admin');
  await expect(page.getByText('Users & roles')).toBeVisible({ timeout: 20000 });
  // Content: the real user list renders (the seeded instance admin's own row),
  // never the empty '0 accounts' page.
  await expect(page.getByText('E2E Instance Admin', { exact: true })).toBeVisible({
    timeout: 30000,
  });
  await page.waitForTimeout(1200);
  await expect(page).toHaveScreenshot('admin.png', {
    ...T,
    // the instance account count grows with every test user — instance data
    mask: [
      ...maskDynamic(page),
      page.getByText(/accounts$/),
      // live process metrics (telemetry freshness, uptime, memory, queue depth)
      page.locator('div.rounded-xl', { has: page.getByText('Telemetry', { exact: true }) }),
      page.locator('div.rounded-xl', { has: page.getByText('Uptime', { exact: true }) }),
      page.locator('div.rounded-xl', { has: page.getByText('Memory', { exact: true }) }),
      page.locator('div.rounded-xl', { has: page.getByText('Queue depth', { exact: true }) }),
      // per-run user emails/vehicle counts
      page.locator('p.truncate.text-xs.text-faint'),
    ],
  });
});

test('admin page for a non-admin shows the 403 card and hides the nav', async ({ page }) => {
  await freezeClock(page);
  await register(page, `e2e-vis-${Date.now()}@voltlink.test`);
  await page.goto('/admin');
  // R2-35: a non-admin gets a 403 card (expected red until the step-5
  // product fix) and the administration nav is hidden.
  await expect(page.getByText(/access denied|forbidden|403/i).first()).toBeVisible({
    timeout: 20000,
  });
  await expect(page.getByRole('link', { name: /administration/i })).toHaveCount(0);
  await page.waitForTimeout(1200);
  await expect(page).toHaveScreenshot('admin-403.png', {
    ...T,
    mask: maskDynamic(page),
  });
});

test('map page', async ({ page }) => {
  await freezeClock(page);
  await registerWithDemoFleet(page);
  await page.goto('/map');
  await expect(page.locator('div[aria-label="Map"]')).toBeVisible({
    timeout: 25000,
  });
  // Content: the mirrored map facts list the demo vehicles and places — the
  // blank-panel baseline is gone.
  const layers = page.locator('aside[aria-label="Map layers"]');
  await expect(layers.getByText('Vehicles', { exact: true })).toBeVisible({
    timeout: 25000,
  });
  await expect(layers.getByText('Places', { exact: true })).toBeVisible({
    timeout: 20000,
  });
  await expect(layers.getByRole('button', { name: 'Show on map: Aurora' })).toBeVisible({
    timeout: 20000,
  });
  await expect(layers.getByRole('button', { name: 'Show on map: Home' }).first()).toBeVisible({
    timeout: 20000,
  });
  await page.waitForTimeout(3000);
  await expect(page).toHaveScreenshot('map.png', {
    maxDiffPixels: 25,
    mask: maskDynamic(page),
    timeout: 60000,
  });
});

test('light theme overview', async ({ page }) => {
  await freezeClock(page);
  await registerWithDemoFleet(page);
  await assertDemoFleetOn(page);
  // switch to light theme via the theme menu
  await page.locator('[aria-label="Theme"]').click();
  await page.getByRole('menuitem', { name: /Light/i }).click();
  await page.waitForTimeout(1200);
  await expect(page).toHaveScreenshot('overview-light.png', {
    ...T,
    mask: maskDynamic(page),
  });
});

test('battery page', async ({ page }) => {
  await freezeClock(page);
  await registerWithDemoFleet(page);
  await page.goto('/battery');
  await expect(page.getByText('Battery health estimate')).toBeVisible({
    timeout: 30000,
  });
  // Content: the health estimate renders its kWh figure.
  await expect(page.getByText(/kWh/).first()).toBeVisible({ timeout: 20000 });
  await page.waitForTimeout(1500);
  await expect(page).toHaveScreenshot('battery.png', {
    ...T,
    mask: maskDynamic(page),
  });
});

test('notifications page', async ({ page }) => {
  await freezeClock(page);
  await registerWithDemoFleet(page);
  await page.goto('/notifications');
  await expect(page.getByRole('heading', { name: 'Notifications' })).toBeVisible({
    timeout: 30000,
  });
  // Content: the seeded welcome notification is listed.
  await expect(page.getByText('Your demo fleet is ready')).toBeVisible({
    timeout: 20000,
  });
  await page.waitForTimeout(1000);
  await expect(page).toHaveScreenshot('notifications.png', {
    ...T,
    // notification createdAt is wall-clock by design, but the frozen browser
    // clock keeps it stable; only [data-relative-time] regions are masked.
    mask: maskDynamic(page),
  });
});

test('providers page', async ({ page }) => {
  await freezeClock(page);
  await registerWithDemoFleet(page);
  await page.goto('/providers');
  // Strict: the exact-count badge — the loose /demo vehicles/ regex also
  // matched the marketing sentence (strict-mode violation under workers=3).
  await expect(page.getByText(/^\d+ demo vehicles$/)).toBeVisible({
    timeout: 30000,
  });
  // Content: the demo provider's self-checks render.
  await expect(page.getByText('Fictional data')).toBeVisible({ timeout: 20000 });
  await page.waitForTimeout(1000);
  await expect(page).toHaveScreenshot('providers.png', {
    ...T,
    mask: maskDynamic(page),
  });
});

test('vehicles list page', async ({ page }) => {
  await freezeClock(page);
  await registerWithDemoFleet(page);
  await page.goto('/vehicles');
  await assertDemoFleetOn(page);
  await page.waitForTimeout(1000);
  await expect(page).toHaveScreenshot('vehicles.png', {
    ...T,
    mask: maskDynamic(page),
  });
});

test('drive detail page', async ({ page }) => {
  await freezeClock(page);
  await registerWithDemoFleet(page);
  await page.goto('/drives');
  await expect(page.getByRole('heading', { name: 'Drives' })).toBeVisible({
    timeout: 30000,
  });
  await page.getByRole('link').first().click();
  await expect(page.getByText(/km/).first()).toBeVisible({ timeout: 20000 });
  await page.waitForTimeout(1000);
  await expect(page).toHaveScreenshot('drive-detail.png', {
    ...T,
    mask: maskDynamic(page),
  });
});

test('showroom page', async ({ page }) => {
  await freezeClock(page);
  await registerWithDemoFleet(page);
  await page.goto('/showroom');
  const viewer = page.locator('[data-testid="vehicle-viewer"]');
  await expect(viewer).toBeVisible({ timeout: 30000 });
  // Content: the viewer announces the loaded part names (data-parts hook).
  await expect(viewer).toHaveAttribute('data-parts', /body_mesh/, {
    timeout: 30000,
  });
  const parts = (await viewer.getAttribute('data-parts')) ?? '';
  expect(parts).toContain('body_mesh');
  await page.waitForTimeout(1500);
  // Viewer element shot keeps a ratio for WebGL variance; the page itself
  // still uses the 25-pixel budget.
  await expect(viewer).toHaveScreenshot('showroom-viewer.png', {
    maxDiffPixelRatio: 0.01,
    stylePath: [],
    timeout: 60000,
  });
  await expect(page).toHaveScreenshot('showroom.png', {
    ...T,
    mask: maskDynamic(page),
    timeout: 60000,
  });
});

test('status admin page', async ({ page }) => {
  await freezeClock(page);
  await register(page, `e2e-vis-${Date.now()}@voltlink.test`);
  await enableDemo(page);
  await page.goto('/status-admin');
  await expect(page.getByText(/component|operational/i).first()).toBeVisible({ timeout: 30000 });
  // Content: the seeded component is listed.
  await expect(page.getByText('Automation engine')).toBeVisible({
    timeout: 20000,
  });
  await page.waitForTimeout(1000);
  await expect(page).toHaveScreenshot('status-admin.png', {
    ...T,
    mask: [
      ...maskDynamic(page),
      // rolling 30-day uptime + live incident stamps
      page.getByText(/uptime/i),
      page.getByText(/^Updated /),
    ],
  });
});

test('onboarding welcome', async ({ page }) => {
  await freezeClock(page);
  await register(page, `e2e-vis-${Date.now()}@voltlink.test`);
  await page.goto('/onboarding');
  await expect(page.getByText('Welcome to VoltLink')).toBeVisible({
    timeout: 30000,
  });
  await page.waitForTimeout(1000);
  await expect(page).toHaveScreenshot('onboarding.png', {
    ...T,
    mask: maskDynamic(page),
  });
});

test('webgl loading state holds the GLB and shows data-asset-state=loading', async ({ page }) => {
  await freezeClock(page);
  await registerWithDemoFleet(page);
  // Guide 08 §11 state #7: the model is fetched but never arrives.
  //
  // The component preflights the model with `fetch(url, {method:'HEAD'})` and
  // only a successful HEAD enables the GLB path at all:
  //   data-asset-state = useGlb ? (glbLoaded ? 'glb' : 'loading') : 'fallback'
  // So there are exactly three behaviours a route can produce here:
  //   - hold HEAD too   → assetOk never true → `fallback` (run 47288879013)
  //   - hold nothing    → `loading` only until the GET lands, then `glb`
  //                       (that race is why run 47282313467 failed: the model
  //                       arrived before the assertion, and the old pattern
  //                       `**/assets/models/*.glb` matched no request at all)
  //   - pass HEAD, hold the GET → `loading` and nothing else, which is the
  //                       state this test exists to photograph
  // The URL is `/3d/<name>.<hash>.glb` — the manifest's, not the
  // `/assets/models/…` fallback path.
  await page.route('**/3d/*.glb', async (route) => {
    if (route.request().method() !== 'GET') await route.continue();
  });
  await page.goto('/showroom');
  const viewer = page.locator('[data-testid="vehicle-viewer"]').first();
  await expect(viewer).toBeVisible({ timeout: 30000 });
  await expect(viewer).toHaveAttribute('data-asset-state', 'loading', {
    timeout: 30000,
  });
  await expect(viewer).toHaveScreenshot('webgl-loading.png', {
    maxDiffPixelRatio: 0.01,
    stylePath: [],
    timeout: 60000,
  });
});

test('active incident marks the demo provider degraded on the public status page', async ({
  page,
}) => {
  await freezeClock(page);
  await loginAsInstanceAdmin(page);
  // Create a public "Demo provider latency" incident through the API.
  const csrf = await page.request.get('/api/v1/auth/csrf');
  const token = ((await csrf.json()) as { data?: { token?: string } }).data?.token ?? '';
  const created = await page.request.post('/api/v1/status/incidents', {
    headers: { 'X-VL-CSRF': token, 'Content-Type': 'application/json' },
    data: {
      title: 'Demo provider latency',
      severity: 'major',
      components: ['demo'],
      public: true,
      message: 'Elevated latency on the demo provider.',
    },
  });
  expect(created.status()).toBe(201);
  const createdId = (((await created.json()) as { data?: { id?: string } }).data ?? {}).id ?? '';
  expect(createdId, 'created incident id').toBeTruthy();
  try {
    await page.goto('/status');
    await expect(page.getByText('Demo provider latency').first()).toBeVisible({
      timeout: 30000,
    });
    await expect(page.getByText('Demo provider', { exact: true })).toBeVisible({
      timeout: 30000,
    });
    // Guide 08 §11 state #16 content gate: the investigating update is on the
    // page with its real message.
    await expect(page.getByText('Elevated latency on the demo provider.')).toBeVisible({
      timeout: 30000,
    });
    await page.waitForTimeout(1000);
    await expect(page).toHaveScreenshot('active-incident.png', {
      ...T,
      mask: [
        ...maskDynamic(page),
        // live instance status: the incident 'Updated' stamp, the rolling
        // 30-day uptime figures and the incident update's wall-clock stamp
        // (DOM text is lowercase before the CSS capitalize)
        page.getByText(/^Updated /),
        page.getByText(/uptime/i),
        page.getByText(/investigating · /i),
      ],
    });
  } finally {
    // Order-independence: the created incident must never leak into the
    // public-status or status-admin baselines of the same or a later run.
    await page.request.patch(`/api/v1/status/incidents/${createdId}`, {
      headers: { 'X-VL-CSRF': token, 'Content-Type': 'application/json' },
      data: { public: false },
    });
  }
});

test('provider outage shows the outage banner and stale labels', async ({ page }) => {
  await freezeClock(page);
  await registerWithDemoFleet(page);
  const providers = await page.request.get('/api/v1/providers');
  const body = (await providers.json()) as {
    data?: { id: string; demo?: boolean }[];
  };
  const demoAccount = (body.data ?? []).find((a) => a.demo);
  expect(demoAccount, 'demo provider account exists').toBeTruthy();
  const csrf = await page.request.get('/api/v1/auth/csrf');
  const token = ((await csrf.json()) as { data?: { token?: string } }).data?.token ?? '';
  const degraded = await page.request.post(`/api/v1/providers/${demoAccount!.id}/demo-degraded`, {
    headers: { 'X-VL-CSRF': token, 'Content-Type': 'application/json' },
    data: { degraded: true },
  });
  expect(degraded.status()).toBe(200);
  const vehicles = await page.request.get('/api/v1/vehicles');
  const vbody = (await vehicles.json()) as {
    data?: { id: string; displayName?: string }[];
  };
  const aurora = (vbody.data ?? []).find((v) => (v.displayName ?? '').includes('Aurora'));
  expect(aurora, 'Aurora exists').toBeTruthy();
  await page.goto(`/vehicles/${aurora!.id}`);
  await expect(page.locator('[data-outage-banner]')).toBeVisible({
    timeout: 30000,
  });
  await expect(page.locator('[data-outage-banner]')).toContainText('Stale data');
  await page.waitForTimeout(1000);
  await expect(page).toHaveScreenshot('provider-outage.png', {
    ...T,
    mask: maskDynamic(page),
    timeout: 60000,
  });
});

const queuedFixture = (id: string) => ({
  items: [
    {
      id,
      vehicleId: 'fixture-vehicle',
      vehicleName: 'Aurora',
      providerAccountId: 'fixture-provider',
      type: 'honk_horn',
      params: {},
      status: 'queued',
      risk: 'low',
      idempotencyKey: `cmd:${id}`,
      userId: 'fixture-user',
      createdAt: '2026-06-15T15:29:00.000Z',
      confirmed: false,
    },
  ],
});

test('command pending: a queued fixture shows data-status=queued', async ({ page }) => {
  await freezeClock(page);
  await registerWithDemoFleet(page);
  await page.route('**/api/v1/commands*', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/commands')) {
      return route.fulfill({ json: { data: queuedFixture('cmd-queued-1') } });
    }
    return route.fulfill({
      json: { data: { command: queuedFixture('cmd-queued-1').items[0], events: [] } },
    });
  });
  const vehicles = await page.request.get('/api/v1/vehicles');
  const vbody = (await vehicles.json()) as {
    data?: { id: string; displayName?: string }[];
  };
  const aurora = (vbody.data ?? []).find((v) => (v.displayName ?? '').includes('Aurora'));
  await page.goto(`/vehicles/${aurora!.id}`);
  await expect(page.locator('[data-status="queued"]').first()).toBeVisible({
    timeout: 30000,
  });
  await page.waitForTimeout(1000);
  await expect(page).toHaveScreenshot('command-pending.png', {
    ...T,
    mask: maskDynamic(page),
    timeout: 60000,
  });
});

test('command failure: a rejected fixture shows data-status=rejected and the message', async ({
  page,
}) => {
  await freezeClock(page);
  await registerWithDemoFleet(page);
  const rejected = {
    ...queuedFixture('cmd-rejected-1').items[0],
    status: 'rejected',
    errorMessage: 'Provider refused the command.',
    responseCategory: 'vehicle_refused',
  };
  await page.route('**/api/v1/commands*', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/commands')) {
      return route.fulfill({ json: { data: { items: [rejected] } } });
    }
    return route.fulfill({ json: { data: { command: rejected, events: [] } } });
  });
  const vehicles = await page.request.get('/api/v1/vehicles');
  const vbody = (await vehicles.json()) as {
    data?: { id: string; displayName?: string }[];
  };
  const aurora = (vbody.data ?? []).find((v) => (v.displayName ?? '').includes('Aurora'));
  await page.goto(`/vehicles/${aurora!.id}`);
  await expect(
    page.locator('[data-command-id="cmd-rejected-1"][data-status="rejected"]'),
  ).toBeVisible({ timeout: 30000 });
  // Guide 08 §11 state #24: the failure message is visible on the row.
  await expect(page.getByText('Provider refused the command.')).toBeVisible({
    timeout: 10000,
  });
  await page.waitForTimeout(1000);
  await expect(page).toHaveScreenshot('command-failure.png', {
    ...T,
    mask: maskDynamic(page),
    timeout: 60000,
  });
});
