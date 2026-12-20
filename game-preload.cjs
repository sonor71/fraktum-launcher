'use strict';

// Sandboxed TCG renderer only. No shell, filesystem, generic IPC or refresh token.
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('fraktumGameAuth', Object.freeze({
  protocol: 1,
  getConnection: () => ipcRenderer.invoke('cards:tatnet-session'),
}));
