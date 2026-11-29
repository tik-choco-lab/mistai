import { defineMessages } from './types.js'
import { REMOTE_ERROR_MESSAGES } from '../../messages.js'

function remoteErrors(locale: keyof typeof REMOTE_ERROR_MESSAGES) {
  const messages = REMOTE_ERROR_MESSAGES[locale]
  return {
    'network-error-unsupported-service': messages.UNSUPPORTED_SERVICE,
    'network-error-model-not-shared': messages.MODEL_NOT_SHARED,
    'network-error-forbidden': messages.FORBIDDEN,
    'network-error-usage-limit-exceeded': messages.USAGE_LIMIT_EXCEEDED,
    'network-error-unsupported-path': messages.UNSUPPORTED_PATH,
    'network-error-request-rejected': messages.REQUEST_REJECTED,
    'network-error-request-too-large': messages.REQUEST_TOO_LARGE,
  }
}

// App shell (top bar, tabs), settings frame, and speech errors.
export const appMessages = defineMessages({
  en: {
    ...remoteErrors('en'),
    'tab-translate': 'Translate',
    'tab-kanji': 'Kanji',
    'tab-transcribe': 'Transcribe',
    'tab-reply': 'Reply',
    history: 'History',
    'open-lingo': 'Open TC Lingo',
    settings: 'Settings',
    'theme-dark': 'Dark mode',
    'theme-light': 'Light mode',
    'close-settings': 'Close settings',
    'ui-language': 'Language (native)',
    'settings-tab-connection': 'Connections',
    'settings-tab-tasks': 'Tasks',
    'settings-tab-sharing': 'Sharing',
    'stt-not-configured':
      'Set an STT base URL and model, or enable the network STT engine with a Room ID, before transcribing audio files.',
    'stt-transcription-failed': 'Transcription failed.',
    'stt-mic-denied': 'Microphone access was denied.',
    'stt-recognition-error': 'Speech recognition error.',
    'stt-browser-network-error':
      "The browser's built-in speech recognition could not reach its cloud speech service. Some browsers (e.g. Brave) do not ship this feature at all — use Chrome/Edge, or set up an STT model in Settings → TTS/STT.",
    'stt-fallback-hint':
      'No STT connection/model is configured, so the browser recognizer was used instead — check Settings → TTS/STT.',
    'stt-browser-file-unsupported':
      'Browser speech recognition only works live from the microphone; switch the STT engine to API or Network to transcribe an audio file.',
  },
  ja: {
    ...remoteErrors('ja'),
    'tab-translate': '翻訳',
    'tab-kanji': '漢字',
    'tab-transcribe': '文字起こし',
    'tab-reply': '返信',
    history: '履歴',
    'open-lingo': 'TC Lingoを開く',
    settings: '設定',
    'theme-dark': 'ダークモード',
    'theme-light': 'ライトモード',
    'close-settings': '設定を閉じる',
    'ui-language': '言語（母語）',
    'settings-tab-connection': '接続先',
    'settings-tab-tasks': 'タスク',
    'settings-tab-sharing': '提供',
    'stt-not-configured':
      '音声ファイルを文字起こしするには、STT の base URL とモデルを設定するか、Room ID を設定してネットワーク STT エンジンを有効にしてください。',
    'stt-transcription-failed': '文字起こしに失敗しました。',
    'stt-mic-denied': 'マイクの使用が許可されませんでした。',
    'stt-recognition-error': '音声認識エラーが発生しました。',
    'stt-browser-network-error':
      'ブラウザ内蔵の音声認識がクラウド音声サービスに接続できませんでした。一部のブラウザ（Brave など）はこの機能自体を搭載していません。Chrome/Edge を使うか、設定の TTS/STT で STT モデルを設定してください。',
    'stt-fallback-hint':
      'STT の接続先/モデルが未設定のためブラウザ音声認識を使用しました。設定の TTS/STT タブを確認してください。',
    'stt-browser-file-unsupported':
      'ブラウザの音声認識はマイクからのライブ入力のみ対応しています。音声ファイルを文字起こしするには、STTエンジンをAPIまたはネットワークに切り替えてください。',
  },
  'zh-CN': {
    ...remoteErrors('zh-CN'),
    'tab-translate': '翻译',
    'tab-kanji': '汉字',
    'tab-transcribe': '语音转写',
    'tab-reply': '回复',
    history: '历史记录',
    'open-lingo': '打开 TC Lingo',
    settings: '设置',
    'theme-dark': '深色模式',
    'theme-light': '浅色模式',
    'close-settings': '关闭设置',
    'ui-language': '语言（母语）',
    'settings-tab-connection': '连接',
    'settings-tab-tasks': '任务',
    'settings-tab-sharing': '共享',
    'stt-not-configured': '请先设置 STT 的 base URL 和模型，或使用 Room ID 启用网络 STT 引擎，然后再转写音频文件。',
    'stt-transcription-failed': '转写失败。',
    'stt-mic-denied': '麦克风访问被拒绝。',
    'stt-recognition-error': '语音识别出错。',
    'stt-browser-network-error':
      '浏览器内置语音识别无法连接其云端语音服务。部分浏览器（如 Brave）根本不提供此功能——请改用 Chrome/Edge，或在设置的 TTS/STT 中配置 STT 模型。',
    'stt-fallback-hint': '未设置 STT 的连接/模型，因此改用了浏览器语音识别。请检查设置中的 TTS/STT 标签页。',
    'stt-browser-file-unsupported': '浏览器语音识别仅支持通过麦克风实时输入。要转写音频文件，请将 STT 引擎切换为 API 或网络。',
  },
  'zh-TW': {
    ...remoteErrors('zh-TW'),
    'tab-translate': '翻譯',
    'tab-kanji': '漢字',
    'tab-transcribe': '語音轉寫',
    'tab-reply': '回覆',
    history: '歷史紀錄',
    'open-lingo': '開啟 TC Lingo',
    settings: '設定',
    'theme-dark': '深色模式',
    'theme-light': '淺色模式',
    'close-settings': '關閉設定',
    'ui-language': '語言（母語）',
    'settings-tab-connection': '連線',
    'settings-tab-tasks': '任務',
    'settings-tab-sharing': '分享',
    'stt-not-configured': '請先設定 STT 的 base URL 與模型，或使用 Room ID 啟用網路 STT 引擎，然後再轉寫音訊檔案。',
    'stt-transcription-failed': '轉寫失敗。',
    'stt-mic-denied': '麥克風存取遭拒。',
    'stt-recognition-error': '語音辨識發生錯誤。',
    'stt-browser-network-error':
      '瀏覽器內建語音辨識無法連線其雲端語音服務。部分瀏覽器（如 Brave）根本不提供此功能——請改用 Chrome/Edge，或在設定的 TTS/STT 中設定 STT 模型。',
    'stt-fallback-hint': '未設定 STT 的連線/模型，因此改用了瀏覽器語音辨識。請檢查設定中的 TTS/STT 分頁。',
    'stt-browser-file-unsupported': '瀏覽器語音辨識僅支援透過麥克風即時輸入。要轉寫音訊檔案，請將 STT 引擎切換為 API 或網路。',
  },
})
