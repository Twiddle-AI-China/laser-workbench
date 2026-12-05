'use strict';

const plotRgb = hex => [1, 3, 5].map(offset => parseInt(hex.slice(offset, offset + 2), 16));
const plotLuminance = rgb => rgb.reduce((value, channel, i) => {
  const u = channel / 255;
  return value + [.2126, .7152, .0722][i] * (u <= .04045 ? u / 12.92 : ((u + .055) / 1.055) ** 2.4);
}, 0);

function visibleLayerColor(hex, palette) {
  if (!/^#[\da-f]{6}$/i.test(hex)) return palette['brand-strong'];
  const upper = (plotLuminance(plotRgb(palette['plot-paper'])) + .05) / 4 - .05;
  let rgb = plotRgb(hex);
  // Retain the DXF hue and increase stroke contrast only in the preview.
  for (let i = 0; i < 16 && plotLuminance(rgb) > upper; i++) rgb = rgb.map(channel => Math.floor(channel * .88));
  return `rgb(${rgb.join(',')})`;
}

class WorkbenchPlot {
  constructor(canvas) {
    this.canvas = canvas;
    this.background = document.createElement('canvas');
    this.palette = twiddleTokens('ink', 'paper', 'brand-strong', 'mono', 'plot-paper', 'plot-grid',
      'plot-axis', 'plot-label', 'plot-limit', 'plot-travel', 'plot-measured');
    this.zoom = 1;
    this.pan = [0, 0];
    new ResizeObserver(() => this.draw()).observe(canvas);
    canvas.addEventListener('wheel', event => {
      event.preventDefault();
      this.zoom = Math.max(.25, Math.min(12, this.zoom * Math.exp(-event.deltaY / 520)));
      this.draw();
    }, { passive: false });
    void document.fonts.load('11px "Space Mono"').then(() => this.draw()).catch(() => {});
    canvas.addEventListener('pointerdown', event => {
      this.drag = [event.clientX, event.clientY];
      canvas.setPointerCapture(event.pointerId);
    });
    canvas.addEventListener('pointermove', event => {
      if (!this.drag) return;
      this.pan[0] += event.clientX - this.drag[0];
      this.pan[1] += event.clientY - this.drag[1];
      this.drag = [event.clientX, event.clientY];
      this.draw();
    });
    for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) canvas.addEventListener(event, () => { this.drag = null; });
  }

  fit() { this.zoom = 1; this.pan = [0, 0]; this.draw(); }

  setJob(job) { this.job = job; this.draw(); }

  setMachine(state) {
    const key = JSON.stringify([state.limits?.work, state.wco]);
    this.machine = state;
    if (this.rangeKey !== key) { this.rangeKey = key; this.draw(); }
    else this.overlay();
  }

  draw() {
    const { clientWidth: w, clientHeight: h } = this.canvas;
    if (!w || !h) return;
    const dpr = this.dpr = Math.min(devicePixelRatio || 1, 2);
    this.canvas.width = this.background.width = Math.round(w * dpr);
    this.canvas.height = this.background.height = Math.round(h * dpr);
    const ctx = this.background.getContext('2d');
    const colors = this.palette;
    ctx.scale(dpr, dpr);
    const bounds = { ...(this.job?.plan?.bounds || { minX: -10, minY: -10, maxX: 60, maxY: 50 }) };
    if (this.job?.oneLayout) {
      const { design, measured, prediction, applied } = this.job.marks;
      const nominal = applied ? design.map(p => p && [
        applied.fit.tx + applied.fit.scale * (applied.fit.cos * p[0] - applied.fit.sin * p[1]),
        applied.fit.ty + applied.fit.scale * (applied.fit.sin * p[0] + applied.fit.cos * p[1])
      ]) : design;
      for (const [x, y] of [...nominal, ...measured, ...prediction].filter(Boolean)) {
        bounds.minX = Math.min(bounds.minX, x); bounds.maxX = Math.max(bounds.maxX, x);
        bounds.minY = Math.min(bounds.minY, y); bounds.maxY = Math.max(bounds.maxY, y);
      }
    }
    const { minX, minY, maxX, maxY } = bounds;
    const scale = Math.max(.01, Math.min((w - 72) / Math.max(10, maxX - minX), (h - 72) / Math.max(10, maxY - minY))) * this.zoom;
    const left = (w - (minX + maxX) * scale) / 2 + this.pan[0];
    const bottom = (h + (minY + maxY) * scale) / 2 + this.pan[1];
    const toX = x => left + x * scale, toY = y => bottom - y * scale;
    this.view = [toX, toY];
    ctx.fillStyle = colors['plot-paper'];
    ctx.fillRect(0, 0, w, h);
    const density = 45 / scale, pow = 10 ** Math.floor(Math.log10(density));
    const step = [1, 2, 5, 10].find(n => n * pow >= density) * pow;
    ctx.font = '11px ' + colors.mono;
    ctx.fillStyle = colors['plot-label'];
    const grid = (at, vertical) => {
      const pos = vertical ? toX(at) : toY(at);
      ctx.strokeStyle = Math.abs(at) < step / 8 ? colors['plot-axis'] : colors['plot-grid'];
      ctx.beginPath();
      if (vertical) { ctx.moveTo(pos, 0); ctx.lineTo(pos, h); }
      else { ctx.moveTo(0, pos); ctx.lineTo(w, pos); }
      ctx.stroke();
      ctx.fillText(Number(at.toPrecision(5)), vertical ? pos + 4 : 6, vertical ? h - 7 : pos - 4);
    };
    for (let x = Math.ceil(-left / (scale * step)) * step; toX(x) <= w; x += step) grid(x, true);
    for (let y = Math.ceil((bottom - h) / (scale * step)) * step; toY(y) >= 0; y += step) grid(y, false);
    const allowed = this.machine?.limits?.work;
    if (allowed && this.machine.wco) {
      const [x, y] = this.machine.wco;
      ctx.strokeStyle = colors['plot-limit'];
      ctx.setLineDash([5, 5]);
      ctx.strokeRect(toX(allowed.minX - x), toY(allowed.maxY - y),
        (allowed.maxX - allowed.minX) * scale, (allowed.maxY - allowed.minY) * scale);
      ctx.setLineDash([]);
    }
    ctx.lineWidth = 1.55;
    let end;
    for (const layer of this.job?.plan?.layers || []) {
      const path = new Path2D(), travel = new Path2D();
      for (const points of layer.lines) {
        const start = points[0];
        if (end) { travel.moveTo(toX(end[0]), toY(end[1])); travel.lineTo(toX(start[0]), toY(start[1])); }
        path.moveTo(toX(start[0]), toY(start[1]));
        for (const [x, y] of points.slice(1)) path.lineTo(toX(x), toY(y));
        end = points.at(-1);
      }
      ctx.strokeStyle = colors['plot-travel'];
      ctx.setLineDash([4, 5]); ctx.stroke(travel); ctx.setLineDash([]);
      ctx.strokeStyle = visibleLayerColor(layer.color, colors);
      ctx.stroke(path);
    }
    const marks = this.job?.marks;
    if (marks) {
      for (let i = 0; i < 4; i++) {
        const point = marks.measured[i] || marks.prediction[i] || marks.design[i];
        if (!point) continue;
        const x = toX(point[0]), y = toY(point[1]);
        ctx.fillStyle = ctx.strokeStyle = marks.measured[i] ? colors['plot-measured'] : colors['brand-strong'];
        ctx.beginPath(); ctx.arc(x, y, 4, 0, 2 * Math.PI); ctx.stroke();
        ctx.fillText('ABCD'[i], x + 8, y - 5);
      }
    }
    this.overlay();
  }

  overlay() {
    if (!this.view) return;
    const ctx = this.canvas.getContext('2d');
    ctx.drawImage(this.background, 0, 0);
    if (!this.machine?.work) return;
    const [x, y] = this.machine.work.map((v, i) => this.view[i](v) * this.dpr);
    ctx.beginPath();
    ctx.moveTo(x - 7 * this.dpr, y); ctx.lineTo(x + 7 * this.dpr, y);
    ctx.moveTo(x, y - 7 * this.dpr); ctx.lineTo(x, y + 7 * this.dpr);
    ctx.lineWidth = this.dpr * 3;
    ctx.strokeStyle = this.palette.paper;
    ctx.stroke();
    ctx.lineWidth = this.dpr;
    ctx.strokeStyle = this.palette.ink;
    ctx.stroke();
  }
}
