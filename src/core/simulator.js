import { EventEmitter } from 'node:events';
import { byte } from './grbl-link.js';

const initial = { 3: 0, 13: 0, 20: 1, 21: 1, 22: 1, 23: 0, 27: 2, 30: 1000, 31: 0,
  32: 1, 110: 5000, 111: 5000, 130: 300, 131: 200 };

export class GrblSimulator extends EventEmitter {
  constructor() {
    super();
    this.settings = { ...initial };
    this.position = [-2, -2];
    this.wco = [-50, -40];
    this.state = 'Idle';
    this.pending = [];
    this.history = [];
    this.pins = '';
    this.power = 0;
    this.spindle = 'M5';
    this.coolant = 'M9';
    this.partial = '';
    this.held = false;
    this.wcs = 'G54';
    this.cancelOnAck = false;
  }

  async open() { this.opened = true; }

  async close() {
    this.opened = false;
    this.reset();
    this.emit('close');
  }

  output(line) { queueMicrotask(() => this.opened && this.emit('data', Buffer.from(line + '\r\n'))); }

  report() {
    const factor = this.settings[13] ? 25.4 : 1;
    const coordinates = p => [...p, 0].map(x => (x / factor).toFixed(5)).join(',');
    this.output(`<${this.held ? 'Hold:0' : this.state}|MPos:${coordinates(this.position)}|WCO:${coordinates(this.wco)}|FS:0,${this.power}${this.pins ? '|Pn:' + this.pins : ''}>`);
  }

  reset() {
    clearTimeout(this.timer);
    this.pending = [];
    this.move = null;
    this.state = 'Idle'; this.held = false; this.spindle = 'M5'; this.power = 0; this.coolant = 'M9';
    this.partial = ''; this.wcs = 'G54';
  }

  realtime(control) {
    if (control === byte.status) this.report();
    if (control === byte.reset) { this.reset(); this.output("Grbl 1.1h ['$' for help]"); }
    if (control === byte.cancelJog) {
      this.pending = this.pending.filter(line => !line.startsWith('$J='));
      if (this.state === 'Jog') {
        clearTimeout(this.timer); this.move = null; this.state = 'Idle'; this.pump();
      }
    }
    if (control === byte.hold) { this.held = true; clearTimeout(this.timer); }
    if (control === byte.resume && this.held) {
      this.held = false;
      if (this.move) this.finishMove();
      else this.pump();
    }
    if (control !== byte.status) this.history.push('RT:' + control);
  }

  write(data) {
    if (!this.opened) return;
    if (data.length === 1 && Object.values(byte).includes(data[0])) { this.realtime(data[0]); return; }
    this.partial += data.toString('ascii');
    const lines = this.partial.split('\n');
    this.partial = lines.pop();
    this.pending.push(...lines.filter(Boolean));
    this.pump();
  }

  pump() {
    if (!this.opened || this.held || this.move || this.pumping) return;
    this.pumping = true;
    queueMicrotask(() => {
      this.pumping = false;
      if (!this.opened || this.held || this.move) return;
      const line = this.pending.shift();
      if (!line) return;
      this.execute(line);
      if (!this.move) this.pump();
    });
  }

  travel(target, state, delay, acknowledge = false) {
    this.state = state;
    this.move = { target, delay, acknowledge };
    this.finishMove();
  }

  finishMove() {
    this.timer = setTimeout(() => {
      if (!this.move || this.held) return;
      this.position = this.move.target;
      if (this.move.acknowledge) this.output('ok');
      this.move = null; this.state = 'Idle'; this.pump();
    }, this.move.delay);
  }

  execute(line) {
    this.history.push(line);
    if (this.history.length > 1200) this.history.shift();
    if (this.nextError) { this.output(this.nextError); this.nextError = null; return; }
    if (line === '$$') {
      for (const [key, setting] of Object.entries(this.settings)) this.output(`$${key}=${setting}`);
    } else if (line === '$G') {
      this.output(`[GC:G0 ${this.wcs} G17 G21 G90 G94 ${this.spindle} ${this.coolant} T0 F0 S0]`);
    } else if (/^\$\d+=/.test(line)) {
      const [key, value] = line.slice(1).split('=');
      this.settings[key] = Number(value);
    } else if (line === '$H') {
      const p = this.settings[27];
      this.travel([0, 1].map(i => this.settings[23] & (1 << i) ? -this.settings[130 + i] + p : -p), 'Home', 140, true);
      return;
    } else if (line === '$X') {
      this.state = 'Idle';
    } else {
      this.gcode(line);
    }
    this.output('ok');
  }

  gcode(line) {
    const spindle = /\bM[345]\b/.exec(line)?.[0];
    const coolant = /\bM[789]\b/.exec(line)?.[0];
    const wcs = /\bG5[4-9]\b/.exec(line)?.[0];
    if (spindle) this.spindle = spindle;
    if (coolant) this.coolant = coolant;
    if (wcs) this.wcs = wcs;
    const power = /S(-?[\d.]+)/.exec(line);
    if (power) this.power = this.spindle === 'M5' ? 0 : Number(power[1]);
    if (this.spindle === 'M5') this.power = 0;
    const axes = ['X', 'Y'].map(axis => new RegExp(axis + '(-?[\\d.]+)').exec(line));
    if (/\bG10\b/.test(line)) {
      this.wco = this.position.map((value, i) => axes[i] ? value - Number(axes[i][1]) : this.wco[i]);
      return;
    }
    const jog = line.startsWith('$J=');
    if (jog || (/\bG[01]\b/.test(line) && axes.some(Boolean))) {
      const relative = line.includes('G91');
      const target = this.position.map((value, i) => axes[i] ? Number(axes[i][1]) + (relative ? value : this.wco[i]) : value);
      const distance = Math.hypot(target[0] - this.position[0], target[1] - this.position[1]);
      const feed = Number(/F([\d.]+)/.exec(line)?.[1] || 1800);
      const actual = Math.min(250, Math.max(24, distance * 60000 / feed * .3));
      if (jog && this.cancelOnAck) {
        this.cancelOnAck = false;
        setTimeout(() => this.travel(target, 'Jog', actual), 35);
      } else {
        this.travel(target, jog ? 'Jog' : 'Run', actual);
      }
    } else if (/\bG4\b/.test(line)) {
      this.travel(this.position, 'Run', Math.min(250, Number(/P([\d.]+)/.exec(line)?.[1] || 0) * 1000));
    }
  }

  fixture(value) {
    if (Array.isArray(value.machine) && value.machine.length === 2 && value.machine.every(Number.isFinite)) this.position = value.machine;
    if (Array.isArray(value.wco) && value.wco.length === 2 && value.wco.every(Number.isFinite)) this.wco = value.wco;
    if (typeof value.pins === 'string') this.pins = value.pins;
    if (typeof value.error === 'string') this.nextError = value.error;
    if (value.settings) Object.assign(this.settings, value.settings);
    if (value.clear) this.history = [];
    this.report();
    return { commands: [...this.history], machine: [...this.position], wco: [...this.wco],
      power: this.power, state: this.state, coolant: this.coolant };
  }
}
