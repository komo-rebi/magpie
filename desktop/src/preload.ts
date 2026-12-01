import { contextBridge, ipcRenderer } from 'electron';

/** 渲染进程桥：只暴露白名单能力（contextIsolation 安全模型） */
contextBridge.exposeInMainWorld('mpDesktop', {
  isDesktop: true,
  checkUpdate: (): Promise<{ available: boolean; version?: string; error?: string }> => ipcRenderer.invoke('mp:check-update'),
});
