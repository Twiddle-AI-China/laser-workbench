import { unzipSync, strFromU8 } from 'fflate';
import { defaultProfile, normalizeProfile, corner, numberIn } from './profiles.js';

const deviceLimit = 512 * 1024;

const backupFields = new Set([20, 21, 22, 30, 32, 130, 131]);

export function readLightBurnSettings(file) {
  if (file.length > deviceLimit) throw new Error('固件备份超过 512 KB。');
  let json;
  try { json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(file)); }
  catch { throw new Error('无法读取 LightBurn 的 .lbset 固件备份。'); }
  if (typeof json?.Name !== 'string' || !/^grbl(?:$|[-_ ]|hal)/i.test(json.Name) ||
      !Array.isArray(json.Settings)) throw new Error('请选择 LightBurn 的串口 GRBL 固件备份。');

  const fields = new Map();
  for (const row of json.Settings) {
    if (typeof row?.ID !== 'string' || !/^0x[0-9a-f]+$/i.test(row.ID)) continue;
    const id = Number.parseInt(row.ID, 16);
    if (!backupFields.has(id)) continue;
    const value = id === 130 || id === 131 || id === 30 ? row.Value
      : row.Value === true || row.Value === 1 ? true : row.Value === false || row.Value === 0 ? false : null;
    if (fields.has(id) && fields.get(id) !== value) throw new Error(`固件备份中的 $${id} 参数不一致。`);
    fields.set(id, value);
  }
  if (!fields.has(130) || !fields.has(131)) throw new Error('固件备份缺少 X/Y 行程（$130、$131）。');
  return {
    width: numberIn(fields.get(130), 1, 15000, '备份 X 行程'),
    height: numberIn(fields.get(131), 1, 15000, '备份 Y 行程'),
    sMax: fields.has(30) ? numberIn(fields.get(30), 1, 1000000, '备份 PWM 上限') : null,
    homing: fields.get(22) ?? null, softLimits: fields.get(20) ?? null,
    hardLimits: fields.get(21) ?? null, laserMode: fields.get(32) ?? null
  };
}

export function lightBurnProfiles(file, filename) {
  if (file.length > 16 * 1024 * 1024) throw new Error('设备档案超过 16 MB。');
  const bundle = /\.lbzip$/i.test(filename);
  if (!bundle && !/\.lbdev$/i.test(filename)) throw new Error('请选择 .lbdev 或 .lbzip 设备档案。');
  const data = bundle ? Object.values(unzipSync(file, {
    filter: entry => /\.lbdev$/i.test(entry.name) && entry.originalSize <= deviceLimit
  })) : [file];
  if (!data.length || data.length > 32) throw new Error('设备包中没有可导入的 .lbdev，或档案数量过多。');
  const profiles = [];
  for (const deviceFile of data) {
    if (deviceFile.length > deviceLimit) throw new Error('单个设备档案过大。');
    let json;
    try { json = JSON.parse(strFromU8(deviceFile).replace(/^\uFEFF/, '')); }
    catch { throw new Error('无法读取 LightBurn 的设备档案。'); }
    if (!Array.isArray(json.DeviceList)) throw new Error('设备档案缺少 LightBurn DeviceList。');
    for (const item of json.DeviceList) {
      if (!/^grbl(?:$|[-_ ]|hal)/i.test(item?.Name || '')) continue;
      if (item.Type && !/^(serial|usb)$/i.test(item.Type)) continue;
      const { Width: width, Height: height, Settings: settings = {} } = item;
      profiles.push(normalizeProfile({
        ...defaultProfile, name: (item.DisplayName || item.Name).slice(0, 80), width, height,
        range: { x: 0, y: 0, width, height },
        origin: (item.MirrorY ? 'rear' : 'front') + (item.MirrorX ? '-right' : '-left'),
        baud: settings.BaudRate ?? defaultProfile.baud, sMax: settings.S_Scale ?? null,
        air: settings.AirAssistM7 ? 'M7' : 'M8'
      }));
      if (profiles.length > 64) throw new Error('兼容设备档案数量过多。');
    }
  }
  if (!profiles.length) throw new Error('档案内未找到串口 GRBL 设备。');
  return profiles;
}

export function lightBurnDevice(profile) {
  const p = normalizeProfile(profile);
  const { right, rear } = corner(p.origin);
  return JSON.stringify({ DeviceList: [{
    Name: 'GRBL', DisplayName: p.name, Type: 'Serial', Width: p.width, Height: p.height,
    MirrorX: right, MirrorY: rear, HomeOnStartup: false,
    Settings: { BaudRate: p.baud, S_Scale: p.sMax ?? 1000, AirAssistM7: p.air === 'M7' }
  }] }, null, 2);
}
