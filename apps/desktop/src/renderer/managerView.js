import { SPEAKER_SVG, speakWord } from './speech.js';

const CHECK_SVG = `<svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
  <path d="M2.2 6.2L4.8 8.8L9.8 3.3" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function hourOptions(selected) {
  let html = '';
  for (let h = 0; h <= 23; h += 1) {
    const label = `${String(h).padStart(2, '0')}:00`;
    html += `<option value="${h}" ${h === selected ? 'selected' : ''}>${label}</option>`;
  }
  return html;
}

export async function mountManagerView(root) {
  document.body.className = 'mode-manager';

  const ui = {
    tab: 'words', // 'words' | 'settings'
    listFilter: 'active', // 'active' | 'mastered'
    searchQuery: '',
    showBulk: false,
    editingId: null,
    toastTimer: null,
  };

  let state = await window.ewApi.getState();

  const showToast = (message, isError = false) => {
    let toast = document.getElementById('ew-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'ew-toast';
      toast.className = 'toast';
      document.body.appendChild(toast);
    }
    toast.textContent = message;
    toast.classList.toggle('is-error', isError);
    toast.classList.add('is-visible');
    clearTimeout(ui.toastTimer);
    ui.toastTimer = setTimeout(() => {
      toast.classList.remove('is-visible');
    }, 2800);
  };

  const renderWordsTab = () => {
    const words = state.words || [];
    const query = ui.searchQuery.trim().toLowerCase();
    const filtered = words.filter((w) => {
      const matchTab = ui.listFilter === 'active' ? !w.is_mastered : w.is_mastered;
      if (!matchTab) return false;
      if (!query) return true;
      return (
        w.word.toLowerCase().includes(query) ||
        w.meaning.toLowerCase().includes(query)
      );
    });

    return `
      ${
        state.mode === 'local'
          ? `
            <div class="banner banner-warning">
              <span>現在は <strong>ローカルモード</strong> で動作中です（Mac単体ですぐ試せます）。iPhoneと同時通知・同期するには「設定・同期」からSupabaseを接続してください。</span>
              <button type="button" class="btn btn-sm" id="goto-settings-btn">Supabase接続へ</button>
            </div>
          `
          : ''
      }

      <section class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">英単語を登録</h2>
            <p class="card-subtitle">英単語と主要な日本語訳を入れて Enter で連続登録できます</p>
          </div>
          <button type="button" class="btn btn-sm" id="toggle-bulk-btn">
            ${ui.showBulk ? '一括登録を閉じる' : 'まとめてコピペ登録'}
          </button>
        </div>

        <form class="quick-add-form" id="quick-add-form">
          <div class="field">
            <label for="input-word">英単語</label>
            <input
              id="input-word"
              class="input"
              type="text"
              placeholder="例: ubiquitous"
              autocomplete="off"
              required
            />
          </div>
          <div class="field">
            <label for="input-meaning">主要な日本語訳</label>
            <input
              id="input-meaning"
              class="input"
              type="text"
              placeholder="例: 至る所にある、遍在する"
              autocomplete="off"
              required
            />
          </div>
          <button type="submit" class="btn btn-primary">登録</button>
        </form>

        ${
          ui.showBulk
            ? `
              <div class="bulk-box">
                <div class="field">
                  <label for="bulk-textarea">まとめて貼り付け（1行に1単語：カンマ・タブ・コロン区切り対応）</label>
                  <textarea
                    id="bulk-textarea"
                    class="textarea"
                    placeholder="ephemeral, 儚い・一時的な&#10;pragmatic, 実用的な&#10;resilient\t回復力のある"
                  ></textarea>
                </div>
                <div class="bulk-actions">
                  <span class="hint-text">スプレッドシートの2列コピー（タブ区切り）もそのまま貼り付けできます</span>
                  <button type="button" class="btn btn-primary btn-sm" id="bulk-submit-btn">まとめて登録する</button>
                </div>
              </div>
            `
            : ''
        }
      </section>

      <section class="card">
        <div class="list-toolbar">
          <div class="segmented" role="tablist">
            <button type="button" class="${ui.listFilter === 'active' ? 'is-active' : ''}" data-filter="active">
              学習中（${state.activeCount}）
            </button>
            <button type="button" class="${ui.listFilter === 'mastered' ? 'is-active' : ''}" data-filter="mastered">
              チェック済み（${state.masteredCount}）
            </button>
          </div>
          <input
            type="search"
            id="search-input"
            class="input search-input"
            placeholder="単語・意味を検索..."
            value="${escapeHtml(ui.searchQuery)}"
          />
        </div>

        ${
          filtered.length === 0
            ? `<div class="empty-state">${
                ui.listFilter === 'active'
                  ? '学習中の単語はまだありません。上のフォームから英単語を登録してみましょう。'
                  : 'チェック済みの単語はまだありません。'
              }</div>`
            : `
              <ul class="word-list">
                ${filtered
                  .map((item) => {
                    if (ui.editingId === item.id) {
                      return `
                        <li class="word-row">
                          <form class="edit-row-form" data-edit-form="${escapeHtml(item.id)}">
                            <input class="input" name="word" value="${escapeHtml(item.word)}" required />
                            <input class="input" name="meaning" value="${escapeHtml(item.meaning)}" required />
                            <button type="submit" class="btn btn-primary btn-sm">保存</button>
                            <button type="button" class="btn btn-sm" data-cancel-edit>取消</button>
                          </form>
                        </li>
                      `;
                    }

                    return `
                      <li class="word-row ${item.is_mastered ? 'is-mastered' : ''}">
                        <button
                          type="button"
                          class="word-check"
                          data-toggle-id="${escapeHtml(item.id)}"
                          data-mastered="${item.is_mastered ? 'true' : 'false'}"
                          title="${item.is_mastered ? '学習中に戻す' : '覚えた（今後通知しない）'}"
                        >${CHECK_SVG}</button>
                        <div class="word-content">
                          <div class="word-en">
                            <button
                              type="button"
                              class="speak-btn"
                              data-speak-text="${escapeHtml(item.word)}"
                              title="クリックで発音"
                            ><span class="speak-word">${escapeHtml(item.word)}</span>${SPEAKER_SVG}</button>
                          </div>
                          <div class="word-ja">${escapeHtml(item.meaning)}</div>
                        </div>
                        <div class="word-meta">
                          <span class="badge">通知 ${item.notify_count || 0}回</span>
                          <button type="button" class="btn btn-ghost btn-sm" data-edit-id="${escapeHtml(item.id)}">編集</button>
                          <button type="button" class="btn btn-ghost btn-sm btn-danger" data-delete-id="${escapeHtml(item.id)}">削除</button>
                        </div>
                      </li>
                    `;
                  })
                  .join('')}
              </ul>
            `
        }
      </section>
    `;
  };

  const renderSettingsTab = () => {
    const s = state.settings;
    return `
      <section class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">通知スケジュール設定</h2>
            <p class="card-subtitle">毎正時（1時間おき）に通知する時間帯と1回あたりの単語数</p>
          </div>
          <button type="button" class="btn btn-sm" id="toggle-pause-btn">
            ${s.is_paused ? '⏸ 一時停止中（再開する）' : '通知稼働中（一時停止する）'}
          </button>
        </div>

        <form id="settings-form" class="settings-grid">
          <div class="field">
            <label for="setting-start">通知開始時刻</label>
            <select id="setting-start" class="select">${hourOptions(s.notify_start_hour)}</select>
          </div>
          <div class="field">
            <label for="setting-end">通知終了時刻（この時刻まで）</label>
            <select id="setting-end" class="select">${hourOptions(s.notify_end_hour)}</select>
          </div>
          <div class="field">
            <label for="setting-count">1回の表示単語数</label>
            <input id="setting-count" class="input" type="number" min="1" max="20" value="${s.words_per_batch}" />
          </div>
          <div class="full-span" style="display:flex; justify-content:flex-end;">
            <button type="submit" class="btn btn-primary">設定を保存</button>
          </div>
        </form>
      </section>

      <section class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Supabase クラウド同期（Mac ↔ iPhone）</h2>
            <p class="card-subtitle">無料枠の Supabase プロジェクトを接続すると、iPhone への同時プッシュ通知とチェック同期が有効になります</p>
          </div>
          ${
            state.mode === 'supabase'
              ? `<button type="button" class="btn btn-sm btn-danger" id="disconnect-supabase-btn">ログアウト</button>`
              : ''
          }
        </div>

        ${
          state.mode === 'supabase'
            ? `
              <div class="banner banner-info" style="margin-bottom: 12px;">
                <span>接続中: <strong>${escapeHtml(state.userEmail)}</strong>（Realtime: ${escapeHtml(state.realtimeStatus)}）</span>
                <button type="button" class="btn btn-sm" id="refresh-cloud-btn">今すぐ再同期</button>
              </div>
              ${
                state.localWordsPendingMigration > 0
                  ? `
                    <div class="banner banner-warning">
                      <span>ローカルモードで登録した単語が <strong>${state.localWordsPendingMigration}件</strong> あります。クラウドへ移行できます。</span>
                      <button type="button" class="btn btn-primary btn-sm" id="migrate-local-btn">Supabaseへ移行</button>
                    </div>
                  `
                  : ''
              }
            `
            : `
              <form id="supabase-form" class="auth-grid">
                <div class="field full-span">
                  <label for="sb-url">Supabase Project URL</label>
                  <input id="sb-url" class="input" type="url" placeholder="https://xxxxxxxxxxxx.supabase.co" value="${escapeHtml(state.supabaseUrl)}" required />
                </div>
                <div class="field full-span">
                  <label for="sb-key">Supabase Anon (publishable) Key</label>
                  <input id="sb-key" class="input" type="password" placeholder="eyJhbGciOi..." required />
                </div>
                <div class="field">
                  <label for="sb-email">メールアドレス</label>
                  <input id="sb-email" class="input" type="email" placeholder="you@example.com" required />
                </div>
                <div class="field">
                  <label for="sb-password">パスワード</label>
                  <input id="sb-password" class="input" type="password" required />
                </div>
                <div class="full-span" style="display:flex; justify-content:space-between; align-items:center;">
                  <span class="hint-text">ログイン情報は macOS キーチェーン（safeStorage）で暗号化保存されます</span>
                  <button type="submit" class="btn btn-primary">接続してログイン</button>
                </div>
              </form>
            `
        }
      </section>

      <section class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">データバックアップ</h2>
            <p class="card-subtitle">登録済みの英単語とチェック状態を JSON ファイルとして手元に保存できます</p>
          </div>
          <button type="button" class="btn" id="export-backup-btn">JSONバックアップを保存</button>
        </div>
      </section>
    `;
  };

  const render = ({ focusWordInput = false } = {}) => {
    const scrollContainer = root.querySelector('.manager-body');
    const prevScrollTop = scrollContainer ? scrollContainer.scrollTop : 0;

    root.innerHTML = `
      <div class="manager-layout">
        <header class="manager-topbar">
          <div class="topbar-left">
            <h1 class="app-heading">English Words</h1>
            <span class="status-pill ${state.mode === 'supabase' ? 'is-cloud' : 'is-local'}">
              <span class="status-dot"></span>
              ${state.mode === 'supabase' ? 'クラウド同期中' : 'ローカルモード'}
            </span>
          </div>

          <div class="topbar-actions">
            <div class="segmented" role="tablist">
              <button type="button" class="${ui.tab === 'words' ? 'is-active' : ''}" data-tab="words">単語管理</button>
              <button type="button" class="${ui.tab === 'settings' ? 'is-active' : ''}" data-tab="settings">設定・同期</button>
            </div>
            <button type="button" class="btn btn-primary" id="notify-now-btn">今すぐ5単語を通知</button>
          </div>
        </header>

        <main class="manager-body">
          ${ui.tab === 'words' ? renderWordsTab() : renderSettingsTab()}
        </main>
      </div>
    `;

    const nextScroll = root.querySelector('.manager-body');
    if (nextScroll) nextScroll.scrollTop = prevScrollTop;

    bindEvents();

    if (focusWordInput) {
      root.querySelector('#input-word')?.focus();
    }
  };

  const bindEvents = () => {
    // Main tabs
    root.querySelectorAll('[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        ui.tab = btn.dataset.tab;
        ui.editingId = null;
        render();
      });
    });

    // Notify now
    root.querySelector('#notify-now-btn')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        const res = await window.ewApi.triggerNotificationNow();
        if (!res.ok && res.reason === 'no_words') {
          showToast('未チェックの単語がありません。先に英単語を登録してください。', true);
        } else if (res.via === 'edge-function') {
          showToast(`${res.count}単語を通知しました（スマホ送信: ${res.pushSent}台）`);
        } else {
          showToast(`${res.count}単語を画面右上に通知しました`);
        }
      } catch (err) {
        showToast(err.message || '通知に失敗しました', true);
      } finally {
        btn.disabled = false;
      }
    });

    root.querySelector('#goto-settings-btn')?.addEventListener('click', () => {
      ui.tab = 'settings';
      render();
    });

    // Quick add form
    const quickForm = root.querySelector('#quick-add-form');
    const wordInput = root.querySelector('#input-word');
    const meaningInput = root.querySelector('#input-meaning');

    wordInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        meaningInput?.focus();
      }
    });

    quickForm?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const word = wordInput?.value.trim() || '';
      const meaning = meaningInput?.value.trim() || '';
      if (!word || !meaning) return;

      try {
        await window.ewApi.addWord(word, meaning);
        showToast(`「${word}」を登録しました`);
        state = await window.ewApi.getState();
        render({ focusWordInput: true });
      } catch (err) {
        showToast(err.message || '登録に失敗しました', true);
      }
    });

    // Bulk import toggle & submit
    root.querySelector('#toggle-bulk-btn')?.addEventListener('click', () => {
      ui.showBulk = !ui.showBulk;
      render();
    });

    root.querySelector('#bulk-submit-btn')?.addEventListener('click', async () => {
      const textarea = root.querySelector('#bulk-textarea');
      const raw = textarea?.value || '';
      if (!raw.trim()) {
        showToast('テキストを貼り付けてください', true);
        return;
      }
      try {
        const res = await window.ewApi.addBulkWords(raw);
        ui.showBulk = false;
        showToast(`${res.inserted}件の単語を一括登録しました`);
        state = await window.ewApi.getState();
        render();
      } catch (err) {
        showToast(err.message || '一括登録に失敗しました', true);
      }
    });

    // Filter tabs
    root.querySelectorAll('[data-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        ui.listFilter = btn.dataset.filter;
        ui.editingId = null;
        render();
      });
    });

    // Search input
    const searchInput = root.querySelector('#search-input');
    searchInput?.addEventListener('input', (e) => {
      ui.searchQuery = e.target.value;
      const pos = e.target.selectionStart;
      render();
      const refreshed = root.querySelector('#search-input');
      if (refreshed) {
        refreshed.focus();
        refreshed.setSelectionRange(pos, pos);
      }
    });

    // Check / uncheck mastered
    root.querySelectorAll('[data-toggle-id]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.toggleId;
        const nextMastered = btn.dataset.mastered !== 'true';
        try {
          await window.ewApi.setMastered(id, nextMastered);
          showToast(nextMastered ? 'チェック済みにしました（今後通知されません）' : '学習中に戻しました');
        } catch (err) {
          showToast(err.message || '更新に失敗しました', true);
        }
      });
    });

    // Pronunciation
    root.querySelectorAll('[data-speak-text]').forEach((btn) => {
      btn.addEventListener('click', () => {
        speakWord(btn.dataset.speakText);
      });
    });

    // Inline edit
    root.querySelectorAll('[data-edit-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        ui.editingId = btn.dataset.editId;
        render();
      });
    });

    root.querySelector('[data-cancel-edit]')?.addEventListener('click', () => {
      ui.editingId = null;
      render();
    });

    root.querySelector('[data-edit-form]')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = e.currentTarget;
      const id = form.dataset.editForm;
      const word = form.elements.word.value;
      const meaning = form.elements.meaning.value;
      try {
        await window.ewApi.updateWord(id, word, meaning);
        ui.editingId = null;
        showToast('単語を更新しました');
      } catch (err) {
        showToast(err.message || '更新に失敗しました', true);
      }
    });

    // Delete word
    root.querySelectorAll('[data-delete-id]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.deleteId;
        try {
          await window.ewApi.deleteWord(id);
          showToast('単語を削除しました');
        } catch (err) {
          showToast(err.message || '削除に失敗しました', true);
        }
      });
    });

    // Settings form
    root.querySelector('#settings-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const notify_start_hour = Number(root.querySelector('#setting-start').value);
      const notify_end_hour = Number(root.querySelector('#setting-end').value);
      const words_per_batch = Number(root.querySelector('#setting-count').value);
      try {
        await window.ewApi.updateSettings({
          notify_start_hour,
          notify_end_hour,
          words_per_batch,
        });
        showToast('通知設定を保存しました');
      } catch (err) {
        showToast(err.message || '設定の保存に失敗しました', true);
      }
    });

    root.querySelector('#toggle-pause-btn')?.addEventListener('click', async () => {
      try {
        const nextPaused = !state.settings.is_paused;
        await window.ewApi.updateSettings({ is_paused: nextPaused });
        showToast(nextPaused ? '通知を一時停止しました' : '通知を再開しました');
      } catch (err) {
        showToast(err.message || '更新に失敗しました', true);
      }
    });

    // Supabase auth
    root.querySelector('#supabase-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const submitBtn = e.currentTarget.querySelector('button[type="submit"]');
      submitBtn.disabled = true;
      try {
        await window.ewApi.connectSupabase({
          supabaseUrl: root.querySelector('#sb-url').value,
          supabaseAnonKey: root.querySelector('#sb-key').value,
          email: root.querySelector('#sb-email').value,
          password: root.querySelector('#sb-password').value,
        });
        showToast('Supabase に接続しました！');
      } catch (err) {
        showToast(err.message || '接続に失敗しました', true);
      } finally {
        submitBtn.disabled = false;
      }
    });

    root.querySelector('#disconnect-supabase-btn')?.addEventListener('click', async () => {
      await window.ewApi.disconnectSupabase();
      showToast('ログアウトし、ローカルモードに切り替えました');
    });

    root.querySelector('#refresh-cloud-btn')?.addEventListener('click', async () => {
      await window.ewApi.refreshCloud();
      showToast('クラウドと再同期しました');
    });

    root.querySelector('#migrate-local-btn')?.addEventListener('click', async () => {
      try {
        const res = await window.ewApi.migrateLocalWords();
        showToast(`${res.migrated}件の単語を Supabase へ移行しました`);
      } catch (err) {
        showToast(err.message || '移行に失敗しました', true);
      }
    });

    root.querySelector('#export-backup-btn')?.addEventListener('click', async () => {
      const res = await window.ewApi.exportBackup();
      if (res?.saved) {
        showToast('JSONバックアップを保存しました');
      }
    });
  };

  window.ewApi.onStateChanged((nextState) => {
    state = nextState;
    // 入力中のフォーカスを奪わないため、編集中・検索中・入力フォームにフォーカスがない場合のみ再描画、
    // ただし検索やチェック後の更新は即時反映したいので activeElement が入力欄のときだけ値を保持する
    const activeEl = document.activeElement;
    const preserveInput =
      activeEl &&
      (activeEl.id === 'input-word' ||
        activeEl.id === 'input-meaning' ||
        activeEl.id === 'bulk-textarea' ||
        activeEl.id === 'sb-url' ||
        activeEl.id === 'sb-key' ||
        activeEl.id === 'sb-email' ||
        activeEl.id === 'sb-password');

    if (!preserveInput) {
      render();
    }
  });

  window.ewApi.onManagerTab((tab) => {
    if (tab && tab !== ui.tab) {
      ui.tab = tab;
      render();
    }
  });

  render();
}
