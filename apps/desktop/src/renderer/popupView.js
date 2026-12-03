import { SPEAKER_SVG, speakWord } from './speech.js';

const CHECK_SVG = `<svg width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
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

function formatBatchTime(isoString) {
  if (!isoString) return '';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
}

export async function mountPopupView(root) {
  document.body.className = 'mode-popup';

  // 枠組みと「×」ボタンは1回だけ生成し、バッチ更新で再構築しない（クリック取りこぼし防止）
  root.innerHTML = `
    <div class="popup-shell" id="popup-shell">
      <section class="popup-card" id="popup-card" aria-label="英単語リマインダー">
        <header class="popup-header">
          <div class="popup-brand">
            <span class="popup-icon">En</span>
            <span class="popup-title">English Words</span>
            <span class="popup-time" id="popup-time"></span>
          </div>
          <button type="button" class="popup-close" id="popup-close" title="閉じる" aria-label="閉じる">×</button>
        </header>
        <div id="popup-body"></div>
        <footer class="popup-footer">
          <span id="popup-status"></span>
          <button type="button" class="popup-link" id="popup-open-manager">単語を管理</button>
        </footer>
      </section>
    </div>
  `;

  const shellEl = root.querySelector('#popup-shell');
  const cardEl = root.querySelector('#popup-card');
  const timeEl = root.querySelector('#popup-time');
  const bodyEl = root.querySelector('#popup-body');
  const statusEl = root.querySelector('#popup-status');
  const closeBtn = root.querySelector('#popup-close');
  const openManagerBtn = root.querySelector('#popup-open-manager');

  let currentBatch = await window.ewApi.getPopupBatch();
  let lastBatchId = currentBatch?.id || null;

  closeBtn.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    window.ewApi.closePopup();
  });

  openManagerBtn.addEventListener('click', () => {
    window.ewApi.openManager('words');
  });

  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      window.ewApi.closePopup();
    }
  });

  bodyEl.addEventListener('click', async (event) => {
    const speakBtn = event.target.closest('[data-action="speak"]');
    if (speakBtn) {
      speakWord(speakBtn.dataset.speakText);
      return;
    }

    const btn = event.target.closest('[data-action="toggle"]');
    if (!btn) return;

    const id = btn.dataset.id;
    const currentlyMastered = btn.dataset.mastered === 'true';
    const nextMastered = !currentlyMastered;

    // Optimistic UI update
    currentBatch = {
      ...currentBatch,
      words: (currentBatch?.words || []).map((w) =>
        w.id === id ? { ...w, is_mastered: nextMastered } : w,
      ),
    };
    renderContent(false);

    try {
      await window.ewApi.setMastered(id, nextMastered);
    } catch {
      currentBatch = await window.ewApi.getPopupBatch();
      renderContent(false);
    }
  });

  const renderContent = (animate = false) => {
    const words = currentBatch?.words || [];
    const remaining = words.filter((w) => !w.is_mastered).length;

    timeEl.textContent = formatBatchTime(currentBatch?.created_at);
    statusEl.textContent =
      remaining === 0 && words.length > 0
        ? 'すべてチェック済み！'
        : `未チェック ${remaining} / ${words.length}`;

    if (words.length > 0) {
      bodyEl.innerHTML = `
        <ul class="popup-list">
          ${words
            .map(
              (item) => `
                <li class="popup-item ${item.is_mastered ? 'is-mastered' : ''}" data-id="${escapeHtml(item.id)}">
                  <button
                    type="button"
                    class="popup-check"
                    data-action="toggle"
                    data-id="${escapeHtml(item.id)}"
                    data-mastered="${item.is_mastered ? 'true' : 'false'}"
                    aria-pressed="${item.is_mastered ? 'true' : 'false'}"
                    title="${item.is_mastered ? 'チェックを外す' : '覚えた（今後非表示）'}"
                  >${CHECK_SVG}</button>
                  <div class="popup-word-lines">
                    <div class="popup-word-en">
                      <button
                        type="button"
                        class="speak-btn"
                        data-action="speak"
                        data-speak-text="${escapeHtml(item.word)}"
                        title="${escapeHtml(item.word)}（クリックで発音）"
                      ><span class="speak-word">${escapeHtml(item.word)}</span>${SPEAKER_SVG}</button>
                    </div>
                    <div class="popup-word-ja" title="${escapeHtml(item.meaning)}">${escapeHtml(item.meaning)}</div>
                  </div>
                </li>
              `,
            )
            .join('')}
        </ul>
      `;
    } else {
      bodyEl.innerHTML = `<div class="empty-state">通知する単語がありません</div>`;
    }

    if (animate) {
      cardEl.classList.remove('is-entering');
      void cardEl.offsetWidth;
      cardEl.classList.add('is-entering');
    }

    requestAnimationFrame(() => {
      if (shellEl) {
        window.ewApi.resizePopup(Math.ceil(shellEl.getBoundingClientRect().height) + 4);
      }
    });
  };

  window.ewApi.onPopupBatch((batch) => {
    const isNewBatch = Boolean(batch?.id && batch.id !== lastBatchId);
    lastBatchId = batch?.id || lastBatchId;
    currentBatch = batch;
    renderContent(isNewBatch);
  });

  renderContent(false);
}
