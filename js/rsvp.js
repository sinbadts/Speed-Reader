// RSVP engine: shows words one group at a time at a set speed.
import { delayFactor, orpIndex } from './text.js';

const SENTENCE_END = /[.!?…]["'’”)\]]*$/;

export class Pacer {
  constructor({ words, paraEnd, index = 0, settings, onShow, onEnd, onStateChange }) {
    this.words = words;
    this.paraEnd = paraEnd;
    this.index = Math.min(index, Math.max(0, words.length - 1));
    this.settings = settings; // live object: wpm, chunk, smartPauses
    this.onShow = onShow;
    this.onEnd = onEnd;
    this.onStateChange = onStateChange || (() => {});
    this.playing = false;
    this.timer = null;
    this.rampLeft = 0;
    this.activeMs = 0;
    this.wordsAdvanced = 0;
    this._playStart = 0;
  }

  // Words shown together: up to `chunk` words, never crossing a sentence or paragraph end.
  groupAt(i) {
    // chunk 0 = "Auto": as many words (up to 6) as fit a steady width; limitGroup decides.
    const auto = (this.settings.chunk | 0) === 0;
    let n = auto ? 6 : Math.max(1, this.settings.chunk | 0);
    // Names: a person's full name is never split across groups, and a group never holds two
    // people's names. A name longer than the setting still shows whole (nameRun gives its length).
    const run = this.nameRun ? this.nameRun(i) : 0;
    if (this.limitGroup && n > 1) n = Math.max(1, Math.min(n, this.limitGroup(i, n, auto)));
    n = Math.max(n, run);
    const out = [];
    let j = i;
    let hasName = run > 0;
    while (j < this.words.length && out.length < n) {
      if (j >= i + run && this.nameRun) {
        const r = this.nameRun(j);
        if (r && (hasName || out.length + r > n)) break; // that name goes in the next group
        if (r) { hasName = true; for (let k = 0; k < r - 1; k++) out.push(this.words[j++]); }
      }
      const inName = j < i + run;
      out.push(this.words[j]);
      if (!inName && (this.paraEnd[j] || SENTENCE_END.test(this.words[j]))) { j++; break; }
      j++;
    }
    return { words: out, start: i, next: j, endsParagraph: !!this.paraEnd[j - 1] };
  }

  show() {
    if (!this.words.length) return null;
    const g = this.groupAt(this.index);
    this.onShow(g);
    return g;
  }

  play() {
    if (this.playing || !this.words.length) return;
    if (this.index >= this.words.length - 1 && this.atEnd) this.index = 0;
    this.atEnd = false;
    this.playing = true;
    this.rampLeft = 6; // ease in over the first few groups
    this._playStart = performance.now();
    this.onStateChange(true);
    this._step();
  }

  pause() {
    if (!this.playing) return;
    this.playing = false;
    clearTimeout(this.timer);
    this.activeMs += performance.now() - this._playStart;
    this.onStateChange(false);
    this.show();
  }

  toggle() { this.playing ? this.pause() : this.play(); }

  _step() {
    if (!this.playing) return;
    const g = this.show();
    const base = 60000 / Math.max(50, this.settings.wpm);
    if (!this.avgLen) {
      // Average letters per word in this text (from up to 5,000 words), for "By length" pacing.
      let n = 0, t = 0;
      for (let k = 0; k < this.words.length && n < 5000; k += Math.max(1, Math.floor(this.words.length / 5000))) { t += this.words[k].replace(/[^\p{L}\p{N}]/gu, '').length; n++; }
      this.avgLen = n ? Math.max(2, t / n) : 4.7;
    }
    let ms = base * delayFactor(g.words, g.endsParagraph, this.settings, this.avgLen);
    if (this.extraDelay) ms *= this.extraDelay(g); // e.g. a name seen for the first time
    if (this.rampLeft > 0) { ms *= 1 + this.rampLeft * 0.12; this.rampLeft--; }
    if (this.onTiming) this.onTiming(g, ms); // e.g. a long hyphenated word shown in pieces
    this.timer = setTimeout(() => {
      this.wordsAdvanced += g.next - g.start;
      if (g.next >= this.words.length) {
        this.index = this.words.length - 1;
        this.atEnd = true;
        this.pause();
        this.onEnd();
        return;
      }
      this.index = g.next;
      this._step();
    }, ms);
  }

  seek(i) {
    const was = this.playing;
    if (was) this.pause();
    this.index = Math.max(0, Math.min(this.words.length - 1, i | 0));
    this.atEnd = false;
    this.show();
    if (was) this.play();
  }

  // Jump while playing without pausing (keeps the play run and its timing going).
  jumpTo(i) {
    if (!this.playing) { this.seek(i); return; }
    clearTimeout(this.timer);
    this.index = Math.max(0, Math.min(this.words.length - 1, i | 0));
    this.atEnd = false;
    this._step();
  }

  // Time spent actively playing, including the current run.
  totalActiveMs() {
    return this.activeMs + (this.playing ? performance.now() - this._playStart : 0);
  }

  destroy() {
    this.pause();
    clearTimeout(this.timer);
  }
}

// Build the HTML-free pieces for a group so the focal letter sits at a fixed spot.
export function splitForDisplay(groupWords) {
  const mid = Math.floor((groupWords.length - 1) / 2);
  const w = groupWords[mid];
  const o = orpIndex(w);
  const before = groupWords.slice(0, mid).join(' ');
  const after = groupWords.slice(mid + 1).join(' ');
  return {
    left: (before ? before + ' ' : '') + w.slice(0, o),
    focal: w.charAt(o),
    right: w.slice(o + 1) + (after ? ' ' + after : ''),
  };
}
