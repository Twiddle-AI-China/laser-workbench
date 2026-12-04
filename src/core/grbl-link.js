import { EventEmitter } from 'node:events';
import { SerialPort } from 'serialport';
import { setTimeout as sleep } from 'node:timers/promises';

export const byte = Object.freeze({ cancelJog: 0x85, reset: 0x18, hold: 0x21, resume: 0x7e, status: 0x3f });

export function serialTransport(path, baudRate) {
  const port = new SerialPort({ path, baudRate, autoOpen: false, rtscts: false });
  return {
    on: (...args) => port.on(...args),
    open: async () => {
      await new Promise((resolve, reject) => port.open(error => error ? reject(error) : resolve()));
      await sleep(1250);
    },
    write: bytes => port.write(bytes),
    close: () => new Promise(resolve => {
      if (!port.isOpen) { resolve(); return; }
      port.drain(() => port.close(() => resolve()));
    })
  };
}

export class GrblLink extends EventEmitter {
  constructor(transport) {
    super();
    this.transport = transport;
    this.partial = '';
    this.live = true;
    this.active = null;
    transport.on('data', data => this.receive(data));
    transport.on('close', () => this.lost('串口已断开。'));
    transport.on('error', error => this.lost(error.message));
  }

  open() { return this.transport.open(); }

  get busy() { return !!this.active; }

  receive(data) {
    if (!this.live) return;
    this.partial += data.toString('ascii');
    if (this.partial.length > 32_000) { this.lost('控制器返回了无效数据。'); return; }
    const parts = this.partial.split(/\r?\n/);
    this.partial = parts.pop();
    for (const raw of parts) {
      const line = raw.trim();
      if (!line) continue;
      this.emit('line', line);
      if (!this.active) continue;
      if (/^(error:|ALARM:)/.test(line)) {
        this.abort(new Error(`控制器拒绝指令 · ${line}`));
        continue;
      }
      if (line !== 'ok' || !this.active.sent.length) continue;
      const task = this.active;
      task.bytes -= task.sent.shift();
      task.lastReply = Date.now();
      if (task.index === task.lines.length && !task.sent.length) {
        this.active = null;
        clearInterval(task.timer);
        task.resolve();
      } else {
        this.flush();
      }
    }
  }

  batch(lines, { buffered = false, timeout = 5000, waitWhile = () => false } = {}) {
    if (!this.live) return Promise.reject(new Error('控制器未连接。'));
    if (this.active) return Promise.reject(new Error('控制器队列正在处理指令。'));
    if (!lines.length || lines.some(line => typeof line !== 'string' || !line.length || line.length > 78 || !/^[\x20-\x7e]+$/.test(line))) {
      return Promise.reject(new Error('队列中包含无效指令。'));
    }
    return new Promise((resolve, reject) => {
      const task = { lines, buffered, index: 0, sent: [], bytes: 0, resolve, reject, lastReply: Date.now() };
      task.timer = setInterval(() => {
        if (waitWhile()) task.lastReply = Date.now();
        if (Date.now() - task.lastReply > timeout) this.abort(new Error('控制器应答超时。'));
      }, 100);
      this.active = task;
      this.flush();
    });
  }

  flush() {
    const task = this.active;
    if (!task) return;
    let packet = '';
    while (task.index < task.lines.length && (task.buffered || !task.sent.length)) {
      const line = task.lines[task.index] + '\n';
      if (task.bytes + line.length > 112) break;
      task.index++;
      task.bytes += line.length;
      task.sent.push(line.length);
      packet += line;
    }
    if (packet) this.write(Buffer.from(packet, 'ascii'));
  }

  write(data) {
    if (!this.live) return;
    try { this.transport.write(data); }
    catch (error) { this.lost(error.message); }
  }

  realtime(control) { this.write(Buffer.from([control])); }

  abort(error = new Error('操作已停止。')) {
    if (!this.active) return;
    const task = this.active;
    this.active = null;
    clearInterval(task.timer);
    task.reject(error);
  }

  lost(reason) {
    if (!this.live) return;
    this.live = false;
    this.abort(new Error(reason));
    this.emit('lost', reason);
  }

  async close() {
    this.lost('控制器连接已关闭。');
    await this.transport.close();
  }
}
