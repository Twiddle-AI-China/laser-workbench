import { app, BrowserWindow, Menu, dialog, ipcMain } from 'electron';
import { SerialPort } from 'serialport';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readDxf } from './core/dxf.js';
import { makePlan, layerDefaults, placementOffset } from './core/cam.js';
import { fitMarks, predictMarks } from './core/alignment.js';
import { defaultProfile, normalizeProfile, numberIn } from './core/profiles.js';
import { lightBurnDevice, lightBurnProfiles, readLightBurnSettings } from './core/lightburn.js';
import { LaserController } from './core/controller.js';
import { serialTransport } from './core/grbl-link.js';
import { GrblSimulator } from './core/simulator.js';
import { layoutView, makeOneDxf, paperLayer, readOneTemplate, validateSlots } from './core/a4-layout.js';

const base = dirname(fileURLToPath(import.meta.url));
const simulation = process.argv.includes('--simulate');
const isMac = process.platform === 'darwin';
const titlebarHeight = 69;
const mainChrome = process.platform === 'win32' ? {
  titleBarStyle: 'hidden',
  titleBarOverlay: { color: '#245cff', symbolColor: '#ffffff', height: titlebarHeight }
} : isMac ? {
  titleBarStyle: 'hidden',
  titleBarOverlay: { height: titlebarHeight },
  trafficLightPosition: { x: 16, y: 28 }
} : {};
app.name = '激光工作台';
app.setAppUserModelId?.('ai.twiddle.laserworkbench');

let window;
let layoutWindow;
let oneTemplate;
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
    assumedUnit: !!drawing?.assumedUnit, oneLayout: !!source?.oneLayout,
    options, placement, plan, marks: markView(), error };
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
  if (input.oneLayout) {
    if (model.markers.length !== 4) throw new Error('排版 DXF 缺少四个定位点。');
    placement = { mode: 'drawing', x: 0, y: 0 };
  } else if (source?.oneLayout) {
    placement = { mode: 'origin', x: 5, y: 5 };
  }
  source = { name: input.name, text: input.text, oneLayout: !!input.oneLayout };
  drawing = model;
  if (!keepSettings) options = model.layers.map(({ id, name, color, paths }) => ({
    id, name, color, count: paths.length, ...layerDefaults, enabled: !input.oneLayout || name !== paperLayer
  }));
  clearMarks();
  if (input.oneLayout) marks.scale = false;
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
  openLayout: () => {
    isIdle();
    if (layoutWindow && !layoutWindow.isDestroyed()) {
      layoutWindow.show();
      layoutWindow.focus();
    } else createLayoutWindow();
  },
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
      title: '导入 LightBurn 文件', properties: ['openFile'],
      filters: [{ name: 'LightBurn 档案与固件备份', extensions: ['lbdev', 'lbzip', 'lbset'] }]
    });
    if (choice.canceled) return null;
    const file = choice.filePaths[0];
    if ((await stat(file)).size > 16 * 1024 * 1024) throw new Error('LightBurn 文件超过 16 MB。');
    const bytes = await readFile(file);
    if (/\.lbset$/i.test(file)) return { backup: { ...readLightBurnSettings(bytes), filename: basename(file) } };
    return { profiles: lightBurnProfiles(bytes, file) };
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
  load: ({ name, text, unit }) => loadDrawing({ name, text, unit }),
  unit: unit => {
    if (!source) throw new Error('请先打开 DXF。');
    if (source.oneLayout) throw new Error('ONE A4 排版使用毫米。');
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

async function readLayoutFile(file) {
  if ((await stat(file)).size > 2_000_000) throw new Error('ONE A4 模板文件超过 2 MB。');
  const html = await readFile(file, 'utf8');
  return { template: readOneTemplate(html), html };
}

async function getLayoutTemplate() {
  if (oneTemplate) return layoutView(oneTemplate);
  const sample = simulation ? process.env.LASER_ONE_A4_TEST_TEMPLATE : null;
  const cache = join(app.getPath('userData'), 'one-a4-template.data');
  const paths = sample ? [sample] : [cache, join(app.getPath('downloads'), 'ONE-A4.html')];
  for (const path of paths) {
    let data;
    try { data = await readLayoutFile(path); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (path !== cache && !sample) await writeFile(cache, data.html, 'utf8');
    oneTemplate = data.template;
    return layoutView(oneTemplate);
  }
  return null;
}

const layoutOperations = {
  template: getLayoutTemplate,
  chooseTemplate: async () => {
    const choice = await dialog.showOpenDialog(layoutWindow, {
      title: '选择 ONE-A4.html 排版模板', properties: ['openFile'],
      filters: [{ name: 'ONE A4 模板', extensions: ['html'] }]
    });
    if (choice.canceled) return null;
    const { template, html } = await readLayoutFile(choice.filePaths[0]);
    await writeFile(join(app.getPath('userData'), 'one-a4-template.data'), html, 'utf8');
    oneTemplate = template;
    return layoutView(oneTemplate);
  },
  validate: positions => validateSlots(positions, oneTemplate.slots),
  dxf: positions => makeOneDxf(oneTemplate, positions),
  send: positions => {
    isIdle();
    if (macroRun) throw new Error('等快捷宏执行完再发送排版。');
    const text = makeOneDxf(oneTemplate, positions);
    const job = loadDrawing({ name: 'ONE-A4.dxf', text, unit: 'mm', oneLayout: true });
    send('job', job);
    notice('排版已载入，A、B、C、D 定位点已就位。');
    layoutWindow.hide();
    window.show();
    window.focus();
  },
  back: () => {
    layoutWindow.hide();
    window.show();
    window.focus();
  }
};

ipcMain.handle('one-layout', async (event, method, value) => {
  if (!layoutWindow || event.sender !== layoutWindow.webContents || !Object.hasOwn(layoutOperations, method)) {
    return { error: '操作无效。' };
  }
  if (['validate', 'dxf', 'send'].includes(method) && !oneTemplate) return { error: '请先打开 ONE A4 模板。' };
  try { return { value: await layoutOperations[method](value) }; }
  catch (error) { return { error: error.message }; }
});

function createLayoutWindow() {
  layoutWindow = new BrowserWindow({
    parent: window, modal: true, show: false, width: 1320, height: 880, minWidth: 820, minHeight: 620,
    title: 'ONE A4 面板排版', backgroundColor: '#ebedef',
    ...(isMac ? { titleBarStyle: 'hidden' } : mainChrome),
    webPreferences: { preload: join(base, 'layout-preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false }
  });
  // A macOS sheet belongs to its parent window and uses “返回工作台” to close.
  if (isMac) layoutWindow.setWindowButtonVisibility(false);
  layoutWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  layoutWindow.webContents.on('will-navigate', event => event.preventDefault());
  layoutWindow.once('ready-to-show', () => layoutWindow?.show());
  layoutWindow.on('close', event => {
    if (!closing && window && !window.isDestroyed()) {
      event.preventDefault();
      layoutOperations.back();
    }
  });
  layoutWindow.on('closed', () => { layoutWindow = null; });
  layoutWindow.loadFile(join(base, 'ui', 'layout', 'index.html'));
}

function createWindow() {
  window = new BrowserWindow({
    title: '激光工作台', width: 1420, height: 900, minWidth: 800, minHeight: 600,
    backgroundColor: '#ebedef',
    ...mainChrome,
    webPreferences: { preload: join(base, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false }
  });
  window.loadFile(join(base, 'ui', 'index.html'));
  window.on('blur', () => controller.stopManual());
  window.webContents.on('render-process-gone', () => controller.stop());
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  window.on('closed', () => {
    window = null;
    layoutWindow?.destroy();
  });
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
    Menu.setApplicationMenu(process.platform === 'win32' ? null : Menu.buildFromTemplate([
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
