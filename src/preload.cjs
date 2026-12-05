const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  const handler = (_event, data) => callback(data);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

contextBridge.exposeInMainWorld('workbench', {
  request: (method, value) => ipcRenderer.invoke('workbench', method, value),
  onState: callback => subscribe('state', callback),
  onJob: callback => subscribe('job', callback),
  onNotice: callback => subscribe('notice', callback)
});
