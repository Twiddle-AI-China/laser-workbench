import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { _electron } from 'playwright';
import { twoLayers } from './drawings.js';
import { assertTwiddleTheme, assertCompactFrame, assertWindowsTitleBar, assertMacTitleBar } from './twiddle-theme.js';

const packaged = process.argv[2] ? resolve(process.argv[2]) : undefined;
const data = await mkdtemp(join(tmpdir(), 'laser-workbench-test-'));
const application = await _electron.launch({
  executablePath: packaged,
  args: [...(packaged ? [] : ['.']), '--simulate', '--user-data-dir=' + data],
  timeout: 30000
});
const page = await application.firstWindow();
page.setDefaultTimeout(12000);
const errors = [];
page.on('pageerror', error => errors.push(error.message));
const $ = selector => page.locator('#' + selector);
const click = id => $(id).click();
const expectText = (id, value) => page.waitForFunction(([key, expected]) => document.getElementById(key).textContent.includes(expected), [id, value]);
const enabled = id => page.waitForFunction(key => !document.getElementById(key).disabled, id);
const fixture = data => page.evaluate(async data => (await window.workbench.request('fixture', data)).value, data);
const xyz = async () => [Number(await $('droX').textContent()), Number(await $('droY').textContent())];
const seek = async (x, y) => {
  const current = await fixture({});
  await fixture({ machine: [x + current.wco[0], y + current.wco[1]] });
  await page.waitForFunction(([x, y]) => Math.abs(Number(document.getElementById('droX').textContent) - x) < .002 &&
    Math.abs(Number(document.getElementById('droY').textContent) - y) < .002, [x, y]);
};

try {
  await page.waitForLoadState('load');
  await expectText('fileName', '未打开图纸');
  assert.equal(await page.title(), '激光工作台');
  await assertTwiddleTheme(page, '#open');
  await assertWindowsTitleBar(application, page, ['#port', '#connect', '#machineSettings'], 820);
  await assertMacTitleBar(application, page);
  const dpad = await page.locator('[data-direction]').evaluateAll(buttons => Object.fromEntries(buttons.map(button => {
    const bounds = button.getBoundingClientRect();
    return [button.dataset.direction, { x: bounds.x, y: bounds.y }];
  })));
  assert.ok(dpad.left.x < dpad.up.x && dpad.up.x < dpad.right.x);
  assert.ok(dpad.up.y < dpad.left.y && dpad.right.y < dpad.down.y && dpad.left.y === dpad.right.y);
  assert.equal(await $('dxfFile').getAttribute('accept'), '.dxf');
  assert.equal(await page.getByText('打开 G-code', { exact: true }).count(), 0);
  await enabled('connect');
  await click('connect');
  await expectText('status', 'GRBL 已连接');
  await enabled('home'); await click('home');
  await expectText('protection', '已启用');
  await enabled('zero');
  console.log('PASS Electron startup, simulated connection, settings and homing');

  await click('stepMode');
  await page.locator('h1').click();
  const [before] = await xyz();
  await page.keyboard.down('ArrowLeft');
  await page.keyboard.down('ArrowLeft');
  await page.keyboard.up('ArrowLeft');
  await expectText('droX', (before - .1).toFixed(3));
  await click('holdMode');
  await page.locator('h1').click();
  await page.keyboard.down('ArrowLeft');
  await page.waitForFunction(before => Number(document.getElementById('droX').textContent) < before - 1.2, before);
  await page.keyboard.up('ArrowLeft');
  await enabled('zero');
  const after = await xyz();
  await sleep(180);
  assert.deepEqual(await xyz(), after);
  assert.ok((await fixture({})).commands.includes('RT:133'));
  await click('focusEnable');
  await page.locator('h1').click();
  await page.keyboard.down('f');
  await page.waitForFunction(async () => (await window.workbench.request('fixture', {})).value.commands.includes('M3 S3'));
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await page.keyboard.up('f');
  await enabled('zero');
  assert.equal((await fixture({})).power, 0);
  console.log('PASS held arrow movement, release, precision step and hold-to-focus blur');

  await $('dxfFile').setInputFiles({ name: 'two-layers.dxf', mimeType: 'application/dxf', buffer: Buffer.from(twoLayers) });
  await expectText('fileName', 'two-layers.dxf');
  await expectText('fileDetails', '2 层');
  await page.getByRole('button', { name: '选择图层 Score' }).click();
  await click('upLayer');
  await $('speed').fill('1250');
  await $('power').fill('42');
  await sleep(220);
  assert.equal(await $('power').inputValue(), '42');
  await $('power').blur();
  await $('air').check();
  await $('constant').check();
  await enabled('run');
  assert.match(await $('layers').locator('button').first().textContent(), /Score/);
  await click('frame');
  await enabled('run');
  assert.equal((await fixture({})).power, 0);
  console.log('PASS DXF-only input, layer reorder, parameters and light-off framing');

  await click('alignTab');
  await seek(6, 7);
  await page.getByRole('button', { name: '记录 A 点' }).click();
  await expectText('captureCount', '1 / 4');
  await enabled('goNext');
  await click('goNext');
  await expectText('droX', '26.000');
  await expectText('droY', '7.000');
  await enabled('zero');
  await page.getByRole('button', { name: '记录 B 点' }).click();
  await seek(26, 17); await page.getByRole('button', { name: '记录 C 点' }).click();
  await seek(6, 17); await page.getByRole('button', { name: '记录 D 点' }).click();
  await expectText('captureCount', '4 / 4');
  await enabled('align'); await click('align');
  await expectText('aligned', '已应用四点对位');
  await enabled('run'); await click('run');
  await expectText('status', '加工完成');
  const report = await fixture({});
  const machiningLines = report.commands.filter(line => /F1250 S420|M3 S0|M4 S0|M8/.test(line));
  assert.ok(machiningLines.some(line => /X15 Y13 F1250 S420/.test(line)), machiningLines.join('\n'));
  assert.ok(machiningLines.indexOf('M3 S0') < machiningLines.indexOf('M4 S0'));
  assert.ok(machiningLines.includes('M8'));
  assert.equal(report.power, 0);
  assert.equal(report.coolant, 'M9');
  await enabled('zero'); await click('zero');
  await expectText('markFeedback', '坐标基准已变化');
  assert.ok(await $('run').isDisabled());
  await click('restore');
  await expectText('aligned', '未应用对位');
  console.log('PASS predicted machine target, four-point correction, compiled layer parameters and stale alignment rejection');

  const sample = join(data, 'device.lbdev');
  await writeFile(sample, JSON.stringify({ DeviceList: [{ Name: 'GRBL', Type: 'Serial', DisplayName: '打样台',
    Width: 300, Height: 200, MirrorX: false, MirrorY: false, Settings: { BaudRate: 115200, S_Scale: 1000, AirAssistM7: false }
  }] }));
  await application.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
  }, sample);
  await click('machineSettings');
  if (process.platform === 'win32') {
    await $('profileName').fill('Edit test');
    await $('profileName').press('Control+a');
    await page.keyboard.type('B');
    assert.equal(await $('profileName').inputValue(), 'B');
    await $('profileName').press('Control+z');
    assert.equal(await $('profileName').inputValue(), 'Edit test');
  }
  await click('importProfile');
  await page.waitForFunction(() => document.querySelector('#profileName').value === '打样台');
  await $('invertX').check();
  await $('profileForm').getByRole('button', { name: '保存机器设置' }).click();
  await expectText('status', '已保存机器设置');
  assert.equal(await page.evaluate(async () => (await window.workbench.request('info')).value.profile.invertX), true);

  const backup = join(data, '激光主板备份.lbset');
  await writeFile(backup, JSON.stringify({
    Name: 'GRBL', Settings: [['0x82', 620], ['0x83', 420], ['0x1e', 800], ['0x14', false],
      ['0x15', true], ['0x16', true], ['0x170000', true], ['0x30001', true]].map(([ID, Value]) => ({ ID, Value }))
  }));
  await application.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
  }, backup);
  const activeProfile = () => page.evaluate(async () => (await window.workbench.request('info')).value.profile);
  const beforeBackup = await activeProfile();
  const beforeImport = (await fixture({})).commands;
  await click('machineSettings');
  await $('profileOrigin').selectOption('rear-right');
  await $('baud').fill('250000');
  await $('airMode').selectOption('M7');
  const motorBefore = await Promise.all(['motorX', 'motorY', 'homeX', 'homeY'].map(id => $(id).isChecked()));
  await click('importProfile');
  await expectText('backupSummary', '620 × 420 mm，PWM 上限 800，回零开启，硬限位开启，软限位关闭');
  assert.deepEqual(await activeProfile(), beforeBackup);
  assert.deepEqual(await Promise.all(['width', 'height', 'rangeW', 'rangeH', 'sMax'].map(id => $(id).inputValue())),
    ['620', '420', '620', '420', '800']);
  assert.deepEqual(await Promise.all(['profileOrigin', 'baud', 'airMode'].map(id => $(id).inputValue())),
    ['rear-right', '250000', 'M7']);
  assert.equal(await $('invertX').isChecked(), true);
  assert.equal(await $('invertY').isChecked(), false);
  assert.deepEqual(await Promise.all(['motorX', 'motorY', 'homeX', 'homeY'].map(id => $(id).isChecked())), motorBefore);
  await $('rangeX').fill('12');
  await $('rangeW').fill('240');
  await click('importProfile');
  await expectText('backupSummary', '仅预填工作台，不写入主板');
  assert.equal(await $('rangeX').inputValue(), '12');
  assert.equal(await $('rangeW').inputValue(), '240');
  await mkdir('test-results', { recursive: true });
  await page.screenshot({ path: join('test-results', 'firmware-import.png') });
  await $('profileForm').getByRole('button', { name: '保存机器设置' }).click();
  await expectText('status', '已保存机器设置');
  assert.deepEqual(await activeProfile(), { ...beforeBackup, width: 620, height: 420, sMax: 800,
    range: { x: 12, y: 0, width: 240, height: 420 }, origin: 'rear-right', baud: 250000, air: 'M7' });
  assert.deepEqual((await fixture({})).commands, beforeImport);
  console.log('PASS LightBurn GRBL backup preview and local-only save without overwriting custom ranges or firmware');

  await click('macroTab'); await click('newMacro'); await $('macroName').fill('关闭激光');
  await $('macroKey').selectOption('F2'); await click('appendAction');
  await $('macroForm').getByRole('button', { name: '保存宏' }).click();
  await page.getByRole('button', { name: '执行 关闭激光' }).click();
  await expectText('status', '已执行 关闭激光');
  console.log('PASS LightBurn import, machine settings, saved macro and macro execution');
  await click('layerTab');
  assert.equal(await $('layerTab').getAttribute('aria-selected'), 'true');
  const screenshot = join('test-results', (packaged ? 'packaged' : 'development') + '.png');
  await mkdir('test-results', { recursive: true });
  await page.screenshot({ path: screenshot });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 1, `horizontal overflow ${overflow}`);

  await assertCompactFrame(page, { width: 980, height: 635 }, ['#machineSettings', '#openOneLayout', '#plot', '#stop']);
  await fixture({ pins: 'X' });
  await expectText('protection', '限位或门禁已触发');
  assert.equal(await $('protection').getAttribute('data-alert'), 'true');
  assert.equal(await $('protection').evaluate(node => getComputedStyle(node).color), 'rgb(163, 25, 40)');
  assert.deepEqual(errors, []);
  console.log(`PASS ${process.platform} ${process.arch} desktop verification`);
} catch (error) {
  const shot = join('test-results', (packaged ? 'packaged' : 'development') + '-failure.png');
  await mkdir('test-results', { recursive: true });
  console.error('UI status', await $('status').textContent().catch(() => ''), 'page errors', errors);
  await page.screenshot({ path: shot, timeout: 2000 }).catch(() => {});
  throw error;
} finally {
  await application.close();
}
