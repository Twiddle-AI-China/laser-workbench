export const origins = ['front-left', 'front-right', 'rear-left', 'rear-right'];
export const defaultProfile = Object.freeze({
  name: 'GRBL 激光机', width: 300, height: 200, origin: 'front-left',
  range: Object.freeze({ x: 0, y: 0, width: 300, height: 200 }),
  invertX: false, invertY: false, baud: 115200, sMax: null, air: 'M8'
});

export function numberIn(value, min, max, label) {
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${label}需在 ${min} 至 ${max} 之间。`);
  }
  return value;
}

export function normalizeProfile(value) {
  const width = numberIn(value?.width, 1, 15000, '床面宽度');
  const height = numberIn(value.height, 1, 15000, '床面深度');
  const name = String(value.name || '').trim();
  const origin = value.origin;
  const air = value.air;
  if (!name || name.length > 80) throw new Error('请输入 1 至 80 字的机器名称。');
  if (!origins.includes(origin)) throw new Error('请选择有效的原点角位。');
  if (!['M7', 'M8', 'none'].includes(air)) throw new Error('气辅控制选项无效。');
  const range = {
    x: numberIn(value.range?.x, 0, width, 'X 偏距'),
    y: numberIn(value.range?.y, 0, height, 'Y 偏距'),
    width: numberIn(value.range?.width, 0.01, width, '可加工宽度'),
    height: numberIn(value.range?.height, 0.01, height, '可加工深度')
  };
  if (range.x + range.width > width + 1e-6 || range.y + range.height > height + 1e-6) {
    throw new Error('可加工矩形超出床面尺寸。');
  }
  const baud = numberIn(value.baud, 2400, 2000000, '波特率');
  if (!Number.isInteger(baud)) throw new Error('波特率必须是整数。');
  const sMax = value.sMax == null ? null : numberIn(value.sMax, 1, 1000000, 'PWM 上限');
  return { name, width, height, origin, range, invertX: value.invertX === true,
    invertY: value.invertY === true, baud, sMax, air };
}

export function corner(origin) {
  return { right: origin.endsWith('right'), rear: origin.startsWith('rear') };
}

export function guardedRanges(bed, profile, margin = .5) {
  if (!bed) return null;
  const { right, rear } = corner(profile.origin);
  const guarded = { minX: bed.minX + margin, maxX: bed.maxX - margin,
    minY: bed.minY + margin, maxY: bed.maxY - margin };
  const full = {
    minX: right ? Math.max(bed.minX, bed.maxX - profile.width) : bed.minX,
    maxX: right ? bed.maxX : Math.min(bed.maxX, bed.minX + profile.width),
    minY: rear ? Math.max(bed.minY, bed.maxY - profile.height) : bed.minY,
    maxY: rear ? bed.maxY : Math.min(bed.maxY, bed.minY + profile.height)
  };
  const { x, y, width, height } = profile.range;
  const work = {
    minX: Math.max(guarded.minX, full.minX, right ? full.maxX - x - width : full.minX + x),
    maxX: Math.min(guarded.maxX, full.maxX, right ? full.maxX - x : full.minX + x + width),
    minY: Math.max(guarded.minY, full.minY, rear ? full.maxY - y - height : full.minY + y),
    maxY: Math.min(guarded.maxY, full.maxY, rear ? full.maxY - y : full.minY + y + height)
  };
  const usable = b => b.minX < b.maxX && b.minY < b.maxY;
  return { motion: usable(guarded) ? guarded : null, work: usable(work) ? work : null };
}

export function bedFromHome(machine, settings) {
  if (!machine || !Number.isInteger(settings[23]) || !Number.isFinite(settings[27])) {
    throw new Error('缺少回零方向或限位脱离距离。');
  }
  const bed = {};
  for (const [axis, index] of [['X', 0], ['Y', 1]]) {
    const length = numberIn(settings[130 + index], 1, 15000, `${axis} 轴固件行程`);
    const lowSide = !!(settings[23] & (1 << index));
    const edge = machine[index] + (lowSide ? -settings[27] : settings[27]);
    bed['min' + axis] = lowSide ? edge : edge - length;
    bed['max' + axis] = lowSide ? edge + length : edge;
  }
  return bed;
}

export function bedFromCorner(machine, profile) {
  const { right, rear } = corner(profile.origin);
  return { minX: machine[0] - (right ? profile.width : 0), maxX: machine[0] + (right ? 0 : profile.width),
    minY: machine[1] - (rear ? profile.height : 0), maxY: machine[1] + (rear ? 0 : profile.height) };
}
