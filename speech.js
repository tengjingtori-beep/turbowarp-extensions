// 音声認識 for TurboWarp v2 — Gemini API で音声を文字にするカスタム拡張機能
// 使い方: TurboWarp エディタ → 拡張機能 → 「カスタム拡張機能」→ このファイルの URL を貼る
// 例: http://localhost:8000/speech.js (くあのパソコンの常設サーバー)
// GeminiのAPIキーを使います(Gemini拡張機能と同じキー)。キーは https://aistudio.google.com/apikey で無料で取得できます。
// 高精度にするために、音声をGeminiに送って書き起こします(ブラウザ内蔵の音声認識より正確で、TurboWarpアプリでも動きます)。
// 音声は16kHzモノラルWAVに変換して送ります。1回の聞き取りは最大60秒です。
//
// v2の新機能:
// ・認識してほしい言葉を自由に設定できる(「認識する言葉を…にする」)。言った言葉を調べるブロック付き。
// ・「言い終わったとき」(ハットブロック): しゃべり終わって無音が続いたら自動で文字にして、スクリプトが走る。
// ・「どこまで行ったか」: 「聞き取りの進み具合」(秒)と「聞き取りの進み具合 %」で、録音の進み具合が分かる。
// ・スマホ対応: iPhone/Androidのブラウザや、アプリ化したプロジェクトでも使える。
//   必要なのはインターネット(Gemini)とマイクの許可だけ。iPhoneのSafariでも動くように作ってある。
//   スマホで使うときは、このファイルにスマホから届くURLで読み込むこと(例: GitHub+jsDelivrの公開URL)。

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

  // 1回の聞き取りは最大60秒まで。
  var MAX_LISTEN_SECONDS = 60;
  // 書き起こし専用の指示。余計な説明を返さないようにする。
  var TRANSCRIBE_PROMPT = 'この音声を正確に書き起こしてください。書き起こした文字だけを返してください。説明や注釈は不要です。';

  // 無音で「言い終わった」と判断する条件
  var SPEECH_THRESHOLD = 0.03;   // これより大きい音量 = しゃべっている
  var SILENCE_THRESHOLD = 0.015; // これより小さい音量 = 無音
  var SILENCE_MS = 1200;         // 無音がこれだけ続いたら「言い終わった」
  var MIN_LISTEN_MS = 1000;      // 聞き始めてこれだけ経たないと無音判定しない

  function storageGet(key) {
    try { return window.localStorage.getItem(key); } catch (e) { return null; }
  }
  function storageSet(key, value) {
    try { window.localStorage.setItem(key, value); } catch (e) { /* 保存できない環境ではメモリだけ使う */ }
  }

  class SpeechExtension {
    constructor() {
      this.apiKey = storageGet('gemini-api-key') || '';
      this.lastTranscript = '';
      this.lastStatus = 'まだ何も聞いていません';
      this.listening = false;
      this.mediaRecorder = null;
      this.chunks = [];
      this.stream = null;

      // v2: 認識してほしい言葉(自由に設定できる)
      this.targetWords = [];
      try {
        var saved = storageGet('kua-speech-target-words');
        if (saved) this.targetWords = JSON.parse(saved);
      } catch (e) { this.targetWords = []; }
      this.matchedWord = '';

      // v2: 「言い終わった」と「どこまで行ったか」
      this.listenStartTime = 0;
      this.maxListenSeconds = MAX_LISTEN_SECONDS;
      this.lastListenSeconds = 0;
      this.speechFinished = false;   // ハットブロック用(1回だけtrueを返す)
      this.finishedSpeaking = false; // 「言い終わった？」用(次の聞き取りまでtrueのまま)
      this.audioCtx = null;
      this.analyser = null;
      this.volumeCheckInterval = null;
      this.hadSpeech = false;
      this.silenceStart = 0;
      this.lastVolume = 0;
    }

    getInfo() {
      return {
        id: 'kuaSpeech',
        name: '音声認識',
        color1: '#7c3aed',
        color2: '#5b21b6',
        color3: '#4c1d95',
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
            opcode: 'canUseMic',
            blockType: Scratch.BlockType.BOOLEAN,
            text: 'マイクが使える？'
          },
          {
            opcode: 'startListening',
            blockType: Scratch.BlockType.COMMAND,
            text: '聞き取りを始める'
          },
          {
            opcode: 'stopAndTranscribe',
            blockType: Scratch.BlockType.REPORTER,
            text: '聞き取りを止めて文字にする'
          },
          {
            opcode: 'listenForSeconds',
            blockType: Scratch.BlockType.REPORTER,
            text: '[SECONDS] 秒だけ聞いて文字にする',
            arguments: {
              SECONDS: { type: Scratch.ArgumentType.NUMBER, defaultValue: 5 }
            }
          },
          {
            opcode: 'whenSpeechFinished',
            blockType: Scratch.BlockType.HAT,
            text: '言い終わったとき'
          },
          {
            opcode: 'hasFinishedSpeaking',
            blockType: Scratch.BlockType.BOOLEAN,
            text: '言い終わった？'
          },
          {
            opcode: 'setTargetWords',
            blockType: Scratch.BlockType.COMMAND,
            text: '認識する言葉を [WORDS] にする',
            arguments: {
              WORDS: { type: Scratch.ArgumentType.STRING, defaultValue: 'ジャンプ,止まれ' }
            }
          },
          {
            opcode: 'addTargetWord',
            blockType: Scratch.BlockType.COMMAND,
            text: '認識する言葉に [WORD] を追加する',
            arguments: {
              WORD: { type: Scratch.ArgumentType.STRING, defaultValue: '右' }
            }
          },
          {
            opcode: 'getTargetWords',
            blockType: Scratch.BlockType.REPORTER,
            text: '認識する言葉'
          },
          {
            opcode: 'saidWord',
            blockType: Scratch.BlockType.BOOLEAN,
            text: '[WORD] と言った？',
            arguments: {
              WORD: { type: Scratch.ArgumentType.STRING, defaultValue: 'ジャンプ' }
            }
          },
          {
            opcode: 'getMatchedWord',
            blockType: Scratch.BlockType.REPORTER,
            text: '言った言葉'
          },
          {
            opcode: 'getTranscript',
            blockType: Scratch.BlockType.REPORTER,
            text: '聞き取った文字'
          },
          {
            opcode: 'getStatus',
            blockType: Scratch.BlockType.REPORTER,
            text: '音声認識の状態'
          },
          {
            opcode: 'isListening',
            blockType: Scratch.BlockType.BOOLEAN,
            text: '聞き取り中？'
          },
          {
            opcode: 'getProgressSeconds',
            blockType: Scratch.BlockType.REPORTER,
            text: '聞き取りの進み具合'
          },
          {
            opcode: 'getProgressPercent',
            blockType: Scratch.BlockType.REPORTER,
            text: '聞き取りの進み具合 %'
          }
        ]
      };
    }

    setApiKey(args) {
      this.apiKey = String(args.KEY || '').trim();
      storageSet('gemini-api-key', this.apiKey);
      this.lastStatus = this.apiKey ? 'APIキーを設定しました' : 'APIキーが空です';
    }

    // スマホでもマイクが使えるか(ブラウザがマイクに対応しているか)
    canUseMic() {
      return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
    }

    getTranscript() {
      return this.lastTranscript;
    }

    getStatus() {
      return this.lastStatus;
    }

    isListening() {
      return this.listening;
    }

    // ── 認識してほしい言葉(自由に設定できる) ──

    saveTargetWords() {
      storageSet('kua-speech-target-words', JSON.stringify(this.targetWords));
    }

    // 「ジャンプ,止まれ,右」のようにカンマ(、や空白でもOK)で区切って設定する
    setTargetWords(args) {
      var raw = String(args.WORDS || '');
      var words = raw.split(/[,、\n]+/).map(function (w) { return w.trim(); }).filter(function (w) { return w.length > 0; });
      this.targetWords = words;
      this.saveTargetWords();
      this.matchedWord = '';
      this.lastStatus = words.length ? '認識する言葉: ' + words.join(', ') : '認識する言葉を消しました';
    }

    addTargetWord(args) {
      var word = String(args.WORD || '').trim();
      if (!word) return;
      if (this.targetWords.indexOf(word) === -1) this.targetWords.push(word);
      this.saveTargetWords();
      this.lastStatus = '認識する言葉: ' + this.targetWords.join(', ');
    }

    getTargetWords() {
      return this.targetWords.length ? this.targetWords.join(', ') : '（未設定）';
    }

    // 聞き取った文字の中に [WORD] が入っているか
    saidWord(args) {
      var word = String(args.WORD || '').trim();
      if (!word) return false;
      var text = (this.lastTranscript || '').replace(/\s+/g, '').toLowerCase();
      var w = word.replace(/\s+/g, '').toLowerCase();
      return text.indexOf(w) !== -1;
    }

    // 設定した言葉のうち、実際に言われたもの(なければ空文字)
    getMatchedWord() {
      return this.matchedWord;
    }

    // 書き起こしのあと、設定した言葉のどれが入っていたか調べる
    updateMatchedWord() {
      this.matchedWord = '';
      var text = (this.lastTranscript || '').replace(/\s+/g, '').toLowerCase();
      for (var i = 0; i < this.targetWords.length; i++) {
        var w = this.targetWords[i].replace(/\s+/g, '').toLowerCase();
        if (w && text.indexOf(w) !== -1) { this.matchedWord = this.targetWords[i]; return; }
      }
    }

    // ── 「言い終わった」と「どこまで行ったか」 ──

    // ハットブロック: 言い終わって文字になったとき1回だけtrueを返す
    whenSpeechFinished() {
      if (this.speechFinished) {
        this.speechFinished = false;
        return true;
      }
      return false;
    }

    // 言い終わったか(次の聞き取りを始めるまでtrueのまま)
    hasFinishedSpeaking() {
      return this.finishedSpeaking;
    }

    // どこまで行ったか: 録音した秒数(聞き取り中は今までの秒数、止めたあとは最後の秒数)
    getProgressSeconds() {
      if (this.listening && this.listenStartTime) {
        return Math.round(((Date.now() - this.listenStartTime) / 1000) * 10) / 10;
      }
      return this.lastListenSeconds || 0;
    }

    // どこまで行ったか: 進み具合を%(0〜100)。「N秒だけ聞く」のときはN秒に対する割合。
    getProgressPercent() {
      var max = this.maxListenSeconds || MAX_LISTEN_SECONDS;
      var sec = this.getProgressSeconds();
      var pct = Math.round((sec / max) * 100);
      if (pct > 100) pct = 100;
      if (pct < 0) pct = 0;
      return pct;
    }

    // ── 録音と無音検出 ──

    // マイクを借りて録音を始める(中身は _beginListen)
    async startListening() {
      await this._beginListen(MAX_LISTEN_SECONDS);
    }

    async _beginListen(maxSeconds) {
      if (this.listening) return;
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        this.lastStatus = 'この環境ではマイクが使えません';
        return;
      }
      try {
        this.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        this.chunks = [];
        this.mediaRecorder = new MediaRecorder(this.stream);
        var self = this;
        this.mediaRecorder.ondataavailable = function (e) {
          if (e.data && e.data.size) self.chunks.push(e.data);
        };
        this.mediaRecorder.start();
        this.listening = true;
        this.maxListenSeconds = maxSeconds;
        this.listenStartTime = Date.now();
        this.lastListenSeconds = 0;
        this.finishedSpeaking = false;
        this.speechFinished = false;
        this.matchedWord = '';
        this.lastStatus = '聞き取り中です';
        this.setupVolumeCheck();
      } catch (e) {
        this.lastStatus = 'マイクが使えません: ' + (e && e.message ? e.message : e);
      }
    }

    // 無音を測るための仕組み(音量を100ミリ秒ごとに見る)
    setupVolumeCheck() {
      var self = this;
      try {
        var AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        this.audioCtx = new AudioCtx();
        // iPhoneのSafariでは音声が止まった状態で始まるので、動かす
        if (this.audioCtx.state === 'suspended') { this.audioCtx.resume(); }
        var source = this.audioCtx.createMediaStreamSource(this.stream);
        this.analyser = this.audioCtx.createAnalyser();
        this.analyser.fftSize = 512;
        source.connect(this.analyser);
        this.hadSpeech = false;
        this.silenceStart = 0;
        this.volumeCheckInterval = setInterval(function () { self.checkVolume(); }, 100);
      } catch (e) { /* 無音検出が使えない環境ではスキップする */ }
    }

    checkVolume() {
      if (!this.analyser || !this.listening) return;
      var data = new Uint8Array(this.analyser.fftSize);
      this.analyser.getByteTimeDomainData(data);
      var sum = 0;
      for (var i = 0; i < data.length; i++) {
        var v = (data[i] - 128) / 128;
        sum += v * v;
      }
      var rms = Math.sqrt(sum / data.length);
      this.lastVolume = rms;
      var elapsedMs = Date.now() - this.listenStartTime;
      if (rms > SPEECH_THRESHOLD) {
        this.hadSpeech = true;
        this.silenceStart = 0;
      } else if (rms < SILENCE_THRESHOLD) {
        if (this.hadSpeech && elapsedMs >= MIN_LISTEN_MS) {
          if (!this.silenceStart) this.silenceStart = Date.now();
          if (Date.now() - this.silenceStart >= SILENCE_MS) {
            this.onSpeechFinished();
          }
        }
      } else {
        this.silenceStart = 0;
      }
    }

    clearVolumeCheck() {
      if (this.volumeCheckInterval) { clearInterval(this.volumeCheckInterval); this.volumeCheckInterval = null; }
      if (this.audioCtx) {
        try { this.audioCtx.close(); } catch (e) { /* ignore */ }
        this.audioCtx = null;
      }
      this.analyser = null;
    }

    // 無音が続いて「言い終わった」と判断したとき: 自動で止めて文字にする
    onSpeechFinished() {
      var self = this;
      this.clearVolumeCheck();
      if (!this.listening) return;
      this.stopAndTranscribe().then(function () {
        self.finishedSpeaking = true;
        self.speechFinished = true;
      });
    }

    // 録音を止めて音声データを返す
    stopRecording() {
      var self = this;
      return new Promise(function (resolve) {
        if (!self.mediaRecorder || !self.listening) { resolve(null); return; }
        if (self.listenStartTime) {
          self.lastListenSeconds = Math.round(((Date.now() - self.listenStartTime) / 1000) * 10) / 10;
        }
        self.clearVolumeCheck();
        self.mediaRecorder.onstop = function () {
          self.listening = false;
          if (self.stream) {
            self.stream.getTracks().forEach(function (t) { t.stop(); });
            self.stream = null;
          }
          resolve(new Blob(self.chunks, { type: self.mediaRecorder.mimeType || 'audio/webm' }));
        };
        try { self.mediaRecorder.stop(); } catch (e) { resolve(null); }
      });
    }

    // 録音を止めて、Geminiに送って文字にする
    async stopAndTranscribe() {
      if (!this.listening) {
        this.lastStatus = '聞き取りをしていません';
        return '聞き取りをしていません。「聞き取りを始める」を先に実行してください。';
      }
      this.lastStatus = '文字にしています...';
      var blob = await this.stopRecording();
      if (!blob || blob.size === 0) {
        this.lastStatus = '音声が録れませんでした';
        return '音声が録れませんでした';
      }
      var wavBase64;
      try {
        wavBase64 = await this.blobToWavBase64(blob);
      } catch (e) {
        this.lastStatus = '音声の変換に失敗しました: ' + (e && e.message ? e.message : e);
        return 'エラー: ' + this.lastStatus;
      }
      return this.transcribeAudio(wavBase64);
    }

    // [N] 秒だけ聞いて文字にする (一番かんたんな使い方)
    // しゃべり終わって無音が続いたら、N秒を待たずに早めに文字にする。
    async listenForSeconds(args) {
      var sec = Number(args.SECONDS);
      if (isNaN(sec) || sec <= 0) sec = 5;
      if (sec > MAX_LISTEN_SECONDS) sec = MAX_LISTEN_SECONDS;
      await this._beginListen(sec);
      if (!this.listening) return 'エラー: ' + this.lastStatus;
      await new Promise(function (resolve) { setTimeout(resolve, sec * 1000); });
      return this.stopAndTranscribe();
    }

    // 音声Blob → 16kHzモノラルWAVのbase64
    async blobToWavBase64(blob) {
      var arrayBuffer = await blob.arrayBuffer();
      var AudioCtx = window.AudioContext || window.webkitAudioContext;
      var audioCtx = new AudioCtx();
      // iPhoneのSafariでは音声が止まった状態で始まるので、動かす
      if (audioCtx.state === 'suspended') { await audioCtx.resume(); }
      var audioBuffer = await audioCtx.decodeAudioData(arrayBuffer);
      var offline = new OfflineAudioContext(1, Math.ceil(audioBuffer.duration * 16000), 16000);
      var source = offline.createBufferSource();
      source.buffer = audioBuffer;
      source.connect(offline.destination);
      source.start(0);
      var rendered = await offline.startRendering();
      var wavBytes = this.encodeWav(rendered.getChannelData(0), 16000);
      return this.base64FromBytes(wavBytes);
    }

    // Float32の音声データ → 16bit PCM WAVのバイト列
    encodeWav(samples, sampleRate) {
      var buffer = new ArrayBuffer(44 + samples.length * 2);
      var view = new DataView(buffer);
      function writeString(offset, str) {
        for (var i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
      }
      writeString(0, 'RIFF');
      view.setUint32(4, 36 + samples.length * 2, true);
      writeString(8, 'WAVE');
      writeString(12, 'fmt ');
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true); // PCM
      view.setUint16(22, 1, true); // モノラル
      view.setUint32(24, sampleRate, true);
      view.setUint32(28, sampleRate * 2, true);
      view.setUint16(32, 2, true);
      view.setUint16(34, 16, true);
      writeString(36, 'data');
      view.setUint32(40, samples.length * 2, true);
      var offset = 44;
      for (var i = 0; i < samples.length; i++) {
        var s = Math.max(-1, Math.min(1, samples[i]));
        view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
        offset += 2;
      }
      return new Uint8Array(buffer);
    }

    base64FromBytes(bytes) {
      var binary = '';
      var chunkSize = 8192;
      for (var i = 0; i < bytes.length; i += chunkSize) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
      }
      return btoa(binary);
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

    // WAV音声をGeminiに送って書き起こす。404と400(音声非対応)のときだけ次のモデルを試す。
    transcribeAudio(wavBase64) {
      var self = this;
      // キーとモデルは保存されている最新のものを使う(Gemini拡張機能と共有)。
      this.apiKey = storageGet('gemini-api-key') || this.apiKey;
      var storedModel = storageGet('gemini-model') || '';
      var firstModel = storedModel || DEFAULT_MODEL;
      if (!this.apiKey) {
        this.lastStatus = 'APIキーが設定されていません';
        return Promise.resolve('APIキーが設定されていません。「APIキーを…にする」ブロックでキーを入れてください。');
      }
      var models = [firstModel];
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
        var body = {
          contents: [{ parts: [
            { inlineData: { mimeType: 'audio/wav', data: wavBase64 } },
            { text: TRANSCRIBE_PROMPT }
          ] }],
          generationConfig: {
            temperature: 0.2,
            maxOutputTokens: 1024
          }
        };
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
              if (res.status === 400) {
                // 音声に対応していないモデルの可能性があるので次を試す
                lastError = 'モデル ' + model + ' は音声に対応していません';
                return tryNext();
              }
              if (res.status === 403) lastError = 'APIキーが使えません: ' + msg;
              else if (res.status === 429) {
                var retrySec = self.parseRetryDelaySeconds(res, data);
                if (retrySec == null || retrySec <= 0) retrySec = 60;
                lastError = '無料枠の上限です。あと約' + Math.ceil(retrySec) + '秒で使えます';
              }
              else lastError = msg;
              self.lastStatus = lastError;
              return 'エラー: ' + lastError;
            }
            var parts = (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
            var text = parts.map(function (p) { return p.text || ''; }).join('').trim();
            if (!text) {
              self.lastStatus = '音声から文字が聞き取れませんでした';
              return '音声から文字が聞き取れませんでした';
            }
            self.lastTranscript = text;
            self.updateMatchedWord();
            self.lastStatus = 'OK (' + model + ')';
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
  }

  Scratch.extensions.register(new SpeechExtension());
})(Scratch);
