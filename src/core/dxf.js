import DxfParser from 'dxf-parser';

const TAU = 2 * Math.PI;
const units = new Map([[1, ['英寸', 25.4]], [2, ['英尺', 304.8]], [4, ['毫米', 1]], [5, ['厘米', 10]], [6, ['米', 1000]]]);
const entities = new Set(['LINE', 'LWPOLYLINE', 'POLYLINE', 'CIRCLE', 'ARC', 'ELLIPSE', 'SPLINE', 'INSERT',
  'POINT', 'BLOCK', 'ENDBLK', 'VERTEX', 'SEQEND']);
const palette = ['#107060', '#a95519', '#335db4', '#944b96', '#455b7b', '#846315'];
const point = p => [p?.x, p?.y];
const close = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-7;

function checkGroups(text) {
  const lines = text.trimEnd().split(/\r?\n/);
  if (lines.length % 2 || lines.at(-2)?.trim() !== '0' || lines.at(-1)?.trim() !== 'EOF') {
    throw new Error('DXF 文件不完整，或使用了二进制 DXF。请导出 ASCII DXF。');
  }
  const unknown = new Set();
  let section;
  for (let i = 0; i < lines.length; i += 2) {
    const code = lines[i].trim();
    const value = lines[i + 1].trim();
    if (code === '0' && value === 'SECTION') section = lines[i + 3]?.trim();
    if (code === '0' && value === 'ENDSEC') section = null;
    if (code === '0' && ['ENTITIES', 'BLOCKS'].includes(section) && value !== 'SECTION' && !entities.has(value)) {
      unknown.add(value);
    }
  }
  if (unknown.size) throw new Error(`DXF 含有不支持的实体 ${[...unknown].slice(0, 8).join('、')}。请先将其转换为轮廓。`);
}

function arc(center, major, minor, start, sweep, tolerance) {
  const radius = Math.max(Math.hypot(...major), Math.hypot(...minor));
  if (!(radius > 0) || !Number.isFinite(start + sweep) || !sweep) throw new Error('曲线的角度或半径无效。');
  const step = Math.min(Math.PI / 12, 2 * Math.acos(Math.max(0, 1 - tolerance / radius)));
  const count = Math.ceil(Math.abs(sweep) / step);
  if (count > 12000) throw new Error('曲线过大，无法在当前精度下导入。');
  return Array.from({ length: count + 1 }, (_, i) => {
    const t = start + sweep * i / count;
    return [center[0] + major[0] * Math.cos(t) + minor[0] * Math.sin(t),
      center[1] + major[1] * Math.cos(t) + minor[1] * Math.sin(t)];
  });
}

function polyline(entity, tolerance) {
  const vertices = entity.vertices || [];
  if (vertices.length < 2) throw new Error('多段线至少需要两个顶点。');
  const points = [point(vertices[0])];
  for (let i = 0; i < vertices.length - (entity.shape ? 0 : 1); i++) {
    const a = vertices[i], b = vertices[(i + 1) % vertices.length];
    const bulge = a.bulge || 0;
    if (Math.abs(bulge) < 1e-8 || close(point(a), point(b))) { points.push(point(b)); continue; }
    const dx = b.x - a.x, dy = b.y - a.y;
    const side = (1 - bulge * bulge) / (4 * bulge);
    const center = [(a.x + b.x) / 2 - dy * side, (a.y + b.y) / 2 + dx * side];
    const radius = Math.hypot(a.x - center[0], a.y - center[1]);
    const samples = arc(center, [radius, 0], [0, radius],
      Math.atan2(a.y - center[1], a.x - center[0]), 4 * Math.atan(bulge), tolerance);
    points.push(...samples.slice(1, -1), point(b));
  }
  return points;
}

function spline(entity, tolerance) {
  const control = entity.controlPoints || [], knots = entity.knotValues || [];
  const degree = entity.degreeOfSplineCurve;
  if (!Number.isInteger(degree) || degree < 1 || degree > 9 || control.length <= degree ||
      knots.length !== control.length + degree + 1 || entity.rational ||
      !knots.every((k, i) => Number.isFinite(k) && (!i || k >= knots[i - 1]))) {
    throw new Error('样条参数无效或使用了权重，请先转换为多段线。');
  }
  function evaluate(span, t) {
    const points = control.slice(span - degree, span + 1).map(point);
    for (let r = 1; r <= degree; r++) {
      for (let j = degree; j >= r; j--) {
        const index = span - degree + j;
        const width = knots[index + degree - r + 1] - knots[index];
        const x = width ? (t - knots[index]) / width : 0;
        points[j] = points[j].map((value, axis) => points[j - 1][axis] * (1 - x) + value * x);
      }
    }
    return points[degree];
  }
  const points = [];
  function sample(span, lo, hi, a, b, depth) {
    const mid = (lo + hi) / 2;
    const m = evaluate(span, mid);
    const curveError = [0.25, 0.5, 0.75].some(f => {
      const p = f === .5 ? m : evaluate(span, lo + (hi - lo) * f);
      return Math.hypot(p[0] - (a[0] + f * (b[0] - a[0])), p[1] - (a[1] + f * (b[1] - a[1]))) > tolerance;
    });
    if (curveError && depth >= 14) throw new Error('样条精度不足，请转换为多段线。');
    if (curveError) {
      sample(span, lo, mid, a, m, depth + 1);
      sample(span, mid, hi, m, b, depth + 1);
    } else {
      points.push(b);
      if (points.length > 20000) throw new Error('样条太复杂，请简化图纸。');
    }
  }
  for (let span = degree; span < control.length; span++) {
    const lo = knots[span], hi = knots[span + 1];
    if (hi <= lo) continue;
    const a = evaluate(span, lo), b = evaluate(span, hi);
    if (!points.length || !close(points.at(-1), a)) points.push(a);
    sample(span, lo, hi, a, b, 0);
  }
  if (entity.closed && points.length && !close(points[0], points.at(-1))) points.push(points[0]);
  return points;
}

function planar(entity) {
  const normal = entity.extrusionDirection || { x: entity.extrusionDirectionX || 0,
    y: entity.extrusionDirectionY || 0, z: entity.extrusionDirectionZ ?? 1 };
  if (Math.abs(normal.x || 0) > 1e-8 || Math.abs(normal.y || 0) > 1e-8 || (normal.z ?? 1) <= 0 ||
      entity.is3dPolyline || entity.is3dPolygonMesh || entity.isPolyfaceMesh) {
    throw new Error('图形包含非 XY 平面的实体，请先在 CAD 中转换为二维平面。');
  }
}

function geometry(entity, tolerance) {
  if (entity.type === 'LINE') return (entity.vertices || []).map(point);
  if (entity.type.endsWith('POLYLINE')) return polyline(entity, tolerance);
  if (entity.type === 'SPLINE') return spline(entity, tolerance);
  const start = entity.startAngle ?? 0;
  const end = entity.endAngle ?? TAU;
  const sweep = entity.type === 'CIRCLE' || Math.abs(end - start) >= TAU - 1e-8 ? TAU :
    ((end - start) % TAU + TAU) % TAU;
  const major = entity.type === 'ELLIPSE' ? point(entity.majorAxisEndPoint) : [entity.radius, 0];
  const ratio = entity.type === 'ELLIPSE' ? entity.axisRatio : 1;
  if (!(ratio > 0 && ratio <= 1)) throw new Error('椭圆长短轴比例无效。');
  return arc(point(entity.center), major, [-major[1] * ratio, major[0] * ratio], start, sweep, tolerance);
}

export function drawingBounds(paths) {
  const b = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const path of paths) {
    for (const [x, y] of path) {
      b.minX = Math.min(b.minX, x); b.maxX = Math.max(b.maxX, x);
      b.minY = Math.min(b.minY, y); b.maxY = Math.max(b.maxY, y);
    }
  }
  if (!Number.isFinite(b.minX)) throw new Error('没有可加工的二维轨迹。');
  return b;
}

export function readDxf(text, requestedUnit = 'auto') {
  if (typeof text !== 'string' || text.length > 12_000_000) throw new Error('DXF 大小超过 12 MB。');
  checkGroups(text);
  let dxf;
  try { dxf = new DxfParser().parseSync(text); }
  catch { throw new Error('DXF 格式无法读取，请检查文件或重新导出。'); }
  const declared = dxf?.header?.$INSUNITS;
  const unit = requestedUnit === 'auto' ? units.get(declared) ?? units.get(4) :
    new Map([['mm', units.get(4)], ['inch', units.get(1)], ['cm', units.get(5)], ['m', units.get(6)]]).get(requestedUnit);
  if (!unit) throw new Error('选用的 DXF 单位无效。');
  if (requestedUnit === 'auto' && declared && !units.has(declared)) throw new Error('请手动选择 DXF 图纸单位。');
  const [unitName, factor] = unit;
  const groups = new Map();
  const markers = [];
  let points = 0;
  let visited = 0;
  function visit(entity, transform, magnification, inheritance = '0', stack = []) {
    if (++visited > 80000) throw new Error('DXF 实体过多，请拆分图纸。');
    if (entity.inPaperSpace) return;
    planar(entity);
    const layer = entity.layer && entity.layer !== '0' ? entity.layer : inheritance;
    if (entity.type === 'INSERT') {
      const block = dxf.blocks?.[entity.name];
      if (!block?.entities || stack.length >= 12 || stack.includes(entity.name)) throw new Error(`块引用无效 ${entity.name}。`);
      const at = point(entity.position), base = point(block.position || { x: 0, y: 0 });
      const sx = entity.xScale ?? 1, sy = entity.yScale ?? 1;
      const angle = (entity.rotation || 0) * Math.PI / 180, cos = Math.cos(angle), sin = Math.sin(angle);
      const rows = entity.rowCount || 1, columns = entity.columnCount || 1;
      if (!sx || !sy || rows < 1 || columns < 1 || rows * columns > 2048) throw new Error('块缩放或阵列数量无效。');
      for (let row = 0; row < rows; row++) {
        for (let column = 0; column < columns; column++) {
          const map = ([x, y]) => {
            const dx = (x - base[0]) * sx + column * (entity.columnSpacing || 0);
            const dy = (y - base[1]) * sy + row * (entity.rowSpacing || 0);
            return transform([at[0] + cos * dx - sin * dy, at[1] + sin * dx + cos * dy]);
          };
          block.entities.forEach(child => visit(child, map, magnification * Math.max(Math.abs(sx), Math.abs(sy)), layer, [...stack, entity.name]));
        }
      }
      return;
    }
    if (entity.type === 'POINT') { if (markers.length < 32) markers.push(transform(point(entity.position))); return; }
    const source = geometry(entity, .02 / Math.max(.0001, magnification));
    const path = [];
    for (const vertex of source) {
      const p = transform(vertex);
      if (!p.every(n => Number.isFinite(n) && Math.abs(n) <= 1e6)) throw new Error('DXF 坐标无效或超出可处理范围。');
      if (!path.length || !close(path.at(-1), p)) path.push(p);
    }
    if (path.length < 2) return;
    if ((points += path.length) > 160000) throw new Error('DXF 轨迹过多，请拆分图纸。');
    if (!groups.has(layer)) {
      const color = dxf.tables?.layer?.layers?.[layer]?.color || entity.color;
      const hex = Number.isInteger(color) && color !== 0 && color !== 0xffffff && color <= 0xffffff ?
        '#' + color.toString(16).padStart(6, '0') : palette[groups.size % palette.length];
      groups.set(layer, { id: String(groups.size), name: layer, color: hex, paths: [] });
    }
    groups.get(layer).paths.push(path);
  }
  for (const entity of dxf?.entities || []) visit(entity, ([x, y]) => [x * factor, y * factor], factor);
  const layers = [...groups.values()];
  return { layers, markers: markers.filter(p => p.every(Number.isFinite)),
    bounds: drawingBounds(layers.flatMap(layer => layer.paths)), unitName,
    assumedUnit: requestedUnit === 'auto' && !declared };
}
