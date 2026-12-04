import { unzipSync, strFromU8 } from 'fflate';
import { defaultProfile, normalizeProfile, corner } from './profiles.js';

const deviceLimit = 512 * 1024;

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
