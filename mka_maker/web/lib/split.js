// Separates a song on the device while it plays, a window at a time.
//
// The network needs 7.8 s to work on; windows overlap by 2 s and are
// crossfaded, as demucs does itself. Work follows the playhead: whichever
// window will be heard next goes first, then the rest in order. Until a
// stretch is done the mix plays there as it is, so nothing ever waits.
import { STEMS } from "./mka.js";

export const WINDOW = 374400, HOP = 280800; // at 48 kHz; tools/build_model.py fixes the first
const OVERLAP = WINDOW - HOP;
const EDGE = 480; // 10 ms: a finished stretch fades into one still to do
const OTHER = STEMS.indexOf("other");

const clip = (v) => (v > 32767 ? 32767 : v < -32768 ? -32768 : v);

export class Splitter {
  /**
   * `mix`: [left, right] Int16Arrays. `run(ArrayBuffer)` takes one window of
   * stereo int16, left then right, and resolves to the four stems the same
   * way; `cancel()` makes it reject early.
   * `playhead()` is {at, rate, loop: {start, end} | null}: frames, and frames
   * per second (0 when paused). `onSplit({offset, tracks, fresh})` replaces a
   * stretch of the player's audio: the stems, then what is left of the mix; `onStems(stems)` gets every finished stretch
   * once, in order, as [stem][channel].
   */
  constructor({ mix, run, cancel = () => {}, playhead = () => ({ at: 0, rate: 0, loop: null }), onSplit = () => {}, onStems = () => {}, onProgress = () => {} }) {
    Object.assign(this, { mix, run, cancel, playhead, onSplit, onStems, onProgress });
    this.frames = mix[0].length;
    this.count = Math.max(1, Math.ceil((this.frames - WINDOW) / HOP) + 1);
    this.done = new Array(this.count).fill(false);
    this.out = new Map();  // window -> Int16Array, until neighbours and onStems are finished with it
    this.next = 0;         // the next stretch onStems is owed
    this.stopped = false;
    this.working = null;   // the window in hand
    this.dropped = false;
    this.took = 0;         // seconds the last window needed
  }

  /**
   * The playhead jumped. If it landed somewhere not done, drop the window in
   * hand and start there: finishing it first can double the wait.
   */
  jumped() {
    if (this.working === null || this.working === this.pick() || this.covers(this.playhead().at)) return;
    this.dropped = true;
    this.cancel();
  }

  /** Whether the tracks are apart at `frame`. */
  covers(frame) { return this.done[this.region(frame)]; }

  region(frame) { return Math.max(0, Math.min(this.count - 1, Math.floor(frame / HOP))); }

  end(k) { return k === this.count - 1 ? this.frames : (k + 1) * HOP; }

  stop() { this.stopped = true; }

  /** The window worth doing now: the first to be heard once it is ready. */
  pick() {
    const { at, rate, loop } = this.playhead();
    const looping = loop && at >= loop.start && at < loop.end;
    let ready = at + rate * this.took;
    if (looping) {
      if (ready >= loop.end) ready = loop.start + ((ready - loop.start) % (loop.end - loop.start));
      const first = this.region(loop.start), n = this.region(loop.end - 1) - first + 1;
      for (let i = 0, k = this.region(ready) - first; i < n; i++, k = (k + 1) % n) if (!this.done[first + k]) return first + k;
    }
    let k = this.region(ready);
    while (this.done[k]) k = (k + 1) % this.count;
    return k;
  }

  /** Resolves true when the whole song is done, false if stopped. */
  async start() {
    let left = this.count;
    while (left) {
      const k = this.pick(), began = performance.now();
      const input = new Int16Array(2 * WINDOW);
      for (let c = 0; c < 2; c++) input.set(this.mix[c].subarray(k * HOP, k * HOP + WINDOW), c * WINDOW);
      this.working = k;
      this.dropped = false;
      let result = null;
      try { result = await this.run(input.buffer); } catch (err) { if (!this.dropped && !this.stopped) throw err; }
      this.working = null;
      if (this.stopped) return false;
      if (!result) continue;
      this.took = (performance.now() - began) / 1000;
      this.finish(k, new Int16Array(result));
      this.onProgress(1 - --left / this.count);
    }
    return true;
  }

  finish(k, stems) {
    if (stems.length !== STEMS.length * 2 * WINDOW) throw new Error("unexpected separator output");
    const { done, out } = this;
    out.set(k, stems);
    done[k] = true;
    if (done[k - 1]) this.blend(k);
    if (done[k + 1]) this.blend(k + 1);
    this.publish(k, k * HOP, this.end(k), true);
    // Neighbours finished earlier had faded out towards this one.
    if (done[k - 1]) this.publish(k - 1, k * HOP - EDGE, k * HOP);
    if (done[k + 1]) this.publish(k + 1, (k + 1) * HOP, Math.min(this.end(k + 1), (k + 1) * HOP + OVERLAP));

    while (done[this.next] && (this.next === this.count - 1 || done[this.next + 1])) {
      const n = this.next++, from = out.get(n), length = this.end(n) - n * HOP;
      this.onStems(STEMS.map((_, s) => [0, 1].map((c) => from.slice((2 * s + c) * WINDOW, (2 * s + c) * WINDOW + length))));
      out.delete(n);
    }
  }

  /** Crossfades the end of window k-1 into the start of window k, in place. */
  blend(k) {
    const before = this.out.get(k - 1), now = this.out.get(k);
    for (let ch = 0; ch < 2 * STEMS.length; ch++) {
      const a = ch * WINDOW + HOP, b = ch * WINDOW;
      for (let i = 0; i < OVERLAP; i++) now[b + i] = Math.round(before[a + i] + ((now[b + i] - before[a + i]) * i) / OVERLAP);
    }
  }

  publish(k, from, to, fresh = false) {
    const stems = this.out.get(k), at = from - k * HOP, n = to - from;
    if (n <= 0) return;
    const fadeIn = k > 0 && !this.done[k - 1] && at === 0;
    const fadeOut = k < this.count - 1 && !this.done[k + 1];
    const tracks = Array.from({ length: STEMS.length + 1 }, () => []);
    for (let c = 0; c < 2; c++) {
      const mix = this.mix[c].subarray(from, to), left = mix.slice();
      const parts = STEMS.map((_, s) => stems.slice((2 * s + c) * WINDOW + at, (2 * s + c) * WINDOW + at + n));
      // The network's stems fall a little short of the song. The difference
      // goes with "other", so all four together are the recording exactly.
      const [a, b, d] = parts.filter((_, s) => s !== OTHER), o = parts[OTHER];
      for (let i = 0; i < n; i++) o[i] = clip(mix[i] - a[i] - b[i] - d[i]);
      for (const p of parts) {
        if (fadeIn) for (let i = 0; i < EDGE && i < n; i++) p[i] *= i / EDGE;
        if (fadeOut) for (let i = 1; i <= EDGE && i <= n; i++) p[n - i] *= (i - 1) / EDGE;
      }
      for (let i = 0; i < n; i++) left[i] = clip(mix[i] - parts[0][i] - parts[1][i] - parts[2][i] - parts[3][i]);
      parts.forEach((p, s) => tracks[s].push(p));
      tracks[STEMS.length].push(left);
    }
    this.onSplit({ offset: from, tracks, fresh });
  }
}

// --- keeping the result ------------------------------------------------------

// Bits go where they are heard (docs/mka-format.md).
const KBPS = {
  compact: { drums: 88, bass: 32, other: 88, vocals: 48 },
  balanced: { drums: 136, bass: 48, other: 136, vocals: 64 },
  high: { drums: 188, bass: 56, other: 188, vocals: 80 },
};
const FRAME = 960; // 20 ms

export const canEncode = () => typeof AudioEncoder !== "undefined";

/** Four Opus encoders fed as stretches finish; compressed audio only is held. */
export class StemEncoder {
  constructor(quality = "balanced") {
    this.at = 0;
    this.error = null;
    this.tracks = STEMS.map((name) => {
      const track = { name, codec: "A_OPUS", channels: 2, rate: 48000, packets: [], priv: null };
      const encoder = new AudioEncoder({
        output: (chunk, meta) => {
          if (meta?.decoderConfig?.description) track.priv = bytesOf(meta.decoderConfig.description).slice();
          const data = new Uint8Array(chunk.byteLength);
          chunk.copyTo(data);
          track.packets.push({ ms: track.packets.length * 20, data });
        },
        error: (e) => { this.error = e; },
      });
      encoder.configure({ codec: "opus", sampleRate: 48000, numberOfChannels: 2, bitrate: 1000 * KBPS[quality][name], opus: { frameDuration: 20000 } });
      return { track, encoder };
    });
  }

  add(stems) {
    if (this.error) return;
    const frames = stems[0][0].length;
    this.tracks.forEach(({ encoder }, s) => {
      const data = new Int16Array(2 * frames);
      data.set(stems[s][0]); data.set(stems[s][1], frames);
      const audio = new AudioData({ format: "s16-planar", sampleRate: 48000, numberOfFrames: frames, numberOfChannels: 2,
        timestamp: Math.round((this.at / 48000) * 1e6), data });
      encoder.encode(audio);
      audio.close();
    });
    this.at += frames;
  }

  /** The tracks, ready for writeMka. */
  async finish() {
    // Opus runs behind its input; without some silence the last note is cut.
    const pad = FRAME * 2 - (this.at % FRAME), seconds = this.at / 48000;
    this.add(STEMS.map(() => [new Int16Array(pad), new Int16Array(pad)]));
    await Promise.all(this.tracks.map(({ encoder }) => encoder.flush()));
    this.close();
    if (this.error) throw this.error;
    const tracks = this.tracks.map(({ track }) => track);
    if (!tracks.every((t) => t.priv)) throw new Error("no Opus header");
    for (const t of tracks) t.delayNs = Math.round((new DataView(t.priv.buffer).getUint16(10, true) / 48000) * 1e9);
    return { tracks, seconds };
  }

  close() { for (const { encoder } of this.tracks) if (encoder.state !== "closed") encoder.close(); }
}

const bytesOf = (b) => (ArrayBuffer.isView(b) ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : new Uint8Array(b));
