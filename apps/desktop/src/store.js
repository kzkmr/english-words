import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { app, safeStorage } from 'electron';
import { createClient } from '@supabase/supabase-js';
import { isHourWithinWindow } from './bulkParser.js';

const DEFAULT_SETTINGS = {
  interval_minutes: 60,
  words_per_batch: 5,
  notify_start_hour: 8,
  notify_end_hour: 22,
  is_paused: false,
  timezone: 'Asia/Tokyo',
};

function normalizeSupabaseUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    return new URL(trimmed).origin;
  } catch {
    return trimmed.replace(/\/+$/, '');
  }
}

function readJsonFile(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function writeJsonFile(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tempPath, filePath);
}

/**
 * Electron userData-backed key/value storage for Supabase Auth sessions.
 * Uses OS keychain encryption via Electron safeStorage when available.
 */
class SecureFileStorage {
  constructor(filePath) {
    this.filePath = filePath;
    this.cache = this.#load();
  }

  #load() {
    try {
      if (!fs.existsSync(this.filePath)) return {};
      const payload = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (payload.encrypted && safeStorage.isEncryptionAvailable()) {
        const decrypted = safeStorage.decryptString(Buffer.from(payload.data, 'base64'));
        return JSON.parse(decrypted);
      }
      if (!payload.encrypted && payload.data && typeof payload.data === 'object') {
        return payload.data;
      }
      return {};
    } catch {
      return {};
    }
  }

  #save() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    if (safeStorage.isEncryptionAvailable()) {
      const encrypted = safeStorage.encryptString(JSON.stringify(this.cache)).toString('base64');
      writeJsonFile(this.filePath, { encrypted: true, data: encrypted });
    } else {
      writeJsonFile(this.filePath, { encrypted: false, data: this.cache });
    }
  }

  getItem(key) {
    return Object.prototype.hasOwnProperty.call(this.cache, key) ? this.cache[key] : null;
  }

  setItem(key, value) {
    this.cache[key] = value;
    this.#save();
  }

  removeItem(key) {
    delete this.cache[key];
    this.#save();
  }
}

export class WordStore extends EventEmitter {
  constructor() {
    super();
    this.dataDir = app.getPath('userData');
    this.configPath = path.join(this.dataDir, 'config.json');
    this.localDataPath = path.join(this.dataDir, 'local-data.json');
    this.authStoragePath = path.join(this.dataDir, 'auth-session.json');

    this.config = readJsonFile(this.configPath, {
      supabaseUrl: process.env.VITE_SUPABASE_URL || '',
      supabaseAnonKey: process.env.VITE_SUPABASE_ANON_KEY || '',
      lastDisplayedBatchId: null,
    });

    this.localData = readJsonFile(this.localDataPath, {
      words: [],
      settings: { ...DEFAULT_SETTINGS },
      latestBatch: null,
    });
    if (!this.localData.settings) {
      this.localData.settings = { ...DEFAULT_SETTINGS };
    }

    this.authStorage = new SecureFileStorage(this.authStoragePath);
    this.supabase = null;
    this.user = null;
    this.realtimeChannel = null;
    this.realtimeStatus = 'disconnected';
    this.localSchedulerTimer = null;
    this.lastLocalTriggeredHourKey = null;
    this.currentBatch = this.localData.latestBatch || null;
    this.cachedWords = [...(this.localData.words || [])];
    this.cachedSettings = { ...DEFAULT_SETTINGS, ...(this.localData.settings || {}) };
  }

  get mode() {
    return this.supabase && this.user ? 'supabase' : 'local';
  }

  #saveConfig() {
    writeJsonFile(this.configPath, this.config);
  }

  #saveLocalData() {
    writeJsonFile(this.localDataPath, this.localData);
  }

  async init() {
    if (this.config.supabaseUrl && this.config.supabaseAnonKey) {
      await this.#initSupabaseClient();
    }

    if (this.mode === 'supabase') {
      await this.syncFromCloud({ showMissedBatch: false });
      this.#subscribeRealtime();
      this.#stopLocalScheduler();
    } else {
      this.#startLocalScheduler();
    }

    this.#emitStateChanged();
  }

  async #initSupabaseClient() {
    this.#unsubscribeRealtime();
    if (!this.config.supabaseUrl || !this.config.supabaseAnonKey) {
      this.supabase = null;
      this.user = null;
      return;
    }

    this.supabase = createClient(
      normalizeSupabaseUrl(this.config.supabaseUrl),
      this.config.supabaseAnonKey.trim(),
      {
      auth: {
        storage: this.authStorage,
        autoRefreshToken: true,
        persistSession: true,
        detectSessionInUrl: false,
      },
    });

    const { data, error } = await this.supabase.auth.getSession();
    if (!error && data?.session?.user) {
      this.user = data.session.user;
    } else {
      this.user = null;
    }
  }

  #unsubscribeRealtime() {
    if (this.realtimeChannel && this.supabase) {
      this.supabase.removeChannel(this.realtimeChannel);
    }
    this.realtimeChannel = null;
    this.realtimeStatus = 'disconnected';
  }

  #subscribeRealtime() {
    if (!this.supabase || !this.user) return;
    this.#unsubscribeRealtime();

    const userId = this.user.id;
    this.realtimeChannel = this.supabase
      .channel(`english-words-sync-${userId}`)
      .on(
        'postgres_changes',
        {
          event: 'INSERT',
          schema: 'public',
          table: 'notification_batches',
          filter: `user_id=eq.${userId}`,
        },
        async (payload) => {
          const batch = payload.new;
          if (!batch?.id) return;
          await this.#handleIncomingCloudBatch(batch);
        },
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'words',
          filter: `user_id=eq.${userId}`,
        },
        async () => {
          await this.#refreshCloudWordsAndBatch();
          this.#emitStateChanged();
        },
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'user_settings',
          filter: `user_id=eq.${userId}`,
        },
        async () => {
          await this.#fetchCloudSettings();
          this.#emitStateChanged();
        },
      )
      .subscribe((status) => {
        this.realtimeStatus = status === 'SUBSCRIBED' ? 'connected' : status.toLowerCase();
        this.#emitStateChanged();
      });
  }

  async #handleIncomingCloudBatch(batchRow) {
    if (this.config.lastDisplayedBatchId === batchRow.id) return;
    const words = await this.#fetchWordsByIds(batchRow.word_ids || []);
    if (words.length === 0) return;

    this.currentBatch = {
      id: batchRow.id,
      created_at: batchRow.created_at,
      word_ids: batchRow.word_ids || [],
      words,
    };
    this.config.lastDisplayedBatchId = batchRow.id;
    this.#saveConfig();

    await this.#fetchCloudWords();
    this.emit('batch-notify', this.currentBatch);
    this.#emitStateChanged();
  }

  async #fetchWordsByIds(wordIds) {
    if (!this.supabase || !wordIds?.length) return [];
    const { data, error } = await this.supabase.from('words').select('*').in('id', wordIds);
    if (error || !data) return [];
    const byId = new Map(data.map((w) => [w.id, w]));
    return wordIds.map((id) => byId.get(id)).filter(Boolean);
  }

  async #fetchCloudWords() {
    if (!this.supabase || !this.user) return;
    const { data, error } = await this.supabase
      .from('words')
      .select('*')
      .order('created_at', { ascending: false });
    if (!error && data) {
      this.cachedWords = data;
    }
  }

  async #fetchCloudSettings() {
    if (!this.supabase || !this.user) return;
    const { data, error } = await this.supabase
      .from('user_settings')
      .select('*')
      .eq('user_id', this.user.id)
      .maybeSingle();

    if (!error && data) {
      this.cachedSettings = { ...DEFAULT_SETTINGS, ...data };
    } else if (!error && !data) {
      const { data: inserted } = await this.supabase
        .from('user_settings')
        .upsert({ user_id: this.user.id, ...DEFAULT_SETTINGS })
        .select('*')
        .single();
      if (inserted) {
        this.cachedSettings = { ...DEFAULT_SETTINGS, ...inserted };
      }
    }
  }

  async #refreshCloudWordsAndBatch() {
    await this.#fetchCloudWords();
    if (this.currentBatch?.word_ids?.length) {
      const byId = new Map(this.cachedWords.map((w) => [w.id, w]));
      const refreshedWords = this.currentBatch.word_ids.map((id) => byId.get(id)).filter(Boolean);
      this.currentBatch = {
        ...this.currentBatch,
        words: refreshedWords,
      };
      this.emit('batch-updated', this.currentBatch);
    }
  }

  async syncFromCloud({ showMissedBatch = false } = {}) {
    if (this.mode !== 'supabase') return;

    await Promise.all([this.#fetchCloudWords(), this.#fetchCloudSettings()]);

    const { data: latestBatchRow } = await this.supabase
      .from('notification_batches')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (latestBatchRow) {
      const words = await this.#fetchWordsByIds(latestBatchRow.word_ids || []);
      const isNewBatch = latestBatchRow.id !== this.config.lastDisplayedBatchId;
      const ageMs = Date.now() - new Date(latestBatchRow.created_at).getTime();

      this.currentBatch = {
        id: latestBatchRow.id,
        created_at: latestBatchRow.created_at,
        word_ids: latestBatchRow.word_ids || [],
        words,
      };

      // Macスリープ中に55分以内の新着通知が届いていた場合は復帰時に表示
      if (showMissedBatch && isNewBatch && words.length > 0 && ageMs <= 55 * 60 * 1000) {
        this.config.lastDisplayedBatchId = latestBatchRow.id;
        this.#saveConfig();
        this.emit('batch-notify', this.currentBatch);
      } else {
        this.emit('batch-updated', this.currentBatch);
      }
    }

    this.#emitStateChanged();
  }

  async onSystemResume() {
    if (this.mode === 'supabase') {
      await this.syncFromCloud({ showMissedBatch: true });
      if (this.realtimeStatus !== 'connected') {
        this.#subscribeRealtime();
      }
    }
  }

  #startLocalScheduler() {
    this.#stopLocalScheduler();
    // 30秒ごとに毎正時チェック（ローカルお試しモード用）
    this.localSchedulerTimer = setInterval(() => {
      this.#checkLocalHourlySchedule();
    }, 30 * 1000);
  }

  #stopLocalScheduler() {
    if (this.localSchedulerTimer) {
      clearInterval(this.localSchedulerTimer);
      this.localSchedulerTimer = null;
    }
  }

  #checkLocalHourlySchedule() {
    if (this.mode !== 'local') return;
    const settings = this.cachedSettings;
    if (settings.is_paused) return;

    const now = new Date();
    const hour = now.getHours();
    const minute = now.getMinutes();
    if (minute !== 0) return;
    if (!isHourWithinWindow(hour, settings.notify_start_hour, settings.notify_end_hour)) return;

    const hourKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${hour}`;
    if (this.lastLocalTriggeredHourKey === hourKey) return;
    this.lastLocalTriggeredHourKey = hourKey;

    this.triggerNotificationNow();
  }

  getStateSnapshot() {
    const words = this.mode === 'supabase' ? this.cachedWords : this.localData.words;
    const activeCount = words.filter((w) => !w.is_mastered).length;
    const masteredCount = words.filter((w) => w.is_mastered).length;

    return {
      mode: this.mode,
      realtimeStatus: this.realtimeStatus,
      supabaseUrl: this.config.supabaseUrl || '',
      hasAnonKey: Boolean(this.config.supabaseAnonKey),
      userEmail: this.user?.email || null,
      localWordsPendingMigration: this.mode === 'supabase' ? this.localData.words.length : 0,
      words,
      activeCount,
      masteredCount,
      settings: this.cachedSettings,
      currentBatch: this.currentBatch,
    };
  }

  #emitStateChanged() {
    this.emit('state-changed', this.getStateSnapshot());
  }

  // ============================================================
  // Auth & Supabase Setup
  // ============================================================

  async connectSupabase({ supabaseUrl, supabaseAnonKey, email, password }) {
    const cleanUrl = normalizeSupabaseUrl(supabaseUrl);
    const cleanKey = (supabaseAnonKey || '').trim();
    if (!cleanUrl || !cleanKey) {
      throw new Error('Supabase URL と Anon Key を入力してください。');
    }
    if (!email || !password) {
      throw new Error('メールアドレスとパスワードを入力してください。');
    }

    this.config.supabaseUrl = cleanUrl;
    this.config.supabaseAnonKey = cleanKey;
    this.#saveConfig();

    await this.#initSupabaseClient();
    const { data, error } = await this.supabase.auth.signInWithPassword({
      email: email.trim(),
      password,
    });

    if (error) {
      throw new Error(`ログインに失敗しました: ${error.message}`);
    }

    this.user = data.user;
    this.#stopLocalScheduler();
    await this.syncFromCloud({ showMissedBatch: false });
    this.#subscribeRealtime();
    this.#emitStateChanged();
    return this.getStateSnapshot();
  }

  async disconnectSupabase() {
    this.#unsubscribeRealtime();
    if (this.supabase) {
      await this.supabase.auth.signOut().catch(() => {});
    }
    this.user = null;
    this.cachedWords = [...this.localData.words];
    this.cachedSettings = { ...DEFAULT_SETTINGS, ...(this.localData.settings || {}) };
    this.currentBatch = this.localData.latestBatch || null;
    this.#startLocalScheduler();
    this.#emitStateChanged();
    return this.getStateSnapshot();
  }

  async migrateLocalWordsToSupabase() {
    if (this.mode !== 'supabase') {
      throw new Error('Supabaseにログインしていません。');
    }
    if (!this.localData.words.length) {
      return { migrated: 0 };
    }

    const existingSet = new Set(
      this.cachedWords.map((w) => `${w.word.toLowerCase()}||${w.meaning.toLowerCase()}`),
    );

    const rowsToInsert = this.localData.words
      .filter((w) => !existingSet.has(`${w.word.toLowerCase()}||${w.meaning.toLowerCase()}`))
      .map((w) => ({
        user_id: this.user.id,
        word: w.word,
        meaning: w.meaning,
        is_mastered: Boolean(w.is_mastered),
        notify_count: w.notify_count || 0,
        last_notified_at: w.last_notified_at || null,
        mastered_at: w.mastered_at || null,
      }));

    if (rowsToInsert.length > 0) {
      const { error } = await this.supabase.from('words').insert(rowsToInsert);
      if (error) throw new Error(`移行に失敗しました: ${error.message}`);
    }

    const migratedCount = rowsToInsert.length;
    this.localData.words = [];
    this.#saveLocalData();
    await this.#fetchCloudWords();
    this.#emitStateChanged();
    return { migrated: migratedCount };
  }

  // ============================================================
  // Word CRUD
  // ============================================================

  async addWords(entries) {
    const valid = (entries || [])
      .map((item) => ({
        word: String(item.word || '').trim(),
        meaning: String(item.meaning || '').trim(),
      }))
      .filter((item) => item.word.length > 0 && item.meaning.length > 0);

    if (valid.length === 0) {
      throw new Error('英単語と日本語訳の両方を入力してください。');
    }

    if (this.mode === 'supabase') {
      const rows = valid.map((item) => ({
        user_id: this.user.id,
        word: item.word,
        meaning: item.meaning,
      }));
      const { data, error } = await this.supabase.from('words').insert(rows).select('*');
      if (error) throw new Error(`登録に失敗しました: ${error.message}`);
      await this.#fetchCloudWords();
      this.#emitStateChanged();
      return { inserted: data?.length || rows.length };
    }

    const nowIso = new Date().toISOString();
    const created = valid.map((item) => ({
      id: crypto.randomUUID(),
      word: item.word,
      meaning: item.meaning,
      is_mastered: false,
      notify_count: 0,
      last_notified_at: null,
      mastered_at: null,
      created_at: nowIso,
    }));

    this.localData.words = [...created.reverse(), ...this.localData.words];
    this.cachedWords = [...this.localData.words];
    this.#saveLocalData();
    this.#emitStateChanged();
    return { inserted: created.length };
  }

  async updateWord(id, { word, meaning }) {
    const cleanWord = String(word || '').trim();
    const cleanMeaning = String(meaning || '').trim();
    if (!cleanWord || !cleanMeaning) {
      throw new Error('英単語と日本語訳の両方を入力してください。');
    }

    if (this.mode === 'supabase') {
      const { error } = await this.supabase
        .from('words')
        .update({ word: cleanWord, meaning: cleanMeaning })
        .eq('id', id);
      if (error) throw new Error(`更新に失敗しました: ${error.message}`);
      await this.#refreshCloudWordsAndBatch();
      this.#emitStateChanged();
      return;
    }

    this.localData.words = this.localData.words.map((item) =>
      item.id === id ? { ...item, word: cleanWord, meaning: cleanMeaning } : item,
    );
    this.cachedWords = [...this.localData.words];
    this.#syncLocalBatchWords();
    this.#saveLocalData();
    this.#emitStateChanged();
  }

  async setWordMastered(id, isMastered) {
    const masteredAt = isMastered ? new Date().toISOString() : null;

    if (this.mode === 'supabase') {
      // Optimistic local cache update so popup feels instantaneous
      this.cachedWords = this.cachedWords.map((item) =>
        item.id === id ? { ...item, is_mastered: isMastered, mastered_at: masteredAt } : item,
      );
      if (this.currentBatch?.words) {
        this.currentBatch = {
          ...this.currentBatch,
          words: this.currentBatch.words.map((item) =>
            item.id === id ? { ...item, is_mastered: isMastered, mastered_at: masteredAt } : item,
          ),
        };
        this.emit('batch-updated', this.currentBatch);
      }
      this.#emitStateChanged();

      const { error } = await this.supabase
        .from('words')
        .update({ is_mastered: isMastered, mastered_at: masteredAt })
        .eq('id', id);

      if (error) {
        await this.#refreshCloudWordsAndBatch();
        this.#emitStateChanged();
        throw new Error(`チェック更新に失敗しました: ${error.message}`);
      }
      return;
    }

    this.localData.words = this.localData.words.map((item) =>
      item.id === id ? { ...item, is_mastered: isMastered, mastered_at: masteredAt } : item,
    );
    this.cachedWords = [...this.localData.words];
    this.#syncLocalBatchWords();
    this.#saveLocalData();
    this.#emitStateChanged();
  }

  async deleteWord(id) {
    if (this.mode === 'supabase') {
      const { error } = await this.supabase.from('words').delete().eq('id', id);
      if (error) throw new Error(`削除に失敗しました: ${error.message}`);
      await this.#refreshCloudWordsAndBatch();
      this.#emitStateChanged();
      return;
    }

    this.localData.words = this.localData.words.filter((item) => item.id !== id);
    this.cachedWords = [...this.localData.words];
    this.#syncLocalBatchWords();
    this.#saveLocalData();
    this.#emitStateChanged();
  }

  #syncLocalBatchWords() {
    if (!this.currentBatch?.word_ids) return;
    const byId = new Map(this.localData.words.map((w) => [w.id, w]));
    this.currentBatch = {
      ...this.currentBatch,
      words: this.currentBatch.word_ids.map((id) => byId.get(id)).filter(Boolean),
    };
    this.localData.latestBatch = this.currentBatch;
    this.emit('batch-updated', this.currentBatch);
  }

  // ============================================================
  // Settings & Notification Dispatch
  // ============================================================

  async updateSettings(patch) {
    const next = {
      ...this.cachedSettings,
      ...patch,
    };

    if (this.mode === 'supabase') {
      const { data, error } = await this.supabase
        .from('user_settings')
        .upsert({
          user_id: this.user.id,
          interval_minutes: next.interval_minutes,
          words_per_batch: next.words_per_batch,
          notify_start_hour: next.notify_start_hour,
          notify_end_hour: next.notify_end_hour,
          is_paused: Boolean(next.is_paused),
          timezone: next.timezone || 'Asia/Tokyo',
          updated_at: new Date().toISOString(),
        })
        .select('*')
        .single();
      if (error) throw new Error(`設定の保存に失敗しました: ${error.message}`);
      this.cachedSettings = { ...DEFAULT_SETTINGS, ...data };
      this.#emitStateChanged();
      return this.cachedSettings;
    }

    this.localData.settings = next;
    this.cachedSettings = next;
    this.#saveLocalData();
    this.#emitStateChanged();
    return this.cachedSettings;
  }

  async triggerNotificationNow() {
    const limit = this.cachedSettings.words_per_batch || 5;

    if (this.mode === 'supabase') {
      // 1. Edge Function 経由なら Mac + iPhone に同時プッシュ
      try {
        const { data: sessionData } = await this.supabase.auth.getSession();
        const accessToken = sessionData?.session?.access_token;
        if (accessToken) {
          const fnRes = await fetch(
            `${this.config.supabaseUrl}/functions/v1/dispatch-notifications`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${accessToken}`,
              },
              body: JSON.stringify({ manual: true }),
            },
          );

          if (fnRes.ok) {
            const payload = await fnRes.json();
            if (payload?.batch) {
              await this.#handleIncomingCloudBatch(payload.batch);
              return {
                ok: true,
                via: 'edge-function',
                count: payload.batch.word_ids?.length || 0,
                pushSent: payload.pushSent || 0,
              };
            }
            return { ok: false, reason: 'no_words' };
          }
        }
      } catch {
        // Edge Function 未デプロイ時は下の RPC フォールバックへ
      }

      // 2. Fallback: DB RPC 直接実行（Mac即時テスト用）
      const { data: rpcRows, error } = await this.supabase.rpc('create_next_word_batch', {
        p_user_id: this.user.id,
        p_limit: limit,
      });
      if (error) throw new Error(`通知バッチの作成に失敗しました: ${error.message}`);
      const created = Array.isArray(rpcRows) ? rpcRows[0] : rpcRows;
      if (!created?.batch_id) {
        return { ok: false, reason: 'no_words' };
      }

      await this.#handleIncomingCloudBatch({
        id: created.batch_id,
        created_at: created.batch_created_at,
        word_ids: created.word_ids,
      });
      return { ok: true, via: 'rpc', count: created.word_ids.length, pushSent: 0 };
    }

    // Local mode batch selection (Fisher-Yates random shuffle)
    const activeWords = this.localData.words.filter((w) => !w.is_mastered);
    if (activeWords.length === 0) {
      return { ok: false, reason: 'no_words' };
    }

    const shuffled = [...activeWords];
    for (let i = shuffled.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    const picked = shuffled.slice(0, limit);

    const pickedIds = new Set(picked.map((w) => w.id));
    const nowIso = new Date().toISOString();

    this.localData.words = this.localData.words.map((w) =>
      pickedIds.has(w.id)
        ? { ...w, notify_count: (w.notify_count || 0) + 1, last_notified_at: nowIso }
        : w,
    );
    this.cachedWords = [...this.localData.words];

    const byId = new Map(this.localData.words.map((w) => [w.id, w]));
    const wordIds = picked.map((w) => w.id);
    this.currentBatch = {
      id: crypto.randomUUID(),
      created_at: nowIso,
      word_ids: wordIds,
      words: wordIds.map((id) => byId.get(id)).filter(Boolean),
    };
    this.localData.latestBatch = this.currentBatch;
    this.#saveLocalData();

    this.emit('batch-notify', this.currentBatch);
    this.#emitStateChanged();
    return { ok: true, via: 'local', count: wordIds.length, pushSent: 0 };
  }

  getBackupJson() {
    return JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        mode: this.mode,
        words: this.mode === 'supabase' ? this.cachedWords : this.localData.words,
      },
      null,
      2,
    );
  }

  destroy() {
    this.#unsubscribeRealtime();
    this.#stopLocalScheduler();
  }
}
