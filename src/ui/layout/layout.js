'use strict';

const get = id => document.getElementById(id);

async function request(method, value) {
  const result = await window.oneLayout.request(method, value);
  if (result.error) throw new Error(result.error);
  return result.value;
}

async function initialize(method) {
  get('choose-template').disabled = true;
  try {
    const template = await request(method);
    if (!template) {
      get('template-error').textContent = '请选择 ONE-A4.html，工作台会记住这份模板。';
    } else {
      mount(template);
      get('template-loader').hidden = true;
      get('layout-workspace').hidden = false;
    }
  } catch (error) {
    get('template-error').textContent = error.message;
  } finally {
    get('choose-template').hidden = get('template-loader').hidden;
    get('choose-template').disabled = false;
  }
}

get('back').onclick = () => request('back');
get('choose-template').onclick = () => initialize('chooseTemplate');
void initialize('template');

function mount(template) {
  const { width: paperWidth, height: paperHeight } = template.paper;
  const bleedMm = template.bleed;
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  const sheet = get('sheet');
  const stage = get('stage');
  const preview = get('preview');
  const previewInk = twiddleTokens('brand-strong', 'brand-soft', 'sheet-empty', 'sheet-guide', 'sheet-hole', 'mono');
  const slots = template.slots.map((geometry, index) => ({
    ...geometry,
    ...template.defaultPositions[index],
    outlinePath: canvasPath(geometry.outline),
    artworkPath: artworkClip(geometry),
    holePaths: geometry.holes.map(canvasPath),
    art: null,
  }));
  const state = { selected: 0, zoom: 1, importing: false, exporting: false, pendingSingle: 0, drag: null, positioning: false, sending: false };
  const positions = () => slots.map(({ x, y }) => ({ x, y }));
  const locked = () => state.importing || state.exporting || state.positioning || state.sending;
  const round = value => Math.round(value * 1000) / 1000;

  function canvasPath(commands) {
    const path = new Path2D();
    for (const [command, ...data] of commands) {
      if (command === 'M') path.moveTo(...data);
      else if (command === 'L') path.lineTo(...data);
      else if (command === 'C') path.bezierCurveTo(...data);
      else if (command === 'Z') path.closePath();
    }
    return path;
  }

  function artworkClip({ outline, width, height }) {
    // The first DXF line ends at the upper-left arc tangent on the left edge.
    const cornerRadius = outline[1][2];
    const path = new Path2D();
    path.roundRect(-bleedMm, -bleedMm, width + 2 * bleedMm, height + 2 * bleedMm,
      cornerRadius + bleedMm);
    return path;
  }

  function slotLabel(index) {
    return String(index + 1).padStart(2, '0');
  }

  function message(text, error = false) {
    const status = get('status');
    status.textContent = text;
    status.dataset.kind = error ? 'error' : 'info';
  }

  const slotButtons = slots.map((slot, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'slot';
    button.dataset.slot = String(index);
    const number = document.createElement('span');
    number.className = 'slot-id';
    number.textContent = slotLabel(index);
    const thumb = document.createElement('img');
    thumb.className = 'thumb';
    thumb.alt = '';
    thumb.hidden = true;
    const title = document.createElement('span');
    title.className = 'slot-title';
    button.append(number, thumb, title);
    get('slot-list').append(button);
    button.addEventListener('click', () => choose(index));
    return { button, thumb, title };
  });

  function choose(index) {
    state.selected = index;
    updateUi();
  }

  function updateUi() {
    const filled = slots.filter(slot => slot.art).length;
    const art = slots[state.selected].art;
    const busy = locked() || !!state.drag;
    get('count').textContent = filled + ' / ' + slots.length;
    get('selected').textContent = '槽位 ' + slotLabel(state.selected);
    get('import').disabled = busy || filled === slots.length;
    get('choose-slot').disabled = busy;
    get('replace').disabled = busy;
    get('duplicate').disabled = busy || filled === slots.length;
    get('remove').disabled = busy;
    get('empty').hidden = Boolean(art);
    get('editor').hidden = !art;
    if (art) get('file-name').textContent = art.asset.name;
    sheet.classList.toggle('has-image', Boolean(art));
    const format = get('format').value;
    const isDxf = format === 'DXF';
    get('dpi').disabled = isDxf;
    get('dpi').closest('.setting').classList.toggle('disabled', isDxf);
    get('export').disabled = busy || (!isDxf && !filled);
    get('send-layout').disabled = busy;
    get('send-label').textContent = state.sending ? '正在载入…' : '送入激光工作台';
    for (const id of ['panel-x', 'panel-y', 'center-panels', 'reset-panels', 'drag-mode']) get(id).disabled = busy;
    get('export-guides-options').hidden = format === 'PDF' || isDxf;
    get('bleed-note').hidden = isDxf;
    get('dxf-note').hidden = !isDxf;
    get('print-note').hidden = isDxf;
    get('export').textContent = state.exporting ? '正在导出…' : '导出 ' + format;
    slots.forEach((slot, index) => {
      const { button, thumb, title } = slotButtons[index];
      const asset = slot.art?.asset;
      const name = asset?.name || '空槽位';
      button.disabled = busy;
      button.setAttribute('aria-pressed', String(index === state.selected));
      button.setAttribute('aria-label', '槽位 ' + slotLabel(index) + '，' + name);
      button.dataset.filled = String(Boolean(asset));
      title.textContent = name;
      button.title = name;
      thumb.hidden = !asset;
      if (asset && thumb.getAttribute('src') !== asset.url) thumb.src = asset.url;
      if (!asset) thumb.removeAttribute('src');
    });
    updateFields();
    requestPreview();
  }

  function updateFields() {
    const slot = slots[state.selected];
    get('panel-x').value = round(slot.x);
    get('panel-y').value = round(slot.y);
    const art = slot.art;
    if (!art) return;
    get('lock').checked = art.lock;
    for (const axis of ['sx', 'sy']) {
      const percent = Math.round(art[axis] * 100);
      get(axis + '-range').value = percent;
      get(axis + '-value').value = percent;
    }
    for (const axis of ['x', 'y']) get(axis + '-value').value = Math.round(art[axis] * 10) / 10;
    get('rotation-range').value = art.rotation;
    get('rotation-value').value = art.rotation;
  }

  function changeTransform(key, raw) {
    const art = slots[state.selected].art;
    if (!art || !Number.isFinite(raw)) {
      updateFields();
      return;
    }
    if (key === 'sx' || key === 'sy') {
      const target = clamp(raw / 100, .25, 4);
      if (art.lock) {
        const min = Math.max(.25 / art.sx, .25 / art.sy);
        const max = Math.min(4 / art.sx, 4 / art.sy);
        const factor = clamp(target / art[key], min, max);
        art.sx *= factor;
        art.sy *= factor;
      } else {
        art[key] = target;
      }
    } else if (key === 'rotation') {
      art.rotation = clamp(raw, -180, 180);
    } else {
      art[key] = clamp(raw, -200, 200);
    }
    updateFields();
    requestPreview();
  }

  function defaultArt(asset, fit = 'cover') {
    return { asset, fit, sx: 1, sy: 1, x: 0, y: 0, rotation: 0, lock: true };
  }

  function artworkSize(slot) {
    const art = slot.art;
    const { naturalWidth, naturalHeight } = art.asset.image;
    const cover = art.fit === 'cover';
    const padding = cover ? 2 * bleedMm : 0;
    const fitWidth = slot.width + padding;
    const fitHeight = slot.height + padding;
    const scale = (cover ? Math.max : Math.min)(fitWidth / naturalWidth, fitHeight / naturalHeight);
    return [scale * naturalWidth * art.sx, scale * naturalHeight * art.sy];
  }

  function paintArtwork(ctx, slot) {
    const art = slot.art;
    const [width, height] = artworkSize(slot);
    ctx.save();
    ctx.clip(slot.artworkPath);
    ctx.translate(slot.width / 2 + art.x, slot.height / 2 + art.y);
    ctx.rotate(art.rotation * Math.PI / 180);
    ctx.drawImage(art.asset.image, -width / 2, -height / 2, width, height);
    ctx.restore();
  }

  function strokeGuide(ctx, path, previewMode, width, color) {
    if (!previewMode) {
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = .32;
      ctx.stroke(path);
    }
    ctx.strokeStyle = color;
    ctx.lineWidth = previewMode ? width : .13;
    ctx.stroke(path);
  }

  function paintPage(canvas, layout, options) {
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.setTransform(canvas.width / paperWidth, 0, 0, canvas.height / paperHeight, 0, 0);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, paperWidth, paperHeight);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    layout.forEach((slot, index) => {
      if (!slot.art && !options.preview) return;
      ctx.save();
      ctx.translate(slot.x, slot.y);
      if (slot.art) paintArtwork(ctx, slot);
      else {
        ctx.fillStyle = index === state.selected ? previewInk['brand-soft'] : previewInk['sheet-empty'];
        ctx.fill(slot.outlinePath);
      }
      if (options.outline || !slot.art) {
        if (!slot.art) ctx.setLineDash([1.35, .9]);
        strokeGuide(ctx, slot.outlinePath, options.preview, .37, options.preview ? previewInk['sheet-guide'] : '#24342a');
        ctx.setLineDash([]);
      }
      if (options.holes) {
        const color = options.preview && !slot.art ? previewInk['sheet-hole'] : '#24342a';
        for (const hole of slot.holePaths) strokeGuide(ctx, hole, options.preview, .26, color);
      }
      if (options.preview && !slot.art) {
        ctx.fillStyle = previewInk['sheet-hole'];
        ctx.textAlign = 'center';
        ctx.font = '4px ' + previewInk.mono;
        ctx.fillText(slotLabel(index), slot.width / 2, 17);
      }
      if (options.preview && index === state.selected) {
        ctx.strokeStyle = previewInk['brand-strong'];
        ctx.lineWidth = .66;
        ctx.stroke(slot.outlinePath);
      }
      ctx.restore();
    });
    drawRegistration(ctx, options.preview);
  }

  function drawRegistration(ctx, previewMode) {
    for (const { name, x, y } of template.registration) {
      const viewY = paperHeight - y;
      const r = 2.15;
      const path = new Path2D();
      path.arc(x, viewY, 1.55, 0, 2 * Math.PI);
      path.moveTo(x - r, viewY);
      path.lineTo(x + r, viewY);
      path.moveTo(x, viewY - r);
      path.lineTo(x, viewY + r);
      ctx.save();
      ctx.lineWidth = .23;
      ctx.strokeStyle = previewMode ? previewInk['brand-strong'] : '#111111';
      ctx.stroke(path);
      ctx.fillStyle = ctx.strokeStyle;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = previewMode ? '2.5px ' + previewInk.mono : '700 2.5px Consolas, monospace';
      ctx.fillText(name, x, viewY + (y < paperHeight / 2 ? -4 : 4));
      ctx.restore();
    }
  }

  let previewFrame = 0;
  function requestPreview() {
    if (previewFrame) return;
    previewFrame = requestAnimationFrame(() => {
      previewFrame = 0;
      const show = get('show-guides').checked;
      paintPage(sheet, slots, { preview: true, outline: show, holes: show });
    });
  }

  void document.fonts.load('11px "Space Mono"').then(requestPreview).catch(() => {});

  function resizePreview() {
    const box = stage.getBoundingClientRect();
    const padding = 2 * parseFloat(getComputedStyle(sheet.parentElement).paddingTop);
    const fit = Math.max(.25, Math.min((box.width - padding) / paperWidth, (box.height - padding) / paperHeight));
    const scale = fit * state.zoom;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    sheet.style.width = paperWidth * scale + 'px';
    sheet.style.height = paperHeight * scale + 'px';
    sheet.width = Math.max(1, Math.round(paperWidth * scale * dpr));
    sheet.height = Math.max(1, Math.round(paperHeight * scale * dpr));
    get('zoom-fit').textContent = Math.round(100 * state.zoom) + '%';
    get('zoom-out').disabled = state.zoom <= .6;
    get('zoom-in').disabled = state.zoom >= 2.5;
    requestPreview();
  }

  function setZoom(zoom) {
    state.zoom = clamp(zoom, .6, 2.5);
    resizePreview();
  }

  async function imageAsset(file) {
    if (file.type && !file.type.startsWith('image/')) throw new Error('请选择图片文件');
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.src = url;
    try {
      await image.decode();
      if (!image.naturalWidth || !image.naturalHeight) throw new Error('图片尺寸无效');
      return { image, url, name: file.name };
    } catch (error) {
      URL.revokeObjectURL(url);
      throw error;
    }
  }

  function releaseAsset(asset) {
    if (asset && !slots.some(slot => slot.art?.asset === asset)) URL.revokeObjectURL(asset.url);
  }

  async function importFiles(files, preferred = state.selected) {
    if (state.importing || !files.length) return;
    state.importing = true;
    updateUi();
    message('正在读取图片…');
    let added = 0;
    let skipped = 0;
    const failed = [];
    let first = -1;
    try {
      for (const file of files) {
        const index = added === 0 && slots[preferred] && !slots[preferred].art
          ? preferred : slots.findIndex(slot => !slot.art);
        if (index < 0) {
          ++skipped;
          continue;
        }
        try {
          slots[index].art = defaultArt(await imageAsset(file));
          if (first < 0) first = index;
          ++added;
        } catch {
          failed.push(file.name);
        }
      }
      if (first >= 0) state.selected = first;
      const result = [added ? '已导入 ' + added + ' 张图片。' : '这次没有导入图片。'];
      if (skipped) result.push('槽位已满，余下 ' + skipped + ' 张未放入。');
      if (failed.length) result.push('无法读取 ' + failed.join('、') + '。');
      message(result.join(' '), failed.length > 0);
    } finally {
      state.importing = false;
      updateUi();
    }
  }

  async function setSingle(file, index) {
    if (state.importing || !file) return;
    state.importing = true;
    updateUi();
    try {
      const asset = await imageAsset(file);
      const previous = slots[index].art?.asset;
      slots[index].art = defaultArt(asset);
      releaseAsset(previous);
      state.selected = index;
      message('图片已放入槽位 ' + slotLabel(index) + '。');
    } catch {
      message('无法读取 ' + file.name + '。', true);
    } finally {
      state.importing = false;
      updateUi();
    }
  }

  function chooseFileForSlot() {
    state.pendingSingle = state.selected;
    get('single-file').click();
  }

  function resetFit(fit) {
    const slot = slots[state.selected];
    if (!slot.art) return;
    const lock = slot.art.lock;
    slot.art = { ...defaultArt(slot.art.asset, fit), lock };
    updateUi();
  }

  function pointOnPage(event) {
    const bounds = sheet.getBoundingClientRect();
    return {
      x: (event.clientX - bounds.left) * paperWidth / bounds.width,
      y: (event.clientY - bounds.top) * paperHeight / bounds.height,
    };
  }

  function hitSlot({ x, y }) {
    return slots.findIndex(slot => x >= slot.x - bleedMm && y >= slot.y - bleedMm &&
      x <= slot.x + slot.width + bleedMm && y <= slot.y + slot.height + bleedMm);
  }

  function setPositions(layout) {
    layout.forEach((position, i) => {
      slots[i].x = position.x;
      slots[i].y = position.y;
    });
  }

  async function applyPositions(candidate) {
    if (locked()) return;
    state.positioning = true;
    updateUi();
    try {
      setPositions(await request('validate', candidate));
      message('已调整面板位置。');
    } catch (error) {
      message(error.message, true);
    } finally {
      state.positioning = false;
      updateUi();
    }
  }

  for (const id of ['panel-x', 'panel-y']) get(id).addEventListener('change', () => {
    const candidate = positions();
    candidate[state.selected] = { x: get('panel-x').valueAsNumber, y: get('panel-y').valueAsNumber };
    void applyPositions(candidate);
  });
  get('center-panels').onclick = () => applyPositions(template.defaultPositions);
  get('reset-panels').onclick = () => applyPositions(template.slots.map(({ x, y }) => ({ x, y })));

  function finishDrag(event) {
    const drag = state.drag;
    if (!drag || drag.id !== event.pointerId) return;
    state.drag = null;
    sheet.classList.remove('dragging');
    if (drag.wholePanel) {
      const candidate = positions();
      setPositions(drag.before);
      if (event.type === 'pointerup') {
        void applyPositions(candidate);
        return;
      }
    }
    updateUi();
  }

  sheet.addEventListener('pointerdown', event => {
    if (event.button !== 0 || locked() || state.drag) return;
    const start = pointOnPage(event);
    const index = hitSlot(start);
    if (index < 0) return;
    sheet.focus({ preventScroll: true });
    choose(index);
    const wholePanel = get('drag-mode').value === 'panel';
    const item = wholePanel ? slots[index] : slots[index].art;
    if (!item) return;
    state.drag = { id: event.pointerId, index, start, x: item.x, y: item.y, wholePanel, before: positions() };
    sheet.setPointerCapture(event.pointerId);
    sheet.classList.add('dragging');
    updateUi();
  });

  sheet.addEventListener('pointermove', event => {
    const drag = state.drag;
    if (!drag || drag.id !== event.pointerId) return;
    const item = drag.wholePanel ? slots[drag.index] : slots[drag.index].art;
    if (!item) return;
    const point = pointOnPage(event);
    const x = drag.x + point.x - drag.start.x;
    const y = drag.y + point.y - drag.start.y;
    item.x = drag.wholePanel ? round(x) : clamp(x, -200, 200);
    item.y = drag.wholePanel ? round(y) : clamp(y, -200, 200);
    updateFields();
    requestPreview();
  });
  for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) sheet.addEventListener(event, finishDrag);
  sheet.addEventListener('dblclick', event => {
    const index = hitSlot(pointOnPage(event));
    if (index >= 0 && !slots[index].art) {
      choose(index);
      chooseFileForSlot();
    }
  });
  sheet.addEventListener('keydown', event => {
    if (locked() || state.drag || event.ctrlKey || event.metaKey || event.altKey) return;
    const step = event.shiftKey ? 2 : .5;
    const increments = { ArrowLeft: ['x', -step], ArrowRight: ['x', step],
      ArrowUp: ['y', -step], ArrowDown: ['y', step] };
    const move = increments[event.key];
    if (!move) return;
    event.preventDefault();
    if (get('drag-mode').value === 'panel') {
      const candidate = positions();
      candidate[state.selected][move[0]] = round(candidate[state.selected][move[0]] + move[1]);
      void applyPositions(candidate);
    } else {
      const art = slots[state.selected].art;
      if (art) changeTransform(move[0], art[move[0]] + move[1]);
    }
  });

  const filesDragged = event => Array.from(event.dataTransfer?.types || []).includes('Files');
  window.addEventListener('dragover', event => { if (filesDragged(event)) event.preventDefault(); });
  window.addEventListener('drop', event => { if (filesDragged(event)) event.preventDefault(); });
  preview.addEventListener('dragover', event => {
    if (!filesDragged(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    preview.classList.add('file-over');
  });
  preview.addEventListener('dragleave', event => {
    if (!preview.contains(event.relatedTarget)) preview.classList.remove('file-over');
  });
  preview.addEventListener('drop', event => {
    if (!filesDragged(event)) return;
    event.preventDefault();
    preview.classList.remove('file-over');
    const index = hitSlot(pointOnPage(event));
    void importFiles(Array.from(event.dataTransfer.files), index >= 0 ? index : state.selected);
  });

  get('import').addEventListener('click', () => get('multi-file').click());
  get('multi-file').addEventListener('change', event => {
    const files = Array.from(event.target.files);
    event.target.value = '';
    void importFiles(files);
  });
  for (const id of ['choose-slot', 'replace']) get(id).addEventListener('click', chooseFileForSlot);
  get('single-file').addEventListener('change', event => {
    const file = event.target.files[0];
    event.target.value = '';
    void setSingle(file, state.pendingSingle);
  });
  get('duplicate').addEventListener('click', () => {
    const art = slots[state.selected].art;
    const next = slots.findIndex(slot => !slot.art);
    if (!art || next < 0) return;
    slots[next].art = { ...art };
    choose(next);
    message('已复制到槽位 ' + slotLabel(next) + '。');
  });
  get('remove').addEventListener('click', () => {
    const slot = slots[state.selected];
    const previous = slot.art?.asset;
    slot.art = null;
    releaseAsset(previous);
    updateUi();
    message('槽位 ' + slotLabel(state.selected) + ' 已腾空。');
  });
  get('fit-cover').addEventListener('click', () => resetFit('cover'));
  get('fit-contain').addEventListener('click', () => resetFit('contain'));
  get('lock').addEventListener('change', event => {
    const art = slots[state.selected].art;
    if (art) art.lock = event.target.checked;
  });
  for (const key of ['sx', 'sy', 'x', 'y', 'rotation']) {
    get(key + '-value').addEventListener('change', event => changeTransform(key, event.target.valueAsNumber));
    const range = get(key + '-range');
    if (range) range.addEventListener('input', event => changeTransform(key, event.target.valueAsNumber));
  }
  get('zoom-in').addEventListener('click', () => setZoom(state.zoom + .2));
  get('zoom-out').addEventListener('click', () => setZoom(state.zoom - .2));
  get('zoom-fit').addEventListener('click', () => setZoom(1));
  get('show-guides').addEventListener('change', requestPreview);
  get('format').addEventListener('change', updateUi);
  get('template-size').textContent = slots[0].width.toFixed(2) + ' × ' + slots[0].height.toFixed(2) + ' mm';
  get('template-name').textContent = template.name;
  get('bleed-note').textContent = '沿 DXF 裁切轮廓四周各 ' + bleedMm + ' mm 出血。';
  new ResizeObserver(resizePreview).observe(stage);
  updateUi();

  function encodeCanvas(canvas, mime, quality) {
    return new Promise((resolve, reject) => {
      canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('无法编码图像')), mime, quality);
    });
  }

  function crc32(bytes) {
    let crc = 0xffffffff;
    for (const byte of bytes) {
      crc ^= byte;
      for (let bit = 0; bit < 8; ++bit) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  async function pngWithDpi(blob, dpi) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const source = new DataView(bytes.buffer);
    const chunk = new Uint8Array(21);
    const tag = new DataView(chunk.buffer);
    const pixelsPerMeter = Math.round(dpi / .0254);
    tag.setUint32(0, 9);
    chunk.set([112, 72, 89, 115], 4);
    tag.setUint32(8, pixelsPerMeter);
    tag.setUint32(12, pixelsPerMeter);
    chunk[16] = 1;
    tag.setUint32(17, crc32(chunk.subarray(4, 17)));

    const parts = [bytes.subarray(0, 8)];
    for (let offset = 8; offset + 12 <= bytes.length;) {
      const end = offset + source.getUint32(offset) + 12;
      if (end > bytes.length) throw new Error('PNG 结构不完整');
      const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
      if (type !== 'pHYs') parts.push(bytes.subarray(offset, end));
      if (type === 'IHDR') parts.push(chunk);
      offset = end;
    }
    return new Blob(parts, { type: 'image/png' });
  }

  async function jpegWithDpi(blob, dpi) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const view = new DataView(bytes.buffer);
    for (let offset = 2; offset + 4 <= bytes.length && bytes[offset] === 0xff;) {
      const marker = bytes[offset + 1];
      if (marker === 0xda || marker === 0xd9) break;
      const size = view.getUint16(offset + 2);
      if (size < 2 || offset + 2 + size > bytes.length) throw new Error('JPEG 结构不完整');
      const hasJfif = marker === 0xe0 && size >= 16 &&
        String.fromCharCode(...bytes.subarray(offset + 4, offset + 9)) === 'JFIF\0';
      if (hasJfif) {
        bytes[offset + 11] = 1;
        view.setUint16(offset + 12, dpi);
        view.setUint16(offset + 14, dpi);
        return new Blob([bytes], { type: 'image/jpeg' });
      }
      offset += 2 + size;
    }
    const jfif = Uint8Array.of(0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 1, 1, 0, 0, 0, 0, 0, 0);
    const header = new DataView(jfif.buffer);
    header.setUint16(12, dpi);
    header.setUint16(14, dpi);
    return new Blob([bytes.subarray(0, 2), jfif, bytes.subarray(2)], { type: 'image/jpeg' });
  }

  async function makePdf(raster, canvas) {
    const encoder = new TextEncoder();
    const image = new Uint8Array(await raster.arrayBuffer());
    const pointsPerMm = 72 / 25.4;
    const width = (paperWidth * pointsPerMm).toFixed(7);
    const height = (paperHeight * pointsPerMm).toFixed(7);
    const draws = encoder.encode('q ' + width + ' 0 0 ' + height + ' 0 0 cm /Artwork Do Q\n');

    const chunks = [];
    const offsets = [0];
    let length = 0;
    function append(part) {
      const bytes = typeof part === 'string' ? encoder.encode(part) : part;
      chunks.push(bytes);
      length += bytes.byteLength;
    }
    function object(number, parts) {
      offsets[number] = length;
      append(number + ' 0 obj\n');
      for (const part of parts) append(part);
      append('\nendobj\n');
    }
    function stream(dictionary, bytes) {
      return ['<< ' + dictionary + ' /Length ' + bytes.length + ' >>\nstream\n', bytes, '\nendstream'];
    }

    append('%PDF-1.6\n%âãÏÓ\n');
    object(1, ['<< /Type /Catalog /Pages 2 0 R /ViewerPreferences << /PrintScaling /None >> >>']);
    object(2, ['<< /Type /Pages /Kids [3 0 R] /Count 1 >>']);
    object(3, ['<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + width + ' ' + height +
      '] /Resources << /XObject << /Artwork 4 0 R >> >> /Contents 5 0 R >>']);
    object(4, stream('/Type /XObject /Subtype /Image /Width ' + canvas.width + ' /Height ' + canvas.height +
      ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode', image));
    object(5, stream('', draws));
    const startXref = length;
    append('xref\n0 ' + offsets.length + '\n0000000000 65535 f \n');
    for (const offset of offsets.slice(1)) append(String(offset).padStart(10, '0') + ' 00000 n \n');
    append('trailer\n<< /Size ' + offsets.length + ' /Root 1 0 R >>\nstartxref\n' + startXref + '\n%%EOF\n');
    return new Blob(chunks, { type: 'application/pdf' });
  }

  function withTimestamp(filename) {
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const stamp = now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) + '-' +
      pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds());
    const dot = filename.lastIndexOf('.');
    return dot > 0 ? filename.slice(0, dot) + '-' + stamp + filename.slice(dot) : filename + '-' + stamp;
  }

  async function exportPage() {
    if (locked() || state.drag) return;
    const format = get('format').value;
    const isDxf = format === 'DXF';
    const layout = slots.map(slot => ({ ...slot, art: slot.art ? { ...slot.art } : null }));
    const count = layout.filter(slot => slot.art).length;
    if (!isDxf && !count) return;
    const dpi = Number(get('dpi').value);
    const outline = get('export-outline').checked;
    const holes = get('export-holes').checked;
    const canvas = isDxf ? null : document.createElement('canvas');
    if (canvas) {
      canvas.width = Math.round(paperWidth * dpi / 25.4);
      canvas.height = Math.round(paperHeight * dpi / 25.4);
    }
    state.exporting = true;
    updateUi();
    message('正在生成 ' + format + '…');
    try {
      let output;
      let filename;
      let detail;
      if (isDxf) {
        output = new Blob([await request('dxf', positions())], { type: 'application/dxf' });
        filename = 'ONE-A4-四点排版.dxf';
        detail = '原尺寸面板与 A、B、C、D 定位点';
      } else {
        paintPage(canvas, layout, {
          preview: false,
          outline: format !== 'PDF' && outline,
          holes: format !== 'PDF' && holes,
        });
        if (format === 'PNG') {
          output = await pngWithDpi(await encodeCanvas(canvas, 'image/png'), dpi);
        } else if (format === 'JPEG') {
          output = await jpegWithDpi(await encodeCanvas(canvas, 'image/jpeg', .96), dpi);
        } else {
          const jpeg = await encodeCanvas(canvas, 'image/jpeg', .98);
          output = await makePdf(jpeg, canvas);
        }
        const extension = format === 'JPEG' ? 'jpg' : format.toLowerCase();
        filename = 'ONE-A4-' + count + '槽-' + dpi + 'dpi.' + extension;
        detail = canvas.width + ' × ' + canvas.height + ' px · 含四个定位点';
      }
      filename = withTimestamp(filename);
      const url = URL.createObjectURL(output);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      message('已导出 ' + filename + ' · ' + detail + '。');
    } catch (error) {
      message('导出失败。' + error.message + '。', true);
    } finally {
      if (canvas) canvas.width = canvas.height = 1;
      state.exporting = false;
      updateUi();
    }
  }

  get('export').addEventListener('click', () => void exportPage());
  get('send-layout').onclick = async () => {
    if (locked() || state.drag) return;
    state.sending = true;
    updateUi();
    try {
      await request('send', positions());
      message('排版已送入工作台。');
    } catch (error) {
      message(error.message, true);
    } finally {
      state.sending = false;
      updateUi();
    }
  };
}
