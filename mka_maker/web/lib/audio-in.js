// Splits an ordinary audio file into the packets a .mka holds, untouched: the
// same choice the MKA Maker makes, because re-encoding a lossy file codes its
// artefacts as if they were music. Returns one track for mka-write.js, or null
// for something only the platform's own decoder understands.
import { SongError, concat, opusSamples } from "./mka.js";

const ascii = (b, at, n) => String.fromCharCode(...b.subarray(at, at + n));
const u32 = (b, at) => b[at] * 2 ** 24 + (b[at + 1] << 16) + (b[at + 2] << 8) + b[at + 3];
const u16 = (b, at) => (b[at] << 8) | b[at + 1];

/** What a file is, from its bytes: names lie and pickers drop extensions. */
export function sniff(b) {
  if (u32(b, 0) === 0x1a45dfa3) return "mka";
  if (ascii(b, 0, 2) === "PK") return "zip";
  if (ascii(b, 0, 4) === "MThd" || (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "RMID")) return "midi";
  if (ascii(b, 1, 18) === "FICHIER GUITAR PRO" || /^BCF[SZ]$/.test(ascii(b, 0, 4))) return "chart";
  if (ascii(b, 0, 4) === "fLaC" || ascii(b, 0, 4) === "OggS" || ascii(b, 0, 3) === "ID3" || ascii(b, 0, 4) === "RIFF"
    || ascii(b, 0, 4) === "FORM" || ascii(b, 4, 4) === "ftyp" || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return "audio";
  return null;
}

export function demux(b) {
  if (ascii(b, 0, 4) === "fLaC") return flac(b);
  if (ascii(b, 0, 4) === "OggS") return ogg(b);
  if (ascii(b, 4, 4) === "ftyp") return mp4(b);
  if (ascii(b, 0, 3) === "ID3" || b[0] === 0xff) return mp3(b);
  return null;
}

// --- MP3 ---------------------------------------------------------------------

const KBPS = {
  1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};

function mp3Header(b, at) {
  if (b[at] !== 0xff || (b[at + 1] & 0xe6) !== 0xe2) return null; // layer III
  const version = (b[at + 1] >> 3) & 3, kbps = KBPS[version === 3 ? 1 : 2][b[at + 2] >> 4];
  const hz = [44100, 48000, 32000][(b[at + 2] >> 2) & 3];
  if (version === 1 || !kbps || !hz) return null;
  const rate = version === 3 ? hz : version === 2 ? hz / 2 : hz / 4, samples = version === 3 ? 1152 : 576;
  return { rate, samples, channels: b[at + 3] >> 6 === 3 ? 1 : 2, version,
    size: Math.floor(((samples / 8) * kbps * 1000) / rate) + ((b[at + 2] >> 1) & 1) };
}

function mp3(b) {
  let at = 0;
  while (ascii(b, at, 3) === "ID3") at += 10 + ((b[at + 6] << 21) | (b[at + 7] << 14) | (b[at + 8] << 7) | b[at + 9]);
  const packets = [];
  let first = null, samples = 0;
  while (at + 4 <= b.length) {
    const h = mp3Header(b, at);
    // Two in a row, or it is a coincidence in someone's album art.
    if (!h || (!first && at + h.size + 4 <= b.length && !mp3Header(b, at + h.size))) { at++; continue; }
    if (at + h.size > b.length) break;
    const data = b.subarray(at, at + h.size);
    at += h.size;
    if (!first) {
      first = h;
      // The encoder's note to decoders is a silent frame, not music.
      const side = 4 + (h.version === 3 ? (h.channels === 1 ? 17 : 32) : h.channels === 1 ? 9 : 17);
      if (/^(Xing|Info)$/.test(ascii(data, side, 4)) || ascii(data, 36, 4) === "VBRI") continue;
    }
    packets.push({ ms: (1000 * samples) / h.rate, data });
    samples += h.samples;
  }
  if (packets.length < 10) return null;
  return { codec: "A_MPEG/L3", priv: null, rate: first.rate, channels: first.channels, packets, seconds: samples / first.rate };
}

// --- FLAC --------------------------------------------------------------------

function crc8(b, from, to) {
  let c = 0;
  for (let i = from; i < to; i++) { c ^= b[i]; for (let k = 0; k < 8; k++) c = c & 0x80 ? ((c << 1) ^ 7) & 255 : (c << 1) & 255; }
  return c;
}

/** {number, blockSize} if a frame header starts here. */
function flacHeader(b, at, fixed) {
  if (b[at] !== 0xff || (b[at + 1] & 0xfe) !== 0xf8 || (b[at + 3] & 1)) return null;
  const bs = b[at + 2] >> 4, sr = b[at + 2] & 15;
  if (!bs || sr === 15) return null;
  let p = at + 4, number = b[p], more = 0;
  if (number & 0x80) {
    more = Math.clz32(~(number << 24)) - 1;
    if (more < 1 || more > 6) return null;
    number &= 0x3f >> more;
  }
  for (p++; more > 0; more--, p++) { if ((b[p] & 0xc0) !== 0x80) return null; number = number * 64 + (b[p] & 0x3f); }
  let size = bs === 1 ? 192 : bs < 6 ? 576 << (bs - 2) : bs >= 8 ? 256 << (bs - 8) : 0;
  if (bs === 6) size = b[p++] + 1;
  else if (bs === 7) { size = u16(b, p) + 1; p += 2; }
  if (sr === 12) p++; else if (sr > 12) p += 2;
  if (crc8(b, at, p) !== b[p]) return null;
  return { size, start: b[at + 1] & 1 ? number : number * fixed };
}

function flac(b) {
  let at = 4, info = null, last = false;
  while (!last) {
    const n = (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3];
    last = Boolean(b[at] & 0x80);
    if ((b[at] & 0x7f) === 0) info = b.subarray(at + 4, at + 4 + n);
    at += 4 + n;
    if (at > b.length) return null;
  }
  const rate = (info[10] << 12) | (info[11] << 4) | (info[12] >> 4), channels = ((info[12] >> 1) & 7) + 1, fixed = u16(info, 0);
  const packets = [];
  let start = at, sample = 0;
  const first = flacHeader(b, at, fixed);
  if (!first) return null;
  let next = first.start + first.size;
  sample = first.start;
  for (let i = at + 10; i < b.length; i++) {
    if (b[i] !== 0xff) continue;
    const h = flacHeader(b, i, fixed);
    if (!h || h.start !== next) continue; // a sync code inside the music
    packets.push({ ms: (1000 * sample) / rate, data: b.subarray(start, i) });
    start = i; sample = h.start; next = h.start + h.size; i += 10;
  }
  packets.push({ ms: (1000 * sample) / rate, data: b.subarray(start) });
  // Only STREAMINFO goes along; pictures and tags have their own places.
  const priv = concat([Uint8Array.of(0x66, 0x4c, 0x61, 0x43, 0x80, 0, 0, info.length), info]);
  return { codec: "A_FLAC", priv, rate, channels, packets, seconds: next / rate };
}

// --- Ogg ---------------------------------------------------------------------

function ogg(b) {
  const packets = [];
  let at = 0, part = [], end = 0, serial = null;
  while (at + 27 <= b.length && ascii(b, at, 4) === "OggS") {
    const view = new DataView(b.buffer, b.byteOffset + at, 27), n = b[at + 26], id = view.getUint32(14, true);
    const lo = view.getUint32(6, true), hi = view.getUint32(10, true);
    serial ??= id;
    let p = at + 27 + n;
    for (let i = 0; i < n; i++) {
      const size = b[at + 27 + i];
      if (id === serial) {
        part.push(b.subarray(p, p + size));
        if (size < 255) { packets.push(part.length > 1 ? concat(part) : part[0]); part = []; }
      }
      p += size;
    }
    if (id === serial && hi !== 0xffffffff) end = hi * 2 ** 32 + lo;
    at = p;
  }
  const head = packets[0];
  if (head && ascii(head, 0, 8) === "OpusHead") {
    const skip = head[10] | (head[11] << 8);
    let samples = 0;
    const out = packets.slice(2).map((data) => { const ms = samples / 48; samples += opusSamples(data); return { ms, data }; });
    return { codec: "A_OPUS", priv: head, rate: 48000, channels: head[9], delayNs: Math.round((skip * 1e9) / 48000), packets: out, seconds: (samples - skip) / 48000 };
  }
  if (head && head[0] === 1 && ascii(head, 1, 6) === "vorbis") {
    const rate = new DataView(head.buffer, head.byteOffset).getUint32(12, true);
    const lace = (n) => [...Array(Math.floor(n / 255)).fill(255), n % 255];
    const priv = concat([Uint8Array.of(2, ...lace(head.length), ...lace(packets[1].length)), head, packets[1], packets[2]]);
    // Per-packet times need the codec's own mode table; evenly spread is within
    // a few milliseconds and only seeking ever reads them.
    const body = packets.slice(3), seconds = end / rate;
    return { codec: "A_VORBIS", priv, rate, channels: head[11], packets: body.map((data, i) => ({ ms: (1000 * seconds * i) / body.length, data })), seconds };
  }
  return null;
}

// --- MP4 (AAC) ---------------------------------------------------------------

function* boxes(b, from = 0, to = b.length) {
  let at = from;
  while (at + 8 <= to) {
    let size = u32(b, at), head = 8;
    if (size === 1) { size = u32(b, at + 8) * 2 ** 32 + u32(b, at + 12); head = 16; }
    if (size === 0) size = to - at;
    if (size < head) return;
    yield { type: ascii(b, at + 4, 4), from: at + head, to: Math.min(to, at + size) };
    at += size;
  }
}

function find(b, box, ...path) {
  for (const type of path) {
    let hit = null;
    for (const c of boxes(b, box.from, box.to)) if (c.type === type) { hit = c; break; }
    if (!hit) return null;
    box = hit;
  }
  return box;
}

function mp4(b) {
  const moov = find(b, { from: 0, to: b.length }, "moov");
  if (!moov) return null;
  for (const trak of boxes(b, moov.from, moov.to)) {
    if (trak.type !== "trak") continue;
    const stbl = find(b, trak, "mdia", "minf", "stbl"), stsd = stbl && find(b, stbl, "stsd");
    if (!stsd || ascii(b, stsd.from + 12, 4) !== "mp4a") continue;
    const entry = { from: stsd.from + 16 + 28, to: stsd.to }, esds = find(b, entry, "esds");
    if (!esds) return null;
    // Descriptors nest: ES (3) > DecoderConfig (4) > the AudioSpecificConfig (5).
    let at = esds.from + 4, priv = null;
    while (at < esds.to) {
      const tag = b[at++];
      let n = 0, c;
      do { c = b[at++]; n = (n << 7) | (c & 127); } while (c & 128);
      if (tag === 3) at += 3; else if (tag === 4) at += 13;
      else if (tag === 5) { priv = b.subarray(at, at + n); break; } else at += n;
    }
    if (!priv || priv[0] >> 3 > 4) return null; // AAC-LC and kin only
    const mdhd = find(b, trak, "mdia", "mdhd"), rate = u32(b, mdhd.from + (b[mdhd.from] ? 20 : 12));
    const stsz = find(b, stbl, "stsz").from, count = u32(b, stsz + 8), same = u32(b, stsz + 4);
    const co64 = find(b, stbl, "co64"), stco = co64 ?? find(b, stbl, "stco"), chunks = u32(b, stco.from + 4);
    const stsc = find(b, stbl, "stsc").from, runs = u32(b, stsc + 4);
    const packets = [];
    let run = 0;
    for (let c = 0; c < chunks && packets.length < count; c++) {
      while (run + 1 < runs && u32(b, stsc + 8 + (run + 1) * 12) <= c + 1) run++;
      let p = co64 ? u32(b, stco.from + 8 + c * 8) * 2 ** 32 + u32(b, stco.from + 12 + c * 8) : u32(b, stco.from + 8 + c * 4);
      for (let k = u32(b, stsc + 12 + run * 12); k > 0 && packets.length < count; k--) {
        const size = same || u32(b, stsz + 12 + packets.length * 4);
        packets.push({ ms: (1024000 * packets.length) / rate, data: b.subarray(p, p + size) });
        p += size;
      }
    }
    if (!packets.length) throw new SongError("That audio file is incomplete.");
    return { codec: "A_AAC", priv, rate, channels: (priv[1] >> 3) & 15, packets, seconds: (packets.length * 1024) / rate };
  }
  return null;
}

/** Anything the device can play but Matroska cannot carry as it is. */
export function pcmTrack(buffer) {
  const n = buffer.length, channels = Math.min(2, buffer.numberOfChannels), step = 4800, packets = [];
  const ch = Array.from({ length: channels }, (_, c) => buffer.getChannelData(c));
  for (let at = 0; at < n; at += step) {
    const m = Math.min(step, n - at), out = new Int16Array(m * channels);
    for (let i = 0; i < m; i++) for (let c = 0; c < channels; c++) out[i * channels + c] = Math.max(-32768, Math.min(32767, ch[c][at + i] * 32768));
    packets.push({ ms: (1000 * at) / buffer.sampleRate, data: new Uint8Array(out.buffer) });
  }
  return { codec: "A_PCM/INT/LIT", priv: null, rate: buffer.sampleRate, channels, packets, seconds: n / buffer.sampleRate, bits: 16 };
}

/** Title and artist from the file's own tags, where there are any. */
export function tagsOf(b) {
  const out = {};
  if (ascii(b, 0, 3) === "ID3") {
    const v = b[3], end = 10 + ((b[6] << 21) | (b[7] << 14) | (b[8] << 7) | b[9]);
    for (let at = 10; at + 10 < end && b[at];) {
      const id = ascii(b, at, 4), n = v === 4 ? (b[at + 4] << 21) | (b[at + 5] << 14) | (b[at + 6] << 7) | b[at + 7] : u32(b, at + 4);
      const key = { TIT2: "title", TPE1: "artist" }[id];
      if (key && n > 1) {
        const enc = ["latin1", "utf-16", "utf-16be", "utf-8"][b[at + 10]] ?? "utf-8";
        out[key] = new TextDecoder(enc).decode(b.subarray(at + 11, at + 10 + n)).split("\0")[0].trim();
      }
      at += 10 + n;
    }
  } else if (ascii(b, 0, 4) === "fLaC") {
    for (let at = 4, last = false; !last && at < b.length;) {
      const n = (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3];
      last = Boolean(b[at] & 0x80);
      if ((b[at] & 0x7f) === 4) comments(b.subarray(at + 4, at + 4 + n), out);
      at += 4 + n;
    }
  } else if (ascii(b, 0, 4) === "OggS") {
    // The comment packet starts the second page.
    const page = 28 + b[27], at = page + 27 + b[page + 26];
    if (ascii(b, at, 8) === "OpusTags") comments(b.subarray(at + 8), out);
    else if (ascii(b, at + 1, 6) === "vorbis") comments(b.subarray(at + 7), out);
  } else if (ascii(b, 4, 4) === "ftyp") {
    const meta = find(b, { from: 0, to: b.length }, "moov", "udta", "meta");
    const ilst = meta && find(b, { from: meta.from + 4, to: meta.to }, "ilst");
    if (ilst) for (const c of boxes(b, ilst.from, ilst.to)) {
      const key = { "\xa9nam": "title", "\xa9ART": "artist" }[c.type], data = key && find(b, c, "data");
      if (data) out[key] = new TextDecoder().decode(b.subarray(data.from + 8, data.to));
    }
  }
  return out;
}

function comments(b, out) {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  try {
    let at = 4 + view.getUint32(0, true);
    for (let k = view.getUint32(at, true), p = at + 4; k > 0; k--) {
      const n = view.getUint32(p, true), [key, ...rest] = new TextDecoder().decode(b.subarray(p + 4, p + 4 + n)).split("=");
      if (/^(title|artist)$/i.test(key)) out[key.toLowerCase()] ??= rest.join("=");
      p += 4 + n;
    }
  } catch { /* cut short; names are a convenience */ }
}
