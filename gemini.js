// Gemini for TurboWarp — Gemini API を手軽に使うカスタム拡張機能
// 使い方: TurboWarp エディタ → 拡張機能 → 「カスタム拡張機能」→ このファイルの URL を貼る
// または https://turbowarp.org/editor?extension=<このファイルのURL> を開く
// APIキーは https://aistudio.google.com/apikey で無料で取得できます(カード不要)。
// キーはブラウザの localStorage に保存されます(このブラウザだけ)。共有PCでは「保存したAPIキーを消す」ブロックで消せます。

(function (Scratch) {
  'use strict';

  // フォールバックするモデル一覧 (新しい順)。2.5系は2026年12月に廃止されるため含めない。
  var FALLBACK_MODELS = [
    'gemini-3.8-flash',
    'gemini-3.6-flash',
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite'
  ];
  var DEFAULT_MODEL = 'gemini-3.5-flash-lite';

  // 1分あたりの送信上限(くあの無料枠: 1分に10回)。
  var RATE_LIMIT_WINDOW_MS = 60000;
  var RATE_LIMIT_MAX = 10;

  // 記憶するやりとりは最大20往復(40件)まで。古いものから消える。
  var MAX_HISTORY_MESSAGES = 40;

  function storageGet(key) {
    try { return window.localStorage.getItem(key); } catch (e) { return null; }
  }
  function storageSet(key, value) {
    try { window.localStorage.setItem(key, value); } catch (e) { /* 保存できない環境ではメモリだけ使う */ }
  }
  function storageRemove(key) {
    try { window.localStorage.removeItem(key); } catch (e) { /* ignore */ }
  }

  class GeminiExtension {
    constructor() {
      this.apiKey = storageGet('gemini-api-key') || '';
      this.model = storageGet('gemini-model') || DEFAULT_MODEL;
      this.temperature = 0.7;
      this.lastAnswer = '';
      this.lastStatus = 'まだ何も聞いていません';
      // 1分に10回の制限の管理用。requestTimes: 直近60秒の送信時刻。limitUntil: 制限が終わる時刻(ms)。
      this.requestTimes = [];
      this.limitUntil = 0;
      // チャットの記憶(これまでのやりとり)。ブラウザに保存され、次回も使える。
      this.history = this.loadHistory();
    }

    getInfo() {
      return {
        id: 'kuaGemini',
        name: 'Gemini',
        color1: '#2b6cff',
        color2: '#1a4fd6',
        color3: '#1743ad',
        blocks: [
          {
            opcode: 'setApiKey',
            blockType: Scratch.BlockType.COMMAND,
            text: 'APIキーを [KEY] にする',
            arguments: {
              KEY: { type: Scratch.ArgumentType.STRING, defaultValue: '' }
            }
          },
          {
            opcode: 'clearApiKey',
            blockType: Scratch.BlockType.COMMAND,
            text: '保存したAPIキーを消す'
          },
          {
            opcode: 'setModel',
            blockType: Scratch.BlockType.COMMAND,
            text: 'モデルを [MODEL] にする',
            arguments: {
              MODEL: { type: Scratch.ArgumentType.STRING, defaultValue: DEFAULT_MODEL }
            }
          },
          {
            opcode: 'setTemperature',
            blockType: Scratch.BlockType.COMMAND,
            text: '創造性を [TEMP] にする (0=かため 1=自由)',
            arguments: {
              TEMP: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0.7 }
            }
          },
          {
            opcode: 'ask',
            blockType: Scratch.BlockType.REPORTER,
            text: 'Geminiに [PROMPT] と聞く',
            arguments: {
              PROMPT: { type: Scratch.ArgumentType.STRING, defaultValue: 'こんにちは' }
            }
          },
          {
            opcode: 'askWithSystem',
            blockType: Scratch.BlockType.REPORTER,
            text: 'Geminiに [PROMPT] と聞く (役割: [SYSTEM])',
            arguments: {
              PROMPT: { type: Scratch.ArgumentType.STRING, defaultValue: 'こんにちは' },
              SYSTEM: { type: Scratch.ArgumentType.STRING, defaultValue: 'あなたは親切なアシスタントです。短く答えてください。' }
            }
          },
          {
            opcode: 'getAnswer',
            blockType: Scratch.BlockType.REPORTER,
            text: 'Geminiの答え'
          },
          {
            opcode: 'getStatus',
            blockType: Scratch.BlockType.REPORTER,
            text: 'Geminiの状態'
          },
          {
            opcode: 'isReady',
            blockType: Scratch.BlockType.BOOLEAN,
            text: 'Geminiが使える?'
          },
          {
            opcode: 'getSecondsUntilLimitReset',
            blockType: Scratch.BlockType.REPORTER,
            text: '制限が終わるまであと何秒'
          },
          {
            opcode: 'isLimited',
            blockType: Scratch.BlockType.BOOLEAN,
            text: '制限中？'
          },
          {
            opcode: 'newChat',
            blockType: Scratch.BlockType.COMMAND,
            text: '新しいチャットを始める'
          },
          {
            opcode: 'getExchangeCount',
            blockType: Scratch.BlockType.REPORTER,
            text: 'チャットのやりとりの数'
          },
          {
            opcode: 'getChatHistory',
            blockType: Scratch.BlockType.REPORTER,
            text: 'チャットの履歴'
          }
        ]
      };
    }

    setApiKey(args) {
      this.apiKey = String(args.KEY || '').trim();
      storageSet('gemini-api-key', this.apiKey);
      this.lastStatus = this.apiKey ? 'APIキーを設定しました' : 'APIキーが空です';
    }

    clearApiKey() {
      this.apiKey = '';
      storageRemove('gemini-api-key');
      this.lastStatus = 'APIキーを消しました';
    }

    setModel(args) {
      this.model = String(args.MODEL || '').trim() || DEFAULT_MODEL;
      storageSet('gemini-model', this.model);
      this.lastStatus = 'モデルを ' + this.model + ' にしました';
    }

    setTemperature(args) {
      var t = Number(args.TEMP);
      if (isNaN(t)) t = 0.7;
      if (t < 0) t = 0;
      if (t > 1) t = 1;
      this.temperature = t;
      this.lastStatus = '創造性を ' + t + ' にしました';
    }

    getAnswer() {
      return this.lastAnswer;
    }

    getStatus() {
      return this.lastStatus;
    }

    isReady() {
      return this.apiKey.length > 0;
    }

    // 直近60秒の送信時刻だけ残す
    pruneRequestTimes() {
      var cutoff = Date.now() - RATE_LIMIT_WINDOW_MS;
      this.requestTimes = this.requestTimes.filter(function (t) { return t > cutoff; });
    }

    recordRequest() {
      this.pruneRequestTimes();
      this.requestTimes.push(Date.now());
    }

    // 429の返事から「何秒待てばいいか」を読む。Retry-After ヘッダ、error.details の RetryInfo、メッセージの順に探す。
    parseRetryDelaySeconds(res, data) {
      try {
        var h = res && res.headers && res.headers.get && res.headers.get('Retry-After');
        if (h) {
          var n = Number(h);
          if (!isNaN(n) && n > 0) return n;
          var d = Date.parse(h);
          if (!isNaN(d)) return Math.max(0, (d - Date.now()) / 1000);
        }
      } catch (e) { /* ヘッダが読めない環境もある */ }
      try {
        var details = (data && data.error && data.error.details) || [];
        for (var i = 0; i < details.length; i++) {
          var delay = details[i] && details[i].retryDelay;
          if (typeof delay === 'string') {
            var m = delay.match(/([\d.]+)\s*s/);
            if (m) return Number(m[1]);
          }
        }
        var msg = (data && data.error && data.error.message) || '';
        var mm = String(msg).match(/retry in ([\d.]+)\s*s/i);
        if (mm) return Number(mm[1]);
      } catch (e) { /* ignore */ }
      return null;
    }

    // 制限が終わるまであと何秒か(0=制限なし)。
    getSecondsUntilLimitReset() {
      var now = Date.now();
      var until = 0;
      if (this.limitUntil > now) until = this.limitUntil;
      this.pruneRequestTimes();
      if (this.requestTimes.length >= RATE_LIMIT_MAX) {
        var windowUntil = this.requestTimes[0] + RATE_LIMIT_WINDOW_MS;
        if (windowUntil > until) until = windowUntil;
      }
      if (until <= now) return 0;
      return Math.ceil((until - now) / 1000);
    }

    isLimited() {
      return this.getSecondsUntilLimitReset() > 0;
    }

    // 記憶の読み込み・保存
    loadHistory() {
      try {
        var raw = storageGet('gemini-chat-history');
        if (!raw) return [];
        var h = JSON.parse(raw);
        if (!Array.isArray(h)) return [];
        return h.filter(function (m) {
          return m && (m.role === 'user' || m.role === 'model') && Array.isArray(m.parts);
        }).slice(-MAX_HISTORY_MESSAGES);
      } catch (e) { return []; }
    }

    saveHistory() {
      try { storageSet('gemini-chat-history', JSON.stringify(this.history)); } catch (e) { /* 保存できなくても動く */ }
    }

    addToHistory(prompt, answer) {
      this.history.push({ role: 'user', parts: [{ text: prompt }] });
      this.history.push({ role: 'model', parts: [{ text: answer }] });
      if (this.history.length > MAX_HISTORY_MESSAGES) {
        this.history = this.history.slice(-MAX_HISTORY_MESSAGES);
      }
      this.saveHistory();
    }

    // 新しいチャット: 記憶をすべて消す
    newChat() {
      this.history = [];
      storageRemove('gemini-chat-history');
      this.lastStatus = '新しいチャットを始めました';
    }

    getExchangeCount() {
      return Math.floor(this.history.length / 2);
    }

    getChatHistory() {
      return this.history.map(function (m) {
        return (m.role === 'user' ? 'あなた: ' : 'Gemini: ') + m.parts.map(function (p) { return p.text || ''; }).join('');
      }).join('\n');
    }

    // モデル一覧(設定したモデルを先頭に)を順に試す。404(モデル未発見)のときだけ次へ進む。
    askGemini(prompt, systemInstruction) {
      var self = this;
      if (!this.apiKey) {
        this.lastStatus = 'APIキーが設定されていません';
        return Promise.resolve('APIキーが設定されていません。「APIキーを…にする」ブロックでキーを入れてください。');
      }
      var models = [this.model];
      FALLBACK_MODELS.forEach(function (m) {
        if (models.indexOf(m) === -1) models.push(m);
      });
      var index = 0;
      var lastError = '';

      function tryNext() {
        if (index >= models.length) {
          self.lastStatus = lastError;
          return 'エラー: ' + lastError;
        }
        var model = models[index++];
        // 記憶(これまでのやりとり)を一緒に送る。Geminiは1回ごとに忘れるので、履歴を送ることで覚えているように見せる。
        var contents = self.history.slice();
        contents.push({ role: 'user', parts: [{ text: prompt }] });
        var body = {
          contents: contents,
          generationConfig: {
            temperature: self.temperature,
            maxOutputTokens: 1024
          }
        };
        if (systemInstruction) {
          body.systemInstruction = { parts: [{ text: systemInstruction }] };
        }
        // 送信時刻を記録(1分10回の制限のカウント用)。
        self.recordRequest();
        // APIキーはURLではなく x-goog-api-key ヘッダで送る(2026年5月以降の新しいキーは認証キー)。
        return fetch('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': self.apiKey
          },
          body: JSON.stringify(body)
        }).then(function (res) {
          return res.json().then(function (data) {
            if (res.status === 404) {
              lastError = 'モデル ' + model + ' が見つかりません';
              return tryNext();
            }
            if (!res.ok) {
              var msg = (data && data.error && data.error.message) || ('HTTP ' + res.status);
              if (res.status === 400) lastError = 'リクエストが無効です: ' + msg;
              else if (res.status === 403) lastError = 'APIキーが使えません: ' + msg;
              else if (res.status === 429) {
                // APIの返事から「あと何秒待てばいいか」を読む。書いてなければ60秒とみなす。
                var retrySec = self.parseRetryDelaySeconds(res, data);
                if (retrySec == null || retrySec <= 0) retrySec = 60;
                self.limitUntil = Date.now() + retrySec * 1000;
                lastError = '無料枠の上限です。あと約' + Math.ceil(retrySec) + '秒で使えます';
              }
              else lastError = msg;
              self.lastStatus = lastError;
              return 'エラー: ' + lastError;
            }
            var parts = (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
            var text = parts.map(function (p) { return p.text || ''; }).join('');
            if (!text) {
              self.lastStatus = 'Geminiから空の返事が来ました';
              return 'Geminiから空の返事が来ました';
            }
            self.lastAnswer = text;
            self.limitUntil = 0;
            // 答えを記憶に残す(エラーは残さない)。
            self.addToHistory(prompt, text);
            self.lastStatus = 'OK (' + model + '・記憶 ' + self.getExchangeCount() + ' 回分)';
            return text;
          });
        }).catch(function (e) {
          lastError = '通信に失敗しました: ' + (e && e.message ? e.message : e);
          self.lastStatus = lastError;
          return 'エラー: ' + lastError;
        });
      }

      return tryNext();
    }

    ask(args) {
      return this.askGemini(String(args.PROMPT || ''), null);
    }

    askWithSystem(args) {
      return this.askGemini(String(args.PROMPT || ''), String(args.SYSTEM || ''));
    }
  }

  Scratch.extensions.register(new GeminiExtension());
})(Scratch);
