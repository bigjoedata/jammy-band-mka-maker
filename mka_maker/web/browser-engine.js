// Splitting by the visitor's own browser, on jammyband.com/maker. Nothing is
// sent anywhere: what the player does while a song plays, done straight through.
import { INPUT_RATE, decimate } from "./lib/align.js";
import { STEMS } from "./lib/mka.js";
import { Splitter, StemEncoder, canEncode } from "./lib/split.js";
import { BrowserSplit, howLong, phone } from "./lib/web-split.js";

export class Refused extends Error {}
const RATE = 48000;
let splitter = null, worker = null;

export async function about() {
  return {
    text: "This page does all the work on your computer, and nothing is uploaded. A song usually takes one to five minutes, depending on how fast your computer is, and longer on an old one. The first time, it downloads about 120 MB.",
    blocked: phone ? "Making a song here needs a computer. The Jammy Band app does it on Android."
      : !BrowserSplit.offered ? "This computer doesn't have enough memory to split a recording."
        : !canEncode() ? "This browser can't make an .mka. Try a current Chrome, Edge, Firefox or Safari." : "",
  };
}

export function cancel() {
  splitter?.stop();
  worker?.stop();
  splitter = worker = null;
}

const int16 = (x) => Int16Array.from(x, (v) => Math.max(-32768, Math.min(32767, v * 32768)));

/** Files that play together, added up, as [left, right]. */
async function decode(files) {
  const heard = [];
  for (const bytes of files) {
    try { heard.push(await new OfflineAudioContext(2, 1, RATE).decodeAudioData(bytes.slice().buffer)); } catch { throw new Refused("Your browser can't read that recording. An MP3 or WAV should work."); }
  }
  const out = [0, 1].map(() => new Float32Array(Math.max(...heard.map((b) => b.length))));
  for (const b of heard) out.forEach((o, c) => { const x = b.getChannelData(Math.min(c, b.numberOfChannels - 1)); for (let i = 0; i < x.length; i++) o[i] += x[i]; });
  return out;
}

export async function split(files, { check, step, quality }) {
  step("Reading the recording…");
  const groups = new Map();
  for (const [name, bytes] of files) groups.set(name, [...(groups.get(name) ?? []), bytes]);
  const audio = new Map();
  for (const [name, list] of groups) audio.set(name, (await decode(list)).map(int16));
  check();
  const frames = Math.max(...[...audio.values()].map((a) => a[0].length));
  const listen = { bass: new Float32Array(frames), other: new Float32Array(frames) }, encoder = new StemEncoder(quality);
  let at = 0;
  const keep = (stems) => {
    for (const name of ["bass", "other"]) { const [l, r] = stems[STEMS.indexOf(name)]; for (let i = 0; i < l.length; i++) listen[name][at + i] = (l[i] + r[i]) / 65536; }
    at += stems[0][0].length;
    encoder.add(stems);
  };
  try {
    if (audio.has("mix")) await separate(audio.get("mix"), keep, { check, step });
    else {
      step("Packing the parts…", "", 0.5);
      const silence = new Int16Array(RATE);
      for (let from = 0; from < frames; from += RATE) {
        const n = Math.min(RATE, frames - from);
        keep(STEMS.map((s) => [0, 1].map((c) => { const out = silence.slice(0, n), x = audio.get(s)?.[c]; if (x) out.set(x.subarray(from, from + n)); return out; })));
      }
    }
    check();
    const { tracks, seconds } = await encoder.finish();
    return { tracks: tracks.map((t) => ({ ...t, seconds })), bass: decimate(listen.bass, RATE / INPUT_RATE), other: decimate(listen.other, RATE / INPUT_RATE) };
  } finally { encoder.close(); }
}

async function separate(mix, onStems, { check, step }) {
  const mine = worker = new BrowserSplit();
  try {
    step("Getting ready…");
    await mine.start((p) => { if (worker === mine && p < 1) step("Downloading the splitter…", `${Math.round(100 * p)}%. Only the first time`, p); });
    check();
    const work = splitter = new Splitter({
      mix, onStems, run: (b) => mine.run(b),
      onProgress: (p) => step("Splitting into parts…", `${howLong(p, work.count, work.took)}. You can use other tabs meanwhile`, 0.9 * p),
    });
    step("Splitting into parts…", "Working out how long this will take");
    if (!await work.start()) check();
  } catch (err) {
    check(); // cancelled
    console.error(err);
    throw new Refused("Your browser couldn't split this recording. It may be short of memory: close some tabs and try again, or use another browser.");
  } finally {
    mine.stop();
    if (worker === mine) worker = null;
  }
}
