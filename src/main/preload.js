'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  checkEnv: () => ipcRenderer.invoke('app:checkEnv'),
  pickDirectory: () => ipcRenderer.invoke('app:pickDirectory'),
  listRepos: () => ipcRenderer.invoke('app:listRepos'),
  preflight: (dir) => ipcRenderer.invoke('app:preflight', dir),
  backup: (params) => ipcRenderer.invoke('app:backup', params),
  pull: (params) => ipcRenderer.invoke('app:pull', params),
  previewMerge: (params) => ipcRenderer.invoke('app:previewMerge', params),
  openExternal: (url) => ipcRenderer.invoke('app:openExternal', url),

  /** 订阅应用菜单命令，返回取消订阅函数 */
  onMenu: (handler) => {
    const channels = ['menu:pickBackupDir', 'menu:pickPullDir', 'menu:refreshRepos'];
    const listeners = channels.map((ch) => {
      const fn = () => handler(ch);
      ipcRenderer.on(ch, fn);
      return [ch, fn];
    });
    return () => listeners.forEach(([ch, fn]) => ipcRenderer.removeListener(ch, fn));
  }
});
