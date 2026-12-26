import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import type { LabTool } from '../lib/lab-tools';

test('entry document revalidates privately and references complete client assets', async ({ request }) => {
  let html = '';
  for (let round = 0; round < 2; round++) {
    for (const path of ['/', '/?_rsc=release-cache-check']) {
      for (const method of ['GET', 'HEAD']) {
        const response = await request.fetch(path, {
          method,
          headers: path.includes('_rsc') ? { RSC: '1' } : {},
        });
        expect(response.status()).toBe(200);
        const policy = response.headers()['cache-control'];
        for (const directive of ['private', 'no-cache', 'max-age=0', 'must-revalidate']) expect(policy).toContain(directive);
        expect(policy).not.toMatch(/s-maxage|stale-while-revalidate|no-store/);
        if (method === 'HEAD') expect((await response.body()).length).toBe(0);
        else if (path === '/') html = await response.text();
      }
    }
  }
  const assets = [...new Set([...html.matchAll(/(?:src|href)="([^"]+)"/g)].map(match => match[1]).filter(path => path.startsWith('/_next/static/') && /\.(js|css)$/.test(path)))];
  expect(assets.some(path => path.endsWith('.js'))).toBe(true);
  expect(assets.some(path => path.endsWith('.css'))).toBe(true);
  for (const path of assets) {
    const response = await request.get(path);
    expect(response.status()).toBe(200);
    expect(response.headers()['content-type']).toMatch(path.endsWith('.css') ? /text\/css/ : /(?:java|ecma)script/);
    expect(await response.body()).toEqual(await readFile('dist/client' + path));
  }
  expect((await request.get('/_next/static/chunks/missing-friction-release-check.js')).status()).toBe(404);
});
declare global { interface Window { testTools: Map<string, LabTool> } }
async function setup(page: Page) {
  await page.addInitScript(() => {
    window.testTools = new Map();
    Object.defineProperty(document, 'modelContext', { configurable: true, value: { registerTool: async (tool: LabTool, options: { signal: AbortSignal }) => {
      window.testTools.set(tool.name, tool);
      options.signal.addEventListener('abort', () => { if (window.testTools.get(tool.name) === tool) window.testTools.delete(tool.name); });
    } } });
  });
  await page.goto('/'); await expect(page.getByText('10 WebMCP tools ready')).toBeVisible();
}
async function call(page: Page, name: string, input: Record<string, unknown> = {}) {
  return page.evaluate(async ({ name, input }) => {
    try { return { result: await window.testTools.get(name)!.execute(input) }; }
    catch (error) { return { error: String(error) }; }
  }, { name, input });
}
async function human(page: Page, repaired = false) {
  await page.getByRole('button', { name: 'Start human run' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  if (!repaired) await page.getByRole('button', { name: 'More attendee needs' }).click();
  await page.getByRole('checkbox', { name: /Quiet-zone/ }).check();
  await page.getByRole('button', { name: 'Review registration', exact: true }).click();
  await expect(page.getByRole('dialog').getByText('$94', { exact: true })).toBeVisible();
  const explanation = page.getByText('Why was the seat hidden?', { exact: true });
  await expect(explanation).toHaveCount(0);
  await page.getByRole('button', { name: 'Confirm registration', exact: true }).click();
  await expect(explanation).toHaveCount(repaired ? 0 : 1);
  await expect(page.getByRole('dialog')).toHaveCount(0);
}
async function agent(page: Page, repaired = false) {
  expect(await call(page, 'start_agent_run')).not.toHaveProperty('error');
  expect(await call(page, 'configure_registration', { ticket: 'general_admission', seat: 'quiet_zone' })).not.toHaveProperty('error');
  if (repaired) {
    expect(await call(page, 'complete_simulated_task', {})).toHaveProperty('error');
    const review = await call(page, 'review_registration') as { result: { reviewToken: string } };
    expect(await call(page, 'complete_simulated_task', { reviewToken: review.result.reviewToken, confirmed: true })).not.toHaveProperty('error');
  } else expect(await call(page, 'complete_simulated_task')).not.toHaveProperty('error');
}
async function approve(page: Page) {
  await page.getByRole('button', { name: 'Review proposed patch' }).click();
  const confirm = page.getByRole('button', { name: 'Approve & apply patch' });
  await expect(confirm).toBeDisabled();
  await page.getByRole('checkbox', { name: /I reviewed/ }).check();
  await confirm.click(); await expect(page.getByText('Approved patch active.')).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.testTools.get('complete_simulated_task')?.inputSchema)).toHaveProperty('required', ['reviewToken', 'confirmed']);
}
test('record real baseline, export evidence, approve and record repaired pair', async ({ page }) => {
  const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
  await setup(page); await expect(page.getByText('No human trace yet')).toBeVisible();
  await human(page); await agent(page);
  const baseline = await call(page, 'compare_human_agent_runs') as { result: { criticalFailures: number } };
  expect(baseline.result.criticalFailures).toBe(2);
  const downloadPromise = page.waitForEvent('download'); await page.getByRole('button', { name: 'Export report' }).click();
  const download = await downloadPromise; const stream = await download.createReadStream(); let text = ''; for await (const chunk of stream!) text += chunk;
  const exported = JSON.parse(text); expect(exported.state.humanRun.steps[0].label).toBe('Selected ticket'); expect(exported.state.humanRun.source).toBe('interactive'); expect(exported.state).not.toHaveProperty('reviewToken');
  await approve(page); await human(page, true); await agent(page, true);
  const repaired = await call(page, 'compare_human_agent_runs') as { result: { criticalFailures: number } }; expect(repaired.result.criticalFailures).toBe(0);
  await page.reload(); await expect(page.getByText('Approved patch active.')).toBeVisible(); await expect(page.getByText('Core checks passed', { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});
test('proposals and findings are visible, validated and persisted', async ({ page }) => {
  await setup(page);
  expect(await call(page, 'propose_interface_patch', { change: 'Show the itemized price beside the seat choice.' })).not.toHaveProperty('error');
  expect(await call(page, 'submit_parity_finding', { severity: 'critical', dimension: 'Information', title: 'Review the fee disclosure', evidence: 'The completion response shows a subtotal only.', proposal: 'Include the fee in the completion response.' })).not.toHaveProperty('error');
  expect(await call(page, 'propose_interface_patch', { change: 99 })).toHaveProperty('error');
  await page.getByRole('button', { name: /Findings ·/ }).click();
  await expect(page.getByText('Show the itemized price beside the seat choice.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Review the fee disclosure' })).toBeVisible();
  await page.reload(); await expect(page.getByText('10 WebMCP tools ready')).toBeVisible(); await page.getByRole('button', { name: /Findings ·/ }).click(); await expect(page.getByText('Show the itemized price beside the seat choice.')).toBeVisible();
});
test('preview preserves recorded runs and storage', async ({ page }) => {
  await setup(page);
  await human(page);
  const snapshot = async () => [await call(page, 'inspect_task_state'), await page.evaluate(() => JSON.stringify(localStorage))];
  const before = await snapshot();
  const trigger = page.getByRole('button', { name: 'Preview example pair' });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Example comparison' });
  await expect(dialog).toContainText('Illustrative example');
  expect(await snapshot()).toEqual(before);
  await dialog.getByRole('button', { name: 'Close preview' }).click();
  await expect(trigger).toBeFocused();
  expect(await snapshot()).toEqual(before);
});
test('examples are labeled and cannot mix with recorded runs', async ({ page }) => {
  await setup(page);
  const card = page.getByRole('complementary').filter({ hasText: /Check parity|Parity score/ });
  await expect(card).toContainText('Loading examples replaces both runs');
  await expect(card).not.toContainText('/100');
  await card.getByRole('link', { name: 'Load example pair' }).click();
  await expect(page.getByText('No human trace yet')).toBeVisible();
  await page.getByRole('button', { name: 'Load example pair' }).click();
  await expect(card).toContainText(/\d+\/100/);
  await expect(page.getByText(/Example data is present/)).toBeVisible();
  await human(page); await expect(page.getByText(/Example and interactive traces cannot be compared/).first()).toBeVisible();
  await expect(card).not.toContainText('/100');
  await page.getByRole('button', { name: 'Reset lab', exact: true }).click(); await expect(page.getByText('No agent trace yet')).toBeVisible();
});
test('keyboard escape cancels a visual run and restores focus', async ({ page }) => {
  await setup(page); const start = page.getByRole('button', { name: 'Start human run' }); await start.click();
  await page.keyboard.press('Escape'); await expect(page.getByRole('dialog')).toHaveCount(0); await expect(start).toBeFocused();
  const trace = await call(page, 'get_human_interaction_trace') as { result: { status: string } }; expect(trace.result.status).toBe('cancelled');
});
test('blocked browser storage leaves human and tool workflows usable', async ({ page }) => {
  await page.addInitScript(() => { Object.defineProperty(window, 'localStorage', { get: () => { throw new Error('Storage blocked'); } }); });
  await setup(page); await human(page); await agent(page); await expect(page.getByRole('alert')).toContainText('This session still works');
});
test('malformed stored data recovers to a usable fresh lab', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('friction-lab-v2', '{"format":2,"humanRun":null}'));
  await setup(page); await expect(page.getByRole('alert')).toContainText('fresh lab'); await human(page);
});
test('patch review actions stay fully visible at 320px', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Review proposed patch' }).click();

  const dialog = page.getByRole('dialog', { name: 'Review patch FG-PATCH-01' });
  const keep = dialog.getByRole('button', { name: 'Keep baseline' });
  const approve = dialog.getByRole('button', { name: 'Approve & apply patch' });
  await keep.scrollIntoViewIfNeeded();
  await expect(keep).toBeInViewport({ ratio: 1 });
  await approve.scrollIntoViewIfNeeded();
  await expect(approve).toBeInViewport({ ratio: 1 });
  await expect(approve).toBeDisabled();
  await keep.click();
  await expect(dialog).toBeHidden();
});
test('ordinary browser fallback and narrow mobile screens remain usable', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 }); await page.goto('/');
  await expect(page.getByText('WebMCP unavailable here')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Start human run · visual only' })).toBeVisible();
  await human(page);
  await page.screenshot({ path: '../../outputs/friction-mobile-lab.png', fullPage: true, animations: 'disabled' });
  await page.getByRole('button', { name: 'Tools', exact: true }).click(); await expect(page.getByRole('heading', { name: 'Live WebMCP contract' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: '../../outputs/friction-mobile.png', fullPage: true, animations: 'disabled' });
});
test('desktop layout shows paired recorded evidence', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 }); await setup(page); await human(page); await agent(page);
  await page.screenshot({ path: '../../outputs/friction-desktop.png', fullPage: true, animations: 'disabled' });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('controls wait for hydration and saved-state restoration', async ({ page }) => {
  await page.route('**/*', async route => {
    if (route.request().resourceType() === 'script') await new Promise(resolve => setTimeout(resolve, 800));
    await route.continue();
  });
  await page.goto('/', { waitUntil: 'commit' });
  await expect(page.getByRole('button', { name: 'Start human run' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Start human run' })).toBeEnabled({ timeout: 15000 });
  await human(page);
});

test('second scenario is discoverable and its local contract controls work', async ({ page }) => {
  await setup(page);
  for (const width of [320, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await page.getByRole('link', { name: 'Try second scenario: stale cart review' }).click();
    const lab = page.getByRole('region', { name: 'Second scenario: stale cart review' });
    await expect(lab.getByRole('heading')).toBeVisible();
    await lab.getByRole('button', { name: 'Review cart' }).click();
    await lab.getByLabel('Quantity').selectOption('2');
    await lab.getByRole('button', { name: 'Try simulated confirmation' }).click();
    await expect(lab.locator('output')).toContainText('accepted a stale review');
    await lab.getByRole('button', { name: 'Apply current-review repair' }).click();
    await lab.getByRole('button', { name: 'Try simulated confirmation' }).click();
    await expect(lab.locator('output')).toContainText('cart changed after review');
    await lab.getByRole('button', { name: 'Reset second scenario' }).click();
    await expect(lab.getByLabel('Quantity')).toHaveValue('1');
    await expect(page.getByRole('button', {name: 'Start human run'})).toBeVisible();
  }
});
