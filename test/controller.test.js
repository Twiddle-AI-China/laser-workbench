import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { LaserController } from '../src/core/controller.js';
import { GrblSimulator } from '../src/core/simulator.js';
import { defaultProfile } from '../src/core/profiles.js';
import { readDxf } from '../src/core/dxf.js';
import { layerDefaults, makePlan } from '../src/core/cam.js';
import { twoLayers } from './drawings.js';

async function until(check, timeout = 4200) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (check()) return;
    await sleep(25);
  }
  assert.fail('controller state did not settle');
}

async function connected(t, homed = true) {
  const g = new LaserController(defaultProfile), sim = new GrblSimulator();
  t.after(() => g.destroy());
  await g.connect(sim);
  if (homed) await g.home();
  return { g, sim };
}

const step = { id: 1, dx: -1, dy: 0, mode: 'step', feed: 900, step: .2 };

test('real GRBL report parser recovers work offset and inches, and homing is required for motion', async t => {
  const { g, sim } = await connected(t, false);
  assert.throws(() => g.startJog(step), /回零/);
  await g.home();
  assert.deepEqual(g.snapshot().machine, [-2, -2]);
  assert.ok(g.snapshot().limits.motion);
  sim.settings[13] = 1;
  await g.link.batch(['$$']);
  await until(() => g.snapshot().settings[13] === 1 && g.snapshot().work?.[0] > 47.99);
  assert.ok(Math.abs(g.snapshot().work[0] - 48) < .001);
  const frame = g.snapshot().frame;
  await g.setZero();
  assert.notEqual(g.snapshot().frame, frame);
  assert.ok(g.snapshot().work.every(n => Math.abs(n) < .001));
});

test('precision jog is one step, reverses selected axes, and clips at the guarded edge', async t => {
  const { g, sim } = await connected(t);
  g.startJog(step);
  await until(() => !g.busy && sim.position[0] < -2.19);
  assert.ok(Math.abs(sim.position[0] + 2.2) < .001);
  g.setProfile({ ...defaultProfile, invertX: true });
  sim.fixture({ machine: [-.55, -3] });
  await until(() => g.snapshot().machine?.[0] === -.55);
  g.startJog(step);
  await until(() => !g.busy);
  assert.ok(sim.position[0] <= -.499 && sim.position[0] > -.501);
  assert.equal(sim.history.filter(line => line.startsWith('$J=')).length, 2);
});

test('held jog streams bounded motion and releases on keyup or heartbeat expiration', async t => {
  const { g, sim } = await connected(t);
  g.startJog({ ...step, mode: 'hold', dy: -1 });
  const heartbeat = setInterval(() => g.keep(1), 65);
  t.after(() => clearInterval(heartbeat));
  await until(() => sim.history.filter(line => line.startsWith('$J=')).length >= 4);
  assert.ok(sim.position[0] < -2.1 && sim.position[1] < -2.1);
  g.stopManual(1);
  clearInterval(heartbeat);
  await until(() => !g.busy && sim.state === 'Idle');
  const count = sim.history.filter(line => line.startsWith('$J=')).length;
  await sleep(220);
  assert.equal(sim.history.filter(line => line.startsWith('$J=')).length, count);
  assert.ok(sim.history.includes('RT:133'));
  g.startJog({ ...step, id: 2, mode: 'hold' });
  await until(() => !g.busy && sim.state === 'Idle');
});

test('limit input cancels held movement and blocks motion while asserted', async t => {
  const { g, sim } = await connected(t);
  g.startJog({ ...step, mode: 'hold' });
  await until(() => sim.history.some(line => line.startsWith('$J=')));
  sim.fixture({ pins: 'X' });
  await until(() => !g.busy && g.snapshot().pins === 'X');
  assert.throws(() => g.startJog(step), /限位/);
  assert.equal(sim.state, 'Idle');
});

test('focus queues self-ending low-power pulses and stops producing pulses on release', async t => {
  const { g, sim } = await connected(t, false);
  g.focus({ id: 8, percent: .3 });
  await until(() => sim.history.includes('M3 S3') && sim.history.includes('G4 P0.08'));
  g.stopManual(8);
  await until(() => !g.busy && sim.power === 0);
  const pulses = sim.history.filter(line => line === 'M3 S3').length;
  await sleep(240);
  assert.equal(sim.history.filter(line => line === 'M3 S3').length, pulses);
  assert.ok(sim.history.includes('M5 S0'));
});

test('immediate stop cancels an acknowledged marker jog even before the moving state arrives', async t => {
  const { g, sim } = await connected(t);
  const start = [...sim.position];
  sim.cancelOnAck = true;
  const travel = g.goTo([40, 25], 300, g.snapshot().frame);
  await until(() => sim.history.some(line => line.startsWith('$J=')));
  g.stop();
  await travel;
  assert.deepEqual(sim.position, start);
  assert.ok(sim.history.filter(cmd => cmd === 'RT:133').length > 1);
});

test('changing firmware direction preserves non-XY bits and invalidates old captures and limits', async t => {
  const { g, sim } = await connected(t);
  sim.settings[3] = 4;
  await g.link.batch(['$$']);
  const frame = g.snapshot().frame;
  await g.motorDirections({ x: true, y: false, homeX: true, homeY: false });
  assert.equal(sim.settings[3], 5);
  assert.equal(sim.settings[23], 1);
  assert.notEqual(g.snapshot().frame, frame);
  assert.equal(g.snapshot().limits, null);
});

test('guarded jobs reject oversize paths; framing is dark; programs pause, resume, and finish off', async t => {
  const { g, sim } = await connected(t);
  const drawing = readDxf(twoLayers);
  const opts = drawing.layers.map(layer => ({ id: layer.id, ...layerDefaults, air: true, passes: 2 }));
  const plan = makePlan(drawing, opts, { mode: 'origin', x: 5, y: 5 }, defaultProfile);
  await assert.rejects(g.run({ ...plan, bounds: { ...plan.bounds, maxX: 1000 } }), /可加工范围/);
  await g.frame(plan);
  assert.ok(sim.history.some(line => line.startsWith('$J=')));
  assert.ok(!sim.history.some(line => line.startsWith('M4') || line.startsWith('M8')));
  const cutting = g.run(plan);
  await until(() => sim.history.some(line => line.includes('F600 S150')));
  g.pause();
  assert.equal(g.snapshot().paused, true);
  await until(() => g.snapshot().state?.startsWith('Hold'));
  g.pause();
  await cutting;
  assert.equal(g.snapshot().state, 'Idle');
  assert.equal(sim.power, 0);
  assert.equal(sim.coolant, 'M9');
});

test('command errors and disconnected devices terminate the job and invalidate registration', async t => {
  const { g, sim } = await connected(t);
  const drawing = readDxf(twoLayers);
  const plan = makePlan(drawing, drawing.layers.map(layer => ({ id: layer.id, ...layerDefaults })),
    { mode: 'origin', x: 5, y: 5 }, defaultProfile);
  const frame = g.snapshot().frame;
  sim.nextError = 'error:20';
  await assert.rejects(g.run(plan), /error:20/);
  assert.notEqual(g.snapshot().frame, frame);
  assert.equal(g.snapshot().limits, null);
  assert.ok(sim.history.includes('RT:24'));
  await until(() => !g.busy && g.snapshot().ready);
  await g.home();
  const machining = g.run(plan);
  await until(() => sim.state === 'Run');
  await sim.close();
  await machining;
  assert.equal(g.snapshot().connected, false);
  assert.equal(g.snapshot().limits, null);
});
