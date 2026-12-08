'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

// 渲染进程只能通过这个桥接访问主进程，不直接接触 Node / Electron。
contextBridge.exposeInMainWorld('biliDaily', {
    platform: 'electron',
    invoke: (method, params) => ipcRenderer.invoke('bili:invoke', method, params),
    onEvent: (callback) => {
        const handler = (_event, payload) => callback(payload);
        ipcRenderer.on('bili:event', handler);
        return () => ipcRenderer.removeListener('bili:event', handler);
    },
    pathForFile: (file) => {
        try {
            return webUtils.getPathForFile(file);
        } catch {
            return null;
        }
    },
});
