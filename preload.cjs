const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('downloader', {
  call: (method, ...args) => {
    if (!['state','add-url','import-dlc','import-txt','choose-directory','concurrency','retry-settings','start','pause','resume','clear-completed','remove','reset','open-original','open-directory','open-licenses','export-links','show-error','export-diagnostics'].includes(method)) throw new Error('Unknown method');
    return ipcRenderer.invoke(method, ...args);
  },
  onState: callback => ipcRenderer.on('queue-state', (_event, state) => callback(state)),
  onError: callback => ipcRenderer.on('app-error', (_event, message) => callback(message))
});
