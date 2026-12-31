// Reads a Jammy Band .mka (docs/mka-format.md) without a media framework.
//
// Neither iOS nor the Web Audio API opens Matroska, but the container is
// simple: this walks the EBML tree, collects each stem's packets, and rewraps
// them as Ogg (Opus) or native FLAC, which decodeAudioData does accept.

const ID = {
  Segment: 0x18538067, Info: 0x1549a966, Tracks: 0x1654ae6b, Cluster: 0x1f43b675,
  Tags: 0x1254c367, Attachments: 0x1941a469,
  Title: 0x7ba9, Duration: 0x4489, TimestampScale: 0x2ad7b1,
  TrackEntry: 0xae, TrackNumber: 0xd7, TrackType: 0x83, CodecID: 0x86,
  CodecPrivate: 0x63a2, Name: 0x536e, CodecDelay: 0x56aa,
  Audio: 0xe1, SamplingFrequency: 0xb5, Channels: 0x9f,
  SimpleBlock: 0xa3, BlockGroup: 0xa0, Block: 0xa1,
  AttachedFile: 0x61a7, FileName: 0x466e, FileMime: 0x4660, FileData: 0x465c,
  Tag: 0x7373, Targets: 0x63c0, SimpleTag: 0x67c8, TagName: 0x45a3, TagString: 0x4487,
  TagTrackUID: 0x63c5, TagAttachmentUID: 0x63c6,
};

export const STEMS = ["drums", "bass", "other", "vocals"];
const SYNC_FILENAMES = ["jammyband-sync.json", "buzzard-sync.json"];

export class SongError extends Error {}

const utf8 = new TextDecoder();
const text = (bytes) => utf8.decode(bytes).replace(/\0+$/, "");

function uint(bytes) {
  let v = 0;
  for (const b of bytes) v = v * 256 + b;
  return v;
}

function float(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return bytes.length === 4 ? view.getFloat32(0) : bytes.length === 8 ? view.getFloat64(0) : 0;
}

/** Yields {id, data} for each child element; `data` is a view, never a copy. */
function* children(buf) {
  let at = 0;
  while (at < buf.length) {
    const idLen = Math.clz32(buf[at]) - 23;
    if (idLen > 4) throw new SongError("This file is damaged.");
    const id = uint(buf.subarray(at, at + idLen));
    at += idLen;
    const sizeLen = Math.clz32(buf[at]) - 23;
    if (!(sizeLen <= 8)) throw new SongError("This file is damaged.");
    let size = buf[at] & (0xff >> sizeLen);
    let unknown = size === 0xff >> sizeLen;
    for (let i = 1; i < sizeLen; i++) {
      size = size * 256 + buf[at + i];
      unknown = unknown && buf[at + i] === 0xff;
    }
    at += sizeLen;
    const end = unknown ? buf.length : at + size;
    // Truncation is invisible to a header read, so it has to be caught here.
    if (end > buf.length) throw new SongError("This file is incomplete. Copy it across again.");
    yield { id, data: buf.subarray(at, end) };
    at = end;
  }
}

function parseBlock(data, packets) {
  const len = Math.clz32(data[0]) - 23;
  const track = uint(data.subarray(0, len)) & ((1 << (7 * len)) - 1);
  if (data[len + 2] & 0x06) throw new SongError("This file uses a layout Jammy Band can't read.");
  packets.get(track)?.push(data.subarray(len + 3));
}

export function parse(arrayBuffer) {
  const file = new Uint8Array(arrayBuffer);
  if (file.length < 64 || uint(file.subarray(0, 4)) !== 0x1a45dfa3) {
    throw new SongError("This isn't a Jammy Band song file.");
  }
  let segment = null;
  for (const el of children(file)) {
    // Stop here: a file rewritten in place can have old bytes after its end.
    if (el.id === ID.Segment) { segment = el.data; break; }
  }
  if (!segment) throw new SongError("This file is damaged.");

  const packets = new Map();
  const tracks = [];
  const attachments = [];
  const tags = {};
  let title = "", duration = 0, scale = 1e6;

  for (const el of children(segment)) {
    if (el.id === ID.Info) {
      for (const c of children(el.data)) {
        if (c.id === ID.Title) title = text(c.data);
        else if (c.id === ID.Duration) duration = float(c.data);
        else if (c.id === ID.TimestampScale) scale = uint(c.data);
      }
    } else if (el.id === ID.Tracks) {
      for (const entry of children(el.data)) {
        if (entry.id !== ID.TrackEntry) continue;
        const t = { number: 0, type: 0, codec: "", priv: null, name: "", delay: 0, rate: 44100, channels: 2 };
        for (const c of children(entry.data)) {
          if (c.id === ID.TrackNumber) t.number = uint(c.data);
          else if (c.id === ID.TrackType) t.type = uint(c.data);
          else if (c.id === ID.CodecID) t.codec = text(c.data);
          else if (c.id === ID.CodecPrivate) t.priv = c.data;
          else if (c.id === ID.Name) t.name = text(c.data);
          else if (c.id === ID.CodecDelay) t.delay = uint(c.data) / 1e9;
          else if (c.id === ID.Audio) {
            for (const a of children(c.data)) {
              if (a.id === ID.SamplingFrequency) t.rate = float(a.data);
              else if (a.id === ID.Channels) t.channels = uint(a.data);
            }
          }
        }
        if (t.type === 2) { tracks.push(t); packets.set(t.number, []); }
      }
    } else if (el.id === ID.Attachments) {
      for (const f of children(el.data)) {
        if (f.id !== ID.AttachedFile) continue;
        const a = { filename: "", mimetype: "", data: null };
        for (const c of children(f.data)) {
          if (c.id === ID.FileName) a.filename = text(c.data);
          else if (c.id === ID.FileMime) a.mimetype = text(c.data);
          else if (c.id === ID.FileData) a.data = c.data;
        }
        attachments.push(a);
      }
    } else if (el.id === ID.Tags) {
      for (const tag of children(el.data)) readTag(tag, tags);
    } else if (el.id === ID.Cluster) {
      for (const c of children(el.data)) {
        if (c.id === ID.SimpleBlock) parseBlock(c.data, packets);
        else if (c.id === ID.BlockGroup) {
          for (const b of children(c.data)) if (b.id === ID.Block) parseBlock(b.data, packets);
        }
      }
    }
  }

  const stems = {};
  // One track is the song as it came (the MKA Maker); name it so whatever the
  // tag says.
  for (const t of tracks) stems[tracks.length === 1 ? "mix" : t.name] = {
    codec: t.codec, priv: t.priv, packets: packets.get(t.number), delay: t.delay, rate: t.rate, channels: t.channels,
  };
  const isTab = (a) => !a.mimetype.startsWith("image/") && a.mimetype !== "application/json";
  const tabs = attachments.filter(isTab);
  const syncFile = attachments.find((a) => SYNC_FILENAMES.includes(a.filename));
  // The app has had two other names, and wrote its tags under each.
  const tag = (name) => tags[`jammyband_${name}`] ?? tags[`buzzard_${name}`] ?? tags[`bassjam_${name}`];

  if (!stems.mix && !STEMS.every((s) => stems[s])) throw new SongError("This file has no song in it.");
  return {
    title: title || tags.title || "",
    duration: (duration * scale) / 1e9,
    artist: tags.artist || "",
    size: tracks.reduce((n, t) => packets.get(t.number).reduce((m, p) => m + p.length, n), 0),
    stems,
    separated: STEMS.every((s) => stems[s]),
    tabs,
    pictures: attachments.filter((a) => a.mimetype.startsWith("image/")),
    selectedTab: Math.min(Number(tag("selected_tab")) || 0, Math.max(0, tabs.length - 1)),
    sync: syncFile ? JSON.parse(utf8.decode(syncFile.data)) : null,
  };
}

function readTag(tag, out) {
  if (tag.id !== ID.Tag) return;
  const found = [];
  for (const c of children(tag.data)) {
    if (c.id === ID.Targets) {
      // Per-track and per-attachment tags reuse names like "title".
      for (const t of children(c.data)) {
        if ((t.id === ID.TagTrackUID || t.id === ID.TagAttachmentUID) && uint(t.data)) return;
      }
    } else if (c.id === ID.SimpleTag) {
      let name = "", value = "";
      for (const s of children(c.data)) {
        if (s.id === ID.TagName) name = text(s.data).toLowerCase();
        else if (s.id === ID.TagString) value = text(s.data);
      }
      found.push([name, value]);
    }
  }
  for (const [name, value] of found) out[name] = value;
}

// --- rewrapping -------------------------------------------------------------

/** Samples (at 48 kHz) in one Opus packet, from its TOC byte (RFC 6716 3.1). */
export function opusSamples(packet) {
  const config = packet[0] >> 3;
  const frame = config < 12 ? [480, 960, 1920, 2880][config & 3]
    : config < 16 ? [480, 960][config & 1]
      : [120, 240, 480, 960][config & 3];
  const code = packet[0] & 3;
  return frame * (code === 0 ? 1 : code === 3 ? packet[1] & 0x3f : 2);
}

const CRC = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let k = 0; k < 8; k++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
    table[i] = r >>> 0;
  }
  return table;
})();

function rawPage(flags, granule, seq, lacing, bodies) {
  const size = lacing.reduce((a, b) => a + b, 0);
  const page = new Uint8Array(27 + lacing.length + size);
  const view = new DataView(page.buffer);
  page.set([0x4f, 0x67, 0x67, 0x53, 0, flags]);
  view.setUint32(6, granule === 2 ** 64 ? 0xffffffff : granule >>> 0, true);
  view.setUint32(10, granule === 2 ** 64 ? 0xffffffff : Math.floor(granule / 2 ** 32), true);
  view.setUint32(14, 0x42555a5a, true);
  view.setUint32(18, seq, true);
  page[26] = lacing.length;
  page.set(lacing, 27);
  let at = 27 + lacing.length;
  for (const p of bodies) { page.set(p, at); at += p.length; }
  let crc = 0;
  for (const b of page) crc = ((crc << 8) ^ CRC[((crc >>> 24) ^ b) & 0xff]) >>> 0;
  view.setUint32(22, crc, true);
  return page;
}

function oggPage(flags, granule, seq, packets) {
  const lacing = [];
  for (const p of packets) for (let n = p.length; ; n -= 255) { lacing.push(Math.min(n, 255)); if (n < 255) break; }
  return rawPage(flags, granule, seq, lacing, packets);
}

/** An Ogg Opus file from raw packets, discarding `skip` samples at the front. */
export function oggOpus(priv, packets, skip) {
  const head = priv.slice();
  new DataView(head.buffer).setUint16(10, skip, true);
  const tags = new Uint8Array(16);
  tags.set(new TextEncoder().encode("OpusTags"));
  const pages = [oggPage(2, 0, 0, [head]), oggPage(0, 0, 1, [tags])];
  let granule = 0, batch = [], segments = 0, seq = 2;
  packets.forEach((p, i) => {
    batch.push(p);
    segments += Math.floor(p.length / 255) + 1;
    granule += opusSamples(p);
    const last = i === packets.length - 1;
    const next = last ? 0 : Math.floor(packets[i + 1].length / 255) + 1;
    if (last || batch.length >= 50 || segments + next > 255) {
      pages.push(oggPage(last ? 4 : 0, granule, seq++, batch));
      batch = []; segments = 0;
    }
  });
  return concat(pages);
}

export function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/** An AAC file (ADTS) from raw frames and their AudioSpecificConfig. */
function adts(priv, packets) {
  const type = priv[0] >> 3, rate = ((priv[0] & 7) << 1) | (priv[1] >> 7), channels = (priv[1] >> 3) & 15;
  const profile = Math.min(type, 4) - 1;
  return concat(packets.flatMap((p) => {
    const n = p.length + 7;
    return [Uint8Array.of(0xff, 0xf1, (profile << 6) | (rate << 2) | (channels >> 2),
      ((channels & 3) << 6) | (n >> 11), (n >> 3) & 255, ((n & 7) << 5) | 31, 0xfc), p];
  }));
}

/** An Ogg Vorbis file. Only the last page needs a true position. */
function oggVorbis(priv, packets, seconds) {
  const sizes = [];
  let at = 1;
  for (let k = 0; k < priv[0]; k++) { let n = 0; while (priv[at] === 255) { n += 255; at++; } sizes.push(n + priv[at++]); }
  const heads = sizes.map((n) => priv.subarray(at, (at += n)));
  heads.push(priv.subarray(at));
  const rate = new DataView(heads[0].buffer, heads[0].byteOffset).getUint32(12, true);
  // Setup headers outgrow one page, so pages are cut at 255 segments.
  const pages = [], NONE = 2 ** 64; // "no packet ends here"
  let segs = [], bodies = [], seq = 0, fresh = true;
  const flush = (flags, granule) => {
    pages.push(rawPage((fresh ? 0 : 1) | flags, granule, seq++, segs, bodies));
    segs = []; bodies = [];
  };
  const add = (p) => {
    let from = 0;
    for (;;) {
      if (segs.length === 255) { const whole = from === 0; flush(0, NONE); fresh = whole; }
      const n = Math.min(255, p.length - from);
      segs.push(n); bodies.push(p.subarray(from, from + n));
      from += n;
      if (n < 255) break;
    }
  };
  add(heads[0]); flush(2, 0); fresh = true;
  add(heads[1]); add(heads[2]); flush(0, 0); fresh = true;
  packets.forEach((p, i) => {
    add(p);
    if (i === packets.length - 1) flush(4, Math.round(seconds * rate));
    else if (segs.length > 200) { flush(0, NONE); fresh = true; }
  });
  return concat(pages);
}

/** One stem as a file decodeAudioData accepts. */
export function asFile(stem, seconds) {
  const { codec, priv, packets } = stem;
  if (codec === "A_FLAC") return concat([priv, ...packets]);
  if (codec === "A_MPEG/L3") return concat(packets);
  if (codec.startsWith("A_AAC")) return adts(priv, packets);
  if (codec === "A_VORBIS") return oggVorbis(priv, packets, seconds);
  if (codec === "A_PCM/INT/LIT") return wav(stem);
  throw new SongError("This song's audio format isn't supported.");
}

/** Samples a stem's packets hold, at its own rate; 0 where only decoding tells. */
export function frameSamples({ codec = "", packets }) {
  if (codec.startsWith("A_AAC")) return packets.length * 1024;
  if (codec === "A_MPEG/L3") return packets.length * ((packets[0][1] >> 3 & 3) === 3 ? 1152 : 576);
  return 0;
}

function wav({ packets, rate, channels }) {
  const size = packets.reduce((n, p) => n + p.length, 0), head = new Uint8Array(44), view = new DataView(head.buffer);
  head.set(new TextEncoder().encode("RIFF....WAVEfmt "));
  head.set(new TextEncoder().encode("data"), 36);
  view.setUint32(4, 36 + size, true); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, channels, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * channels * 2, true);
  view.setUint16(32, channels * 2, true); view.setUint16(34, 16, true); view.setUint32(40, size, true);
  return concat([head, ...packets]);
}
