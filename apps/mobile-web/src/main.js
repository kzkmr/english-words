import './styles.css';
import { createClient } from '@supabase/supabase-js';
import {
  getCurrentPushSubscription,
  isIosDevice,
  isPushSupported,
  isStandalonePwa,
  registerServiceWorker,
  subscribeWebPush,
  unsubscribeWebPush,
} from './push.js';
import { SPEAKER_SVG, speakWord } from './speech.js';

const STORAGE_CONFIG_KEY = 'ew_mobile_config_v1';

const CHECK_SVG = `<svg width="15" height="15" viewBox="0 0 12 12" fill="none" aria-hidden="true">
  <path d="M2.2 6.2L4.8 8.8L9.8 3.3" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

const DEFAULT_SETTINGS = {
  interval_minutes: 60,
  words_per_batch: 5,
  notify_start_hour: 8,
  notify_end_hour: 22,
  is_paused: false,
  timezone: 'Asia/Tokyo',
};

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function parseBulkText(rawText) {
  return String(rawText || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      for (const sep of ['\t', ',', '：', ':', ' - ']) {
        const idx = line.indexOf(sep);
        if (idx > 0) {
          const word = line.slice(0, idx).trim().replace(/^["']|["']$/g, '').trim();
          const meaning = line.slice(idx + sep.length).trim().replace(/^["']|["']$/g, '').trim();
          if (word && meaning) return { word, meaning };
        }
      }
      return null;
    })
    .filter(Boolean);
}

function normalizeSupabaseUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    return new URL(trimmed).origin;
  } catch {
    return trimmed.replace(/\/+$/, '');
  }
}

function loadConfig() {
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(STORAGE_CONFIG_KEY) || '{}');
  } catch {
    saved = {};
  }
  return {
    supabaseUrl: normalizeSupabaseUrl(import.meta.env.VITE_SUPABASE_URL || saved.supabaseUrl || ''),
    supabaseAnonKey: (import.meta.env.VITE_SUPABASE_ANON_KEY || saved.supabaseAnonKey || '').trim(),
    vapidPublicKey: (import.meta.env.VITE_VAPID_PUBLIC_KEY || saved.vapidPublicKey || '').trim(),
  };
}

function saveConfig(config) {
  localStorage.setItem(STORAGE_CONFIG_KEY, JSON.stringify(config));
}

// 英単語の文字＋🔊アイコンをタップで発音するボタン
function speakButtonHtml(word) {
  return `<button type="button" class="speak-btn" data-speak-text="${escapeHtml(word)}" aria-label="${escapeHtml(word)}（タップで発音）"><span class="speak-word">${escapeHtml(word)}</span>${SPEAKER_SVG}</button>`;
}

function hourOptions(selected) {
  let html = '';
  for (let h = 0; h <= 23; h += 1) {
    html += `<option value="${h}" ${h === selected ? 'selected' : ''}>${String(h).padStart(2, '0')}:00</option>`;
  }
  return html;
}

function formatTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('ja-JP', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

const root = document.getElementById('app');
let config = loadConfig();
let supabase = null;
let realtimeChannel = null;

const appState = {
  user: null,
  tab: 'latest', // 'latest' | 'add' | 'list'
  listFilter: 'active', // 'active' | 'mastered'
  searchQuery: '',
  showBulk: false,
  words: [],
  settings: { ...DEFAULT_SETTINGS },
  currentBatch: null,
  requestedBatchId: new URLSearchParams(window.location.search).get('batch'),
  pushSubscribed: false,
  loading: true,
  toastTimer: null,
};

function showToast(message, isError = false) {
  let toast = document.getElementById('mobile-toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'mobile-toast';
    toast.className = 'toast';
    document.body.appendChild(toast);
  }
  toast.textContent = message;
  toast.classList.toggle('is-error', isError);
  toast.classList.add('is-visible');
  clearTimeout(appState.toastTimer);
  appState.toastTimer = setTimeout(() => toast.classList.remove('is-visible'), 2600);
}

function clearBadgeIfDone() {
  if (!('clearAppBadge' in navigator)) return;
  const remaining = (appState.currentBatch?.words || []).filter((w) => !w.is_mastered).length;
  if (remaining === 0) {
    navigator.clearAppBadge().catch(() => {});
  }
}

async function fetchWordsAndSettings() {
  if (!supabase || !appState.user) return;
  const [wordsRes, settingsRes] = await Promise.all([
    supabase.from('words').select('*').order('created_at', { ascending: false }),
    supabase.from('user_settings').select('*').eq('user_id', appState.user.id).maybeSingle(),
  ]);

  if (!wordsRes.error && wordsRes.data) {
    appState.words = wordsRes.data;
  }
  if (!settingsRes.error && settingsRes.data) {
    appState.settings = { ...DEFAULT_SETTINGS, ...settingsRes.data };
  }
}

async function fetchBatch(batchId = null) {
  if (!supabase || !appState.user) return;

  let query = supabase.from('notification_batches').select('*');
  if (batchId) {
    query = query.eq('id', batchId);
  } else {
    query = query.order('created_at', { ascending: false }).limit(1);
  }

  const { data } = await query.maybeSingle();
  if (!data) {
    appState.currentBatch = null;
    return;
  }

  const byId = new Map(appState.words.map((w) => [w.id, w]));
  const missingIds = (data.word_ids || []).filter((id) => !byId.has(id));
  if (missingIds.length > 0) {
    const { data: extra } = await supabase.from('words').select('*').in('id', missingIds);
    for (const w of extra || []) byId.set(w.id, w);
  }

  appState.currentBatch = {
    id: data.id,
    created_at: data.created_at,
    word_ids: data.word_ids || [],
    words: (data.word_ids || []).map((id) => byId.get(id)).filter(Boolean),
  };
  clearBadgeIfDone();
}

async function refreshAll() {
  await fetchWordsAndSettings();
  await fetchBatch(appState.requestedBatchId);
  const sub = await getCurrentPushSubscription();
  appState.pushSubscribed = Boolean(sub);
  render();
}

function subscribeRealtime() {
  if (!supabase || !appState.user) return;
  if (realtimeChannel) {
    supabase.removeChannel(realtimeChannel);
  }

  const userId = appState.user.id;
  realtimeChannel = supabase
    .channel(`mobile-sync-${userId}`)
    .on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'notification_batches', filter: `user_id=eq.${userId}` },
      async (payload) => {
        appState.requestedBatchId = payload.new?.id || null;
        await refreshAll();
      },
    )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'words', filter: `user_id=eq.${userId}` },
      async () => {
        await fetchWordsAndSettings();
        if (appState.currentBatch) {
          const byId = new Map(appState.words.map((w) => [w.id, w]));
          appState.currentBatch = {
            ...appState.currentBatch,
            words: appState.currentBatch.word_ids.map((id) => byId.get(id)).filter(Boolean),
          };
          clearBadgeIfDone();
        }
        render();
      },
    )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'user_settings', filter: `user_id=eq.${userId}` },
      async () => {
        await fetchWordsAndSettings();
        render();
      },
    )
    .subscribe();
}

async function toggleMastered(id, nextMastered) {
  const masteredAt = nextMastered ? new Date().toISOString() : null;

  appState.words = appState.words.map((w) =>
    w.id === id ? { ...w, is_mastered: nextMastered, mastered_at: masteredAt } : w,
  );
  if (appState.currentBatch) {
    appState.currentBatch = {
      ...appState.currentBatch,
      words: appState.currentBatch.words.map((w) =>
        w.id === id ? { ...w, is_mastered: nextMastered, mastered_at: masteredAt } : w,
      ),
    };
  }
  clearBadgeIfDone();
  render();

  const { error } = await supabase
    .from('words')
    .update({ is_mastered: nextMastered, mastered_at: masteredAt })
    .eq('id', id);

  if (error) {
    showToast(`更新に失敗しました: ${error.message}`, true);
    await refreshAll();
  }
}

async function triggerNotifyNow() {
  const { data: sessionData } = await supabase.auth.getSession();
  const accessToken = sessionData?.session?.access_token;

  if (accessToken) {
    try {
      const res = await fetch(`${config.supabaseUrl}/functions/v1/dispatch-notifications`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ manual: true }),
      });
      if (res.ok) {
        const data = await res.json();
        if (data?.batch?.id) {
          appState.requestedBatchId = data.batch.id;
          await refreshAll();
          showToast('新しい5単語を取得しました');
          return;
        }
        showToast('未チェックの単語がありません', true);
        return;
      }
    } catch {
      // Fallback below
    }
  }

  const { data: rpcRows, error } = await supabase.rpc('create_next_word_batch', {
    p_user_id: appState.user.id,
    p_limit: appState.settings.words_per_batch || 5,
  });
  if (error) {
    showToast(error.message, true);
    return;
  }
  const created = Array.isArray(rpcRows) ? rpcRows[0] : rpcRows;
  if (!created?.batch_id) {
    showToast('未チェックの単語がありません', true);
    return;
  }
  appState.requestedBatchId = created.batch_id;
  await refreshAll();
  showToast('新しい5単語を取得しました');
}

function renderLoginScreen() {
  const envConfigured = Boolean(import.meta.env.VITE_SUPABASE_URL && import.meta.env.VITE_SUPABASE_ANON_KEY);

  root.innerHTML = `
    <div class="app-shell" style="padding-bottom: 24px;">
      <header class="topbar">
        <h1>English Words</h1>
        <span class="topbar-sub">iPhone 同期</span>
      </header>

      <main class="page-content">
        ${
          isIosDevice() && !isStandalonePwa()
            ? `
              <div class="banner banner-info">
                <strong>iPhoneでプッシュ通知を受け取るには：</strong>
                <span>Safari下部の「共有（□↑）」→「ホーム画面に追加」をして、ホーム画面のアイコンからこのアプリを開いてください。</span>
              </div>
            `
            : ''
        }

        <section class="card">
          <h2 class="card-title">ログイン</h2>
          <p class="card-desc">Macアプリと同じ Supabase アカウントでログインすると、単語とチェック状態がリアルタイム同期されます。</p>

          <form id="login-form" class="stack">
            ${
              !envConfigured
                ? `
                  <div class="field">
                    <label for="cfg-url">Supabase Project URL</label>
                    <input id="cfg-url" class="input" type="url" placeholder="https://xxxx.supabase.co" value="${escapeHtml(config.supabaseUrl)}" required />
                  </div>
                  <div class="field">
                    <label for="cfg-key">Supabase Anon Key</label>
                    <input id="cfg-key" class="input" type="password" value="${escapeHtml(config.supabaseAnonKey)}" required />
                  </div>
                  <div class="field">
                    <label for="cfg-vapid">VAPID Public Key（通知用・任意）</label>
                    <input id="cfg-vapid" class="input" type="text" value="${escapeHtml(config.vapidPublicKey)}" />
                  </div>
                `
                : ''
            }
            <div class="field">
              <label for="login-email">メールアドレス</label>
              <input id="login-email" class="input" type="email" autocomplete="email" required />
            </div>
            <div class="field">
              <label for="login-password">パスワード</label>
              <input id="login-password" class="input" type="password" autocomplete="current-password" required />
            </div>
            <button type="submit" class="btn btn-primary btn-full">ログイン</button>
          </form>
        </section>
      </main>
    </div>
  `;

  root.querySelector('#login-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.currentTarget.querySelector('button[type="submit"]');
    btn.disabled = true;

    try {
      if (!envConfigured) {
        config = {
          supabaseUrl: normalizeSupabaseUrl(root.querySelector('#cfg-url').value),
          supabaseAnonKey: root.querySelector('#cfg-key').value.trim(),
          vapidPublicKey: root.querySelector('#cfg-vapid').value.trim(),
        };
        saveConfig(config);
      }

      if (!config.supabaseUrl || !config.supabaseAnonKey) {
        throw new Error('Supabase URL と Anon Key を設定してください。');
      }

      supabase = createClient(config.supabaseUrl, config.supabaseAnonKey);
      const { data, error } = await supabase.auth.signInWithPassword({
        email: root.querySelector('#login-email').value.trim(),
        password: root.querySelector('#login-password').value,
      });
      if (error) throw error;

      appState.user = data.user;
      subscribeRealtime();
      await refreshAll();
      showToast('ログインしました');
    } catch (err) {
      showToast(err.message || 'ログインに失敗しました', true);
    } finally {
      btn.disabled = false;
    }
  });
}

function renderLatestTab() {
  const batch = appState.currentBatch;
  const words = batch?.words || [];
  const remaining = words.filter((w) => !w.is_mastered).length;
  const showInstallHint = isIosDevice() && !isStandalonePwa();

  return `
    ${
      showInstallHint
        ? `
          <div class="banner banner-warning">
            <strong>プッシュ通知を使うための準備（初回のみ）</strong>
            <span>Safari の「共有 → ホーム画面に追加」から起動すると、1時間おきのプッシュ通知をONにできます。</span>
          </div>
        `
        : !appState.pushSubscribed
          ? `
            <div class="banner banner-info">
              <span>iPhoneへの1時間おきプッシュ通知はまだOFFです。</span>
              <button type="button" class="btn btn-primary btn-sm" id="quick-enable-push">iPhoneプッシュ通知をONにする</button>
            </div>
          `
          : ''
    }

    <div class="row-between">
      <div>
        <div style="font-size:15px; font-weight:700;">今回の5単語</div>
        <div class="hint">
          ${batch?.created_at ? `${formatTime(batch.created_at)} の通知 ・ 残り ${remaining}/${words.length}` : 'まだ通知履歴がありません'}
        </div>
      </div>
      <button type="button" class="btn btn-sm" id="mobile-notify-now">今すぐ5語</button>
    </div>

    ${
      words.length === 0
        ? `
          <div class="card empty-state">
            表示する英単語がありません。<br />
            「登録」タブから単語を追加するか、「今すぐ5語」を押してください。
          </div>
        `
        : `
          <ul class="word-stack">
            ${words
              .map(
                (item) => `
                  <li class="word-card ${item.is_mastered ? 'is-mastered' : ''}">
                    <button
                      type="button"
                      class="check-btn"
                      data-toggle-id="${escapeHtml(item.id)}"
                      data-mastered="${item.is_mastered ? 'true' : 'false'}"
                      aria-label="${item.is_mastered ? '学習中に戻す' : '覚えた'}"
                    >${CHECK_SVG}</button>
                    <div class="word-lines">
                      <div class="word-en">${speakButtonHtml(item.word)}</div>
                      <div class="word-ja">${escapeHtml(item.meaning)}</div>
                    </div>
                  </li>
                `,
              )
              .join('')}
          </ul>
        `
    }

    <p class="hint" style="text-align:center;">
      チェックした単語は Mac にも即時同期され、今後通知されなくなります。
    </p>
  `;
}

function renderAddTab() {
  return `
    <section class="card">
      <div class="row-between" style="margin-bottom: 10px;">
        <h2 class="card-title" style="margin:0;">英単語を登録</h2>
        <button type="button" class="btn btn-sm" id="mobile-toggle-bulk">
          ${appState.showBulk ? '1件ずつに戻す' : 'まとめて登録'}
        </button>
      </div>

      ${
        !appState.showBulk
          ? `
            <form id="mobile-add-form" class="stack">
              <div class="field">
                <label for="m-word">英単語</label>
                <input id="m-word" class="input" type="text" placeholder="例: ubiquitous" autocomplete="off" required />
              </div>
              <div class="field">
                <label for="m-meaning">主要な日本語訳</label>
                <input id="m-meaning" class="input" type="text" placeholder="例: 至る所にある" autocomplete="off" required />
              </div>
              <button type="submit" class="btn btn-primary btn-full">登録する</button>
            </form>
          `
          : `
            <div class="stack">
              <div class="field">
                <label for="m-bulk">1行に1単語（カンマ・タブ・コロン区切り）</label>
                <textarea id="m-bulk" class="textarea" placeholder="pragmatic, 実用的な&#10;resilient, 回復力のある"></textarea>
              </div>
              <button type="button" class="btn btn-primary btn-full" id="mobile-bulk-submit">まとめて登録する</button>
            </div>
          `
      }
    </section>
  `;
}

function renderListAndSettingsTab() {
  const activeCount = appState.words.filter((w) => !w.is_mastered).length;
  const masteredCount = appState.words.filter((w) => w.is_mastered).length;
  const q = appState.searchQuery.trim().toLowerCase();
  const filtered = appState.words.filter((w) => {
    if (appState.listFilter === 'active' && w.is_mastered) return false;
    if (appState.listFilter === 'mastered' && !w.is_mastered) return false;
    if (!q) return true;
    return w.word.toLowerCase().includes(q) || w.meaning.toLowerCase().includes(q);
  });
  const s = appState.settings;

  return `
    <section class="card stack">
      <div class="row-between">
        <div>
          <h2 class="card-title">iPhone プッシュ通知</h2>
          <div class="hint">${appState.pushSubscribed ? '有効（毎時 Mac と同時に届きます）' : '未設定'}</div>
        </div>
        <button
          type="button"
          class="btn btn-sm ${appState.pushSubscribed ? 'btn-danger' : 'btn-primary'}"
          id="toggle-push-btn"
        >
          ${appState.pushSubscribed ? '通知をOFF' : '通知をON'}
        </button>
      </div>

      <form id="mobile-settings-form" class="stack">
        <div class="settings-pair">
          <div class="field">
            <label for="ms-start">通知開始</label>
            <select id="ms-start" class="select">${hourOptions(s.notify_start_hour)}</select>
          </div>
          <div class="field">
            <label for="ms-end">通知終了</label>
            <select id="ms-end" class="select">${hourOptions(s.notify_end_hour)}</select>
          </div>
        </div>
        <div class="row-between">
          <button type="button" class="btn btn-sm" id="mobile-pause-btn">
            ${s.is_paused ? '⏸ 一時停止中（再開）' : '稼働中（一時停止）'}
          </button>
          <button type="submit" class="btn btn-primary btn-sm">時間を保存</button>
        </div>
      </form>
    </section>

    <section class="card stack">
      <div class="segmented">
        <button type="button" class="${appState.listFilter === 'active' ? 'is-active' : ''}" data-filter="active">
          学習中（${activeCount}）
        </button>
        <button type="button" class="${appState.listFilter === 'mastered' ? 'is-active' : ''}" data-filter="mastered">
          チェック済（${masteredCount}）
        </button>
      </div>

      <input
        id="mobile-search"
        class="input"
        type="search"
        placeholder="単語・意味を検索..."
        value="${escapeHtml(appState.searchQuery)}"
      />

      ${
        filtered.length === 0
          ? `<div class="empty-state">該当する単語はありません</div>`
          : `
            <ul class="word-stack">
              ${filtered
                .map(
                  (item) => `
                    <li class="word-card ${item.is_mastered ? 'is-mastered' : ''}">
                      <button
                        type="button"
                        class="check-btn"
                        data-toggle-id="${escapeHtml(item.id)}"
                        data-mastered="${item.is_mastered ? 'true' : 'false'}"
                      >${CHECK_SVG}</button>
                      <div class="word-lines">
                        <div class="word-en">${speakButtonHtml(item.word)}</div>
                        <div class="word-ja">${escapeHtml(item.meaning)}</div>
                      </div>
                      <button type="button" class="btn btn-sm btn-danger" data-delete-id="${escapeHtml(item.id)}">削除</button>
                    </li>
                  `,
                )
                .join('')}
            </ul>
          `
      }
    </section>

    <button type="button" class="btn btn-danger btn-full" id="mobile-logout-btn">ログアウト</button>
  `;
}

function render() {
  if (appState.loading) {
    root.innerHTML = `<div class="empty-state" style="padding-top: 30vh;">読み込み中...</div>`;
    return;
  }

  if (!appState.user) {
    renderLoginScreen();
    return;
  }

  const activeCount = appState.words.filter((w) => !w.is_mastered).length;

  root.innerHTML = `
    <div class="app-shell">
      <header class="topbar">
        <h1>English Words</h1>
        <span class="topbar-sub">未習得 ${activeCount}語</span>
      </header>

      <main class="page-content">
        ${
          appState.tab === 'latest'
            ? renderLatestTab()
            : appState.tab === 'add'
              ? renderAddTab()
              : renderListAndSettingsTab()
        }
      </main>

      <nav class="tabbar" aria-label="メインナビゲーション">
        <button type="button" class="${appState.tab === 'latest' ? 'is-active' : ''}" data-tab="latest">
          <span class="tab-icon">🔔</span>
          <span>今回</span>
        </button>
        <button type="button" class="${appState.tab === 'add' ? 'is-active' : ''}" data-tab="add">
          <span class="tab-icon">＋</span>
          <span>登録</span>
        </button>
        <button type="button" class="${appState.tab === 'list' ? 'is-active' : ''}" data-tab="list">
          <span class="tab-icon">⚙</span>
          <span>一覧・設定</span>
        </button>
      </nav>
    </div>
  `;

  bindAppEvents();
}

function bindAppEvents() {
  root.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      appState.tab = btn.dataset.tab;
      render();
    });
  });

  root.querySelectorAll('[data-toggle-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      toggleMastered(btn.dataset.toggleId, btn.dataset.mastered !== 'true');
    });
  });

  // iOS は発音にタップ操作が必須のため、click の処理内で直接読み上げる
  root.querySelectorAll('[data-speak-text]').forEach((btn) => {
    btn.addEventListener('click', () => {
      speakWord(btn.dataset.speakText);
    });
  });

  root.querySelectorAll('[data-delete-id]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const { error } = await supabase.from('words').delete().eq('id', btn.dataset.deleteId);
      if (error) {
        showToast(error.message, true);
      } else {
        showToast('削除しました');
        await refreshAll();
      }
    });
  });

  root.querySelector('#mobile-notify-now')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      await triggerNotifyNow();
    } finally {
      btn.disabled = false;
    }
  });

  const handleEnablePush = async () => {
    try {
      await subscribeWebPush(supabase, appState.user.id, config.vapidPublicKey);
      appState.pushSubscribed = true;
      render();
      showToast('iPhoneプッシュ通知をONにしました！');
    } catch (err) {
      showToast(err.message || '通知設定に失敗しました', true);
    }
  };

  root.querySelector('#quick-enable-push')?.addEventListener('click', handleEnablePush);
  root.querySelector('#toggle-push-btn')?.addEventListener('click', async () => {
    if (appState.pushSubscribed) {
      await unsubscribeWebPush(supabase, appState.user.id);
      appState.pushSubscribed = false;
      render();
      showToast('通知をOFFにしました');
    } else {
      await handleEnablePush();
    }
  });

  root.querySelector('#mobile-toggle-bulk')?.addEventListener('click', () => {
    appState.showBulk = !appState.showBulk;
    render();
  });

  root.querySelector('#mobile-add-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const wordEl = root.querySelector('#m-word');
    const meaningEl = root.querySelector('#m-meaning');
    const word = wordEl.value.trim();
    const meaning = meaningEl.value.trim();
    if (!word || !meaning) return;

    const { error } = await supabase.from('words').insert({
      user_id: appState.user.id,
      word,
      meaning,
    });
    if (error) {
      showToast(error.message, true);
      return;
    }
    showToast(`「${word}」を登録しました`);
    await fetchWordsAndSettings();
    render();
    root.querySelector('#m-word')?.focus();
  });

  root.querySelector('#mobile-bulk-submit')?.addEventListener('click', async () => {
    const entries = parseBulkText(root.querySelector('#m-bulk')?.value);
    if (entries.length === 0) {
      showToast('有効な行が見つかりませんでした', true);
      return;
    }
    const { error } = await supabase.from('words').insert(
      entries.map((entry) => ({
        user_id: appState.user.id,
        word: entry.word,
        meaning: entry.meaning,
      })),
    );
    if (error) {
      showToast(error.message, true);
      return;
    }
    appState.showBulk = false;
    showToast(`${entries.length}語をまとめて登録しました`);
    await fetchWordsAndSettings();
    render();
  });

  root.querySelectorAll('[data-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      appState.listFilter = btn.dataset.filter;
      render();
    });
  });

  root.querySelector('#mobile-search')?.addEventListener('input', (e) => {
    appState.searchQuery = e.target.value;
    const pos = e.target.selectionStart;
    render();
    const input = root.querySelector('#mobile-search');
    if (input) {
      input.focus();
      input.setSelectionRange(pos, pos);
    }
  });

  root.querySelector('#mobile-settings-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const notify_start_hour = Number(root.querySelector('#ms-start').value);
    const notify_end_hour = Number(root.querySelector('#ms-end').value);
    const { error } = await supabase.from('user_settings').upsert({
      user_id: appState.user.id,
      ...appState.settings,
      notify_start_hour,
      notify_end_hour,
      updated_at: new Date().toISOString(),
    });
    if (error) {
      showToast(error.message, true);
    } else {
      showToast('通知時間帯を保存しました');
      await fetchWordsAndSettings();
      render();
    }
  });

  root.querySelector('#mobile-pause-btn')?.addEventListener('click', async () => {
    const is_paused = !appState.settings.is_paused;
    const { error } = await supabase.from('user_settings').upsert({
      user_id: appState.user.id,
      ...appState.settings,
      is_paused,
      updated_at: new Date().toISOString(),
    });
    if (!error) {
      showToast(is_paused ? '通知を一時停止しました' : '通知を再開しました');
      await fetchWordsAndSettings();
      render();
    }
  });

  root.querySelector('#mobile-logout-btn')?.addEventListener('click', async () => {
    await supabase.auth.signOut();
    appState.user = null;
    appState.words = [];
    appState.currentBatch = null;
    render();
  });
}

async function bootstrap() {
  render();
  await registerServiceWorker();

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', async (event) => {
      if (event.data?.type === 'OPEN_BATCH') {
        appState.requestedBatchId = event.data.batchId || null;
        appState.tab = 'latest';
        await refreshAll();
      }
    });
  }

  if (config.supabaseUrl && config.supabaseAnonKey) {
    supabase = createClient(config.supabaseUrl, config.supabaseAnonKey);
    const { data } = await supabase.auth.getSession();
    if (data?.session?.user) {
      appState.user = data.session.user;
      subscribeRealtime();
      await fetchWordsAndSettings();
      await fetchBatch(appState.requestedBatchId);
      if (isPushSupported()) {
        appState.pushSubscribed = Boolean(await getCurrentPushSubscription());
      }
    }
  }

  appState.loading = false;
  render();
}

bootstrap();
