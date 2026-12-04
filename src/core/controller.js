import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { GrblLink, byte } from './grbl-link.js';
import { bedFromCorner, bedFromHome, guardedRanges, normalizeProfile, numberIn } from './profiles.js';
import { jobLines } from './cam.js';

const blocked = pins => /[XYZDHR]/.test(pins || '');
const xy = p => `X${p[0].toFixed(3)} Y${p[1].toFixed(3)}`;
const pointBounds = ([x, y]) => ({ minX: x, maxX: x, minY: y, maxY: y });
const coordinates = value => {
  const fields = value?.split(',').slice(0, 2);
  if (fields?.length !== 2 || !fields.every(field => field.trim())) return null;
  const p = fields.map(Number);
  return p.every(Number.isFinite) ? p : null;
};

function contain(bounds, inside, message) {
  if (!inside || bounds.minX < inside.minX - .001 || bounds.maxX > inside.maxX + .001 ||
      bounds.minY < inside.minY - .001 || bounds.maxY > inside.maxY + .001) throw new Error(message);
}

export class LaserController extends EventEmitter {
  constructor(profile) {
    super();
    this.profile = normalizeProfile(profile);
    this.revision = 0;
    this.settings = {};
    this.timer = setInterval(() => this.tick(), 45);
    this.timer.unref();
  }

  async connect(transport) {
    if (this.connecting) throw new Error('正在打开串口。');
    await this.disconnect();
    this.connecting = true;
    this.position = null;
    this.wco = null;
    this.wcs = null;
    this.settings = {};
    const link = this.link = new GrblLink(transport);
    link.on('line', line => { if (this.link === link) this.receive(line); });
    link.on('lost', reason => {
      if (this.link !== link) return;
      this.dropState();
      this.emit('notice', reason, true);
    });
    try {
      await link.open();
      if (this.link !== link || !link.live) throw new Error('串口已关闭。');
      await link.batch(['$$', '$G']);
      if (!this.wcs || this.settings[13] === undefined) throw new Error('没有收到 GRBL 参数及坐标系。');
      await this.waitFor(() => this.current(), 2500, '控制器未报告有效坐标。');
      this.emit('notice', 'GRBL 已连接。');
    } catch (error) {
      if (this.link === link) await this.disconnect();
      throw error;
    } finally {
      this.connecting = false;
      this.publish();
    }
  }

  dropState() {
    this.stopManual();
    if (this.operation) this.operation.cancelled = true;
    this.operation = null;
    this.position = null;
    this.bed = null;
    this.referenceKind = null;
    this.revision++;
    this.publish();
  }

  async disconnect() {
    const link = this.link;
    if (link?.live) {
      const active = this.operation || this.manual || this.manualInFlight || this.position?.laser ||
        /^Run|^Jog|^Hold/.test(this.position?.state || '');
      if (active) link.realtime(byte.reset);
    }
    this.link = null;
    this.dropState();
    if (link) await link.close();
  }

  async destroy() {
    clearInterval(this.timer);
    await this.disconnect();
  }

  receive(line) {
    const setting = /^\$(\d+)=(-?[\d.]+)/.exec(line);
    if (setting) { this.settings[setting[1]] = Number(setting[2]); return; }
    if (line.startsWith('[GC:')) {
      const wcs = /\bG5[4-9]\b/.exec(line)?.[0];
      if (wcs && this.wcs && wcs !== this.wcs) { this.revision++; this.wco = null; }
      if (wcs) this.wcs = wcs;
      return;
    }
    if (/^Grbl\b/.test(line)) {
      this.bed = null;
      this.referenceKind = null;
      this.position = null;
      this.wco = null;
      this.wcs = 'G54';
      this.revision++;
      if (!this.connecting && !this.recovering && (this.operation || this.manual)) this.stop();
      return;
    }
    if (line.startsWith('ALARM:')) {
      this.bed = null;
      this.referenceKind = null;
      this.revision++;
      this.stopManual();
      this.emit('notice', `控制器报警 · ${line}`, true);
      return;
    }
    if (!line.startsWith('<') || !line.endsWith('>')) return;
    const [state, ...fields] = line.slice(1, -1).split('|');
    const values = Object.fromEntries(fields.map(field => {
      const i = field.indexOf(':');
      return [field.slice(0, i), field.slice(i + 1)];
    }));
    const factor = this.settings[13] === 1 ? 25.4 : 1;
    const mm = name => coordinates(values[name])?.map(value => value * factor);
    const newOffset = mm('WCO');
    if (newOffset) {
      if (this.wco && newOffset.some((n, i) => Math.abs(n - this.wco[i]) >= .0005)) this.revision++;
      this.wco = newOffset;
    }
    const m = mm('MPos'), w = mm('WPos');
    const machine = m || (w && this.wco && w.map((n, i) => n + this.wco[i]));
    const work = w || (m && this.wco && m.map((n, i) => n - this.wco[i]));
    const oldState = this.position?.state;
    this.position = { state, machine, work, pins: values.Pn || '', receivedAt: Date.now(),
      laser: Number(values.FS?.split(',')[1]) > 0 || /[SC]/.test(values.A || '') };
    if (/^Alarm/.test(state) && !/^Alarm/.test(oldState || '')) {
      this.bed = null;
      this.referenceKind = null;
      this.revision++;
    }
    if (blocked(values.Pn) || /^(Alarm|Door)/.test(state)) {
      if (this.manual) this.stopManual();
      if (this.operation?.name === 'job' && blocked(values.Pn) && !/^(Door|Hold)/.test(state)) this.stop();
    }
    this.publish();
  }

  current() {
    const p = this.position;
    return this.link?.live && p?.work && p.machine && this.wco && this.wcs &&
      this.settings[13] !== undefined && Date.now() - p.receivedAt < 950 ? p : null;
  }

  get limits() { return guardedRanges(this.bed, this.profile); }

  get busy() { return !!(this.operation || this.manual || this.manualInFlight || this.recovering || this.link?.busy); }

  get focusReady() { return this.settings[32] === 1 && this.settings[31] === 0 && this.settings[30] >= 1; }

  snapshot() {
    const p = this.current();
    return { connected: !!this.link?.live, connecting: this.connecting === true, state: this.position?.state || '',
      settings: { ...this.settings }, mode: this.operation?.name || this.manual?.kind || '',
      ready: !!(p?.state === 'Idle' && !blocked(p.pins) && !this.busy && !this.connecting),
      busy: this.busy, paused: !!this.operation?.paused, recovering: !!this.recovering,
      work: p?.work, machine: p?.machine, wco: p ? this.wco : null, pins: this.position?.pins || '',
      limits: this.limits, frame: `${this.revision}:${this.wcs || ''}`, focusReady: this.focusReady };
  }

  publish() { this.emit('state', this.snapshot()); }

  ensureIdle() {
    const p = this.current();
    if (blocked(p?.pins)) throw new Error('限位或门禁输入已触发。');
    if (!p || p.state !== 'Idle' || this.busy || this.connecting) throw new Error('等控制器空闲后再操作。');
    return p;
  }

  prepareMove() {
    const p = this.ensureIdle();
    if (!this.limits?.motion) throw new Error('请先回零或建立行程参考。');
    if (p.laser) throw new Error('请先关光，再移动激光头。');
    return p;
  }

  setProfile(profile) {
    if (this.busy || this.connecting) throw new Error('请先停止机器，再保存机器配置。');
    this.profile = normalizeProfile(profile);
    if (this.referenceKind === 'manual') { this.bed = null; this.referenceKind = null; }
    this.revision++;
    this.publish();
    return this.profile;
  }

  async waitFor(condition, timeout, message, operation) {
    const until = Date.now() + timeout;
    while (Date.now() <= until) {
      if (!this.link?.live || operation?.cancelled) throw new Error('操作已停止或连接中断。');
      const result = condition();
      if (result) return result;
      await sleep(22);
    }
    throw new Error(message);
  }

  idleAfter(after, operation, timeout = 10000) {
    return this.waitFor(() => {
      const position = this.current();
      return position?.receivedAt >= after && position.state === 'Idle' && !blocked(position.pins) ? position : null;
    }, timeout, '没有收到空闲状态。', operation);
  }

  async execute(name, run) {
    if (this.busy || this.connecting) throw new Error('控制器正在执行操作。');
    const operation = { name, cancelled: false, paused: false };
    this.operation = operation;
    this.publish();
    try { return await run(operation); }
    finally {
      if (this.operation === operation) this.operation = null;
      this.publish();
    }
  }

  async home() {
    const p = this.current();
    if (!p || !/^(Idle|Alarm)$/.test(p.state) || this.settings[22] !== 1) throw new Error('请连接已启用回零的控制器。');
    if (blocked(p.pins)) throw new Error('限位或门禁输入已触发，请检查控制器。');
    return this.execute('home', async operation => {
      this.bed = null; this.referenceKind = null; this.revision++;
      await this.link.batch(['$H'], { timeout: 120000 });
      const fresh = await this.idleAfter(Date.now(), operation);
      this.bed = bedFromHome(fresh.machine, this.settings);
      this.referenceKind = 'home';
    });
  }

  referenceHere() {
    const p = this.ensureIdle();
    if (p.laser) throw new Error('请先关光。');
    this.bed = bedFromCorner(p.machine, this.profile);
    this.referenceKind = 'manual';
    this.revision++;
    this.publish();
  }

  async setZero() {
    const p = this.ensureIdle();
    if (p.laser) throw new Error('请先关光。');
    return this.execute('settings', async operation => {
      this.revision++;
      await this.link.batch(['G21 G10 L20 P0 X0 Y0']);
      await this.idleAfter(Date.now(), operation);
    });
  }

  async off() {
    this.ensureIdle();
    return this.execute('settings', () => this.link.batch(['M5 S0', 'M9']));
  }

  async unlock() {
    if (!this.link?.live || !/^Alarm/.test(this.position?.state || '') || blocked(this.position?.pins)) {
      throw new Error('检查限位与门禁后才能解除报警。');
    }
    return this.execute('settings', () => this.link.batch(['$X']));
  }

  async motorDirections(input) {
    this.ensureIdle();
    if (this.position.laser || !Number.isInteger(this.settings[3]) || !Number.isInteger(this.settings[23])) {
      throw new Error('请关光并确认已读到控制器方向参数。');
    }
    const dir = (this.settings[3] & ~3) | (input.x ? 1 : 0) | (input.y ? 2 : 0);
    const home = (this.settings[23] & ~3) | (input.homeX ? 1 : 0) | (input.homeY ? 2 : 0);
    return this.execute('settings', async () => {
      this.bed = null; this.referenceKind = null; this.revision++;
      try { await this.link.batch([`$3=${dir}`, `$23=${home}`]); }
      finally { if (this.link?.live) await this.link.batch(['$$', '$G']); }
      if (this.settings[3] !== dir || this.settings[23] !== home) throw new Error('控制器回读的方向参数不一致。');
    });
  }

  workLimits(which) {
    const bounds = this.limits?.[which];
    if (!this.wco || !bounds) return null;
    return { minX: bounds.minX - this.wco[0], maxX: bounds.maxX - this.wco[0],
      minY: bounds.minY - this.wco[1], maxY: bounds.maxY - this.wco[1] };
  }

  limitFeed(value) {
    return Math.min(value, ...[this.settings[110], this.settings[111]].filter(n => n > 0));
  }

  async cancelSettled(link) {
    const until = Date.now() + 150;
    while (link.live && Date.now() < until) { link.realtime(byte.cancelJog); await sleep(30); }
  }

  async jogLine(line, token) {
    const link = this.link;
    try {
      await link.batch([line]);
      if (token.cancelled) return await this.cancelSettled(link);
      await this.idleAfter(Date.now() + 45, token, 90000);
    }
    catch (error) {
      link.realtime(byte.cancelJog);
      await this.cancelSettled(link);
      if (!token.cancelled) throw error;
    }
  }

  async goTo(point, feed = 600, frame = null) {
    this.prepareMove();
    if (frame && frame !== this.snapshot().frame) throw new Error('工件坐标已变化，请重新采点。');
    if (!Array.isArray(point) || point.length !== 2 || !point.every(Number.isFinite)) throw new Error('目标坐标无效。');
    contain(pointBounds(point), this.workLimits('motion'), '目标位置超出行程范围。');
    const velocity = this.limitFeed(numberIn(feed, 1, 30000, '移动速度'));
    return this.execute('jog', async op => {
      await this.link.batch(['M5 S0']);
      if (!op.cancelled) await this.jogLine(`$J=G21 G90 ${xy(point)} F${velocity.toFixed(1)}`, op);
    });
  }

  async frame(plan) {
    this.prepareMove();
    contain(plan.bounds, this.workLimits('work'), '边框超出可加工范围。');
    const { minX: x, maxX: X, minY: y, maxY: Y } = plan.bounds;
    const corners = [[x, y], [X, y], [X, Y], [x, Y], [x, y]];
    return this.execute('frame', async op => {
      await this.link.batch(['M5 S0', 'M9']);
      for (const p of corners) {
        if (op.cancelled) break;
        await this.jogLine(`$J=G21 G90 ${xy(p)} F${this.limitFeed(600).toFixed(1)}`, op);
      }
    });
  }

  async run(plan) {
    this.prepareMove();
    if (!this.focusReady) throw new Error('请检查 GRBL 激光模式 $32、最小功率 $31 和 PWM 上限 $30。');
    if (this.profile.sMax && this.profile.sMax !== this.settings[30]) throw new Error('档案 PWM 上限与控制器 $30 不一致。');
    contain(plan.bounds, this.workLimits('work'), '加工轨迹超出可加工范围。');
    for (const layer of plan.layers) {
      if (layer.speed > this.limitFeed(layer.speed)) throw new Error(`${layer.name} 的速度超过控制器轴速度上限。`);
    }
    const commands = jobLines(plan, this.wcs, this.settings[30]);
    return this.execute('job', async op => {
      try {
        await this.link.batch(commands, { buffered: true, timeout: 7000, waitWhile: () =>
          !!this.current() && /^(Run|Hold|Door)/.test(this.position.state) });
        await this.idleAfter(Date.now(), op, Infinity);
        this.emit('notice', '加工完成。');
      } catch (error) {
        if (!op.cancelled) { this.stop(); throw error; }
      }
    });
  }

  pause() {
    if (this.operation?.name !== 'job' || this.operation.cancelled) throw new Error('当前没有可暂停的加工。');
    const op = this.operation;
    this.link.realtime(op.paused ? byte.resume : byte.hold);
    op.paused = !op.paused;
    this.publish();
  }

  stop() {
    const op = this.operation;
    const link = this.link;
    const hasManual = !!(this.manual || this.manualInFlight);
    this.stopManual();
    if (!link?.live) return;
    if (op) op.cancelled = true;
    if (op && ['jog', 'frame'].includes(op.name)) {
      link.realtime(byte.cancelJog);
      link.abort();
    } else if (op && !this.recovering) {
      this.recovering = true;
      this.bed = null; this.referenceKind = null;
      this.position = null; this.wco = null; this.revision++;
      link.realtime(byte.hold);
      link.realtime(byte.reset);
      link.abort();
      setTimeout(() => { this.recovering = false; this.publish(); }, 420).unref();
    } else if (!hasManual && !this.busy && this.position?.state === 'Idle') {
      this.off().catch(error => this.emit('notice', error.message, true));
    }
    this.publish();
  }

  startJog(input) {
    this.prepareMove();
    const { dx, dy } = input;
    if (![-1, 0, 1].includes(dx) || ![-1, 0, 1].includes(dy) || !(dx || dy)) throw new Error('方向无效。');
    const mode = input.mode;
    if (!['hold', 'step'].includes(mode)) throw new Error('移动模式无效。');
    const feed = this.limitFeed(numberIn(input.feed, 1, 30000, '移动速度'));
    const length = Math.hypot(dx, dy);
    this.manual = { kind: 'jog', mode, id: input.id, feed, expires: Date.now() + 340,
      step: numberIn(input.step, .01, 50, '步长'),
      direction: [dx * (this.profile.invertX ? -1 : 1) / length, dy * (this.profile.invertY ? -1 : 1) / length] };
    this.publish();
    this.manualTick();
  }

  focus(input) {
    this.ensureIdle();
    if (!this.focusReady || this.position.laser) throw new Error('定位光需要空闲、关光且启用了 GRBL 激光模式。');
    const percent = numberIn(input.percent, .1, 1, '定位光功率');
    this.manual = { kind: 'focus', id: input.id, expires: Date.now() + 340,
      power: Math.floor(this.settings[30] * percent * 10) / 1000 };
    this.publish();
    this.manualTick();
  }

  keep(id) {
    if (this.manual?.id === id) this.manual.expires = Date.now() + 340;
  }

  stopManual(id) {
    const action = this.manual;
    if (!action || (id != null && action.id !== id)) return;
    action.cancelled = true;
    this.manual = null;
    if (action.kind === 'jog') {
      this.link?.realtime(byte.cancelJog);
      if (this.manualInFlight === action) this.link?.abort();
    }
    this.publish();
  }

  async manualTick() {
    if (this.manualInFlight) return;
    const action = this.manual;
    const current = this.current();
    const continuous = action?.kind === 'jog' && action.mode === 'hold';
    if (!action || !current || (current.state !== 'Idle' && !(continuous && current.state === 'Jog')) ||
        blocked(current.pins) || this.link.busy) return;
    const link = this.link;
    this.manualInFlight = action;
    try {
      if (action.kind === 'focus') {
        await link.batch(['G21 G90 G1', `M3 S${action.power}`, 'G4 P0.08', 'M5 S0', 'G0'], { buffered: true });
        await this.idleAfter(Date.now(), action, 1500);
      } else {
        const b = this.limits?.motion;
        if (!b) throw new Error('行程参考已失效。');
        let distance = action.mode === 'step' ? action.step : action.feed / 60 * .13;
        const position = continuous && action.planned ? action.planned : current.machine;
        const headroom = Math.hypot(position[0] - current.machine[0], position[1] - current.machine[1]);
        if (continuous && headroom > distance * 1.25) return;
        for (const [i, axis] of ['X', 'Y'].entries()) {
          const sign = action.direction[i];
          if (sign) distance = Math.min(distance, (b[(sign > 0 ? 'max' : 'min') + axis] - position[i]) / sign);
        }
        const delta = action.direction.map(v => Math.trunc(v * Math.max(0, distance) * 1000) / 1000);
        if (delta.some(Boolean)) {
          const line = `$J=G21 G91 ${xy(delta)} F${action.feed.toFixed(1)}`;
          if (continuous) {
            action.planned = position.map((value, i) => value + delta[i]);
            await link.batch([line]);
            if (action.cancelled) await this.cancelSettled(link);
          } else {
            await this.jogLine(line, action);
          }
        } else {
          if (continuous && current.state === 'Jog') return;
          this.emit('notice', '已到软件行程边界。');
          this.stopManual(action.id);
        }
        if (action.mode === 'step' && this.manual === action) this.manual = null;
      }
    } catch (error) {
      if (action.cancelled && continuous) await this.cancelSettled(link);
      else if (!action.cancelled) {
        this.stopManual(action.id);
        this.emit('notice', error.message, true);
      }
    } finally {
      this.manualInFlight = null;
      this.publish();
    }
  }

  tick() {
    if (!this.link?.live) return;
    const now = Date.now();
    if (now - (this.queriedAt || 0) >= 85) {
      this.queriedAt = now;
      this.link.realtime(byte.status);
    }
    if (this.manual && (now > this.manual.expires || !this.current())) this.stopManual();
    if (this.operation?.name === 'job' && !this.operation.cancelled && !this.current()) {
      this.emit('notice', '控制器状态超时，加工已停止。', true);
      this.stop();
    }
    if (this.manual) this.manualTick();
  }
}
