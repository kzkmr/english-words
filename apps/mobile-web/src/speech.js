// 英単語の発音（OS 内蔵の音声合成 = Web Speech API。無料・APIキー不要・オフライン可）
// ※ apps/desktop/src/renderer/speech.js と同じ内容。変更時は両方そろえること。

const SPEECH_LANG = 'en-US';
const SPEECH_RATE = 0.9;

// macOS / iOS には「Bad News」「Bubbles」などの効果音的な声も含まれるため、普通の声を優先して選ぶ
const PREFERRED_VOICE_NAMES = ['Samantha', 'Alex', 'Ava', 'Allison', 'Susan', 'Tom'];

export const SPEAKER_SVG = `<svg class="speak-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
  <path d="M2.5 6h2.2L8 3.2v9.6L4.7 10H2.5z" fill="currentColor"/>
  <path d="M10.6 5.6a3.4 3.4 0 0 1 0 4.8M12.4 3.8a6 6 0 0 1 0 8.4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
</svg>`;

let cachedVoice = null;
let currentUtterance = null; // 再生中に GC されてイベントが届かなくなるのを防ぐため参照を保持

function isSpeechSupported() {
  return typeof window !== 'undefined' && 'speechSynthesis' in window && 'SpeechSynthesisUtterance' in window;
}

function pickVoice() {
  const voices = window.speechSynthesis
    .getVoices()
    .filter((v) => v.lang.replace('_', '-').toLowerCase() === SPEECH_LANG.toLowerCase());

  for (const name of PREFERRED_VOICE_NAMES) {
    const voice = voices.find((v) => v.name === name || v.name.startsWith(`${name} (`));
    if (voice) return voice;
  }
  // 見つからなければ声は指定せず、lang から OS 既定の英語の声に任せる
  return null;
}

function refreshVoice() {
  cachedVoice = pickVoice();
}

if (isSpeechSupported()) {
  // 声の一覧は非同期で読み込まれることがあるため、読み込み完了時にも選び直す
  refreshVoice();
  window.speechSynthesis.addEventListener?.('voiceschanged', refreshVoice);
}

/**
 * 英単語を読み上げる。iOS はユーザー操作（タップ）の処理内で呼ぶ必要がある。
 * @returns {boolean} 読み上げを開始できたか（非対応環境・空文字は false）
 */
export function speakWord(text) {
  const value = String(text ?? '').trim();
  if (!value || !isSpeechSupported()) return false;

  const synth = window.speechSynthesis;
  // 連続クリック時は前の読み上げを止めてから新しい単語を読む
  if (synth.speaking || synth.pending) {
    synth.cancel();
  }

  if (!cachedVoice) refreshVoice();

  const utterance = new SpeechSynthesisUtterance(value);
  utterance.lang = SPEECH_LANG;
  utterance.rate = SPEECH_RATE;
  if (cachedVoice) utterance.voice = cachedVoice;
  utterance.onend = () => {
    if (currentUtterance === utterance) currentUtterance = null;
  };

  currentUtterance = utterance;
  synth.speak(utterance);
  return true;
}
