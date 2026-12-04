import { app, BrowserWindow, Menu, dialog, ipcMain } from 'electron';
import { SerialPort } from 'serialport';
import { readFile, writeFile } from 'node:fs/promises';
import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readDxf } from './core/dxf.js';
import { makePlan, layerDefaults, placementOffset } from './core/cam.js';
import { fitMarks, predictMarks } from './core/alignment.js';
import { defaultProfile, normalizeProfile, numberIn } from './core/profiles.js';
import { lightBurnDevice, lightBurnProfiles } from './core/lightburn.js';
import { LaserController } from './core/controller.js';
import { serialTransport } from './core/grbl-link.js';
import { GrblSimulator } from './core/simulator.js';

const base = dirname(fileURLToPath(import.meta.url));
const simulation = process.argv.includes('--simulate');
app.name = '激光工作台';
app.setAppUserModelId?.('ai.twiddle.laserworkbench');

let window;
let controller;
let simulator;
let storagePath;
let closing = false;
let stored;
let drawing = null;
let source = null;
let plan = null;
let options = [];
let placement = { mode: 'origin', x: 5, y: 5 };
let marks = { design: Array(4).fill(null), measured: Array(4).fill(null), frame: '', scale: false, tolerance: .3, applied: null };

const send = (channel, payload) => {
  if (window && !window.isDestroyed()) window.webContents.send(channel, payload);
};
const notice = (text, error = false) => send('notice', { text, error });
const frameNow = () => controller.snapshot().frame;
const isIdle = () => {
  if (controller.busy || controller.connecting) throw new Error('请先停止当前操作。');
};

function readStore() {
  try {
    const data = JSON.parse(readFileSync(storagePath, 'utf8'));
    return { profile: normalizeProfile(data.profile), macros: Array.isArray(data.macros) ? data.macros : [] };
  } catch { return { profile: { ...defaultProfile }, macros: [] }; }
}

function saveStore(data) {
  mkdirSync(dirname(storagePath), { recursive: true });
  writeFileSync(storagePath + '.tmp', JSON.stringify(data, null, 2));
  renameSync(storagePath + '.tmp', storagePath);
  stored = data;
}

function clearMarks() {
  marks = { ...marks, measured: Array(4).fill(null), frame: '', applied: null };
}

function markView() {
  let fit = null, prediction = [], error = '';
  if (marks.measured.some(Boolean)) {
    try {
      if (marks.frame !== frameNow()) throw new Error('坐标基准已变化，请重新采点。');
      fit = fitMarks(marks.design, marks.measured, marks.scale);
      prediction = predictMarks(marks.design, marks.measured, marks.scale);
    } catch (problem) { error = problem.message; }
  }
  return { ...marks, fit, prediction, error, stale: !!marks.applied && marks.applied.frame !== frameNow() };
}

function jobView(error = '') {
  return { name: source?.name || '', unit: drawing?.unitName || '',
    assumedUnit: !!drawing?.assumedUnit, options, placement, plan, marks: markView(), error };
}

function updatePlan() {
  plan = null;
  try {
    if (drawing) plan = makePlan(drawing, options, placement, stored.profile, marks.applied?.fit);
    return jobView();
  } catch (error) { return jobView(error.message); }
}

function designMarks() {
  if (!drawing) return;
  const [x, y] = placementOffset(drawing.bounds, placement, stored.profile);
  const { minX, minY, maxX, maxY } = drawing.bounds;
  const corners = [[minX, minY], [maxX, minY], [maxX, maxY], [minX, maxY]];
  const defaults = drawing.markers.length === 4 ? drawing.markers : corners;
  marks.design = defaults.map(([px, py]) => [+(px + x).toFixed(4), +(py + y).toFixed(4)]);
}

function loadDrawing(input, keepSettings = false) {
  isIdle();
  if (typeof input.name !== 'string' || !/\.dxf$/i.test(input.name)) throw new Error('加工图纸只支持 DXF。');
  const model = readDxf(input.text, input.unit);
  source = { name: input.name, text: input.text };
  drawing = model;
  if (!keepSettings) options = model.layers.map(({ id, name, color, paths }) => ({ id, name, color, count: paths.length, ...layerDefaults }));
  clearMarks();
  designMarks();
  return updatePlan();
}

function configuredPlan() {
  if (!plan) throw new Error('请先生成有效的 DXF 加工轨迹。');
  if (markView().stale) throw new Error('对位已失效，请重新采点或恢复原轨迹。');
  return plan;
}

const macroActions = {
  home: () => controller.home(), origin: () => controller.goTo([0, 0]),
  off: () => controller.off(), frame: () => controller.frame(configuredPlan()),
  zero: () => controller.setZero()
};
const macroKeys = ['F2', 'F3', 'F4', 'F6', 'F7', 'F8', 'F9'];
let macroRun = null;

function normalizeMacro(value) {
  const name = typeof value?.name === 'string' && value.name.trim();
  if (!name || name.length > 45 || !Array.isArray(value.steps) || !value.steps.length || value.steps.length > 12 ||
      value.steps.some(step => !Object.hasOwn(macroActions, step))) throw new Error('宏需要名称和 1 至 12 个有效动作。');
  if (value.key && !macroKeys.includes(value.key)) throw new Error('快捷键无效。');
  return { name, steps: value.steps, key: value.key || '' };
}

const operations = {
  info: () => ({ state: controller.snapshot(), profile: stored.profile, macros: stored.macros, simulation, job: jobView() }),
  ports: async () => [{ path: 'mock', label: '模拟 GRBL' }, ...(simulation ? [] : (await SerialPort.list()).map(p => ({
    path: p.path, label: p.friendlyName || p.path
  })))],
  connect: async ({ path }) => {
    if (path === 'mock') {
      simulator = new GrblSimulator();
      await controller.connect(simulator);
    } else {
      if (simulation || typeof path !== 'string' || !(await SerialPort.list()).some(p => p.path === path)) throw new Error('请选择有效串口。');
      simulator = null;
      await controller.connect(serialTransport(path, stored.profile.baud));
    }
    return controller.snapshot();
  },
  disconnect: () => { if (macroRun) macroRun.cancelled = true; return controller.disconnect(); },
  saveProfile: value => {
    isIdle();
    const profile = normalizeProfile(value);
    const changedOrigin = profile.origin !== stored.profile.origin;
    saveStore({ ...stored, profile });
    controller.setProfile(profile);
    clearMarks();
    if (changedOrigin) designMarks();
    return { profile, job: updatePlan() };
  },
  importProfile: async () => {
    const choice = await dialog.showOpenDialog(window, {
      title: '导入 LightBurn 设备档案', properties: ['openFile'],
      filters: [{ name: 'LightBurn 设备档案', extensions: ['lbdev', 'lbzip'] }]
    });
    if (choice.canceled) return [];
    return lightBurnProfiles(await readFile(choice.filePaths[0]), choice.filePaths[0]);
  },
  exportProfile: async () => {
    const chosen = await dialog.showSaveDialog(window, {
      title: '导出 LightBurn 设备档案', defaultPath: 'laser.lbdev',
      filters: [{ name: 'LightBurn 设备档案', extensions: ['lbdev'] }]
    });
    if (!chosen.canceled) await writeFile(chosen.filePath, lightBurnDevice(stored.profile));
  },
  home: () => controller.home(),
  unlock: () => controller.unlock(),
  reference: () => controller.referenceHere(),
  motor: input => controller.motorDirections(input),
  zero: () => controller.setZero(),
  origin: () => controller.goTo([0, 0]),
  jog: input => controller.startJog(input),
  focus: input => controller.focus(input),
  keep: id => controller.keep(id),
  release: id => controller.stopManual(id),
  stop: () => { if (macroRun) macroRun.cancelled = true; controller.stop(); },
  pause: () => controller.pause(),
  load: input => loadDrawing(input),
  unit: unit => {
    if (!source) throw new Error('请先打开 DXF。');
    return loadDrawing({ ...source, unit }, true);
  },
  plan: ({ layers, position }) => {
    isIdle();
    if (JSON.stringify(position) !== JSON.stringify(placement)) {
      if (drawing) placementOffset(drawing.bounds, position, stored.profile);
      placement = position;
      clearMarks();
      designMarks();
    }
    options = layers;
    return updatePlan();
  },
  design: ({ points, scale, tolerance }) => {
    isIdle();
    if (!Array.isArray(points) || points.length !== 4 || points.some(p => p !== null &&
      (!Array.isArray(p) || p.length !== 2 || p.some(n => !Number.isFinite(n) || Math.abs(n) > 1e6)))) throw new Error('请输入有效图纸坐标。');
    marks = { ...marks, design: points, scale: scale === true, tolerance: numberIn(tolerance, .001, 20, '最大残差'), applied: null };
    return updatePlan();
  },
  capture: index => {
    const current = controller.ensureIdle();
    if (![0, 1, 2, 3].includes(index) || !marks.design[index]) throw new Error('先填写该点的图纸坐标。');
    if (marks.frame !== frameNow()) clearMarks();
    marks.frame = frameNow();
    marks.applied = null;
    marks.measured[index] = current.work;
    return updatePlan();
  },
  next: ({ index, feed }) => {
    const view = markView();
    const point = view.prediction[index];
    if (!point) throw new Error('该标志点没有有效的预测位置。');
    return controller.goTo(point, feed, marks.frame);
  },
  align: () => {
    controller.ensureIdle();
    const { fit } = markView();
    if (fit?.count !== 4) throw new Error('采齐四个有效标志点后才能应用。');
    if (fit.max > marks.tolerance) throw new Error('对位残差超过上限，请复核实测点。');
    marks.applied = { fit, frame: frameNow() };
    return updatePlan();
  },
  restore: () => {
    isIdle();
    marks.applied = null;
    return updatePlan();
  },
  clear: () => { isIdle(); clearMarks(); return updatePlan(); },
  frame: () => controller.frame(configuredPlan()),
  run: () => controller.run(configuredPlan()),
  saveMacros: value => {
    if (!Array.isArray(value) || value.length > 32) throw new Error('宏数量超过上限。');
    const macros = value.map(normalizeMacro);
    const keys = macros.map(macro => macro.key).filter(Boolean);
    if (new Set(keys).size !== keys.length) throw new Error('快捷键重复。');
    saveStore({ ...stored, macros });
    return macros;
  },
  macro: async index => {
    const macro = stored.macros[index];
    if (!macro || macroRun) throw new Error('宏不存在或已有宏正在运行。');
    const task = macroRun = { cancelled: false };
    try {
      for (const step of macro.steps) {
        if (task.cancelled) break;
        await macroActions[step]();
      }
      if (!task.cancelled) notice(`已执行 ${macro.name}。`);
    } finally { macroRun = null; }
  },
  fixture: value => {
    if (!simulation || !simulator) throw new Error('模拟接口未启用。');
    return simulator.fixture(value);
  }
};

ipcMain.handle('workbench', async (event, method, value) => {
  if (!window || event.sender !== window.webContents || !Object.hasOwn(operations, method)) return { error: '操作无效。' };
  try { return { value: await operations[method](value) }; }
  catch (error) { return { error: error.message }; }
});

function createWindow() {
  window = new BrowserWindow({
    title: '激光工作台', width: 1420, height: 900, minWidth: 800, minHeight: 600,
    backgroundColor: '#10161d',
    webPreferences: { preload: join(base, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false }
  });
  window.loadFile(join(base, 'ui', 'index.html'));
  window.on('blur', () => controller.stopManual());
  window.webContents.on('render-process-gone', () => controller.stop());
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  window.on('closed', () => { window = null; });
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (window) { window.restore(); window.focus(); } });
  app.whenReady().then(() => {
    storagePath = join(app.getPath('userData'), 'settings.json');
    stored = readStore();
    controller = new LaserController(stored.profile);
    controller.on('state', state => send('state', state));
    controller.on('notice', notice);
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      ...(process.platform === 'darwin' ? [{ label: '激光工作台', submenu: [{ role: 'quit', label: '退出激光工作台' }] }] : []),
      { label: '编辑', submenu: [{ role: 'undo', label: '撤销' }, { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' }, { role: 'paste', label: '粘贴' }, { role: 'selectAll', label: '全选' }] }
    ]));
    createWindow();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', event => {
    if (!controller || closing) return;
    event.preventDefault();
    closing = true;
    controller.destroy().finally(() => app.quit());
  });
}
