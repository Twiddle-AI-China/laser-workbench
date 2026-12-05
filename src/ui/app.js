'use strict';

const $ = id => document.getElementById(id);
const bridge = window.workbench;
const plot = new WorkbenchPlot($('plot'));
const directions = { up: [0, 1], down: [0, -1], left: [-1, 0], right: [1, 0] };
const states = { Idle: '空闲', Run: '加工中', Jog: '移动中', Home: '回零中', Alarm: '报警', Hold: '暂停中', Door: '安全门打开', Check: '检查模式', Sleep: '休眠' };
const macroNames = { off: '关光并关闭气辅', home: '回机器零点', origin: '关光返回工件零点', zero: '设工件零点', frame: '关光走边框' };
const modes = { line: '线条', fill: '填充', both: '填充及描边' };
const keys = ['F2', 'F3', 'F4', 'F6', 'F7', 'F8', 'F9'];
const numeric = id => $(id).valueAsNumber;
const checked = id => $(id).checked;
const text = (id, value) => { if ($(id).textContent !== value) $(id).textContent = value; };
const disable = (id, value) => { $(id).disabled = !!value; };
const fmt = (value, digits = 2) => Number.isFinite(value) ? value.toFixed(digits) : '—';
const pair = point => point?.map(n => fmt(n, 2)).join(' / ') || '—';
const part = (tag, label, className) => {
  const element = document.createElement(tag);
  if (label != null) element.textContent = label;
  if (className) element.className = className;
  return element;
};

let state = {};
let profile;
let job;
let macros = [];
let layerId = null;
let nextPoint = null;
let mode = 'hold';
let token = 0;
let active;
let releasing = false;
let initialized = false;
let fileRevision = 0;
let planRevision = 0;
let updating = false;
let invalidLayer = false;
let importChoices = [];
let macroIndex = -1;
let macroSteps = [];
const held = new Map();
const buttons = [...document.querySelectorAll('[data-direction]')];

function message(value, error = false) {
  if ($('status').textContent === value && $('status').dataset.error === String(error)) return;
  text('status', value);
  $('status').dataset.error = String(error);
  const line = part('li', `${new Date().toLocaleTimeString('zh-CN', { hour12: false })}  ${value}`);
  line.dataset.error = String(error);
  $('log').prepend(line);
  if ($('log').children.length > 80) $('log').lastElementChild.remove();
}

async function request(name, data) {
  const result = await bridge.request(name, data);
  if (result.error) throw new Error(result.error);
  return result.value;
}

async function act(name, data, success, errorField) {
  try {
    const value = await request(name, data);
    if (errorField) text(errorField, '');
    if (success) message(success);
    return value;
  } catch (error) {
    if (errorField) text(errorField, error.message);
    message(error.message, true);
    return undefined;
  }
}

function syncState(updated) {
  const changed = state.frame !== updated.frame;
  state = updated;
  const phase = state.state?.split(':')[0];
  const interlock = /[XYZDHR]/.test(state.pins || '');
  $('deviceStatus').dataset.live = String(state.connected);
  $('deviceStatus').dataset.alert = String(state.connected && (phase === 'Alarm' || phase === 'Door'));
  text('deviceStatus', state.connecting ? '正在连接' : state.connected ? states[phase] || '已连接' : '未连接');
  text('connect', state.connected ? '断开' : '连接');
  text('runStatus', state.recovering ? '等待复位' : state.paused ? '已暂停' : states[phase] || '待机');
  text('droX', fmt(state.work?.[0], 3));
  text('droY', fmt(state.work?.[1], 3));
  $('protection').dataset.active = String(!!state.limits?.motion);
  $('protection').dataset.alert = String(interlock);
  text('protection', interlock ? '限位或门禁已触发' :
    state.limits?.motion ? '软件行程保护已启用' : '行程保护待建立');
  if (changed && job?.marks.frame && job.marks.frame !== state.frame) {
    job.marks.stale = !!job.marks.applied;
    job.marks.prediction = [];
    job.marks.fit = null;
    job.marks.error = '坐标基准已变化，请重新采点。';
    renderMarks();
  }
  plot.setMachine(state);
  refresh();
  tryHold();
}

function refresh() {
  const ready = state.ready && !active;
  const idleControls = ready && !!state.limits?.motion;
  const canRun = idleControls && !!state.limits?.work && !!job?.plan && !job?.marks.stale && !updating && !invalidLayer;
  disable('home', state.settings?.[22] !== 1 || state.busy || !state.connected || !/^(Idle|Alarm)$/.test(state.state));
  disable('reference', !ready);
  disable('zero', !ready);
  disable('origin', !idleControls);
  $('unlock').hidden = !state.state?.startsWith('Alarm');
  disable('unlock', state.busy);
  disable('frame', !canRun);
  disable('run', !canRun || !state.focusReady);
  disable('pause', state.mode !== 'job');
  text('pause', state.paused ? '继续' : '暂停');
  disable('stop', !state.connected);
  disable('focus', (!ready && active?.kind !== 'focus') || !state.focusReady || !checked('focusEnable'));
  disable('focusEnable', !state.focusReady || !state.connected);
  $('focus').setAttribute('aria-pressed', String(active?.kind === 'focus'));
  disable('connect', !initialized || state.connecting);
  disable('port', state.connected || state.connecting);
  disable('scan', !initialized || state.connected || state.connecting);
  disable('machineSettings', state.busy);
  disable('open', state.busy);
  disable('openOneLayout', state.busy || !initialized || updating);
  disable('unit', state.busy || !job?.name || job?.oneLayout);
  disable('writeMotor', !state.ready || !Number.isInteger(state.settings?.[3]) || !Number.isInteger(state.settings?.[23]));
  disable('readDimensions', !(state.settings?.[130] > 0 && state.settings?.[131] > 0));
  const index = job?.options.findIndex(layer => layer.id === layerId) ?? -1;
  disable('upLayer', state.busy || index <= 0);
  disable('downLayer', state.busy || index < 0 || index >= job.options.length - 1);
  for (const input of $('layerForm').querySelectorAll('input,select')) input.disabled = state.busy;
  for (const button of buttons) {
    button.disabled = !idleControls && active?.kind !== 'jog';
    button.setAttribute('aria-pressed', String([...held.values()].includes(button.dataset.direction)));
  }
  for (const row of marks) row.record.disabled = !ready;
  const fit = job?.marks.fit;
  disable('align', !ready || !job?.plan || fit?.count !== 4 || fit.max > job.marks.tolerance || updating);
  disable('restore', !job?.marks.applied || state.busy);
  disable('clearMarks', !job?.marks.measured.some(Boolean) || state.busy);
  disable('goNext', !idleControls || nextPoint == null || !job?.marks.prediction[nextPoint]);
  document.querySelectorAll('[data-run-macro]').forEach(button => { button.disabled = !ready; });
}

function setJob(value, { redrawInputs = true, redrawMarks = redrawInputs, fit = false } = {}) {
  if (value.oneLayout) $('unit').value = 'mm';
  else if (job?.oneLayout) $('unit').value = 'auto';
  job = value;
  text('fileName', job.name || '未打开图纸');
  $('fileName').title = job.name;
  text('fileDetails', job.name ? `${job.options.length} 层 · ${job.unit}${job.assumedUnit ? '（图纸未标注单位）' : ''}` : '');
  $('empty').hidden = !!job.name;
  $('planError').hidden = !job.error;
  text('planError', job.error || '');
  text('layerFeedback', job.error || '');
  const bounds = job.plan?.bounds;
  text('bounds', bounds ? `X ${fmt(bounds.minX)}–${fmt(bounds.maxX)}  Y ${fmt(bounds.minY)}–${fmt(bounds.maxY)} mm` : '加工范围 · —');
  text('aligned', job.marks.stale ? '对位已失效' : job.marks.applied ? '已应用四点对位' : '未应用对位');
  if (!job.options.some(layer => layer.id === layerId)) layerId = job.options[0]?.id ?? null;
  renderLayers(redrawInputs);
  renderMarks(redrawMarks);
  plot.setJob(job);
  if (fit) plot.fit();
  refresh();
}

function renderLayers(fields) {
  $('noLayer').hidden = !!job.options.length;
  $('layerForm').hidden = !job.options.length;
  $('layers').replaceChildren(...job.options.map((layer, index) => {
    const button = part('button', null, 'layer');
    button.type = 'button';
    button.dataset.layer = layer.id;
    button.setAttribute('aria-label', `选择图层 ${layer.name}`);
    button.setAttribute('aria-pressed', String(layer.id === layerId));
    const color = part('span', null, 'swatch');
    color.style.backgroundColor = layer.color;
    button.append(color, part('span', `${index + 1}. ${layer.name}`, 'layer-name'),
      part('small', layer.enabled ? modes[layer.mode] : '跳过'));
    button.addEventListener('click', () => { layerId = layer.id; renderLayers(true); refresh(); });
    return button;
  }));
  const layer = job.options.find(item => item.id === layerId);
  if (!layer || !fields) return;
  invalidLayer = false;
  text('layerName', layer.name);
  for (const id of ['enabled', 'air', 'constant']) $(id).checked = layer[id];
  for (const id of ['speed', 'power', 'passes', 'interval']) $(id).value = layer[id];
  $('layerMode').value = layer.mode;
  $('intervalField').hidden = layer.mode === 'line';
  $('placement').value = job.placement.mode;
  $('offsetX').value = job.placement.x;
  $('offsetY').value = job.placement.y;
}

let planTimer;
function updateLayers(layers) {
  const revision = ++planRevision;
  clearTimeout(planTimer);
  updating = true;
  refresh();
  planTimer = setTimeout(async () => {
    const position = { mode: $('placement').value, x: numeric('offsetX'), y: numeric('offsetY') };
    const moved = ['mode', 'x', 'y'].some(key => job.placement[key] !== position[key]);
    const result = await act('plan', { layers, position }, '', 'layerFeedback');
    if (revision !== planRevision) return;
    updating = false;
    if (result) setJob(result, { redrawInputs: false, redrawMarks: moved });
    else refresh();
  }, 75);
}

$('layerForm').addEventListener('submit', event => event.preventDefault());
$('layerForm').addEventListener('input', event => {
  const input = event.target;
  if (input.type === 'number' && (!input.checkValidity() || !Number.isFinite(input.valueAsNumber))) {
    invalidLayer = true;
    text('layerFeedback', '请输入有效的加工参数。');
    refresh();
    return;
  }
  const layerFields = { layerMode: 'mode', speed: 'speed', power: 'power', passes: 'passes',
    interval: 'interval', enabled: 'enabled', air: 'air', constant: 'constant' };
  const key = layerFields[input.id];
  if (!key) return;
  invalidLayer = false;
  const value = input.type === 'number' ? input.valueAsNumber : input.type === 'checkbox' ? input.checked : input.value;
  $('intervalField').hidden = $('layerMode').value === 'line';
  const options = job.options.map(layer => layer.id !== layerId ? layer : { ...layer, [key]: value });
  job.options = options;
  updateLayers(options);
});

function shiftLayer(delta) {
  const options = job.options.slice();
  const index = options.findIndex(layer => layer.id === layerId);
  const next = index + delta;
  if (index < 0 || next < 0 || next >= options.length) return;
  [options[index], options[next]] = [options[next], options[index]];
  job.options = options;
  renderLayers(false);
  updateLayers(options);
}
$('upLayer').onclick = () => shiftLayer(-1);
$('downLayer').onclick = () => shiftLayer(1);
for (const id of ['placement', 'offsetX', 'offsetY']) $(id).onchange = () => { if (job?.name) updateLayers(job.options); };
$('unit').onchange = async () => {
  const result = await act('unit', $('unit').value);
  if (result) setJob(result, { fit: true });
};

async function openDrawing(file) {
  if (!file) return;
  const revision = ++fileRevision;
  if (!/\.dxf$/i.test(file.name)) { message('请选择 DXF 图纸。', true); return; }
  if (file.size > 12_000_000) { message('DXF 文件超过 12 MB。', true); return; }
  const raw = await file.arrayBuffer();
  const header = new TextDecoder().decode(raw.slice(0, 65536));
  const encoding = /\$DWGCODEPAGE\s*\r?\n\s*3\s*\r?\n\s*ANSI_(\d+)/i.exec(header)?.[1];
  const decoders = { 936: 'gb18030', 950: 'big5', 932: 'shift_jis', 1252: 'windows-1252' };
  let content = new TextDecoder().decode(raw);
  if (content.includes('�') && decoders[encoding]) content = new TextDecoder(decoders[encoding]).decode(raw);
  if (revision !== fileRevision) return;
  clearTimeout(planTimer);
  planRevision++;
  updating = false;
  const result = await act('load', { name: file.name, text: content, unit: job?.oneLayout ? 'auto' : $('unit').value });
  if (revision !== fileRevision || !result) return;
  setJob(result, { fit: true });
  selectTab('layerTab');
  message(`已打开 ${file.name}。`);
}
$('open').onclick = () => $('dxfFile').click();
$('openOneLayout').onclick = () => { releaseAll(); act('openLayout'); };
$('dxfFile').onchange = () => { openDrawing($('dxfFile').files[0]); $('dxfFile').value = ''; };
for (const name of ['dragover', 'dragleave', 'drop']) {
  $('dropZone').addEventListener(name, event => {
    event.preventDefault();
    $('dropZone').classList.toggle('dragging', name === 'dragover');
    if (name === 'drop' && !state.busy) openDrawing(event.dataTransfer.files[0]);
  });
}
$('fitPlot').onclick = () => plot.fit();

const marks = [...'ABCD'].map((letter, index) => {
  const line = $('marks').insertRow();
  line.append(part('th', letter));
  const axes = ['X', 'Y'].map(axis => {
    const input = part('input');
    input.type = 'number';
    input.step = 'any';
    input.setAttribute('aria-label', `${letter} 点图纸 ${axis}`);
    line.insertCell().append(input);
    input.addEventListener('change', sendDesign);
    return input;
  });
  const measured = line.insertCell();
  measured.className = 'measured';
  const record = part('button', '记录');
  record.setAttribute('aria-label', `记录 ${letter} 点`);
  record.onclick = async () => {
    const result = await act('capture', index, `已记录 ${letter} 点。`);
    if (result) { nextPoint = null; setJob(result); }
  };
  line.insertCell().append(record);
  return { axes, measured, record };
});

async function sendDesign() {
  const points = marks.map(({ axes }) => {
    const p = axes.map(input => input.valueAsNumber);
    return p.every(Number.isFinite) ? p : null;
  });
  const result = await act('design', { points, scale: checked('scale'), tolerance: numeric('tolerance') }, '', 'markFeedback');
  if (result) setJob(result, { redrawInputs: false });
}
$('scale').onchange = sendDesign;
$('tolerance').onchange = sendDesign;

function renderMarks(fields = false) {
  const value = job?.marks;
  if (!value) return;
  text('captureCount', `${value.measured.filter(Boolean).length} / 4`);
  text('markFeedback', value.error || (value.fit?.count === 4 && value.fit.max > value.tolerance ? '残差超限，请重新核对采点。' : ''));
  const fit = value.fit;
  text('fitMetrics', fit ? `平移 ${fmt(fit.tx)} / ${fmt(fit.ty)} mm　旋转 ${fmt(fit.angle * 180 / Math.PI)}°　比例 ${fmt(fit.scale, 5)}　最大残差 ${fmt(fit.max, 3)} mm` : '');
  const possible = [];
  for (const [index, row] of marks.entries()) {
    if (fields) row.axes.forEach((input, axis) => { input.value = value.design[index]?.[axis] ?? ''; });
    row.measured.textContent = value.measured[index] ? pair(value.measured[index]) :
      value.prediction[index] ? `约 ${pair(value.prediction[index])}` : '—';
    row.record.textContent = value.measured[index] ? '重采' : '记录';
    if (value.prediction[index]) possible.push(index);
  }
  if (!possible.includes(nextPoint)) nextPoint = possible[0] ?? null;
  $('nextPoint').replaceChildren(...possible.map(index => new Option(`${'ABCD'[index]} 点`, index)));
  if (nextPoint != null) $('nextPoint').value = nextPoint;
  $('nextArea').hidden = !possible.length;
}
$('nextPoint').onchange = () => { nextPoint = Number($('nextPoint').value); refresh(); };
$('goNext').onclick = () => act('next', { index: nextPoint, feed: numeric('feed') }, '已到预测位置。微调后记录实物点。');
for (const [id, name] of [['align', 'align'], ['restore', 'restore'], ['clearMarks', 'clear']]) {
  $(id).onclick = async () => { const result = await act(name); if (result) setJob(result); };
}

function releaseGesture() {
  if (!active) return;
  const released = active;
  active = null;
  releasing = true;
  act('release', released.id).finally(() => { releasing = false; tryHold(); });
  refresh();
}
function releaseAll() { held.clear(); releaseGesture(); refresh(); }

function vector() {
  const sum = [...new Set(held.values())].reduce(([x, y], direction) => {
    const [dx, dy] = directions[direction];
    return [x + dx, y + dy];
  }, [0, 0]);
  return sum.map(Math.sign);
}

async function tryHold() {
  if (active || releasing || !state.ready || !state.limits?.motion || mode !== 'hold' || document.querySelector('dialog[open]')) return;
  const [dx, dy] = vector();
  if (!dx && !dy) return;
  const current = active = { id: ++token, kind: 'jog', dx, dy };
  refresh();
  try { await request('jog', { id: current.id, dx, dy, mode, feed: numeric('feed'), step: numeric('step') }); }
  catch (error) { if (active === current) { active = null; held.clear(); message(error.message, true); refresh(); } }
}

function direction(key, name, down) {
  if (down && held.has(key)) return;
  if (down && mode === 'step') {
    if (!state.ready || !state.limits?.motion || active) return;
    const [dx, dy] = directions[name];
    act('jog', { id: ++token, dx, dy, mode, feed: numeric('feed'), step: numeric('step') });
    return;
  }
  if (down) held.set(key, name);
  else held.delete(key);
  const [dx, dy] = vector();
  if (active?.kind === 'jog' && (dx !== active.dx || dy !== active.dy)) releaseGesture();
  if (!state.busy) tryHold();
  refresh();
}

async function focus() {
  if ($('focus').disabled || active) return;
  const current = active = { id: ++token, kind: 'focus' };
  refresh();
  try { await request('focus', { id: current.id, percent: numeric('focusPower') }); }
  catch (error) { if (active === current) { active = null; message(error.message, true); refresh(); } }
}

function holdPointer(button, down, up) {
  button.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    event.preventDefault();
    button.setPointerCapture(event.pointerId);
    down(event.pointerId);
  });
  for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) button.addEventListener(event, e => up(e.pointerId));
}
for (const button of buttons) {
  holdPointer(button, id => direction('pointer' + id, button.dataset.direction, true),
    id => direction('pointer' + id, button.dataset.direction, false));
}
holdPointer($('focus'), focus, () => { if (active?.kind === 'focus') releaseGesture(); });
for (const name of ['hold', 'step']) {
  $(name + 'Mode').onclick = () => {
    releaseAll(); mode = name;
    $('holdMode').setAttribute('aria-pressed', String(name === 'hold'));
    $('stepMode').setAttribute('aria-pressed', String(name === 'step'));
    text('moveHint', name === 'hold' ? '按住方向键移动，松手停止。' : '每按一次方向键移动一个步长。');
  };
}
$('focusEnable').onchange = () => { if (!checked('focusEnable')) releaseGesture(); refresh(); };
setInterval(() => { if (active) act('keep', active.id); }, 85);
window.addEventListener('blur', releaseAll);
document.addEventListener('visibilitychange', () => { if (document.hidden) releaseAll(); });
window.addEventListener('keydown', event => {
  if (event.key === 'Escape' && state.connected) { releaseAll(); act('stop'); return; }
  if (event.metaKey || event.altKey || event.ctrlKey || event.target.closest('dialog,input,select,[role=tab],[contenteditable]')) return;
  const name = event.key.startsWith('Arrow') ? event.key.slice(5).toLowerCase() : '';
  if (name in directions) {
    event.preventDefault();
    if (!event.repeat) direction(event.code, name, true);
  } else if (event.code === 'KeyF' && !event.repeat) {
    event.preventDefault(); focus();
  } else if (!event.repeat) {
    const index = macros.findIndex(macro => macro.key === event.key);
    if (index >= 0 && state.ready) { event.preventDefault(); act('macro', index); }
  }
});
window.addEventListener('keyup', event => {
  if (event.code === 'KeyF' && active?.kind === 'focus') releaseGesture();
  if (held.has(event.code)) { event.preventDefault(); direction(event.code, '', false); }
});

const tabs = [...document.querySelectorAll('[role=tab]')];
function selectTab(id, focusTab = false) {
  for (const tab of tabs) {
    const activeTab = tab.id === id;
    tab.setAttribute('aria-selected', String(activeTab));
    tab.tabIndex = activeTab ? 0 : -1;
    $(tab.getAttribute('aria-controls')).hidden = !activeTab;
  }
  if (focusTab) $(id).focus();
}
tabs.forEach((tab, index) => {
  tab.onclick = () => selectTab(tab.id);
  tab.onkeydown = event => {
    if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    selectTab(tabs[(index + (event.key === 'ArrowLeft' ? 2 : 1)) % tabs.length].id, true);
  };
});

async function listPorts() {
  const ports = await act('ports');
  if (!ports) return;
  const previous = $('port').value;
  $('port').replaceChildren(...ports.map(port => new Option(port.label === port.path ? port.path : `${port.label}${port.path === 'mock' ? '' : ' · ' + port.path}`, port.path)));
  if (ports.some(p => p.path === previous)) $('port').value = previous;
}
$('scan').onclick = listPorts;
$('connect').onclick = async () => {
  releaseAll();
  if (state.connected) { await act('disconnect'); return; }
  const updated = await act('connect', { path: $('port').value });
  if (updated) syncState(updated);
};
for (const name of ['home', 'reference', 'zero', 'origin', 'unlock', 'frame', 'run', 'pause', 'stop']) {
  $(name).onclick = () => {
    if (name === 'stop') releaseAll();
    const status = name === 'reference' ? '已在当前位置建立行程基准。' : '';
    act(name, undefined, status);
  };
}

function fillProfile(value) {
  const values = { profileName: value.name, width: value.width, height: value.height, profileOrigin: value.origin, baud: value.baud,
    sMax: value.sMax ?? '', airMode: value.air, rangeX: value.range.x, rangeY: value.range.y,
    rangeW: value.range.width, rangeH: value.range.height };
  for (const [id, data] of Object.entries(values)) $(id).value = data;
  $('invertX').checked = value.invertX;
  $('invertY').checked = value.invertY;
}
function motorFields() {
  const settings = state.settings || {};
  for (const [id, bit, key] of [['motorX', 1, 3], ['motorY', 2, 3], ['homeX', 1, 23], ['homeY', 2, 23]]) {
    $(id).checked = !!(settings[key] & bit);
  }
  text('firmwareSummary', state.connected ? `固件行程 ${settings[130] ?? '—'} × ${settings[131] ?? '—'} mm　PWM ${settings[30] ?? '—'}　软限位 ${settings[20] ? '开' : '关'}　硬限位 ${settings[21] ? '开' : '关'}` : '连接控制器后读取固件参数。');
}
function previewFirmwareBackup(backup) {
  const fullBed = numeric('rangeX') === 0 && numeric('rangeY') === 0 &&
    numeric('rangeW') === numeric('width') && numeric('rangeH') === numeric('height');
  $('width').value = backup.width;
  $('height').value = backup.height;
  if (backup.sMax !== null) $('sMax').value = backup.sMax;
  if (fullBed) {
    $('rangeW').value = backup.width;
    $('rangeH').value = backup.height;
  }
  const flags = [['回零', backup.homing], ['硬限位', backup.hardLimits], ['软限位', backup.softLimits], ['激光模式', backup.laserMode]]
    .filter(([, value]) => value !== null)
    .map(([label, value]) => label + (value ? '开启' : '关闭'));
  const facts = [`${backup.width} × ${backup.height} mm`,
    ...(backup.sMax === null ? [] : [`PWM 上限 ${backup.sMax}`]), ...flags];
  text('backupSummary', `已读取 ${backup.filename}（${facts.join('，')}）。仅预填工作台，不写入主板。请复核原点和可加工范围后保存。`);
}
$('machineSettings').onclick = () => {
  releaseAll();
  fillProfile(profile);
  motorFields();
  text('profileError', '');
  text('backupSummary', '');
  $('importedProfiles').hidden = true;
  $('profileDialog').showModal();
};
$('importProfile').onclick = async () => {
  const result = await act('importProfile', undefined, '', 'profileError');
  if (!result) return;
  text('backupSummary', '');
  if (result.backup) {
    $('importedProfiles').hidden = true;
    previewFirmwareBackup(result.backup);
    return;
  }
  const results = result.profiles;
  importChoices = results;
  $('importChoice').replaceChildren(...results.map((item, i) => new Option(item.name, i)));
  $('importedProfiles').hidden = results.length < 2;
  fillProfile(results[0]);
  text('profileError', '已读取设备档案，请复核后保存。');
};
$('importChoice').onchange = () => fillProfile(importChoices[Number($('importChoice').value)]);
$('exportProfile').onclick = () => act('exportProfile', undefined, '', 'profileError');
$('readDimensions').onclick = () => {
  const { 130: w, 131: h } = state.settings;
  $('rangeX').value = $('rangeY').value = 0;
  $('width').value = $('rangeW').value = w;
  $('height').value = $('rangeH').value = h;
};
$('profileForm').onsubmit = async event => {
  event.preventDefault();
  const result = await act('saveProfile', { name: $('profileName').value, width: numeric('width'), height: numeric('height'),
    range: { x: numeric('rangeX'), y: numeric('rangeY'), width: numeric('rangeW'), height: numeric('rangeH') },
    origin: $('profileOrigin').value, invertX: checked('invertX'), invertY: checked('invertY'),
    baud: numeric('baud'), sMax: $('sMax').value ? numeric('sMax') : null, air: $('airMode').value },
  '已保存机器设置。', 'profileError');
  if (result) { profile = result.profile; setJob(result.job, { fit: true }); $('profileDialog').close(); }
};
$('writeMotor').onclick = () => act('motor', {
  x: checked('motorX'), y: checked('motorY'), homeX: checked('homeX'), homeY: checked('homeY')
}, '已写入控制器方向。请重新建立行程参考。', 'profileError');

function renderMacros() {
  $('emptyMacro').hidden = !!macros.length;
  $('macroList').replaceChildren(...macros.map((macro, index) => {
    const line = part('div', null, 'macro-row');
    const run = part('button', '执行');
    run.dataset.runMacro = index;
    run.setAttribute('aria-label', `执行 ${macro.name}`);
    run.onclick = () => act('macro', index);
    const edit = part('button', '编辑');
    edit.onclick = () => openMacro(index);
    line.append(part('span', macro.name), ...(macro.key ? [part('kbd', macro.key)] : []), run, edit);
    return line;
  }));
  refresh();
}

function openMacro(index) {
  releaseAll();
  macroIndex = index;
  const macro = macros[index];
  macroSteps = macro?.steps.slice() || [];
  $('macroName').value = macro?.name || '';
  $('macroKey').value = macro?.key || '';
  $('deleteMacro').hidden = index < 0;
  text('macroError', '');
  renderSteps();
  $('macroDialog').showModal();
}

function renderSteps() {
  $('macroSteps').replaceChildren(...macroSteps.map((step, i) => {
    const item = part('li', macroNames[step]);
    const remove = part('button', '移除');
    remove.type = 'button';
    remove.onclick = () => { macroSteps.splice(i, 1); renderSteps(); };
    item.append(remove);
    return item;
  }));
  disable('appendAction', macroSteps.length >= 12);
}

for (const [action, label] of Object.entries(macroNames)) $('addAction').append(new Option(label, action));
for (const key of keys) $('macroKey').append(new Option(key, key));
$('appendAction').onclick = () => { macroSteps.push($('addAction').value); renderSteps(); };
$('newMacro').onclick = () => openMacro(-1);
async function saveMacros(values) {
  const result = await act('saveMacros', values, '已保存快捷宏。', 'macroError');
  if (result) { macros = result; renderMacros(); $('macroDialog').close(); }
}
$('macroForm').onsubmit = event => {
  event.preventDefault();
  const values = macros.slice();
  const macro = { name: $('macroName').value, key: $('macroKey').value, steps: macroSteps };
  if (macroIndex < 0) values.push(macro);
  else values[macroIndex] = macro;
  saveMacros(values);
};
$('deleteMacro').onclick = () => saveMacros(macros.filter((_, i) => i !== macroIndex));
document.querySelectorAll('[data-dismiss]').forEach(button => {
  button.onclick = () => $(button.dataset.dismiss).close();
});

bridge.onState(syncState);
bridge.onJob(value => {
  fileRevision++;
  planRevision++;
  clearTimeout(planTimer);
  updating = false;
  layerId = null;
  nextPoint = null;
  $('scale').checked = value.marks.scale;
  $('tolerance').value = value.marks.tolerance;
  setJob(value, { fit: true });
  selectTab('alignTab');
});
bridge.onNotice(notice => message(notice.text, notice.error));
(async () => {
  const data = await act('info');
  if (!data) return;
  profile = data.profile;
  macros = data.macros;
  setJob(data.job);
  syncState(data.state);
  renderMacros();
  await listPorts();
  initialized = true;
  refresh();
})().catch(error => message(error.message, true));
