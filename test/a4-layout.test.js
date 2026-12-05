import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { centeredSlots, makeOneDxf, panelLayer, paperLayer, readOneTemplate, registration, validateSlots } from '../src/core/a4-layout.js';
import { readDxf } from '../src/core/dxf.js';
import { syntheticSheet } from './one-a4-fixture.js';

function groups(dxf) {
  const words = dxf.trim().split(/\r?\n/);
  const start = words.findIndex((word, i) => word === 'ENTITIES' && words[i - 1] === '2') + 1;
  const out = [];
  for (let i = start; i < words.length; i += 2) {
    const code = words[i].trim(), value = words[i + 1];
    if (code === '0' && value === 'ENDSEC') break;
    if (code === '0') out.push([]);
    out.at(-1).push([code, value]);
  }
  return out;
}

function auditRoundTrip(html) {
  const original = readOneTemplate(html);
  const positions = centeredSlots(original.slots);
  positions[0].y += 3.125;
  const output = makeOneDxf(original, positions);
  const model = readDxf(output);
  assert.deepEqual(model.markers, registration.map(({ x, y }) => [x, y]));
  assert.deepEqual(model.layers.map(layer => [layer.name, layer.paths.length]), [[panelLayer, 36], [paperLayer, 1]]);
  const records = groups(output);
  assert.equal(records.length, 41);
  assert.ok(records.slice(0, 4).every(record => record[0][1] === 'POINT'));
  const relocated = records.slice(4, -1);
  for (const [groupIndex, { index, parts, minX, maxY }] of original.panelGroups.entries()) {
    const x0 = Number(minX), y0 = Number(maxY);
    const { x, y } = positions[index];
    for (const [i, before] of parts.entries()) {
      const after = relocated[groupIndex * 6 + i];
      const same = pairs => pairs.filter(([code]) => !['8', '10', '20', '62', '420'].includes(code));
      assert.deepEqual(same(after), same(before), 'geometry fields, vectors, radii, bulges, knots and entity order');
      for (const [code, from, to] of [['10', x0, x], ['20', y0, 297 - y]]) {
        const a = before.filter(p => p[0] === code), b = after.filter(p => p[0] === code);
        assert.equal(a.length, b.length);
        a.forEach(([, value], j) => assert.ok(Math.abs((Number(value) - from) - (Number(b[j][1]) - to)) < 1e-9));
      }
    }
  }
}

test('A4 maps the six slots by geometry, preserves the 36 original entities and emits four point references', () => {
  auditRoundTrip(syntheticSheet());
});

test('A4 excludes positions that overlap, escape the paper, or cover a registration point', () => {
  const template = readOneTemplate(syntheticSheet());
  const valid = centeredSlots(template.slots);
  assert.deepEqual(validateSlots(valid, template.slots), valid);
  assert.throws(() => validateSlots(valid.map((p, i) => i === 0 ? valid[1] : p), template.slots), /重叠/);
  assert.throws(() => validateSlots(valid.map((p, i) => i === 0 ? { ...p, x: -1 } : p), template.slots), /超出/);
  assert.throws(() => validateSlots(valid.map((p, i) => i === 0 ? { x: 6, y: 7 } : p), template.slots), /覆盖/);
});

test('template loading checks embedded DXF integrity and reads only the template data scripts', () => {
  const html = syntheticSheet();
  assert.ok(readOneTemplate('<script>throw new Error("not executed")</script>' + html));
  assert.throws(() => readOneTemplate(html.replace(/"sourceSha256":"[a-f0-9]+"/, '"sourceSha256":"wrong"')), /校验/);
  assert.throws(() => readOneTemplate('<html></html>'), /模板缺少/);
});

if (process.env.LASER_ONE_A4_TEST_TEMPLATE) {
  test('the supplied ONE-A4.html round-trips all its actual contours and curved holes', () => {
    auditRoundTrip(readFileSync(process.env.LASER_ONE_A4_TEST_TEMPLATE, 'utf8'));
  });
}
