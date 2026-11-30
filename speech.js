// 音声認識 for TurboWarp v4 — ブラウザ内蔵の音声認識 + 魔法バトル
// 使い方: TurboWarp エディタ → 拡張機能 → 「カスタム拡張機能」→ このファイルの URL を貼る
// 例: https://cdn.jsdelivr.net/gh/tengjingtori-beep/turbowarp-extensions@main/speech.js
//
// v4はAPIキーなし・回数制限なし。ブラウザに内蔵されている音声認識(SpeechRecognition)を使います。
// Chrome / Edge / AndroidのChromeで動きます。しゃべっている途中の文字もリアルタイムで見られます。
//
// v4で追加したもの(魔法バトル):
// ・声の登録: 最初に言う人の声を登録して、その人しか魔法を使えないようにする
// ・魔法の詠唱: 唱える言葉(認識する言葉)が合っていれば魔法が発動する
// ・魔法の音: 魔法を撃ったあと、決めた周波数の音を鳴らす(自分で決められる)
// ・音の聞き取り: 別のスマホがその音を聞き取ったらダメージを受ける(HPが減る)
//
// 正直な注意:
// ・iPhoneのSafariではブラウザ内蔵の音声認識は使えません(iOSの制限)。
//   iPhoneで音声認識を使うには、アプリ(IPA)でAppleの音声認識を使う必要があります。
//   魔法の音を鳴らす・聞き取るのは、iPhoneのブラウザでも動きます。
// ・声のチェックはゲーム用の目安です。声の高さや響きで比べるので、似た声だと
//   通っちゃうこともあります。セキュリティとして完璧な声紋認証ではありません。

(function (Scratch) {
  'use strict';

  // 1回の聞き取りは最大60秒まで。
  var MAX_LISTEN_SECONDS = 60;
  // 日本語で聞き取ります。
  var DEFAULT_LANG = 'ja-JP';
  // 魔法の音の初期値(Hz)。自分で変えられます。
  var DEFAULT_MAGIC_FREQ = 880;
  // 魔法の音は「設定した音 → その1.5倍の音」の2つの音で鳴らします(聞き取りやすくするため)。
  var MAGIC_SECOND_MULT = 1.5;
  // HPの初期値。
  var DEFAULT_HP = 100;

  function storageGet(key) {
    try { return window.localStorage.getItem(key); } catch (e) { return null; }
  }
  function storageSet(key, value) {
    try { window.localStorage.setItem(key, value); } catch (e) { /* 保存できない環境ではメモリだけ使う */ }
  }

  // ── 声の特徴を調べる道具 ──

  // 音の大きさ(RMS)。静かすぎるときは声じゃないとみなす。
  function computeRMS(timeData) {
    var sum = 0;
    for (var i = 0; i < timeData.length; i++) sum += timeData[i] * timeData[i];
    return Math.sqrt(sum / timeData.length);
  }

  // 自己相関で声の高さ(基本周波数)を調べる。声じゃないときは0を返す。
  // 人の声はだいたい80Hz〜600Hz(子どもの声は高め)。
  // 一番強い相関ではなく、一番小さい「強い相関」を使う(2倍の周期を拾う間違いを防ぐ)。
  function estimatePitch(timeData, sampleRate) {
    var rms = computeRMS(timeData);
    if (rms < 0.02) return 0; // 静かすぎる
    var n = timeData.length;
    var minLag = Math.floor(sampleRate / 600);
    var maxLag = Math.min(Math.floor(sampleRate / 80), n - 1);
    var corrs = [];
    var maxCorr = 0;
    for (var lag = minLag; lag <= maxLag; lag++) {
      var corr = 0;
      for (var i = 0; i < n - lag; i++) corr += timeData[i] * timeData[i + lag];
      corrs[lag - minLag] = corr;
      if (corr > maxCorr) maxCorr = corr;
    }
    // 相関が弱いときは声じゃないとみなす
    var energy = 0;
    for (var j = 0; j < n; j++) energy += timeData[j] * timeData[j];
    if (maxCorr < energy * 0.3) return 0;
    // 一番強い相関の90%以上の、一番小さい周期を使う(基本の音の高さ)
    var threshold = maxCorr * 0.9;
    for (var k = 0; k < corrs.length; k++) {
      if (corrs[k] >= threshold) return sampleRate / (k + minLag);
    }
    return 0;
  }

  // 音の明るさ(スペクトル重心)。声の響きの目安。
  function spectralCentroid(freqData, sampleRate, fftSize) {
    var sumMag = 0;
    var sumFreq = 0;
    for (var i = 1; i < freqData.length; i++) {
      var mag = freqData[i];
      var freq = (i * sampleRate) / fftSize;
      sumMag += mag;
      sumFreq += freq * mag;
    }
    if (sumMag <= 0) return 0;
    return sumFreq / sumMag;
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

      // ── 声の登録(その人しか使えないようにする) ──
      this.enrolledVoice = null; // { pitch, centroid }
      try {
        var savedVoice = storageGet('kua-speech-voiceprint');
        if (savedVoice) this.enrolledVoice = JSON.parse(savedVoice);
      } catch (e) { this.enrolledVoice = null; }
      this.lastVoiceFeatures = null; // 最後に聞いた声の特徴 { pitch, centroid }
      this.lastVoiceMatch = false;
      this._voiceStream = null;   // 声チェック用のマイク
      this._voiceAudioCtx = null;
      this._voiceAnalyser = null;
      this._voiceTimer = null;
      this._voiceSamples = [];    // 聞き取り中の声のサンプル

      // ── 魔法の音(自分で決められる) ──
      this.magicFreq = DEFAULT_MAGIC_FREQ;
      try {
        var savedFreq = storageGet('kua-speech-magic-freq');
        if (savedFreq) {
          var f = Number(savedFreq);
          if (!isNaN(f) && f > 0) this.magicFreq = f;
        }
      } catch (e) { /* そのまま初期値を使う */ }
      this._soundStream = null;   // 音の聞き取り用のマイク
      this._soundAudioCtx = null;
      this._soundAnalyser = null;
      this._soundTimer = null;
      this.listeningForSound = false;
      this.heardMagicSound = false; // 「魔法の音を聞いた？」用
      this.magicSoundHat = false;   // ハットブロック用(1回だけtrueを返す)
      this._soundState = 0;         // 0=最初の音待ち、1=2番目の音待ち
      this._soundStateTime = 0;
      this._soundHoldCount = 0;     // 音が続いている回数

      // ── HP ──
      this.hp = DEFAULT_HP;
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
              WORDS: { type: Scratch.ArgumentType.STRING, defaultValue: 'ファイアボール,ヒール' }
            }
          },
          {
            opcode: 'addTargetWord',
            blockType: Scratch.BlockType.COMMAND,
            text: '認識する言葉に [WORD] を追加する',
            arguments: {
              WORD: { type: Scratch.ArgumentType.STRING, defaultValue: 'ファイアボール' }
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
              WORD: { type: Scratch.ArgumentType.STRING, defaultValue: 'ファイアボール' }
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
          },
          // ── 声の登録(その人しか使えないようにする) ──
          {
            opcode: 'enrollVoice',
            blockType: Scratch.BlockType.COMMAND,
            text: '声を登録する'
          },
          {
            opcode: 'hasEnrolledVoice',
            blockType: Scratch.BlockType.BOOLEAN,
            text: '声を登録した？'
          },
          {
            opcode: 'voiceMatches',
            blockType: Scratch.BlockType.BOOLEAN,
            text: '声が合っている？'
          },
          {
            opcode: 'clearEnrolledVoice',
            blockType: Scratch.BlockType.COMMAND,
            text: '声の登録を消す'
          },
          {
            opcode: 'getEnrolledPitch',
            blockType: Scratch.BlockType.REPORTER,
            text: '登録した声の高さ'
          },
          {
            opcode: 'getCurrentPitch',
            blockType: Scratch.BlockType.REPORTER,
            text: '今の声の高さ'
          },
          // ── 魔法の音(自分で決められる) ──
          {
            opcode: 'setMagicSoundFreq',
            blockType: Scratch.BlockType.COMMAND,
            text: '魔法の音を [FREQ]Hz にする',
            arguments: {
              FREQ: { type: Scratch.ArgumentType.NUMBER, defaultValue: 880 }
            }
          },
          {
            opcode: 'getMagicSoundFreq',
            blockType: Scratch.BlockType.REPORTER,
            text: '魔法の音の周波数'
          },
          {
            opcode: 'playMagicSound',
            blockType: Scratch.BlockType.COMMAND,
            text: '魔法の音を鳴らす'
          },
          {
            opcode: 'startListeningForMagicSound',
            blockType: Scratch.BlockType.COMMAND,
            text: '魔法の音の聞き取りを始める'
          },
          {
            opcode: 'stopListeningForMagicSound',
            blockType: Scratch.BlockType.COMMAND,
            text: '魔法の音の聞き取りを止める'
          },
          {
            opcode: 'whenMagicSoundHeard',
            blockType: Scratch.BlockType.HAT,
            text: '魔法の音を聞いたとき'
          },
          {
            opcode: 'hasHeardMagicSound',
            blockType: Scratch.BlockType.BOOLEAN,
            text: '魔法の音を聞いた？'
          },
          {
            opcode: 'isListeningForMagicSound',
            blockType: Scratch.BlockType.BOOLEAN,
            text: '音を聞いている？'
          },
          // ── HP ──
          {
            opcode: 'setHP',
            blockType: Scratch.BlockType.COMMAND,
            text: 'HPを [HP] にする',
            arguments: {
              HP: { type: Scratch.ArgumentType.NUMBER, defaultValue: 100 }
            }
          },
          {
            opcode: 'getHP',
            blockType: Scratch.BlockType.REPORTER,
            text: 'HP'
          },
          {
            opcode: 'takeDamage',
            blockType: Scratch.BlockType.COMMAND,
            text: 'ダメージを [DAMAGE] 受ける',
            arguments: {
              DAMAGE: { type: Scratch.ArgumentType.NUMBER, defaultValue: 10 }
            }
          },
          {
            opcode: 'isDown',
            blockType: Scratch.BlockType.BOOLEAN,
            text: '倒れた？'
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

    // 「ファイアボール,ヒール」のようにカンマ(、や空白でもOK)で区切って設定する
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

    // 聞き取りを始める。声を登録してあるときは、声のチェックも同時に始める。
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
      this.lastVoiceMatch = false;
      this.lastStatus = '聞き取り中です';

      // 声を登録してあるときだけ、声のチェック用のマイクも開く
      if (this.enrolledVoice) this._startVoiceAnalysis();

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
        // 声のチェックの結果を出す
        self._finishVoiceAnalysis();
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
        self._finishVoiceAnalysis();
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
        this._finishVoiceAnalysis();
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
          self._finishVoiceAnalysis();
          resolve(self.lastTranscript || '聞き取りを止めました');
        }
        // 止まらないときの保険: 2秒後に今の文字を返す
        setTimeout(function () {
          if (self._stopResolve) {
            var r = self._stopResolve;
            self._stopResolve = null;
            self.listening = false;
            self._finishVoiceAnalysis();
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

    // ── 声の登録(その人しか使えないようにする) ──
    // ゲーム用の目安です。声の高さと響きで比べます。完璧な声紋認証ではありません。

    // マイクを開いて声の特徴を調べる準備をする。失敗したらfalse。
    async _openVoiceMic() {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return false;
      if (!window.AudioContext && !window.webkitAudioContext) return false;
      try {
        var stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        var AC = window.AudioContext || window.webkitAudioContext;
        var ctx = new AC();
        if (ctx.state === 'suspended') { try { await ctx.resume(); } catch (e) { /* そのまま */ } }
        var source = ctx.createMediaStreamSource(stream);
        var analyser = ctx.createAnalyser();
        analyser.fftSize = 2048;
        source.connect(analyser);
        this._voiceStream = stream;
        this._voiceAudioCtx = ctx;
        this._voiceAnalyser = analyser;
        return true;
      } catch (e) {
        return false;
      }
    }

    // 声チェック用のマイクを閉じる
    _closeVoiceMic() {
      if (this._voiceTimer) { clearInterval(this._voiceTimer); this._voiceTimer = null; }
      if (this._voiceStream) {
        try { this._voiceStream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) { /* 無視 */ }
        this._voiceStream = null;
      }
      if (this._voiceAudioCtx) {
        try { this._voiceAudioCtx.close(); } catch (e) { /* 無視 */ }
        this._voiceAudioCtx = null;
      }
      this._voiceAnalyser = null;
    }

    // 今の声の特徴(高さと響き)を1回分調べる。声じゃないときはnull。
    _sampleVoiceFeatures() {
      if (!this._voiceAnalyser || !this._voiceAudioCtx) return null;
      var analyser = this._voiceAnalyser;
      var timeData = new Float32Array(analyser.fftSize);
      analyser.getFloatTimeDomainData(timeData);
      var pitch = estimatePitch(timeData, this._voiceAudioCtx.sampleRate);
      if (!pitch) return null;
      var freqData = new Uint8Array(analyser.frequencyBinCount);
      analyser.getByteFrequencyData(freqData);
      var centroid = spectralCentroid(freqData, this._voiceAudioCtx.sampleRate, analyser.fftSize);
      return { pitch: pitch, centroid: centroid };
    }

    // 聞き取り中の声のチェックを始める(100msごとに声の特徴をためる)
    async _startVoiceAnalysis() {
      var self = this;
      this._voiceSamples = [];
      var ok = await this._openVoiceMic();
      if (!ok) return;
      this._voiceTimer = setInterval(function () {
        var f = self._sampleVoiceFeatures();
        if (f) self._voiceSamples.push(f);
      }, 100);
    }

    // 聞き取りが終わったとき、ためた声と登録した声を比べる
    _finishVoiceAnalysis() {
      var samples = this._voiceSamples || [];
      this._closeVoiceMic();
      this.lastVoiceMatch = false;
      if (!this.enrolledVoice || samples.length === 0) {
        this.lastVoiceFeatures = null;
        return;
      }
      // 平均の高さと響きを出す
      var sumPitch = 0, sumCent = 0;
      for (var i = 0; i < samples.length; i++) { sumPitch += samples[i].pitch; sumCent += samples[i].centroid; }
      var avgPitch = sumPitch / samples.length;
      var avgCent = sumCent / samples.length;
      this.lastVoiceFeatures = { pitch: Math.round(avgPitch), centroid: Math.round(avgCent) };
      // 登録した声と比べる(高さ±15%、響き±25%なら同じ人とみなす)
      var pitchDiff = Math.abs(avgPitch - this.enrolledVoice.pitch) / this.enrolledVoice.pitch;
      var centDiff = this.enrolledVoice.centroid > 0 ? Math.abs(avgCent - this.enrolledVoice.centroid) / this.enrolledVoice.centroid : 1;
      this.lastVoiceMatch = (pitchDiff < 0.15 && centDiff < 0.25);
    }

    // 声を登録する。3秒間しゃべってもらって、声の高さと響きを記録する。
    async enrollVoice() {
      var self = this;
      this.lastStatus = '声を登録します。3秒間、普通にしゃべってください';
      var ok = await this._openVoiceMic();
      if (!ok) {
        this.lastStatus = 'マイクが開けませんでした。ブラウザでマイクを許可してください';
        return;
      }
      var samples = [];
      var timer = setInterval(function () {
        var f = self._sampleVoiceFeatures();
        if (f) samples.push(f);
      }, 100);
      await new Promise(function (resolve) { setTimeout(resolve, 3000); });
      clearInterval(timer);
      this._closeVoiceMic();
      if (samples.length < 5) {
        this.lastStatus = '声が聞き取れませんでした。もう一度、はっきりしゃべって登録してください';
        return;
      }
      var sumPitch = 0, sumCent = 0;
      for (var i = 0; i < samples.length; i++) { sumPitch += samples[i].pitch; sumCent += samples[i].centroid; }
      this.enrolledVoice = {
        pitch: Math.round(sumPitch / samples.length),
        centroid: Math.round(sumCent / samples.length)
      };
      storageSet('kua-speech-voiceprint', JSON.stringify(this.enrolledVoice));
      this.lastStatus = '声を登録しました(高さ ' + this.enrolledVoice.pitch + 'Hz)。この人の声だけ魔法が使えます';
    }

    // 声を登録したか
    hasEnrolledVoice() {
      return !!this.enrolledVoice;
    }

    // 最後に聞いた声が、登録した声と合っているか
    voiceMatches() {
      return this.lastVoiceMatch;
    }

    // 声の登録を消す
    clearEnrolledVoice() {
      this.enrolledVoice = null;
      this.lastVoiceMatch = false;
      this.lastVoiceFeatures = null;
      storageSet('kua-speech-voiceprint', '');
      this.lastStatus = '声の登録を消しました';
    }

    // 登録した声の高さ(Hz)。登録してなければ0。
    getEnrolledPitch() {
      return this.enrolledVoice ? this.enrolledVoice.pitch : 0;
    }

    // 今の声の高さ(Hz)。声が聞こえていないときは0。
    getCurrentPitch() {
      return this.lastVoiceFeatures ? this.lastVoiceFeatures.pitch : 0;
    }

    // ── 魔法の音(自分で決められる) ──

    // 魔法の音の周波数を決める(2台のスマホで同じ数字にすること)
    setMagicSoundFreq(args) {
      var f = Number(args.FREQ);
      if (isNaN(f) || f <= 0) f = DEFAULT_MAGIC_FREQ;
      if (f > 10000) f = 10000;
      this.magicFreq = Math.round(f);
      storageSet('kua-speech-magic-freq', String(this.magicFreq));
      this.lastStatus = '魔法の音: ' + this.magicFreq + 'Hz';
    }

    // 今の魔法の音の周波数
    getMagicSoundFreq() {
      return this.magicFreq;
    }

    // 音を鳴らすためのAudioContextを作る
    _getAudioCtx() {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      if (!this._playCtx) this._playCtx = new AC();
      if (this._playCtx.state === 'suspended') {
        var self = this;
        this._playCtx.resume().catch(function () { /* 無視 */ });
      }
      return this._playCtx;
    }

    // 魔法の音を鳴らす。「設定した音(0.5秒) → その1.5倍の音(0.5秒)」の2つの音。
    async playMagicSound() {
      var ctx = this._getAudioCtx();
      if (!ctx) {
        this.lastStatus = 'このブラウザでは音が鳴らせません';
        return;
      }
      var f1 = this.magicFreq;
      var f2 = Math.round(this.magicFreq * MAGIC_SECOND_MULT);
      var t0 = ctx.currentTime + 0.05;
      var osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(f1, t0);
      osc.frequency.setValueAtTime(f2, t0 + 0.5);
      var gain = ctx.createGain();
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.linearRampToValueAtTime(0.4, t0 + 0.05);
      gain.gain.setValueAtTime(0.4, t0 + 0.9);
      gain.gain.linearRampToValueAtTime(0.0001, t0 + 1.0);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + 1.05);
      this.lastStatus = '魔法の音を鳴らしました(' + f1 + 'Hz → ' + f2 + 'Hz)';
      await new Promise(function (resolve) { setTimeout(resolve, 1100); });
    }

    // 魔法の音の聞き取りを始める
    async startListeningForMagicSound() {
      if (this.listeningForSound) return;
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        this.lastStatus = 'このブラウザでは音の聞き取りが使えません';
        return;
      }
      if (!window.AudioContext && !window.webkitAudioContext) {
        this.lastStatus = 'このブラウザでは音の聞き取りが使えません';
        return;
      }
      try {
        var stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        var AC = window.AudioContext || window.webkitAudioContext;
        var ctx = new AC();
        if (ctx.state === 'suspended') { try { await ctx.resume(); } catch (e) { /* そのまま */ } }
        var source = ctx.createMediaStreamSource(stream);
        var analyser = ctx.createAnalyser();
        analyser.fftSize = 2048;
        source.connect(analyser);
        this._soundStream = stream;
        this._soundAudioCtx = ctx;
        this._soundAnalyser = analyser;
        this.listeningForSound = true;
        this.heardMagicSound = false;
        this._soundState = 0;
        this._soundStateTime = 0;
        this._soundHoldCount = 0;
        this.lastStatus = '魔法の音を聞いています(' + this.magicFreq + 'Hz)';
        var self = this;
        this._soundTimer = setInterval(function () { self._checkMagicSound(); }, 50);
      } catch (e) {
        this.lastStatus = 'マイクが開けませんでした。ブラウザでマイクを許可してください';
      }
    }

    // 魔法の音の聞き取りを止める
    stopListeningForMagicSound() {
      if (this._soundTimer) { clearInterval(this._soundTimer); this._soundTimer = null; }
      if (this._soundStream) {
        try { this._soundStream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) { /* 無視 */ }
        this._soundStream = null;
      }
      if (this._soundAudioCtx) {
        try { this._soundAudioCtx.close(); } catch (e) { /* 無視 */ }
        this._soundAudioCtx = null;
      }
      this._soundAnalyser = null;
      this.listeningForSound = false;
      this.lastStatus = '魔法の音の聞き取りを止めました';
    }

    // 指定した周波数の音が今鳴っているか調べる(周りよりはっきり大きく、少し続いていること)
    _isFreqPresent(freq) {
      if (!this._soundAnalyser || !this._soundAudioCtx) return false;
      var analyser = this._soundAnalyser;
      var sampleRate = this._soundAudioCtx.sampleRate;
      var fftSize = analyser.fftSize;
      var freqData = new Uint8Array(analyser.frequencyBinCount);
      analyser.getByteFrequencyData(freqData);
      var bin = Math.round((freq * fftSize) / sampleRate);
      if (bin < 1 || bin >= freqData.length - 1) return false;
      // その周波数の近くの音の大きさ
      var target = Math.max(freqData[bin - 1], freqData[bin], freqData[bin + 1]);
      // 周りの平均の大きさ(雑音の目安)
      var sum = 0, count = 0;
      for (var i = 0; i < freqData.length; i++) { sum += freqData[i]; count++; }
      var avg = count ? sum / count : 0;
      // はっきり大きくて、ある程度の音量があること
      return target > 100 && target > avg * 3;
    }

    // 50msごとに呼んで、魔法の音(2つの音の順番)を検出する
    _checkMagicSound() {
      if (!this.listeningForSound) return;
      var f1 = this.magicFreq;
      var f2 = Math.round(this.magicFreq * MAGIC_SECOND_MULT);
      var now = Date.now();
      if (this._soundState === 0) {
        // 最初の音を待つ
        if (this._isFreqPresent(f1)) {
          this._soundHoldCount++;
          if (this._soundHoldCount >= 3) { // 150ms続いたら最初の音とみなす
            this._soundState = 1;
            this._soundStateTime = now;
            this._soundHoldCount = 0;
          }
        } else {
          this._soundHoldCount = 0;
        }
      } else {
        // 2番目の音を待つ(1.5秒以内)
        if (now - this._soundStateTime > 1500) {
          this._soundState = 0;
          this._soundHoldCount = 0;
          return;
        }
        if (this._isFreqPresent(f2)) {
          this._soundHoldCount++;
          if (this._soundHoldCount >= 3) { // 150ms続いたら魔法の音とみなす
            this.heardMagicSound = true;
            this.magicSoundHat = true;
            this._soundState = 0;
            this._soundHoldCount = 0;
            this.lastStatus = '魔法の音を聞きました！';
          }
        } else {
          this._soundHoldCount = 0;
        }
      }
    }

    // ハットブロック: 魔法の音を聞いたとき1回だけtrueを返す
    whenMagicSoundHeard() {
      if (this.magicSoundHat) {
        this.magicSoundHat = false;
        return true;
      }
      return false;
    }

    // 魔法の音を聞いたか(次の聞き取りを始めるまでtrueのまま)
    hasHeardMagicSound() {
      return this.heardMagicSound;
    }

    // 魔法の音を聞いているか
    isListeningForMagicSound() {
      return this.listeningForSound;
    }

    // ── HP ──

    // HPを決める
    setHP(args) {
      var hp = Number(args.HP);
      if (isNaN(hp)) hp = DEFAULT_HP;
      if (hp < 0) hp = 0;
      this.hp = Math.round(hp);
    }

    // 今のHP
    getHP() {
      return this.hp;
    }

    // ダメージを受ける(HPが減る。0より下にはならない)
    takeDamage(args) {
      var dmg = Number(args.DAMAGE);
      if (isNaN(dmg) || dmg < 0) dmg = 0;
      this.hp = Math.max(0, this.hp - Math.round(dmg));
      this.lastStatus = 'ダメージを ' + Math.round(dmg) + ' 受けました。HP ' + this.hp;
    }

    // 倒れたか(HPが0以下)
    isDown() {
      return this.hp <= 0;
    }
  }

  Scratch.extensions.register(new SpeechExtension());
})(Scratch);
