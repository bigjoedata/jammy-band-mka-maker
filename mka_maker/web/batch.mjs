// The page's work without a page, for a whole folder of songs: batch.py runs
// this with Node and talks to it in lines of JSON. It asks for one thing at a
// time; while making a song, this asks back once for the audio to be split.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";

console.log = console.info = console.warn = console.debug = console.error; // stdout is for answers
globalThis.alphaTab = createRequire(import.meta.url)("./lib/vendor/alphaTab.min.js");
const { demux } = await import("./lib/audio-in.js");
const { tempoMap } = await import("./lib/chart.js");
const { readFeedpak } = await import("./lib/feedpak.js");
const { chartOf } = await import("./lib/make.js");
const { SongError } = await import("./lib/mka.js");
const { fromFeedpak, fromPair } = await import("./recipes.js");

const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const say = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const hear = async () => { const { value, done } = await lines.next(); if (done) process.exit(0); return JSON.parse(value); };
const load = (path) => new Uint8Array(readFileSync(path));
const quiet = { check() {}, step() {} };

async function split(files) {
  const dir = mkdtempSync(join(tmpdir(), "mka-maker-"));
  try {
    // A recording is still where it was; what came out of a feedpak is not.
    say({ split: files.map(([name, bytes], i) => {
      if (typeof bytes === "string") return [name, bytes];
      const path = join(dir, `in${i}`);
      writeFileSync(path, bytes);
      return [name, path];
    }) });
    const got = await hear();
    if (got.error) throw new SongError(got.error);
    const listen = (path) => { const b = load(path); return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); };
    return { tracks: got.tracks.map(([name, path]) => ({ ...demux(load(path)), name })), bass: listen(got.bass), other: listen(got.other) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** How long the chart lasts, its repeats played out. */
function seconds(chart) {
  const at = tempoMap(chart);
  return chart.order.reduce((sum, n) => { const b = chart.bars[n - 1]; return sum + at(b.start + b.length) - at(b.start); }, 0);
}

const jobs = {
  chart({ path }) {
    const read = chartOf(load(path), basename(path));
    return { title: read.title, artist: read.artist, seconds: seconds(read) };
  },

  async feedpak({ path }) {
    const { title, artist } = await readFeedpak(load(path));
    return { title, artist };
  },

  /** The first chart that fits well, or else the one that fits best. */
  async pair({ charts, audio, known, quality, out, least }) {
    const heard = await split([["mix", audio]]);
    let best = null;
    for (const path of charts) {
      let made;
      try {
        const bytes = load(path), name = basename(path);
        made = await fromPair({ name, bytes, read: chartOf(bytes, name) }, { name: basename(audio), bytes: new Uint8Array(16) },
          { ...quiet, known, quality, split: async () => heard });
      } catch (e) { if (!(e instanceof SongError)) console.error(path, e); continue; }
      const fit = made.found / made.bars;
      if (fit >= least && (!best || fit > best.fit + 0.02)) best = { ...made, fit, path };
      if (best?.fit >= 0.9 && !best.approximate) break;
    }
    if (!best) throw new SongError("No matching chart lines up with this recording. It may be another version of the song.");
    return write(best, out);
  },

  async pack({ path, quality, out }) {
    const made = await fromFeedpak(load(path), { ...quiet, quality, split });
    return write({ ...made, path }, out);
  },
};

async function write({ blob, title, found, bars, approximate, path }, out) {
  writeFileSync(out, new Uint8Array(await blob.arrayBuffer()));
  return { title, found, bars, approximate, chart: path };
}

for (;;) {
  const job = await hear();
  try { say({ result: await jobs[job.do](job) }); } catch (e) {
    if (!(e instanceof SongError)) console.error(e);
    say({ error: e instanceof SongError ? e.message : `Couldn't be read (${e.message ?? e}).` });
  }
}
