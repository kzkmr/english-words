import fs from 'node:fs';
import path from 'node:path';
import {
  app,
  BrowserWindow,
  Menu,
  Tray,
  dialog,
  ipcMain,
  nativeImage,
  powerMonitor,
  screen,
} from 'electron';
import { parseBulkWords } from './bulkParser.js';
import { WordStore } from './store.js';

const POPUP_WIDTH = 392;
const POPUP_MIN_HEIGHT = 180;
const POPUP_MAX_HEIGHT = 640;
const POPUP_MARGIN_RIGHT = 16;
const POPUP_MARGIN_TOP = 14;

let tray = null;
let managerWindow = null;
let popupWindow = null;
let popupVisible = false;
let isQuitting = false;
const store = new WordStore();

function loadRendererView(win, hash) {
  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    win.loadURL(`${MAIN_WINDOW_VITE_DEV_SERVER_URL}#${hash}`);
  } else {
    win.loadFile(path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`), {
      hash,
    });
  }
}

function positionPopupTopRight(height) {
  if (!popupWindow || popupWindow.isDestroyed()) return;
  const clampedHeight = Math.max(POPUP_MIN_HEIGHT, Math.min(Math.round(height), POPUP_MAX_HEIGHT));
  const cursorPoint = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursorPoint) || screen.getPrimaryDisplay();
  const { workArea } = display;

  popupWindow.setBounds({
    x: Math.round(workArea.x + workArea.width - POPUP_WIDTH - POPUP_MARGIN_RIGHT),
    y: Math.round(workArea.y + POPUP_MARGIN_TOP),
    width: POPUP_WIDTH,
    height: clampedHeight,
  });
}

function ensurePopupWindow() {
  if (popupWindow && !popupWindow.isDestroyed()) return popupWindow;

  popupWindow = new BrowserWindow({
    width: POPUP_WIDTH,
    height: 440,
    show: false,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    acceptFirstMouse: true,
    title: 'English Words Notification',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  popupWindow.setAlwaysOnTop(true, 'floating');
  popupWindow.setVisibleOnAllWorkspaces(true, {
    visibleOnFullScreen: true,
    skipTransformProcessType: true,
  });
  loadRendererView(popupWindow, 'popup');

  popupWindow.on('closed', () => {
    popupWindow = null;
  });

  return popupWindow;
}

function showPopupWithBatch(batch) {
  if (!batch?.words?.length) return;
  const win = ensurePopupWindow();

  const present = () => {
    popupVisible = true;
    win.webContents.send('popup:batch', batch);
    positionPopupTopRight(win.getBounds().height);
    // 作業中のウィンドウからフォーカスを奪わず画面右上に表示
    win.showInactive();
  };

  if (win.webContents.isLoading()) {
    win.webContents.once('did-finish-load', present);
  } else {
    present();
  }
}

function openManagerWindow(tab = 'words') {
  if (process.platform === 'darwin') {
    app.dock?.show();
  }

  if (managerWindow && !managerWindow.isDestroyed()) {
    managerWindow.show();
    managerWindow.focus();
    managerWindow.webContents.send('manager:tab', tab);
    return;
  }

  managerWindow = new BrowserWindow({
    width: 860,
    height: 680,
    minWidth: 680,
    minHeight: 520,
    title: 'English Words',
    titleBarStyle: 'hiddenInset',
    backgroundColor: '#f5f6f8',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  loadRendererView(managerWindow, 'manager');

  managerWindow.webContents.once('did-finish-load', () => {
    managerWindow?.webContents.send('state:changed', store.getStateSnapshot());
    managerWindow?.webContents.send('manager:tab', tab);
  });

  managerWindow.on('close', (event) => {
    if (!isQuitting && process.platform === 'darwin') {
      event.preventDefault();
      managerWindow.hide();
      app.dock?.hide();
    }
  });

  managerWindow.on('closed', () => {
    managerWindow = null;
  });
}

function updateTrayMenu() {
  if (!tray) return;
  const state = store.getStateSnapshot();
  const isPaused = Boolean(state.settings?.is_paused);
  const modeLabel =
    state.mode === 'supabase'
      ? `クラウド同期中（未習得 ${state.activeCount}語）`
      : `ローカルモード（未習得 ${state.activeCount}語）`;

  tray.setTitle(isPaused ? 'En ⏸' : 'En');
  tray.setToolTip(`English Words — ${modeLabel}`);

  const menu = Menu.buildFromTemplate([
    { label: modeLabel, enabled: false },
    {
      label: `通知時間帯: ${String(state.settings.notify_start_hour).padStart(2, '0')}:00〜${String(state.settings.notify_end_hour).padStart(2, '0')}:00`,
      enabled: false,
    },
    { type: 'separator' },
    {
      label: '今すぐ5単語を通知',
      click: async () => {
        try {
          const result = await store.triggerNotificationNow();
          if (!result.ok && result.reason === 'no_words') {
            dialog.showMessageBox({
              type: 'info',
              title: 'English Words',
              message: '通知対象の未チェック単語がありません。',
              detail: '単語管理画面から英単語を登録してください。',
            });
          }
        } catch (err) {
          dialog.showErrorBox('English Words', err.message);
        }
      },
    },
    {
      label: '前回の通知を再表示',
      enabled: Boolean(state.currentBatch?.words?.length),
      click: () => {
        if (state.currentBatch?.words?.length) {
          showPopupWithBatch(state.currentBatch);
        }
      },
    },
    {
      label: isPaused ? '通知を再開する' : '通知を一時停止する',
      click: async () => {
        await store.updateSettings({ is_paused: !isPaused }).catch(() => {});
      },
    },
    { type: 'separator' },
    {
      label: '単語の登録・管理を開く',
      click: () => openManagerWindow('words'),
    },
    {
      label: '設定・Supabase接続',
      click: () => openManagerWindow('settings'),
    },
    { type: 'separator' },
    {
      label: 'English Words を終了',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);

  tray.setContextMenu(menu);
}

function createTray() {
  tray = new Tray(nativeImage.createEmpty());
  tray.setTitle('En');
  updateTrayMenu();
}

function registerIpcHandlers() {
  ipcMain.handle('state:get', () => store.getStateSnapshot());
  ipcMain.handle('state:refresh', async () => {
    await store.syncFromCloud({ showMissedBatch: false });
    return store.getStateSnapshot();
  });

  ipcMain.handle('words:add', (_event, entries) => store.addWords(entries));
  ipcMain.handle('words:add-bulk', (_event, rawText) => {
    const parsed = parseBulkWords(rawText);
    if (parsed.length === 0) {
      throw new Error('有効な行が見つかりませんでした。「英単語, 日本語訳」の形式で入力してください。');
    }
    return store.addWords(parsed);
  });
  ipcMain.handle('words:update', (_event, { id, word, meaning }) =>
    store.updateWord(id, { word, meaning }),
  );
  ipcMain.handle('words:set-mastered', (_event, { id, isMastered }) =>
    store.setWordMastered(id, isMastered),
  );
  ipcMain.handle('words:delete', (_event, id) => store.deleteWord(id));

  ipcMain.handle('words:export-backup', async () => {
    const dateStamp = new Date().toISOString().slice(0, 10);
    const { canceled, filePath } = await dialog.showSaveDialog({
      title: '単語データのバックアップ保存',
      defaultPath: `english-words-backup-${dateStamp}.json`,
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (canceled || !filePath) return { saved: false };
    fs.writeFileSync(filePath, store.getBackupJson(), 'utf8');
    return { saved: true, filePath };
  });

  ipcMain.handle('settings:update', (_event, patch) => store.updateSettings(patch));
  ipcMain.handle('auth:connect-supabase', (_event, payload) => store.connectSupabase(payload));
  ipcMain.handle('auth:disconnect-supabase', () => store.disconnectSupabase());
  ipcMain.handle('auth:migrate-local', () => store.migrateLocalWordsToSupabase());

  ipcMain.handle('notify:now', () => store.triggerNotificationNow());
  ipcMain.handle('popup:get-batch', () => store.currentBatch);

  ipcMain.on('popup:close', (event) => {
    popupVisible = false;
    const senderWin = BrowserWindow.fromWebContents(event.sender);
    const targetWin = senderWin || popupWindow;
    if (targetWin && !targetWin.isDestroyed()) {
      targetWin.hide();
    }
  });

  ipcMain.on('popup:resize', (_event, height) => {
    if (
      popupVisible &&
      popupWindow &&
      !popupWindow.isDestroyed() &&
      typeof height === 'number' &&
      Number.isFinite(height)
    ) {
      positionPopupTopRight(height);
    }
  });

  ipcMain.on('manager:open', (_event, tab) => {
    openManagerWindow(tab || 'words');
  });
}

// シングルインスタンス制御（重複起動防止）
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    openManagerWindow('words');
  });

  app.whenReady().then(async () => {
    if (app.isPackaged) {
      app.setLoginItemSettings({ openAtLogin: true });
    }

    registerIpcHandlers();
    createTray();
    ensurePopupWindow();

    store.on('state-changed', (snapshot) => {
      updateTrayMenu();
      if (managerWindow && !managerWindow.isDestroyed()) {
        managerWindow.webContents.send('state:changed', snapshot);
      }
    });

    store.on('batch-notify', (batch) => {
      showPopupWithBatch(batch);
    });

    store.on('batch-updated', (batch) => {
      if (popupWindow && !popupWindow.isDestroyed()) {
        popupWindow.webContents.send('popup:batch', batch);
      }
    });

    await store.init();

    // 初回起動時は管理画面を開いてすぐ単語登録・設定ができるようにする
    openManagerWindow('words');

    powerMonitor.on('resume', () => {
      store.onSystemResume().catch(() => {});
    });

    screen.on('display-metrics-changed', () => {
      if (popupWindow && !popupWindow.isDestroyed() && popupWindow.isVisible()) {
        positionPopupTopRight(popupWindow.getBounds().height);
      }
    });
  });

  app.on('activate', () => {
    openManagerWindow('words');
  });

  app.on('before-quit', () => {
    isQuitting = true;
    store.destroy();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
