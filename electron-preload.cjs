const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('dbCompareApi', {
  getAppInfo: () => ipcRenderer.invoke('app:get-info'),
  loadState: () => ipcRenderer.invoke('dbcompare:load-state'),
  saveState: (state) => ipcRenderer.invoke('dbcompare:save-state', state),
  testConnection: (connection) => ipcRenderer.invoke('connection:test', { connection }),
  loadSnapshot: (side, connection) => ipcRenderer.invoke('connection:snapshot', { side, connection }),
  executeSql: (connection, sql) => ipcRenderer.invoke('connection:execute-sql', { connection, sql }),
  saveTextFile: (options) => ipcRenderer.invoke('file:save-text', options),
  getUpdateStatus: () => ipcRenderer.invoke('update:get-status'),
  downloadLatestDmg: () => ipcRenderer.invoke('update:download-latest-dmg'),
  checkForUpdates: () => ipcRenderer.invoke('update:check-for-updates'),
  downloadUpdate: () => ipcRenderer.invoke('update:download-update'),
  installUpdate: () => ipcRenderer.invoke('update:install-update'),
  onUpdateStatus: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('update:status-changed', listener);
    return () => ipcRenderer.removeListener('update:status-changed', listener);
  }
});
