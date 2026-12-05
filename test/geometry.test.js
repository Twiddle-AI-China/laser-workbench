import test from 'node:test';
import assert from 'node:assert/strict';
import { zipSync, strToU8 } from 'fflate';
import { readDxf } from '../src/core/dxf.js';
import { layerDefaults, makePlan, jobLines } from '../src/core/cam.js';
import { applyFit, fitMarks, predictMarks } from '../src/core/alignment.js';
import { bedFromHome, defaultProfile, guardedRanges, normalizeProfile } from '../src/core/profiles.js';
import { lightBurnDevice, lightBurnProfiles, readLightBurnSettings } from '../src/core/lightburn.js';
import { dxf, polygon, twoLayers } from './drawings.js';

const atOrigin = { mode: 'origin', x: 5, y: 5 };
const choices = model => model.layers.map(layer => ({ id: layer.id, ...layerDefaults }));
const close = (actual, expected, tolerance = .001) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} versus ${expected}`);

test('DXF preserves layer names and drawing scale, including inches and missing units', () => {
  const mm = readDxf(twoLayers);
  assert.deepEqual(mm.layers.map(x => x.name), ['Outline', 'Score']);
  assert.deepEqual(mm.bounds, { minX: 0, maxX: 20, minY: 0, maxY: 10 });
  const line = [0, 'LINE', 8, 'Test', 10, 0, 20, 0, 11, 1, 21, .5];
  const inches = readDxf(dxf(line, 1));
  close(inches.bounds.maxX, 25.4);
  close(inches.bounds.maxY, 12.7);
  assert.equal(readDxf(dxf(line, 0)).assumedUnit, true);
  close(readDxf(dxf(line, 0), 'cm').bounds.maxX, 10);
});

test('DXF handles curve tessellation and catches discarded unsupported geometry', () => {
  const shapes = readDxf(dxf([
    0, 'CIRCLE', 8, 'Circles', 10, 11, 20, 13, 40, 4,
    0, 'LWPOLYLINE', 8, 'Bulge', 90, 2, 70, 0, 10, 0, 20, 0, 42, 1, 10, 10, 20, 0,
    0, 'ARC', 8, 'Arc', 10, 0, 20, 0, 40, 4, 50, 350, 51, 100,
    0, 'ELLIPSE', 8, 'Ellipse', 10, 30, 20, 10, 11, 4, 21, 0, 40, .5, 41, 0, 42, Math.PI * 2
  ]));
  assert.equal(shapes.layers.length, 4);
  const circle = shapes.layers[0].paths[0];
  close(circle[0][0], 15);
  close(circle.at(-1)[0], 15);
  assert.ok(shapes.layers[1].paths[0].some(p => p[1] < -4.9));
  close(shapes.bounds.maxX, 34);
  assert.throws(() => readDxf(dxf([0, 'HATCH', 8, 'Hatch'])), /HATCH/);
  assert.throws(() => readDxf(twoLayers.slice(0, -8)), /不完整/);
});

test('DXF block base and insertion rotation apply before drawing placement', () => {
  const source = dxf([0, 'INSERT', 8, 'Instances', 2, 'Part', 10, 10, 20, 20, 41, 2, 42, 2, 50, 90]);
  const blocks = [0, 'SECTION', 2, 'BLOCKS', 0, 'BLOCK', 8, '0', 2, 'Part', 10, 1, 20, 1,
    0, 'LINE', 8, '0', 10, 1, 20, 1, 11, 6, 21, 1, 0, 'ENDBLK', 0, 'ENDSEC'].join('\n') + '\n';
  const model = readDxf(source.replace('0\nSECTION\n2\nENTITIES\n', blocks + '0\nSECTION\n2\nENTITIES\n'));
  assert.equal(model.layers[0].name, 'Instances');
  close(model.bounds.minX, 10);
  close(model.bounds.maxY, 30);
});

test('cubic DXF spline is flattened within tolerance', () => {
  const curve = [0, 'SPLINE', 8, 'Curves', 70, 0, 71, 3, 72, 8, 73, 4, 74, 0,
    ...[0, 0, 0, 0, 1, 1, 1, 1].flatMap(value => [40, value]),
    ...[[0, 0], [0, 10], [10, 10], [10, 0]].flatMap(([x, y]) => [10, x, 20, y])];
  const model = readDxf(dxf(curve));
  close(model.bounds.maxY, 7.5, .02);
  assert.deepEqual(model.layers[0].paths[0].at(-1), [10, 0]);
});

test('user layer ordering, output toggles, speed, power, M3/M4, gas and passes compile consistently', () => {
  const model = readDxf(twoLayers);
  const [outline, score] = choices(model);
  const plan = makePlan(model, [{ ...score, power: 42, constant: true, air: true, speed: 1250, passes: 2 },
    { ...outline, power: 12, speed: 600 }], atOrigin, { ...defaultProfile, air: 'M7' });
  assert.deepEqual(plan.layers.map(x => x.name), ['Score', 'Outline']);
  const code = jobLines(plan, 'G55', 1000);
  assert.ok(code[0].endsWith('G55'));
  assert.ok(code.indexOf('M3 S0') < code.indexOf('M4 S0'));
  assert.ok(code.indexOf('M7') < code.indexOf('M3 S0'));
  assert.equal(code.filter(line => line.endsWith('F1250 S420')).length, 2);
  assert.ok(code.filter(line => /^G0 /.test(line)).every(line => line.endsWith(' S0')));
  assert.deepEqual(code.slice(-2), ['M5 S0', 'M9']);
  assert.equal(makePlan(model, [outline, { ...score, enabled: false }], atOrigin, defaultProfile).layers.length, 1);
});

test('fill skips holes, closes outlines built from separate lines, and rejects open paths', () => {
  const inside = polygon('Fill', [[4, 4], [16, 4], [16, 8], [4, 8]]);
  const outside = [[0, 0], [20, 0], [20, 10], [0, 10]].flatMap(([x, y], i, a) =>
    [0, 'LINE', 8, 'Fill', 10, x, 20, y, 11, a[(i + 1) % 4][0], 21, a[(i + 1) % 4][1]]);
  const model = readDxf(dxf([...outside, ...inside]));
  const opts = [{ ...choices(model)[0], mode: 'fill', interval: 1 }];
  const plan = makePlan(model, opts, { mode: 'drawing', x: 0, y: 0 }, defaultProfile);
  const rows = plan.layers[0].lines.filter(path => path[0][1] === 5.5);
  assert.equal(rows.length, 2);
  assert.ok(rows.every(path => path.every(([x]) => x <= 4 || x >= 16)));
  const both = makePlan(model, [{ ...opts[0], mode: 'both' }], atOrigin, defaultProfile);
  assert.equal(both.layers[0].lines.length - plan.layers[0].lines.length, 5);
  const open = readDxf(twoLayers);
  assert.throws(() => makePlan(open, choices(open).map(x => ({ ...x, mode: 'fill' })), atOrigin, defaultProfile), /开口/);
});

test('alignment estimates rotation, optional scaling and residuals; rejects mirror', () => {
  const design = [[0, 0], [20, 0], [20, 10], [0, 10]];
  const measured = design.map(([x, y]) => [100 - 1.1 * y, 80 + 1.1 * x]);
  assert.deepEqual(predictMarks(design, [measured[0], null, null, null], true)[1], [120, 80]);
  close(predictMarks(design, [measured[0], measured[1], null, null], true)[2][0], 89);
  const fit = fitMarks(design, measured, true);
  close(fit.angle, Math.PI / 2);
  close(fit.scale, 1.1);
  close(fit.max, 0);
  close(applyFit(fit, design[3])[0], 89);
  assert.throws(() => fitMarks(design, design.map(([x, y]) => [-x, y])), /镜像/);
  assert.ok(fitMarks(design, measured.map(([x, y], i) => [x + (i === 0 ? 2 : 0), y]), true).max > .3);
});

test('LightBurn device and bundle round-trip supported GRBL profile fields', () => {
  const bytes = strToU8(JSON.stringify({ DeviceList: [{ Name: 'GRBL', Type: 'Serial', DisplayName: '设备 A',
    Width: 400, Height: 390, MirrorX: true, MirrorY: true,
    Settings: { BaudRate: 250000, S_Scale: 1000, AirAssistM7: true, StartGCode: 'M3 S1000' }
  }] }));
  const [profile] = lightBurnProfiles(bytes, 'device.lbdev');
  assert.equal(profile.origin, 'rear-right');
  assert.equal(profile.baud, 250000);
  assert.equal(profile.air, 'M7');
  assert.equal(profile.invertX, false);
  assert.equal(profile.range.height, 390);
  const bundle = zipSync({ 'device.lbdev': strToU8(lightBurnDevice(profile)), 'readme.txt': strToU8('sample') });
  assert.deepEqual(lightBurnProfiles(bundle, 'device.lbzip'), [profile]);
  assert.throws(() => lightBurnProfiles(strToU8('{"DeviceList":[{"Name":"Ruida"}]}'), 'device.lbdev'), /未找到/);
});

const lbset = (settings, name = 'GRBL') => strToU8('\uFEFF' + JSON.stringify({
  Name: name, Settings: settings.map(([ID, Value]) => ({ ID, Value }))
}));
const travelSettings = [['0x82', 620.125], ['0x83', 420]];

test('LightBurn .lbset reads travel, PWM and flags without treating split direction bits as profile fields', () => {
  const settings = readLightBurnSettings(lbset([...travelSettings, ['0x1e', 800], ['0x14', false], ['0x15', true],
    ['0x16', 1], ['0x20', 1], ['0x30000', true], ['0x170001', true]]));
  assert.deepEqual(settings, { width: 620.125, height: 420, sMax: 800,
    homing: true, softLimits: false, hardLimits: true, laserMode: true });
  assert.equal(readLightBurnSettings(lbset(travelSettings)).sMax, null);
});

test('LightBurn .lbset rejects invalid or disagreeing travel and unrelated device formats', () => {
  assert.throws(() => readLightBurnSettings(lbset([['0x82', 600]])), /缺少 X\/Y/);
  assert.throws(() => readLightBurnSettings(lbset([['0x82', true], ['0x83', 400]])), /X 行程/);
  assert.throws(() => readLightBurnSettings(lbset([...travelSettings, ['0X82', 600]])), /不一致/);
  assert.throws(() => readLightBurnSettings(lbset([...travelSettings, ['0x1e', 0]])), /PWM 上限/);
  assert.throws(() => readLightBurnSettings(lbset(travelSettings, 'Ruida')), /串口 GRBL/);
  assert.throws(() => readLightBurnSettings(strToU8('{}{')), /无法读取/);
});

test('software work envelope is intersected with physical travel and origin corner', () => {
  const bed = bedFromHome([-2, -198], { 23: 2, 27: 2, 130: 300, 131: 200 });
  assert.deepEqual(bed, { minX: -300, maxX: 0, minY: -200, maxY: 0 });
  const profile = normalizeProfile({ ...defaultProfile, origin: 'rear-right',
    range: { x: 10, y: 6, width: 100, height: 80 } });
  assert.deepEqual(guardedRanges(bed, profile).work, { minX: -110, maxX: -10, minY: -86, maxY: -6 });
  assert.throws(() => normalizeProfile({ ...profile, range: { ...profile.range, width: 301 } }), /可加工宽度/);
});
