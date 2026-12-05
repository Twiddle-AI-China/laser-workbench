const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('oneLayout', {
  request: (method, value) => ipcRenderer.invoke('one-layout', method, value)
});
