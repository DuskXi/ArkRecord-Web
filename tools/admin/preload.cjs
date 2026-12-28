const { contextBridge, ipcRenderer } = require('electron')

const names = ['state', 'challenge', 'login', 'call', 'logout', 'cloudflare', 'enrolled', 'copyKey']
contextBridge.exposeInMainWorld('admin', {
  ...Object.fromEntries(names.map((n) => [n, (...args) => ipcRenderer.invoke(n, ...args)])),
  onCloudflare: (callback) => void ipcRenderer.on('cloudflare', (_event, part) => callback(part)),
})
