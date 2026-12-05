import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { _electron } from 'playwright';
import { readOneTemplate, registration } from '../src/core/a4-layout.js';
import { readDxf } from '../src/core/dxf.js';
import { makePlan } from '../src/core/cam.js';
import { syntheticSheet } from './one-a4-fixture.js';
import { assertTwiddleTheme, assertCompactFrame, assertWindowsTitleBar, assertMacTitleBar } from './twiddle-theme.js';

const scratch = await mkdtemp(join(tmpdir(), 'laser-a4-'));
let templateFile = process.env.LASER_ONE_A4_TEST_TEMPLATE;
if (!templateFile) {
  templateFile = join(scratch, 'ONE-A4.html');
  await writeFile(templateFile, syntheticSheet());
}
const { slots } = readOneTemplate(await readFile(templateFile, 'utf8'));
const output = join(scratch, 'exports');
await mkdir(output);
const executablePath = process.argv[2] ? resolve(process.argv[2]) : undefined;
const application = await _electron.launch({
  executablePath,
  args: [...(executablePath ? [] : ['.']), '--simulate', `--user-data-dir=${join(scratch, 'profile')}`],
  env: { ...process.env, LASER_ONE_A4_TEST_TEMPLATE: templateFile },
  timeout: 30000
});
const workbench = await application.firstWindow();
const errors = [];
workbench.on('pageerror', error => errors.push(error.message));
const request = (method, value) => workbench.evaluate(async input => (await window.workbench.request(input.method, input.value)), { method, value });
const label = (page, id, value) => page.waitForFunction(([id, value]) =>
  document.getElementById(id).textContent.includes(value), [id, value], { timeout: 10000 });
const ready = () => workbench.waitForFunction(() => !document.querySelector('#zero').disabled, null, { timeout: 5000 });
const expectValue = (page, id, expected) => page.waitForFunction(([id, expected]) =>
  Math.abs(Number(document.getElementById(id).value) - expected) < .0001, [id, expected], { timeout: 5000 });

let layout;
try {
  await application.evaluate(({ session }, directory) => {
    globalThis.a4Downloads = {};
    session.defaultSession.on('will-download', (_event, item) => {
      const name = item.getFilename();
      item.setSavePath(directory + '/' + name);
      item.once('done', (_e, state) => { globalThis.a4Downloads[name] = state; });
    });
  }, output);
  const opened = application.waitForEvent('window', { timeout: 12000 });
  await workbench.locator('#openOneLayout').click();
  layout = await opened;
  layout.on('pageerror', error => errors.push(error.message));
  await layout.locator('#layout-workspace').waitFor({ state: 'visible', timeout: 10000 });
  await assertTwiddleTheme(layout, '#send-layout');
  await assertWindowsTitleBar(application, layout, ['#back', '#export', '#send-layout'], 840);
  await assertMacTitleBar(application, layout, { sheet: true });
  assert.equal(await layout.locator('.slot').count(), 6);
  await label(layout, 'count', '0 / 6');
  const firstY = Number(await layout.locator('#panel-y').inputValue());
  const firstX = Number(await layout.locator('#panel-x').inputValue());
  assert.notEqual(firstY, slots[0].y);
  await layout.locator('#panel-y').fill(String(firstY + 2.5));
  await layout.locator('#panel-y').blur();
  await label(layout, 'status', '已调整面板位置');
  await expectValue(layout, 'panel-y', firstY + 2.5);
  const secondX = await layout.locator('.slot').nth(1).click().then(() => layout.locator('#panel-x').inputValue());
  await layout.locator('.slot').first().click();
  await layout.locator('#panel-x').fill(secondX);
  await layout.locator('#panel-x').blur();
  await label(layout, 'status', '重叠');
  await expectValue(layout, 'panel-x', firstX);
  await layout.locator('#drag-mode').selectOption('panel');
  const sheet = await layout.locator('#sheet').boundingBox();
  const x = sheet.x + (firstX + slots[0].width / 2) * sheet.width / 210;
  const y = sheet.y + (firstY + 2.5 + slots[0].height / 2) * sheet.height / 297;
  await layout.mouse.move(x, y);
  await layout.mouse.down();
  await layout.mouse.move(x, y + 4);
  await layout.mouse.up();
  await layout.waitForFunction(base => Number(document.querySelector('#panel-y').value) > base + .5, firstY + 2.5);
  await label(layout, 'status', '已调整面板位置');
  await layout.locator('#drag-mode').selectOption('art');

  const image = await layout.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 20; c.height = 45;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#008fb2'; ctx.fillRect(0, 0, 20, 45);
    return c.toDataURL('image/png').split(',')[1];
  });
  await layout.locator('#multi-file').setInputFiles({ name: 'test-image.png', mimeType: 'image/png', buffer: Buffer.from(image, 'base64') });
  await label(layout, 'count', '1 / 6');
  await layout.locator('#fit-contain').click();
  await layout.locator('#rotation-value').fill('15');
  await layout.locator('#rotation-value').blur();
  await layout.locator('#duplicate').click();
  await label(layout, 'count', '2 / 6');
  assert.equal(await layout.locator('#rotation-value').inputValue(), '15');
  await layout.locator('#dpi').selectOption('150');

  async function download(format, suffix) {
    await layout.locator('#format').selectOption(format);
    await layout.locator('#export').click();
    const end = Date.now() + 12000;
    while (Date.now() < end) {
      const state = await application.evaluate(() => globalThis.a4Downloads);
      const name = Object.keys(state).find(key => key.endsWith(suffix));
      if (name) {
        assert.equal(state[name], 'completed');
        return readFile(join(output, name));
      }
      await sleep(50);
    }
    assert.fail('export failed ' + format + ' ' + (await layout.locator('#status').textContent()));
  }

  const pdf = (await download('PDF', '.pdf')).toString('latin1');
  assert.ok(pdf.includes('/MediaBox [0 0 595.2755906 841.8897638]'));
  assert.ok(pdf.includes('/PrintScaling /None'));
  const png = await download('PNG', '.png');
  assert.ok(png.includes(Buffer.from('pHYs')));
  const colorTest = await layout.evaluate(async ({ image, marks }) => {
    const img = new Image();
    img.src = 'data:image/png;base64,' + image;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = img.width; canvas.height = img.height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const colorAt = (x, y) => {
      const ix = Math.round(x * canvas.width / 210), iy = Math.round((297 - y) * canvas.height / 297);
      const pixels = ctx.getImageData(ix - 2, iy - 2, 5, 5).data;
      return Math.min(...Array.from({ length: 25 }, (_, i) => pixels[i * 4] + pixels[i * 4 + 1] + pixels[i * 4 + 2]));
    };
    return [...marks.map(({ x, y }) => colorAt(x, y)), colorAt(105, 24), colorAt(105, 288)];
  }, { image: png.toString('base64'), marks: registration });
  assert.ok(colorTest.slice(0, 4).every(value => value < 300), JSON.stringify(colorTest));
  assert.ok(colorTest.slice(4).every(value => value > 700), JSON.stringify(colorTest));
  const jpeg = await download('JPEG', '.jpg');
  const jfif = jpeg.indexOf(Buffer.from('JFIF\0'));
  assert.ok(jfif > 0);
  assert.equal(jpeg.readUInt16BE(jfif + 8), 150);
  const dxf = readDxf((await download('DXF', '.dxf')).toString('utf8'));
  assert.deepEqual(dxf.markers, registration.map(({ x, y }) => [x, y]));
  await mkdir('test-results', { recursive: true });
  await layout.screenshot({ path: 'test-results/a4-layout.png' });
  await assertCompactFrame(layout, { width: 905, height: 650 }, ['#send-layout', '#drag-mode', '#stage']);
  console.log('PASS six slots, image transforms, full-panel placement and PDF/PNG/JPEG/DXF exports');

  await layout.locator('#send-layout').click();
  await label(workbench, 'fileName', 'ONE-A4.dxf');
  const { job, profile } = (await request('info')).value;
  assert.ok(job.oneLayout);
  assert.deepEqual(job.placement, { mode: 'drawing', x: 0, y: 0 });
  assert.deepEqual(job.marks.design, dxf.markers);
  assert.equal(await workbench.locator('#alignTab').getAttribute('aria-selected'), 'true');
  assert.ok(await workbench.locator('#unit').isDisabled());
  assert.deepEqual(job.options.map(({ name, enabled }) => [name, enabled]), [['02_PANEL_CUT', true], ['03_A4_FRAME', false]]);
  assert.equal(job.plan.layers[0].lines.length, 36);
  assert.deepEqual(job.plan, makePlan(dxf, job.options, job.placement, profile));
  await workbench.locator('#openOneLayout').click();
  await layout.locator('#rotation-value').waitFor({ state: 'visible' });
  assert.equal(await layout.locator('#rotation-value').inputValue(), '15');
  if (process.platform === 'win32') {
    const nativeLayout = await application.browserWindow(layout);
    await nativeLayout.evaluate(win => win.close());
    assert.equal(await nativeLayout.evaluate(win => win.isVisible()), false);
  } else await layout.locator('#back').click();
  console.log('PASS direct DXF handoff, disabled paper outline and four prefilled references');

  await workbench.locator('#connect').click();
  await label(workbench, 'status', 'GRBL 已连接');
  assert.ok(!(await request('saveProfile', { ...profile, height: 320, range: { x: 0, y: 0, width: 300, height: 320 } })).error);
  assert.ok(!(await request('fixture', { settings: { 131: 320 }, wco: [-300, -320] })).error);
  await ready();
  assert.ok(!(await request('motor', { x: false, y: false, homeX: false, homeY: false })).error);
  await workbench.locator('#home').click();
  await label(workbench, 'protection', '已启用');
  const markButton = name => workbench.getByRole('button', { name: '记录 ' + name + ' 点', exact: true });
  for (const [i, { name, x, y }] of registration.entries()) {
    await ready();
    assert.ok(!(await request('fixture', { machine: [x + 2 - 300, y + 3 - 320] })).error);
    await label(workbench, 'droX', (x + 2).toFixed(3));
    await label(workbench, 'droY', (y + 3).toFixed(3));
    await markButton(name).click();
    await label(workbench, 'captureCount', `${i + 1} / 4`);
    if (i === 0) assert.deepEqual((await request('info')).value.job.marks.prediction[1], [204, 11]);
  }
  await workbench.locator('#align').click();
  await label(workbench, 'aligned', '已应用四点对位');
  const alignedJob = (await request('info')).value.job;
  assert.ok(Math.abs(alignedJob.plan.bounds.minX - job.plan.bounds.minX - 2) < .0015);
  await workbench.locator('#frame').click();
  await ready();
  const snapshot = (await request('fixture', {})).value;
  assert.ok(snapshot.commands.some(command => command.startsWith('$J=')));
  assert.equal(snapshot.power, 0);
  assert.deepEqual(errors, []);
  console.log('PASS four-point calibration and light-off frame on simulated GRBL');
} catch (error) {
  await mkdir('test-results', { recursive: true });
  for (const [name, page] of [['layout', layout], ['workbench', workbench]]) {
    if (page) await page.screenshot({ path: `test-results/a4-${name}-failure.png`, timeout: 2000 }).catch(() => {});
  }
  if (errors.length) console.error(errors.join('\n'));
  throw error;
} finally { await application.close(); }
