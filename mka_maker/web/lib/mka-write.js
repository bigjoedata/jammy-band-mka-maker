// Writes a Jammy Band .mka (docs/mka-format.md). Everything is known before the
// first byte goes out, so sizes are exact, the index sits up front, and there
// is no second pass.
const utf8 = new TextEncoder();
const CLUSTER_MS = 5000;

function uintBytes(v, n) {
  if (!n) { n = 1; while (v >= 256 ** n) n++; }
  const out = new Uint8Array(n);
  for (let i = n - 1; i >= 0; i--) { out[i] = v % 256; v = Math.floor(v / 256); }
  return out;
}

const length = (x) => (Array.isArray(x) ? x.reduce((n, y) => n + length(y), 0) : x.length);
const f64 = (v) => { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, v); return b; };

/** An element: `body` is bytes, a string, a number, or a list of elements. */
function el(id, body, bytes) {
  if (typeof body === "string") body = utf8.encode(body);
  else if (typeof body === "number") body = uintBytes(body, bytes);
  const n = length(body), size = uintBytes(n, 8);
  size[0] |= 0x01; // always an 8-byte size
  return [uintBytes(id), size, body];
}

const simple = (name, value) => el(0x67c8, [el(0x45a3, name), el(0x4487, String(value))]);
const uid = () => { const b = crypto.getRandomValues(new Uint8Array(7)); b[0] |= 1; return b; };

/**
 * `tracks`: [{name, codec, priv, channels, rate, delayNs, packets: [{ms, data}]}]
 * `attachments`: [{filename, mimetype, data}], charts first, sync last.
 * Returns the file as a list of byte arrays, ready for a Blob.
 */
export function writeMka({ title, artist, seconds, tracks, attachments, tags }) {
  const head = el(0x1a45dfa3, [el(0x4286, 1), el(0x42f7, 1), el(0x42f2, 4), el(0x42f3, 8),
    el(0x4282, "matroska"), el(0x4287, 4), el(0x4285, 2)]);
  const info = el(0x1549a966, [el(0x2ad7b1, 1000000), el(0x4489, f64(seconds * 1000)), el(0x7ba9, title),
    el(0x4d80, "Jammy Band"), el(0x5741, "Jammy Band")]);
  const trackList = el(0x1654ae6b, tracks.map((t, i) => el(0xae, [
    el(0xd7, i + 1), el(0x73c5, uid()), el(0x83, 2), el(0x9c, 0), el(0x22b59c, "und"), el(0x536e, t.name), el(0x86, t.codec),
    ...(t.priv ? [el(0x63a2, t.priv)] : []),
    ...(t.delayNs ? [el(0x56aa, t.delayNs), el(0x56bb, 80000000)] : []),
    el(0xe1, [el(0xb5, f64(t.rate)), el(0x9f, t.channels), ...(t.bits ? [el(0x6264, t.bits)] : [])]),
  ])));
  const files = attachments.length ? el(0x1941a469, attachments.map((a) => el(0x61a7, [
    el(0x466e, a.filename), el(0x4660, a.mimetype), el(0x465c, a.data), el(0x46ae, uid())]))) : [];
  const tagList = el(0x1254c367, [el(0x7373, [el(0x63c0, []),
    simple("ARTIST", artist), ...Object.entries(tags).map(([k, v]) => simple(k, v))])]);

  // Clusters, interleaved by time.
  const all = tracks.flatMap((t, i) => t.packets.map((p) => ({ ...p, track: i + 1 }))).sort((a, b) => a.ms - b.ms || a.track - b.track);
  const clusters = [];
  for (const p of all) {
    let c = clusters.at(-1);
    if (!c || p.ms - c.ms >= CLUSTER_MS) clusters.push(c = { ms: Math.round(p.ms), blocks: [] });
    const at = Math.round(p.ms) - c.ms;
    c.blocks.push(el(0xa3, [Uint8Array.of(0x80 | p.track, at >> 8, at & 255, 0x80), p.data]));
  }
  const body = clusters.map((c) => el(0x1f43b675, [el(0xe7, c.ms, 8), ...c.blocks]));

  const cues = (positions) => el(0x1c53bb6b, clusters.map((c, i) => el(0xbb, [el(0xb3, c.ms, 8),
    el(0xb7, [el(0xf7, 1), el(0xf1, positions[i], 8)])])));
  const seek = (at) => el(0x114d9b74, at.map(([id, pos]) => el(0x4dbb, [el(0x53ab, uintBytes(id)), el(0x53ac, pos, 8)])));
  const front = [[0x1549a966, info], [0x1654ae6b, trackList], [0x1941a469, files], [0x1254c367, tagList], [0x1c53bb6b, cues(clusters.map(() => 0))]]
    .filter(([, e]) => length(e));
  let pos = length(seek(front.map(([id]) => [id, 0])));
  const where = front.map(([id, e]) => { const p = [id, pos]; pos += length(e); return p; });
  const positions = body.map((b) => { const p = pos; pos += length(b); return p; });
  front[front.length - 1][1] = cues(positions);
  return [head, el(0x18538067, [seek(where), ...front.map(([, e]) => e), ...body])].flat(Infinity);
}
