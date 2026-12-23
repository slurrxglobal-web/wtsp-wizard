const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktopAPI', {
  isDesktop: true,
  getAppVersion: () => ipcRenderer.invoke('app:version'),
  windowControl: (action) => ipcRenderer.send('window:control', action),
  checkForUpdates: () => ipcRenderer.invoke('updater:check'),
  downloadUpdate: () => ipcRenderer.invoke('updater:download'),
  installUpdate: () => ipcRenderer.invoke('updater:install'),
  onUpdateStatus: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('updater:status', handler);
    return () => ipcRenderer.removeListener('updater:status', handler);
  },
  getLicenseStatus: () => ipcRenderer.invoke('license:get-status'),
  recheckLicense: () => ipcRenderer.invoke('license:recheck'),
  onLicenseStatus: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('license:status', handler);
    return () => ipcRenderer.removeListener('license:status', handler);
  },
  pickFile: (options) => ipcRenderer.invoke('dialog:pick-file', options)
});
