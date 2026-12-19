'use strict'
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('egy', {
  onState: (cb) => ipcRenderer.on('state', (_e, s) => cb(s)),
  onEvent: (cb) => ipcRenderer.on('event', (_e, name, data) => cb(name, data)),
  invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args),
  send: (channel, ...args) => ipcRenderer.send(channel, ...args)
})
