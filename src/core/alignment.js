const centroid = points => points.reduce((p, [x, y]) => [p[0] + x / points.length, p[1] + y / points.length], [0, 0]);
const sum = (points, measure) => points.reduce((value, point, i) => value + measure(point, i), 0);

export function applyFit(fit, [x, y]) {
  return [fit.tx + fit.scale * (fit.cos * x - fit.sin * y),
    fit.ty + fit.scale * (fit.sin * x + fit.cos * y)];
}

export function fitMarks(design, measured, scaling = false) {
  const pairs = design.flatMap((point, i) => point && measured[i] ? [[point, measured[i]]] : []);
  if (!pairs.length) throw new Error('请先记录一个标志点。');
  if (!pairs.flat(2).every(Number.isFinite)) throw new Error('标志点坐标无效。');
  const a = pairs.map(pair => pair[0]), b = pairs.map(pair => pair[1]);
  const ca = centroid(a), cb = centroid(b);
  const p = a.map(([x, y]) => [x - ca[0], y - ca[1]]);
  const q = b.map(([x, y]) => [x - cb[0], y - cb[1]]);
  const spread = sum(p, ([x, y]) => x * x + y * y);
  const dot = sum(p, ([x, y], i) => x * q[i][0] + y * q[i][1]);
  const cross = sum(p, ([x, y], i) => x * q[i][1] - y * q[i][0]);
  const length = Math.hypot(dot, cross);
  if (pairs.length > 1 && (spread < 1e-6 || length < 1e-6)) throw new Error('标志点重合或间距过小。');
  if (pairs.length === 4) {
    const xx = sum(p, ([x], i) => x * q[i][0]);
    const xy = sum(p, ([x], i) => x * q[i][1]);
    const yx = sum(p, ([, y], i) => y * q[i][0]);
    const yy = sum(p, ([, y], i) => y * q[i][1]);
    if (xx * yy - xy * yx <= 1e-8) throw new Error('四点共线、镜像或采点顺序有误。');
  }
  const angle = pairs.length > 1 ? Math.atan2(cross, dot) : 0;
  const scale = scaling && pairs.length > 1 ? length / spread : 1;
  if (scale < .5 || scale > 2) throw new Error('缩放比例异常，请检查单位和标志点。');
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const fit = { angle, scale, cos, sin, count: pairs.length,
    tx: cb[0] - scale * (cos * ca[0] - sin * ca[1]),
    ty: cb[1] - scale * (sin * ca[0] + cos * ca[1]) };
  const residuals = a.map((point, i) => {
    const [x, y] = applyFit(fit, point);
    return Math.hypot(x - b[i][0], y - b[i][1]);
  });
  return { ...fit, residuals, max: Math.max(...residuals),
    rms: Math.sqrt(sum(residuals, e => e * e) / residuals.length) };
}

export function predictMarks(design, measured, scaling) {
  const fit = fitMarks(design, measured, scaling);
  return design.map((point, i) => point && !measured[i] ? applyFit(fit, point) : null);
}
