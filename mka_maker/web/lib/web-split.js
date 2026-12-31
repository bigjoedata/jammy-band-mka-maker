// Splitting a recording in a computer's own browser: for the player at
// jammyband.com/play and the MKA Maker page at /maker. The model is only on the
// website (tools/build_site.py), which says where in a meta tag.
const where = globalThis.document?.querySelector('meta[name="split"]')?.content;
// A phone's browser hasn't the memory; the apps do it there.
export const phone = globalThis.navigator?.userAgentData?.mobile
  ?? (/Mobi|Android/.test(globalThis.navigator?.userAgent) || (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.userAgent)));

export class BrowserSplit {
  static offered = Boolean(where) && !phone && (navigator.deviceMemory ?? 8) >= 4;
  worker = null; ready = null; asked = 0; waiting = null;

  /** Resolves when it can work; `onProgress` follows the download. */
  start(onProgress) {
    if (!this.worker) {
      this.worker = new Worker(new URL("./separator-worker.js", import.meta.url), { type: "module" });
      this.ready = new Promise((resolve, reject) => {
        this.fail = (why) => { this.fail = null; reject(new Error(why)); this.stop(); };
        this.worker.onerror = (e) => this.fail?.(e.message || "the splitter stopped");
        this.worker.onmessage = ({ data }) => {
          if (data.progress !== undefined) this.onProgress?.(data.progress);
          else if (data.ready) resolve();
          else if (data.failed) this.fail?.(data.failed);
          else if (data.id === this.waiting?.id) {
            const { resolve: done, reject: not } = this.waiting;
            this.waiting = null;
            this.on = data.on;
            if (data.error) not(new Error(data.error)); else done(data.stems);
          }
        };
      });
      this.ready.catch(() => {});
      this.worker.postMessage({ load: new URL(where, location.href).href });
    }
    this.onProgress = onProgress;
    return this.ready;
  }
  run(mix) {
    return new Promise((resolve, reject) => {
      this.waiting = { id: ++this.asked, resolve, reject };
      this.worker.postMessage({ id: this.asked, mix }, [mix]);
    });
  }
  /** The window in hand can't be stopped, only not waited for. */
  cancel() { const { reject } = this.waiting ?? {}; this.waiting = null; reject?.(new Error("cancelled")); }
  stop() { this.worker?.terminate(); this.worker = null; this.fail?.("stopped"); this.cancel(); }
}

/** "22%, about 3 min left". `each`: seconds a window takes, 0 if not known yet. */
export function howLong(done, windows, each) {
  const left = (1 - done) * windows * each, percent = `${Math.round(100 * done)}%`;
  return !left || done === 0 ? percent : `${percent}, about ${left < 50 ? `${Math.max(5, Math.ceil(left / 10) * 10)} seconds` : `${Math.ceil(left / 60)} min`} left`;
}
