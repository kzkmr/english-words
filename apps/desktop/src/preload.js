import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('ewApi', {
  // State & Sync
  getState: () => ipcRenderer.invoke('state:get'),
  refreshCloud: () => ipcRenderer.invoke('state:refresh'),
  onStateChanged: (callback) => {
    const handler = (_event, state) => callback(state);
    ipcRenderer.on('state:changed', handler);
    return () => ipcRenderer.removeListener('state:changed', handler);
  },

  // Words
  addWord: (word, meaning) => ipcRenderer.invoke('words:add', [{ word, meaning }]),
  addBulkWords: (rawText) => ipcRenderer.invoke('words:add-bulk', rawText),
  updateWord: (id, word, meaning) => ipcRenderer.invoke('words:update', { id, word, meaning }),
  setMastered: (id, isMastered) => ipcRenderer.invoke('words:set-mastered', { id, isMastered }),
  deleteWord: (id) => ipcRenderer.invoke('words:delete', id),
  exportBackup: () => ipcRenderer.invoke('words:export-backup'),

  // Settings & Auth
  updateSettings: (patch) => ipcRenderer.invoke('settings:update', patch),
  connectSupabase: (payload) => ipcRenderer.invoke('auth:connect-supabase', payload),
  disconnectSupabase: () => ipcRenderer.invoke('auth:disconnect-supabase'),
  migrateLocalWords: () => ipcRenderer.invoke('auth:migrate-local'),

  // Notifications & Popup
  triggerNotificationNow: () => ipcRenderer.invoke('notify:now'),
  getPopupBatch: () => ipcRenderer.invoke('popup:get-batch'),
  closePopup: () => ipcRenderer.send('popup:close'),
  resizePopup: (height) => ipcRenderer.send('popup:resize', height),
  openManager: (tab) => ipcRenderer.send('manager:open', tab),
  onPopupBatch: (callback) => {
    const handler = (_event, batch) => callback(batch);
    ipcRenderer.on('popup:batch', handler);
    return () => ipcRenderer.removeListener('popup:batch', handler);
  },
  onManagerTab: (callback) => {
    const handler = (_event, tab) => callback(tab);
    ipcRenderer.on('manager:tab', handler);
    return () => ipcRenderer.removeListener('manager:tab', handler);
  },
});
