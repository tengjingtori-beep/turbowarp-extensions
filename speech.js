// 音声認識 for TurboWarp v3 — ブラウザ内蔵の音声認識を使うカスタム拡張機能
// 使い方: TurboWarp エディタ → 拡張機能 → 「カスタム拡張機能」→ このファイルの URL を貼る
// 例: https://cdn.jsdelivr.net/gh/tengjingtori-beep/turbowarp-extensions@main/speech.js
//
// v3はAPIキーなし・回数制限なし。ブラウザに内蔵されている音声認識(SpeechRecognition)を使います。
// Chrome / Edge / AndroidのChromeで動きます。しゃべっている途中の文字もリアルタイムで見られます。
//
// 正直な注意: iPhoneのSafariではブラウザ内蔵の音声認識は使えません(iOSの制限)。
// iPhoneで音声認識を使うには、Geminiのような外部のAPIが必要です。
// そのため、このv3はiPhoneのSafariでは動きません。AndroidやパソコンのChromeで使ってください。

(function (Scratch) {
  'use strict';

  // 1回の聞き取りは最大60秒まで。
  var MAX_LISTEN_SECONDS = 60;
  // 日本語で聞き取ります。
  var DEFAULT_LANG = 'ja-JP';

  function storageGet(key) {
    try { return window.localStorage.getItem(key); } catch (e) { return null; }
  }
  function storageSet(key, value) {
    try { window.localStorage.setItem(key, value); } catch (e) { /* 保存できない環境ではメモリだけ使う */ }
  }

  class SpeechExtension {
    constructor() {
      this.lastTranscript = '';
      this.lastInterim = '';
      this.lastStatus = 'まだ何も聞いていません';
      this.listening = false;
      this.recognition = null;

      // 認識してほしい言葉(自由に設定できる)
      this.targetWords = [];
      try {
        var saved = storageGet('kua-speech-target-words');
        if (saved) this.targetWords = JSON.parse(saved);
      } catch (e) { this.targetWords = []; }
      this.matchedWord = '';

      // 「言い終わった」と「どこまで行ったか」
      this.listenStartTime = 0;
      this.maxListenSeconds = MAX_LISTEN_SECONDS;
      this.lastListenSeconds = 0;
      this.speechFinished = false;   // ハットブロック用(1回だけtrueを返す)
      this.finishedSpeaking = false; // 「言い終わった？」用(次の聞き取りまでtrueのまま)
      this._stopResolve = null;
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
            opcode: 'getInterimTranscript',
            blockType: Scratch.BlockType.REPORTER,
            text: '今聞き取っている文字'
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

    // ブラウザに音声認識があるか(Chrome/Edge/Androidなら使える。iPhoneのSafariは使えない)
    canUseMic() {
      return !!(window.SpeechRecognition || window.webkitSpeechRecognition);
    }

    getTranscript() {
      return this.lastTranscript;
    }

    // しゃべっている途中の文字(リアルタイム)。「どこまで行ったか」が文字で分かる。
    getInterimTranscript() {
      return this.lastInterim;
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

    // ── ブラウザ内蔵の音声認識 ──

    // 新しい音声認識を作る。なければnull。
    createRecognition() {
      var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SR) return null;
      var rec = new SR();
      rec.lang = DEFAULT_LANG;
      rec.interimResults = true;
      rec.continuous = false;
      rec.maxAlternatives = 1;
      return rec;
    }

    // 聞き取りを始める
    startListening() {
      if (this.listening) return;
      var rec = this.createRecognition();
      if (!rec) {
        this.lastStatus = 'このブラウザでは音声認識が使えません(ChromeやAndroidで使えます。iPhoneのSafariは使えません)';
        return;
      }
      this.recognition = rec;
      var self = this;
      this.listening = true;
      this.listenStartTime = Date.now();
      this.lastListenSeconds = 0;
      this.finishedSpeaking = false;
      this.speechFinished = false;
      this.matchedWord = '';
      this.lastInterim = '';
      this.lastStatus = '聞き取り中です';

      rec.onresult = function (event) {
        var interim = '';
        var finalText = '';
        for (var i = event.resultIndex; i < event.results.length; i++) {
          var res = event.results[i];
          if (res.isFinal) finalText += res[0].transcript;
          else interim += res[0].transcript;
        }
        if (finalText) {
          self.lastTranscript = (self.lastTranscript ? self.lastTranscript + finalText : finalText).trim();
          self.updateMatchedWord();
        }
        // 途中経過も残す(「今聞き取っている文字」)
        self.lastInterim = interim || self.lastInterim;
        if (finalText) self.lastInterim = '';
      };

      rec.onend = function () {
        if (!self.listening) return;
        self.listening = false;
        if (self.listenStartTime) {
          self.lastListenSeconds = Math.round(((Date.now() - self.listenStartTime) / 1000) * 10) / 10;
        }
        self.lastInterim = '';
        self.updateMatchedWord();
        self.finishedSpeaking = true;
        self.speechFinished = true;
        self.lastStatus = self.lastTranscript ? 'OK' : '音声が聞き取れませんでした';
        if (self._stopResolve) {
          var resolve = self._stopResolve;
          self._stopResolve = null;
          resolve(self.lastTranscript || '音声が聞き取れませんでした');
        }
      };

      rec.onerror = function (event) {
        var err = (event && event.error) || '';
        if (err === 'not-allowed' || err === 'service-not-allowed') {
          self.lastStatus = 'マイクが許可されていません。ブラウザでマイクを許可してください';
        } else if (err === 'no-speech') {
          self.lastStatus = '音声が聞き取れませんでした';
        } else if (err === 'network') {
          self.lastStatus = '音声認識にインターネットが必要です';
        } else if (err === 'aborted') {
          self.lastStatus = '聞き取りを止めました';
        } else {
          self.lastStatus = '音声認識のエラー: ' + err;
        }
        self.listening = false;
        self.finishedSpeaking = true;
        self.speechFinished = true;
        if (self._stopResolve) {
          var resolve2 = self._stopResolve;
          self._stopResolve = null;
          resolve2(self.lastTranscript || 'エラー: ' + self.lastStatus);
        }
      };

      try {
        rec.start();
      } catch (e) {
        this.listening = false;
        this.lastStatus = '音声認識を始められませんでした: ' + (e && e.message ? e.message : e);
      }
    }

    // 聞き取りを止めて文字にする
    stopAndTranscribe() {
      var self = this;
      if (!this.listening) {
        if (this.lastTranscript) return Promise.resolve(this.lastTranscript);
        this.lastStatus = '聞き取りをしていません';
        return Promise.resolve('聞き取りをしていません。「聞き取りを始める」を先に実行してください。');
      }
      return new Promise(function (resolve) {
        self._stopResolve = resolve;
        try {
          if (self.recognition) self.recognition.stop();
        } catch (e) {
          self.listening = false;
          resolve(self.lastTranscript || '聞き取りを止めました');
        }
        // 止まらないときの保険: 2秒後に今の文字を返す
        setTimeout(function () {
          if (self._stopResolve) {
            var r = self._stopResolve;
            self._stopResolve = null;
            self.listening = false;
            r(self.lastTranscript || '音声が聞き取れませんでした');
          }
        }, 2000);
      });
    }

    // [N] 秒だけ聞いて文字にする (一番かんたんな使い方)
    // しゃべり終わったら、N秒を待たずに早めに文字にする。
    async listenForSeconds(args) {
      var sec = Number(args.SECONDS);
      if (isNaN(sec) || sec <= 0) sec = 5;
      if (sec > MAX_LISTEN_SECONDS) sec = MAX_LISTEN_SECONDS;
      this.maxListenSeconds = sec;
      this.lastTranscript = '';
      this.startListening();
      if (!this.listening) return 'エラー: ' + this.lastStatus;
      var self = this;
      // N秒たつか、言い終わるか、どちらか早い方で終わる
      var done = new Promise(function (resolve) {
        var timer = setTimeout(function () {
          resolve('timeout');
        }, sec * 1000);
        var check = setInterval(function () {
          if (!self.listening) {
            clearTimeout(timer);
            clearInterval(check);
            resolve('ended');
          }
        }, 100);
      });
      await done;
      if (this.listening) {
        return this.stopAndTranscribe();
      }
      return this.lastTranscript || '音声が聞き取れませんでした';
    }
  }

  Scratch.extensions.register(new SpeechExtension());
})(Scratch);
