// Imports a feedpak (an open song package used by several note-highway games;
// spec: github.com/kipcd/feedpak-spec, CC0). It already holds what alignment
// would find: notes and beats in seconds. What it lacks is notation, so the
// tab is engraved here from the notes, on a quarter-beat grid.
import { laneNames } from "./chart.js";
import { feedpakWords } from "./lyrics.js";
import { feedpakTechniques } from "./techniques.js";
import { SongError } from "./mka.js";

const text = new TextDecoder();
const le16 = (b, at) => b[at] | (b[at + 1] << 8);
const le32 = (b, at) => (le16(b, at) | (le16(b, at + 2) << 16)) >>> 0;

/** name -> {method, data}, from the zip's own index. */
function entries(b) {
  let at = b.length - 22;
  while (at >= 0 && le32(b, at) !== 0x06054b50) at--;
  if (at < 0) throw new SongError("This file is incomplete. Copy it across again.");
  const out = new Map();
  let p = le32(b, at + 16);
  for (let k = le16(b, at + 10); k > 0; k--) {
    if (le32(b, p) !== 0x02014b50) throw new SongError("This file is damaged.");
    const n = le16(b, p + 28), local = le32(b, p + 42);
    const from = local + 30 + le16(b, local + 26) + le16(b, local + 28);
    out.set(text.decode(b.subarray(p + 46, p + 46 + n)), { method: le16(b, p + 10), data: b.subarray(from, from + le32(b, p + 20)) });
    p += 46 + n + le16(b, p + 30) + le16(b, p + 32);
  }
  return out;
}

export function isFeedpak(b) {
  try { return [...entries(b).keys()].some((n) => /(^|\/)manifest\.yaml$/.test(n)); } catch { return false; }
}

async function inflate({ method, data }) {
  if (method === 0) return data;
  if (method !== 8) throw new SongError("This file is packed in a way Jammy Band can't read.");
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// --- the manifest ------------------------------------------------------------

function scalar(s) {
  s = s.trim();
  if (/^".*"$/.test(s)) { try { return JSON.parse(s); } catch { return s.slice(1, -1); } }
  if (/^'.*'$/.test(s)) return s.slice(1, -1).replace(/''/g, "'");
  if (/^\[.*\]$/.test(s)) return s.slice(1, -1).split(",").filter((x) => x.trim()).map(scalar);
  if (/^(true|yes)$/i.test(s)) return true;
  if (/^(false|no)$/i.test(s)) return false;
  if (s === "" || s === "~" || s === "null") return null;
  return /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(s) ? Number(s) : s;
}

/** The YAML a manifest uses: nested maps, lists of maps, scalars. */
export function yaml(source) {
  const lines = [];
  for (const raw of source.replace(/^\ufeff/, "").split(/\r?\n/)) {
    // A # starts a comment only outside quotes and after a space.
    const line = raw.replace(/^((?:[^"'#]|"(?:\\.|[^"\\])*"|'[^']*'|\S#)*?)(?:^|\s)#.*$/, "$1").trimEnd();
    if (line.trim() && !/^(---|\.\.\.|%)/.test(line)) lines.push({ in: line.search(/\S/), s: line.trim() });
  }
  let at = 0;
  const KEY = /^("(?:\\.|[^"\\])*"|'[^']*'|[^\s"'[{][^:]*?)\s*:(?:\s+(.*))?$/;
  const block = (indent) => {
    if (!lines[at] || lines[at].in < indent) return null;
    return /^-(\s|$)/.test(lines[at].s) ? list(lines[at].in) : map(lines[at].in);
  };
  const list = (indent) => {
    const out = [];
    while (lines[at]?.in === indent && /^-(\s|$)/.test(lines[at].s)) {
      const l = lines[at], rest = l.s.slice(1).trimStart();
      if (!rest) { at++; out.push(block(indent + 1)); }
      else if (KEY.test(rest)) { l.in += l.s.length - rest.length; l.s = rest; out.push(map(l.in)); }
      else { at++; out.push(scalar(rest)); }
    }
    return out;
  };
  const map = (indent) => {
    const out = {};
    while (lines[at]?.in === indent) {
      const m = KEY.exec(lines[at].s);
      if (!m) throw new SongError("This feedpak's manifest couldn't be read.");
      at++;
      const key = String(scalar(m[1]));
      if (m[2] === undefined) out[key] = block(/^-/.test(lines[at]?.s ?? "") ? indent : indent + 1);
      else if (/^[|>][-+]?$/.test(m[2])) {
        const folded = [];
        while (lines[at]?.in > indent) folded.push(lines[at++].s);
        out[key] = folded.join(m[2][0] === "|" ? "\n" : " ");
      } else out[key] = scalar(m[2]);
    }
    return out;
  };
  return block(0) ?? {};
}

// --- the song ----------------------------------------------------------------

function openStrings(offsets, bass) {
  const n = offsets.length;
  const standard = bass
    ? { 4: [28, 33, 38, 43], 5: [23, 28, 33, 38, 43], 6: [23, 28, 33, 38, 43, 48] }[n]
    : { 6: [40, 45, 50, 55, 59, 64], 7: [35, 40, 45, 50, 55, 59, 64], 8: [30, 35, 40, 45, 50, 55, 59, 64] }[n];
  return standard?.map((m, i) => m + (offsets[i] || 0));
}

/** Bars with their beats' own times, from the beat list. */
function barsOf(beats, end) {
  const bars = [];
  const sorted = beats.filter((b) => Number.isFinite(b.time)).sort((a, b) => a.time - b.time);
  for (const b of sorted) {
    if (b.measure > 0) bars.push({ beats: [b.time] });
    else bars.at(-1)?.beats.push(b.time); // beats before the first bar line lead in
  }
  bars.forEach((bar, i) => {
    const last = bar.beats.at(-1), step = bar.beats.length > 1 ? last - bar.beats.at(-2) : 0.5;
    bar.end = bars[i + 1]?.beats[0] ?? Math.min(end, last + step);
    if (bar.end <= last) bar.end = last + step;
  });
  return bars;
}

export async function readFeedpak(bytes) {
  const zip = entries(bytes);
  const root = [...zip.keys()].find((n) => /(^|\/)manifest\.yaml$/.test(n)).replace(/manifest\.yaml$/, "");
  const read = async (path) => {
    const e = path && zip.get(root + String(path).replace(/^\.\//, ""));
    return e ? inflate(e) : null;
  };
  const json = async (path) => {
    const b = await read(path);
    if (!b) return null;
    try { return JSON.parse(text.decode(b).replace(/^\ufeff/, "")); } catch { throw new SongError("This feedpak's chart couldn't be read."); }
  };
  const man = yaml(text.decode(await read("manifest.yaml")));

  const charts = [];
  for (const a of man.arrangements ?? []) {
    if (!a?.file || ["drums", "piano", "keys", "vocals"].includes(a.type)) continue;
    const doc = await json(a.file);
    if (!doc) continue;
    const name = a.name || doc.name || a.id, offsets = a.tuning ?? doc.tuning ?? [0, 0, 0, 0, 0, 0];
    const bass = /bass/i.test(`${a.id} ${name} ${a.type ?? ""}`) || offsets.length < 6;
    let tuning = openStrings(offsets, bass);
    const notes = [
      ...(doc.notes ?? []).map((n) => ({ t: n.t, s: n.s, f: n.f, sus: n.sus || 0, how: feedpakTechniques(n) })),
      ...(doc.chords ?? []).flatMap((c) => (c.notes ?? []).map((n) => ({ t: c.t, s: n.s, f: n.f, sus: n.sus || 0, how: feedpakTechniques(n) }))),
    ].filter((n) => Number.isFinite(n.t) && n.f >= 0 && n.s >= 0 && n.s < offsets.length).sort((p, q) => p.t - q.t || p.s - q.s);
    // Converters often give a four-string bass six slots.
    if (bass && offsets.length === 6 && notes.every((n) => n.s < 4)) tuning = openStrings(offsets.slice(0, 4), true);
    if (tuning && notes.length) charts.push({ name: String(name), bass, tuning, notes, doc });
  }
  if (!charts.length) throw new SongError("This feedpak has no bass or guitar part.");

  const line = await json(man.song_timeline);
  const embedded = charts.map((c) => c.doc).find((d) => d.beats?.length);
  const lastNote = Math.max(...charts.flatMap((c) => c.notes.map((n) => n.t + n.sus)));
  const end = Math.max(Number(man.duration) || 0, lastNote);
  let bars = barsOf(line?.beats?.length ? line.beats : embedded?.beats ?? [], end);
  // The minimal package carries no beats at all; two-second bars at least
  // keep the page moving.
  if (!bars.length) bars = Array.from({ length: Math.max(1, Math.ceil(end / 2)) }, (_, i) => ({ beats: [0, 0.5, 1, 1.5].map((x) => i * 2 + x), end: i * 2 + 2 }));

  const parts = charts.map((c, index) => ({
    index, label: `${c.name} (${c.bass ? "bass" : "guitar"}, ${c.tuning.length}-string)`, family: c.bass ? "bass" : "guitar",
    tuning: c.tuning, lanes: laneNames(c.tuning),
    notes: c.notes.map((n) => [n.t, n.t + Math.max(0.12, n.sus), n.s, n.f, c.tuning[n.s] + n.f, ...(n.how ? [n.how] : [])]),
  }));
  const stems = await pickStems(man.stems ?? [], read);
  return {
    title: String(man.title || "Untitled"), artist: String(man.artist ?? ""), duration: Number(man.duration) || 0,
    stems, separated: Boolean(stems.bass),
    lyrics: feedpakWords(await json(man.lyrics).catch(() => null)),
    tabs: [{ filename: "", mimetype: "text/x-alphatex", tex: engrave(charts, bars) }], selectedTab: 0,
    sync: {
      version: 1, techniques: true, tab_index: 0, part_index: (parts.find((p) => p.family === "bass") ?? parts[0]).index, approximate: false, transpose: 0,
      bars: bars.map((b, i) => [b.beats[0], b.end, i + 1, b.beats.length]), parts,
    },
  };
}

/** `full` is the whole song and never summed with the instruments (spec 5.3). */
async function pickStems(list, read) {
  const found = { drums: [], bass: [], other: [], vocals: [] };
  let full = null;
  for (const s of list) {
    const file = s?.file && await read(s.file);
    if (!file) continue;
    if (s.id === "full") { full = file; continue; }
    if (s.default === false) continue; // clicks and alternates
    const name = String(s.id).toLowerCase();
    found[/drum|percussion/.test(name) ? "drums" : /bass/.test(name) ? "bass" : /vocal|voice/.test(name) ? "vocals" : "other"].push(file);
  }
  const instruments = Object.values(found).flat();
  if (found.bass.length || !full) {
    if (!instruments.length) throw new SongError("This feedpak has no audio in it.");
    const out = {};
    for (const [k, files] of Object.entries(found)) if (files.length) out[k] = { files };
    return out.bass ? out : { mix: { files: instruments } };
  }
  return { mix: { files: [full] } };
}

// --- notation ----------------------------------------------------------------

const LENGTHS = { 4: { 1: "16", 2: "8", 3: "8 d", 4: "4" }, 3: { 1: "8 t", 2: "4 t", 3: "4" } };

/** Which grid, quarters or thirds of a beat, sits closer to these onsets. */
function gridFor(points) {
  const miss = (g) => points.reduce((s, x) => s + Math.abs(x * g - Math.round(x * g)) / g, 0);
  return miss(3) + 0.02 * points.length < miss(4) ? 3 : 4;
}

export function engrave(charts, bars) {
  const out = [];
  for (const c of charts) {
    const strings = c.tuning.length, names = [...c.tuning].reverse().map(pitch);
    out.push(`\\track "${c.name.replace(/["\\]/g, "")}"`, `\\staff {score tabs}`, `\\tuning ${names.join(" ")}`);
    let k = 0, ringing = null, sig = 0;
    // A beat's onsets, keyed by grid slot; one rounded onto the next beat is
    // carried over.
    let carried = [];
    const measures = bars.map((bar) => {
      const words = [];
      if (bar.beats.length !== sig) { sig = bar.beats.length; words.push(`\\ts ${sig} 4`); }
      bar.beats.forEach((from, b) => {
        const to = bar.beats[b + 1] ?? bar.end, length = to - from, here = [];
        while (k < c.notes.length && c.notes[k].t < from - 1e-6) k++;
        while (k < c.notes.length && c.notes[k].t < to - 1e-6) here.push(c.notes[k++]);
        const grid = gridFor(here.map((n) => (n.t - from) / length)), slots = new Map();
        const put = (slot, n) => { const at = slots.get(slot) ?? slots.set(slot, new Map()).get(slot); if (!at.has(n.s)) at.set(n.s, n); };
        for (const n of carried) put(0, n);
        carried = [];
        for (const n of here) { const slot = Math.round(((n.t - from) / length) * grid); if (slot === grid) carried.push(n); else put(slot, n); }
        const at = [...slots.keys()].sort((p, q) => p - q);
        if (at[0] !== 0) at.unshift(0);
        at.forEach((slot, i) => {
          const span = (at[i + 1] ?? grid) - slot, [value, mod] = LENGTHS[grid][span].split(" ");
          const effects = mod === "d" ? " {d}" : mod === "t" ? " {tu 3}" : "";
          const chord = slots.get(slot);
          if (chord) ringing = [...chord.values()];
          const middle = from + ((slot + span / 2) / grid) * length;
          const held = !chord && ringing?.every((n) => n.t + n.sus > middle);
          const put = (n) => `${held ? "-" : n.f}.${strings - n.s}`;
          words.push(chord || held ? `${ringing.length > 1 ? `(${ringing.map(put).join(" ")})` : put(ringing[0])}.${value}${effects}` : `r.${value}${effects}`);
          if (!chord && !held) ringing = null;
        });
      });
      return words.join(" ");
    });
    out.push(measures.join(" |\n"));
  }
  return out.join("\n");
}

const pitch = (m) => `${["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"][m % 12]}${Math.floor(m / 12) - 1}`;
