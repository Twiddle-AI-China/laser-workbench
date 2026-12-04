import { applyFit } from './alignment.js';
import { drawingBounds } from './dxf.js';
import { corner, numberIn } from './profiles.js';

export const layerDefaults = Object.freeze({
  enabled: true, mode: 'line', speed: 600, power: 15, air: false,
  constant: false, passes: 1, interval: .2
});

const snap = value => Math.round(value * 1000) / 1000;
const equal = (a, b) => a[0] === b[0] && a[1] === b[1];

export function placementOffset(bounds, placement, profile) {
  const x = numberIn(placement?.x, -100000, 100000, 'X 偏移');
  const y = numberIn(placement?.y, -100000, 100000, 'Y 偏移');
  if (placement.mode === 'drawing') return [x, y];
  if (placement.mode !== 'origin') throw new Error('图纸放置方式无效。');
  const { right, rear } = corner(profile.origin);
  return [x - (right ? bounds.maxX : bounds.minX), y - (rear ? bounds.maxY : bounds.minY)];
}

function closedContours(paths) {
  const closed = [];
  const ends = new Map();
  const used = new Set();
  const key = p => p.map(n => Math.round(n * 100)).join(':');
  for (const path of paths) {
    const first = key(path[0]), last = key(path.at(-1));
    if (first === last) {
      if (path.length < 4) throw new Error('填充需要至少三个不同的顶点。');
      closed.push([...path.slice(0, -1), path[0]]);
      continue;
    }
    for (const [vertex, flip] of [[first, false], [last, true]]) {
      if (!ends.has(vertex)) ends.set(vertex, []);
      ends.get(vertex).push({ path, flip });
    }
  }
  if ([...ends.values()].some(items => items.length !== 2)) throw new Error('填充轮廓开口或相交，请先整理为闭合轮廓。');
  for (const path of paths) {
    if (used.has(path) || key(path[0]) === key(path.at(-1))) continue;
    const start = key(path[0]), chain = [...path];
    used.add(path);
    while (key(chain.at(-1)) !== start) {
      const next = ends.get(key(chain.at(-1))).find(item => !used.has(item.path));
      if (!next) throw new Error('无法闭合填充轮廓。');
      used.add(next.path);
      const vertices = next.flip ? next.path.slice().reverse() : next.path;
      for (const p of vertices.slice(1)) chain.push(p);
    }
    if (chain.length < 4) throw new Error('填充轮廓面积过小。');
    chain[chain.length - 1] = chain[0];
    closed.push(chain);
  }
  return closed;
}

function scanFill(paths, interval) {
  const contours = closedContours(paths);
  const { minY, maxY } = drawingBounds(contours);
  const rows = Math.ceil((maxY - minY) / interval);
  if (rows > 40000) throw new Error('扫描行数太多，请增大填充间距。');
  const firstY = minY + Math.min(interval / 2, (maxY - minY) / 2);
  const edges = contours.flatMap(path => path.slice(1).flatMap((b, i) => {
    const a = path[i];
    if (a[1] === b[1]) return [];
    const [lo, hi] = a[1] < b[1] ? [a, b] : [b, a];
    return [{ x: lo[0], lo: lo[1], hi: hi[1], slope: (hi[0] - lo[0]) / (hi[1] - lo[1]) }];
  })).sort((a, b) => a.lo - b.lo);
  const result = [];
  let active = [];
  let index = 0;
  let samples = 0;
  for (let row = 0; row < rows; row++) {
    const y = firstY + row * interval;
    if (y >= maxY) break;
    while (index < edges.length && edges[index].lo <= y) active.push(edges[index++]);
    active = active.filter(edge => y < edge.hi);
    if ((samples += active.length) > 4_000_000) throw new Error('填充图形太复杂，请增大填充间距或拆分图层。');
    const x = active.map(e => e.x + (y - e.lo) * e.slope).sort((a, b) => a - b);
    if (x.length % 2) throw new Error('填充边界相交异常。');
    const passes = [];
    for (let i = 0; i < x.length; i += 2) {
      if (x[i + 1] - x[i] >= .001) passes.push([[x[i], y], [x[i + 1], y]]);
    }
    for (const line of row % 2 ? passes.reverse().map(line => line.reverse()) : passes) result.push(line);
  }
  if (!result.length) throw new Error('填充未生成有效轨迹。');
  return result;
}

export function makePlan(drawing, options, placement, profile, fit = null) {
  if (!drawing?.layers.length) throw new Error('请先打开 DXF 图纸。');
  if (!Array.isArray(options) || options.length !== drawing.layers.length || new Set(options.map(layer => layer.id)).size !== options.length) {
    throw new Error('图层工艺列表与当前图纸不匹配。');
  }
  const byId = new Map(drawing.layers.map(layer => [layer.id, layer]));
  const [dx, dy] = placementOffset(drawing.bounds, placement, profile);
  const layers = [];
  let commands = 0;
  for (const option of options) {
    const layer = byId.get(option.id);
    if (!layer) throw new Error('图层不存在。');
    if (option.enabled !== true) continue;
    if (!['line', 'fill', 'both'].includes(option.mode)) throw new Error('加工模式无效。');
    const speed = numberIn(option.speed, 1, 30000, '加工速度');
    const power = numberIn(option.power, 0, 100, '加工功率');
    const passes = numberIn(option.passes, 1, 20, '加工遍数');
    if (!Number.isInteger(passes)) throw new Error('加工遍数必须是整数。');
    if (option.air && profile.air === 'none') throw new Error('请先在机器设置中选择气辅控制指令。');
    let paths;
    try {
      const filled = option.mode === 'line' ? [] : scanFill(layer.paths, numberIn(option.interval, .025, 20, '填充间距'));
      paths = option.mode === 'fill' ? filled : filled.concat(layer.paths);
    } catch (error) { throw new Error(`${layer.name} · ${error.message}`); }
    const lines = paths.map(path => {
      const vertices = path.map(([x, y]) => {
        const p = [x + dx, y + dy];
        return (fit ? applyFit(fit, p) : p).map(snap);
      });
      return vertices.filter((p, i) => i === 0 || !equal(p, vertices[i - 1]));
    }).filter(path => path.length > 1);
    if (!lines.length) throw new Error(`${layer.name} 的加工轨迹为空。`);
    commands += passes * lines.reduce((n, path) => n + path.length, 0);
    if (commands > 360000) throw new Error('加工指令太多，请拆分图纸或减少填充。');
    layers.push({ id: layer.id, name: layer.name, color: layer.color, lines, speed, power, passes,
      air: option.air ? profile.air : 'M9', constant: option.constant === true });
  }
  const bounds = drawingBounds(layers.flatMap(layer => layer.lines));
  return { bounds, layers, offset: [dx, dy], commands };
}

const xy = p => `X${p[0]} Y${p[1]}`;

export function jobLines(plan, wcs, pwm) {
  if (!/^G5[4-9]$/.test(wcs)) throw new Error('控制器工件坐标系无效。');
  numberIn(pwm, 1, 1e6, '控制器 PWM 上限');
  const lines = [`G21 G90 G94 G17 ${wcs}`, 'M5 S0', 'M9'];
  for (const layer of plan.layers) {
    const power = snap(layer.power * pwm / 100);
    lines.push(layer.air, layer.constant ? 'M3 S0' : 'M4 S0');
    for (let pass = 0; pass < layer.passes; pass++) {
      for (const path of layer.lines) {
        lines.push(`G0 ${xy(path[0])} S0`);
        lines.push(`G1 ${xy(path[1])} F${snap(layer.speed)} S${power}`);
        for (const p of path.slice(2)) lines.push(`G1 ${xy(p)}`);
      }
    }
    lines.push('M5 S0', 'M9');
  }
  return lines;
}
