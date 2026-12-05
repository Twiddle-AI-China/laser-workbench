import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

export const paper = Object.freeze({ width: 210, height: 297 });
export const panelLayer = '02_PANEL_CUT';
export const paperLayer = '03_A4_FRAME';
const registrationLayer = '00_REGISTRATION';
const bleed = 1;
const markInset = 8;
const tolerance = 0.0001;
const keys = ['A', 'B', 'C', 'D'];
const fixed = value => Math.round(value * 1000) / 1000;
const finite = Number.isFinite;
const sectionStart = ([code, value]) => code === '0' && value === 'SECTION';
const isEntity = ([code]) => code === '0';

export const registration = Object.freeze([
  [markInset, markInset],
  [paper.width - markInset, markInset],
  [paper.width - markInset, paper.height - markInset],
  [markInset, paper.height - markInset]
].map(([x, y], index) => Object.freeze({ name: keys[index], x, y })));

function inertScript(html, id, type) {
  const regex = new RegExp(`<script\\s+id=["']${id}["']\\s+type=["']${type}["']\\s*>([^<]+)</script>`, 'i');
  const text = regex.exec(html)?.[1]?.trim();
  if (!text) throw new Error('模板缺少内嵌面板数据。');
  return text;
}

function parseSections(dxf) {
  const lines = dxf.trimEnd().split(/\r?\n/);
  if (lines.length % 2) throw new Error('模板 DXF 组码不完整。');
  const sections = new Map();
  let current;
  for (let i = 0; i < lines.length; i += 2) {
    const pair = [lines[i].trim(), lines[i + 1]];
    if (sectionStart(pair) && lines[i + 2]?.trim() === '2') {
      current = [];
      sections.set(lines[i + 3].trim(), current);
      i += 2;
    } else if (pair[0] === '0' && pair[1] === 'ENDSEC') {
      current = null;
    } else if (current) current.push(pair);
  }
  return sections;
}

function entityGroups(pairs) {
  const result = [];
  for (const pair of pairs || []) {
    if (isEntity(pair)) result.push([]);
    if (!result.length) throw new Error('模板 DXF 实体记录异常。');
    result.at(-1).push(pair);
  }
  return result;
}

const valueOf = (pairs, code) => pairs.find(([key]) => key === code)?.[1];
const entityType = pairs => pairs[0][1];
const xs = entity => entity.filter(([code]) => code === '10').map(([, value]) => value);
const ys = entity => entity.filter(([code]) => code === '20').map(([, value]) => value);
const least = items => items.reduce((best, value) => Number(value) < Number(best) ? value : best);
const greatest = items => items.reduce((best, value) => Number(value) > Number(best) ? value : best);

function validPath(path) {
  const coordinates = { M: 2, L: 2, C: 6, Z: 0 };
  return Array.isArray(path) && path.length >= 3 && path.length <= 1000 && path[0][0] === 'M' &&
    path.at(-1)[0] === 'Z' && path.every(item => Array.isArray(item) && Object.hasOwn(coordinates, item[0]) &&
      item.length === coordinates[item[0]] + 1 && item.slice(1).every(n => finite(n) && Math.abs(n) <= 400));
}

export function readOneTemplate(html) {
  if (typeof html !== 'string' || html.length > 2_000_000) throw new Error('请选择有效的 ONE-A4.html 模板。');
  const geometry = JSON.parse(inertScript(html, 'template-data', 'application/json'));
  const compressed = Buffer.from(inertScript(html, 'dxf-source', 'application/octet-stream'), 'base64');
  const dxf = gunzipSync(compressed, { maxOutputLength: 2_000_000 });
  const sha = createHash('sha256').update(dxf).digest('hex');
  if (sha !== geometry.sourceSha256) throw new Error('内嵌 DXF 校验不匹配。');
  if (geometry.paper?.width !== paper.width || geometry.paper?.height !== paper.height || !Array.isArray(geometry.slots) ||
      geometry.slots.length !== 6) throw new Error('当前支持六槽 ONE A4 模板。');
  const slots = geometry.slots.map(({ x, y, width, height, outline, holes }) => {
    if (![x, y, width, height].every(finite) || x < 0 || y < 0 || width <= 0 || height <= 0 ||
        x + width > paper.width || y + height > paper.height || !validPath(outline) ||
        !Array.isArray(holes) || holes.length !== 5 || !holes.every(validPath)) {
      throw new Error('模板面板的尺寸、轮廓或孔位记录无效。');
    }
    return { x, y, width, height, outline, holes };
  });
  const sections = parseSections(dxf.toString('utf8'));
  const entities = entityGroups(sections.get('ENTITIES'));
  const a4 = entities.pop();
  if (!a4 || entityType(a4) !== 'LWPOLYLINE' || xs(a4).length !== 4 || ys(a4).length !== 4 ||
      entities.length !== slots.length * 6) throw new Error('模板需要六块完整面板和 A4 外框。');
  const a4X = least(xs(a4)), a4Y = greatest(ys(a4));
  if (Math.abs(Number(greatest(xs(a4))) - Number(a4X) - paper.width) > .05 ||
      Math.abs(Number(a4Y) - Number(least(ys(a4))) - paper.height) > .05) throw new Error('模板的 A4 外框尺寸无效。');

  const panelGroups = [];
  const used = new Set();
  for (let i = 0; i < entities.length; i += 6) {
    const parts = entities.slice(i, i + 6);
    const outline = parts.at(-1);
    if (entityType(outline) !== 'LWPOLYLINE' || !xs(outline).length || !ys(outline).length ||
        parts.slice(0, -1).some(entity => !['ELLIPSE', 'CIRCLE', 'SPLINE'].includes(entityType(entity)))) {
      throw new Error('模板中有面板的孔位或轮廓类型无法识别。');
    }
    const minX = least(xs(outline)), maxY = greatest(ys(outline));
    const x = Number(minX) - Number(a4X), y = Number(a4Y) - Number(maxY);
    const index = slots.findIndex(slot => Math.abs(slot.x - x) < tolerance && Math.abs(slot.y - y) < tolerance);
    if (index < 0 || used.has(index)) throw new Error('排版轮廓未与对应的 DXF 面板匹配。');
    const width = Number(greatest(xs(outline))) - Number(minX);
    const height = Number(maxY) - Number(least(ys(outline)));
    if (Math.abs(slots[index].width - width) > tolerance || Math.abs(slots[index].height - height) > tolerance) {
      throw new Error('排版模板与内嵌 DXF 的面板尺寸不一致。');
    }
    used.add(index);
    panelGroups.push({ index, parts, minX, maxY });
  }
  const name = String(geometry.name || 'ONE A4').slice(0, 150);
  return { name, slots, sections, a4, a4X, a4Y, panelGroups };
}

export function centeredSlots(slots) {
  const gapX = 4, gapY = 10;
  const columnWidths = [0, 1, 2].map(i => Math.max(slots[i].width, slots[i + 3].width));
  const rowHeights = [0, 3].map(i => Math.max(...slots.slice(i, i + 3).map(slot => slot.height)));
  const x0 = (paper.width - columnWidths.reduce((sum, w) => sum + w, 0) - 2 * gapX) / 2;
  const y0 = (paper.height - rowHeights[0] - rowHeights[1] - gapY) / 2;
  return slots.map((slot, index) => {
    const col = index % 3, row = Math.floor(index / 3);
    const x = x0 + columnWidths.slice(0, col).reduce((sum, w) => sum + w + gapX, 0);
    const y = y0 + (row ? rowHeights[0] + gapY : 0);
    return { x: fixed(x), y: fixed(y) };
  });
}

function overlap(a, b) {
  return a.left < b.right - 1e-6 && a.right > b.left + 1e-6 &&
    a.top < b.bottom - 1e-6 && a.bottom > b.top + 1e-6;
}

export function validateSlots(positions, slots) {
  if (!Array.isArray(positions) || positions.length !== slots.length) throw new Error('排版需要六个槽位。');
  const boxes = [];
  for (const [index, position] of positions.entries()) {
    const { x, y } = position || {};
    const { width, height } = slots[index];
    const title = `槽位 ${index + 1}`;
    if (!finite(x) || !finite(y) || x - bleed < 0 || y - bleed < 0 ||
        x + width + bleed > paper.width || y + height + bleed > paper.height) {
      throw new Error(`${title}超出 A4 纸面或出血范围。`);
    }
    const box = { left: x - bleed, right: x + width + bleed, top: y - bleed, bottom: y + height + bleed };
    const clash = boxes.findIndex(b => overlap(box, b));
    if (clash >= 0) throw new Error(`${title}与槽位 ${clash + 1} 的出血范围重叠。`);
    const mark = registration.find(({ x, y }) => {
      const cy = paper.height - y;
      return overlap(box, { left: x - 3, right: x + 3, top: cy - 5.5, bottom: cy + 5.5 });
    });
    if (mark) throw new Error(`${title}覆盖了 ${mark.name} 定位点。`);
    boxes.push(box);
  }
  return positions.map(({ x, y }) => ({ x, y }));
}

// Exact decimal translation leaves every relative coordinate, vector and curve parameter untouched.
function decimal(value) {
  const match = String(value).trim().match(/^([+-]?)(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/);
  if (!match || match[2].length + (match[3]?.length || 0) > 100 || Math.abs(Number(match[4] || 0)) > 100) {
    throw new Error('模板坐标格式无效。');
  }
  const frac = match[3] || '';
  const scale = frac.length - Number(match[4] || 0);
  const magnitude = BigInt(match[2] + frac) * (match[1] === '-' ? -1n : 1n);
  return scale < 0 ? [magnitude * 10n ** BigInt(-scale), 0] : [magnitude, scale];
}

function decimalSum(a, b, subtract = false) {
  const [left, leftScale] = decimal(a), [right, rightScale] = decimal(b);
  const scale = Math.max(leftScale, rightScale);
  const n = left * 10n ** BigInt(scale - leftScale) + (subtract ? -right : right) * 10n ** BigInt(scale - rightScale);
  const magnitude = (n < 0 ? -n : n).toString().padStart(scale + 1, '0');
  const integer = magnitude.slice(0, magnitude.length - scale);
  const fraction = scale ? magnitude.slice(-scale).replace(/0+$/, '') : '';
  return (n < 0 ? '-' : '') + integer + '.' + (fraction || '0');
}

function relocate(entity, dx, dy, layer, color) {
  return entity.flatMap(([code, value]) => {
    if (code === '420') return [];
    if (code === '8') return [[code, layer]];
    if (code === '62') return [[code, color]];
    if (code === '10') return [[code, decimalSum(value, dx)]];
    if (code === '20') return [[code, decimalSum(value, dy)]];
    // Ellipse 11/21 vectors, spline knots and weights, and polyline bulges are not positions.
    return [[code, value]];
  });
}

function layerTable(table, handle) {
  const index = table.findIndex((pair, i) => pair[0] === '0' && pair[1] === 'TABLE' &&
    table[i + 1]?.[0] === '2' && table[i + 1]?.[1] === 'LAYER');
  const end = table.findIndex(([code, value], i) => i > index && code === '0' && value === 'ENDTAB');
  if (index < 0 || end < 0) throw new Error('模板 DXF 缺少图层表。');
  const headEnd = table.findIndex(([code, value], i) => i > index && code === '0' && value === 'LAYER');
  if (headEnd < 0 || headEnd > end) throw new Error('模板 DXF 图层表无记录。');
  const header = table.slice(index, headEnd);
  const owner = valueOf(header, '5');
  const existing = entityGroups(table.slice(headEnd, end));
  const names = [[registrationLayer, '7'], [panelLayer, '5'], [paperLayer, '1']];
  const newLayers = names.flatMap(([name, color]) => [
    ['0', 'LAYER'], ['5', handle()], ['330', owner], ['100', 'AcDbSymbolTableRecord'],
    ['100', 'AcDbLayerTableRecord'], ['2', name], ['70', '0'], ['62', color], ['6', 'Continuous']
  ]);
  const count = existing.length + names.length;
  return [...table.slice(0, index), ...header.map(([code, value]) => [code, code === '70' ? String(count) : value]),
    ...existing.flat(), ...newLayers, ...table.slice(end)];
}

export function makeOneDxf(template, positions) {
  const placements = validateSlots(positions, template.slots);
  let seed = 0n;
  for (const pairs of template.sections.values()) {
    for (const [code, value] of pairs) {
      if (['5', '105'].includes(code) && /^[\da-f]+$/i.test(value)) {
        const handle = BigInt('0x' + value);
        if (handle > seed) seed = handle;
      }
    }
  }
  const handle = () => (++seed).toString(16).toUpperCase();
  const tables = layerTable(template.sections.get('TABLES') || [], handle);
  const owner = valueOf(template.a4, '330');
  const marks = registration.flatMap(({ x, y }) => [
    ['0', 'POINT'], ['5', handle()], ['330', owner], ['100', 'AcDbEntity'], ['8', registrationLayer],
    ['100', 'AcDbPoint'], ['10', String(x)], ['20', String(y)], ['30', '0.0']
  ]);
  const panels = template.panelGroups.flatMap(({ index, minX, maxY, parts }) => {
    const { x, y } = placements[index];
    const dx = decimalSum(x, minX, true);
    const top = decimalSum(paper.height, y, true);
    const dy = decimalSum(top, maxY, true);
    return parts.flatMap(entity => relocate(entity, dx, dy, panelLayer, '5'));
  });
  const border = relocate(template.a4, decimalSum(0, template.a4X, true),
    decimalSum(paper.height, template.a4Y, true), paperLayer, '1');
  const nextHandle = handle();
  const lines = [];
  for (const [name, pairs] of template.sections) {
    let output = pairs;
    if (name === 'ENTITIES') output = [...marks, ...panels, ...border];
    if (name === 'TABLES') output = tables;
    if (name === 'HEADER') output = pairs.map(([code, value], i) =>
      [code, pairs[i - 1]?.[0] === '9' && pairs[i - 1]?.[1] === '$HANDSEED' ? nextHandle : value]);
    lines.push('0', 'SECTION', '2', name, ...output.flat(), '0', 'ENDSEC');
  }
  lines.push('0', 'EOF', '');
  return lines.join('\r\n');
}

export function layoutView(template) {
  return { name: template.name, slots: template.slots, paper, registration,
    defaultPositions: centeredSlots(template.slots), bleed };
}
