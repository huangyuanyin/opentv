import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { CanvasNode } from '../shared/types.ts';
import { makeValidPng } from './fixtures/media.ts';
import { createServer } from './fixtures/server.ts';
import { launchBrowser, resolveChromeBinary } from './helpers/browser.ts';
import { answerAppConfirmation } from './helpers/app-confirmation.ts';

test('canvas storyboard stitches one 2K or 4K PNG and converts back without losing images', async t => {
  const chrome = resolveChromeBinary();
  if (!chrome) return t.skip('Requires Chrome');
  const root = await mkdtemp(join(tmpdir(), 'opentv-sheet-'));
  const server = await createServer({
    projectsDir: join(root, 'projects'), templatesPath: join(root, 'templates.json'), configPath: join(root, 'config.json'),
    enableWatcher: false, webDistDir: resolve('web/dist'),
  });
  t.after(async () => { await server.close(); await rm(root, { recursive: true, force: true }); });
  const { project, canvas } = await server.store.createProject({ name: 'Film' });
  const nodes: CanvasNode[] = [];
  for (let i = 0; i < 9; i++) {
    const png = makeValidPng(25 + i * 25, 80, 200, i === 5 ? 9 : 16, i === 5 ? 16 : 9);
    const asset = await server.store.saveAssetBuffer(project.id, { filename: i + '.png', buffer: png, kind: 'image', category: 'image' });
    nodes.push({ id: 'shot' + i, type: 'image', position: { x: i % 3 * 370, y: Math.floor(i / 3) * 320 },
      data: { label: 'Scene ' + i, nodeType: 'image', status: 'completed', outputAssets: [asset] } });
  }
  const group = { id: 'group', name: 'Opening', nodeIds: nodes.map(n => n.id), color: '#55cc88' };
  await server.store.updateCanvas(project.id, canvas.id, { nodes, edges: [], groups: [group] });
  const { url } = await server.listen(0, '127.0.0.1');
  const browser = await launchBrowser(t, { executablePath: chrome, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 1200 });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));
  const jobs: string[] = [];
  page.on('request', r => { if (/\/(stitch|export)$/.test(r.url())) jobs.push(r.url()); });
  async function press(selector: string) {
    await page.waitForFunction(sel => {
      const el = document.querySelector(sel);
      if (!el || el.matches(':disabled')) return false;
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }, {}, selector);
    await page.click(selector);
  }
  const click = (id: string) => press('[data-testid="' + id + '"]');
  const saved = async () => (await server.store.getCanvas(project.id, canvas.id)).groups?.[0]?.storyboardSheet;
  await page.goto(url + '/projects/' + project.id + '/canvas/' + canvas.id + '?lang=en');
  await press('.otv-group-title');
  await click('sheet-convert');
  await page.waitForSelector('[data-testid="sheet-stitch"]');
  assert.equal(await page.$$eval('.otv-storyboard-tile', items => items.length), 9);
  assert.equal(await page.$('[data-testid="export-modal"]'), null);
  await click('sheet-numbers');
  await t.waitFor(async () => assert.deepEqual(await saved(),
    { rows: 3, columns: 3, aspectRatio: '16:9', showNumbers: true }));
  await page.reload();
  await page.waitForSelector('.otv-storyboard-tile span');
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.otv-group-title')!).pointerEvents === 'auto');
  await press('.otv-storyboard-tile');
  await page.waitForSelector('.otv-group[data-selected]');
  await page.evaluate(() => {
    document.addEventListener('click', async event => {
      const target = event.target;
      if (!(target instanceof HTMLAnchorElement) || !target.download) return;
      event.preventDefault();
      const img = new Image();
      img.src = target.href;
      await img.decode();
      const ctx = document.createElement('canvas').getContext('2d')!;
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(img, 0, 0, 3, 3);
      const pixels = [0, 1, 2].map(i => ctx.getImageData(i, 0, 1, 1).data[0]);
      document.body.dataset['png' + img.width] = JSON.stringify([target.download, img.height, ...pixels]);
    }, true);
  });
  for (const size of [2048, 4096]) {
    const resume = size === 4096 && await page.evaluateHandle(() => {
      // Hold PNG encoding until the toolbar is gone, even on fast machines.
      const encode = HTMLCanvasElement.prototype.toBlob;
      let finish: () => void;
      HTMLCanvasElement.prototype.toBlob = function (...args) {
        HTMLCanvasElement.prototype.toBlob = encode;
        finish = () => encode.apply(this, args);
        document.body.dataset.encoding = 'true';
      };
      return () => finish();
    });
    await click('sheet-stitch');
    await click('sheet-' + size);
    if (resume) {
      await page.waitForSelector('body[data-encoding]');
      const point = await page.evaluate(() => {
        for (let y = 120; y < innerHeight; y += 60) {
          for (let x = 100; x < innerWidth; x += 60) {
            if (document.elementFromPoint(x, y)?.matches('.react-flow__pane')) return { x, y };
          }
        }
        throw new Error('Canvas background not visible');
      });
      await page.mouse.click(point.x, point.y);
      await page.waitForSelector('[data-testid="sheet-stitch"]', { hidden: true });
      await resume.evaluate(finish => finish());
      await resume.dispose();
    }
    const attribute = 'data-png' + size;
    await page.waitForSelector('body[' + attribute + ']');
    const result = await page.$eval('body', (el, name) => el.getAttribute(name), attribute);
    assert.deepEqual(JSON.parse(result!), ['Opening.png', size * 9 / 16, 25, 50, 75]);
  }
  await press('.otv-storyboard-tile');
  await click('sheet-grid');
  await click('sheet-grid-2');
  await t.waitFor(async () => assert.equal((await saved())?.columns, 2));
  const small = await server.store.getCanvas(project.id, canvas.id);
  assert.equal(small.nodes.length, 9);
  assert.deepEqual(small.groups?.[0].nodeIds, group.nodeIds.slice(0, 4));
  assert.ok(small.nodes[4].position.x > small.nodes[1].position.x);
  await click('sheet-ordinary');
  await page.waitForSelector('[data-testid="sheet-convert"]');
  await t.waitFor(async () => assert.equal(await saved(), undefined));
  await click('sheet-convert');
  await click('sheet-clear');
  await page.waitForSelector('[data-testid="app-confirmation-confirm"]');
  await t.waitFor(async () => assert.ok(await saved()));
  await answerAppConfirmation(page, 'confirm');
  await t.waitFor(async () => assert.equal((await server.store.getCanvas(project.id, canvas.id)).nodes.length, 5));
  assert.deepEqual(jobs, []);
  assert.deepEqual(errors, []);
});
