// Reads a MIDI file as a song to play along to: its sound for band.js, its
// notes for the page. MIDI says when each key goes down and up and no more, so
// the note values, rests, voices and hands are worked out here, and so are frets
// for the guitars and basses. Everything else is read from the score.
import { NOTE_NAMES, QUARTER } from "./chart.js";
import { finger } from "./fingering.js";
import { midiWords } from "./lyrics.js";
import { SongError } from "./mka.js";

const UNIT = 24; // to the quarter: every value from a 32nd to a triplet is whole
const PROGRAMS = ("Piano|Bright piano|Electric grand|Honky-tonk piano|Electric piano|Electric piano|Harpsichord|Clavinet|Celesta|Glockenspiel|Music box|Vibraphone|Marimba|Xylophone|Tubular bells|Dulcimer|"
  + "Organ|Percussive organ|Rock organ|Church organ|Reed organ|Accordion|Harmonica|Bandoneon|Nylon guitar|Steel guitar|Jazz guitar|Clean guitar|Muted guitar|Overdriven guitar|Distorted guitar|Guitar harmonics|"
  + "Acoustic bass|Electric bass|Picked bass|Fretless bass|Slap bass|Slap bass|Synth bass|Synth bass|Violin|Viola|Cello|Double bass|Tremolo strings|Pizzicato strings|Harp|Timpani|"
  + "Strings|Slow strings|Synth strings|Synth strings|Choir|Voice|Synth voice|Orchestra hit|Trumpet|Trombone|Tuba|Muted trumpet|French horn|Brass|Synth brass|Synth brass|"
  + "Soprano sax|Alto sax|Tenor sax|Baritone sax|Oboe|English horn|Bassoon|Clarinet|Piccolo|Flute|Recorder|Pan flute|Blown bottle|Shakuhachi|Whistle|Ocarina|"
  + "Synth lead|Synth lead|Synth lead|Synth lead|Synth lead|Synth voice|Synth lead|Synth lead|Synth pad|Synth pad|Synth pad|Synth pad|Synth pad|Synth pad|Synth pad|Synth pad|"
  + "Synth effect|Synth effect|Synth effect|Synth effect|Synth effect|Synth effect|Synth effect|Synth effect|Sitar|Banjo|Shamisen|Koto|Kalimba|Bagpipe|Fiddle|Shanai|"
  + "Tinkle bell|Agogo|Steel drums|Woodblock|Taiko|Melodic tom|Synth drum|Reverse cymbal|Fret noise|Breath|Seashore|Bird|Telephone|Helicopter|Applause|Gunshot").split("|");
const FAMILY = ["piano", "chromatic percussion", "organ", "guitar", "bass", "strings", "ensemble", "brass", "reed", "pipe", "synth lead", "synth pad", "synth effects", "ethnic", "percussive", "sound effects"];

// --- the file -----------------------------------------------------------------

/** Every event in order: {tick, track, type, channel, a, b} or {tick, track, meta, data}. */
function events(b) {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let at = String.fromCharCode(...b.subarray(0, 4)) === "RIFF" ? 20 : 0;
  const format = v.getUint16(at + 8), division = v.getUint16(at + 12), out = [];
  if (format > 1) throw new SongError("This MIDI file holds several separate tunes, which Jammy Band can't open.");
  at += 8 + v.getUint32(at + 4);
  let track = 0;
  while (at + 8 <= b.length) {
    const id = String.fromCharCode(...b.subarray(at, at + 4)), end = Math.min(b.length, at + 8 + v.getUint32(at + 4));
    at += 8;
    if (id === "MTrk") {
      let tick = 0, status = 0;
      const long = () => { let n = 0, c; do { c = b[at++]; n = n * 128 + (c & 127); } while (c & 128 && at < end); return n; };
      while (at < end) {
        tick += long();
        if (b[at] & 128) status = b[at++];
        if (status === 0xff) {
          const meta = b[at++], size = long();
          out.push({ tick, track, meta, data: b.subarray(at, at + size) });
          at += size;
          if (meta === 0x2f) break;
        } else if (status >= 0xf0) at += long();
        else if (status < 0x80) throw new SongError("This MIDI file is damaged.");
        else {
          const type = status >> 4, a = b[at++], second = type === 12 || type === 13 ? 0 : b[at++];
          out.push({ tick, track, type, channel: status & 15, a, b: second });
        }
      }
      track++;
    }
    at = end;
  }
  // Frames of film instead of beats: rare, and a second is then as good as two beats.
  const ppq = division & 0x8000 ? ((256 - (division >> 8)) * (division & 255)) / 2 : division;
  if (!track || !ppq) throw new SongError("This MIDI file is damaged.");
  // Notes end before others begin, and settings come before both.
  const rank = (e) => (e.type === 9 && e.b ? 2 : e.type === 8 || e.type === 9 ? 0 : 1);
  return { ppq, list: out.sort((p, q) => p.tick - q.tick || rank(p) - rank(q)) };
}

const decode = (data) => {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(data); } catch { return new TextDecoder("windows-1252").decode(data); }
};
const words = (data) => decode(data).replace(/[\u0000-\u001f"\\]/g, " ").trim();

/** Title, bars, and for each part its notes twice: as heard, and as written. */
export function readMidi(bytes, fileName = "") {
  const { ppq, list } = events(bytes);
  const tempo = [{ tick: 0, sec: 0, per: 0.5 / ppq }], meters = [], keys = [], names = new Map(), parts = new Map();
  const channels = Array.from({ length: 16 }, () => ({ program: 0, volume: 100, swell: 127, pan: 64, pedal: false, wheel: 0, range: 2, rpn: 0 }));
  const seconds = (tick) => {
    let k = tempo.length - 1;
    while (k > 0 && tempo[k].tick > tick) k--;
    return tempo[k].sec + (tick - tempo[k].tick) * tempo[k].per;
  };
  for (const { meta, tick, data } of list) {
    if (meta !== 0x51 || data.length < 3) continue;
    const per = ((data[0] << 16) + (data[1] << 8) + data[2]) / 1e6 / ppq, sec = seconds(tick);
    if (!(per > 0)) continue;
    if (tempo.at(-1).tick === tick) tempo.pop();
    tempo.push({ tick, sec, per });
  }
  const down = new Map(), held = Array.from({ length: 16 }, () => new Set());
  const partOf = (track, channel) => {
    const id = track * 16 + channel;
    if (!parts.has(id)) {
      const c = channels[channel];
      parts.set(id, { track, channel, drums: channel === 9, program: c.program, pan: Math.max(-1, Math.min(1, (c.pan - 64) / 63)), notes: [], bends: [[0, c.wheel]], gains: [[0, loud(c)]] });
    }
    return parts.get(id);
  };
  const loud = (c) => Math.min(1.6, (c.volume / 100) ** 2) * (c.swell / 127) ** 2;
  const lift = (id, note, tick) => {
    note.up = tick;
    if (channels[note.channel].pedal) held[note.channel].add(note); else note.end = tick;
    down.delete(id);
  };
  for (const e of list) {
    const { tick, track, type, channel, a, b, meta, data } = e, c = channels[channel];
    if (meta === 0x58 && data.length > 1 && data[0]) meters.push({ tick, top: data[0], bottom: 2 ** data[1] });
    else if (meta === 0x59 && data.length > 1) keys.push({ tick, sharps: (data[0] << 24) >> 24, minor: data[1] === 1 });
    else if (meta === 3 && !names.has(track)) names.set(track, words(data));
    else if (type === 9 || type === 8) {
      const id = track * 2048 + channel * 128 + a, was = down.get(id);
      if (was) lift(id, was, tick);
      if (type === 9 && b) {
        const note = { on: tick, up: null, end: null, key: a, velocity: b, channel, program: c.program };
        down.set(id, note);
        partOf(track, channel).notes.push(note);
      }
    } else if (type === 12) c.program = a;
    else if (type === 14) {
      c.wheel = ((b * 128 + a - 8192) / 8192) * c.range;
      for (const p of parts.values()) if (p.channel === channel) p.bends.push([tick, c.wheel]);
    }
    else if (type === 11) {
      if (a === 64) {
        c.pedal = b >= 64;
        if (!c.pedal) { for (const n of held[channel]) n.end = tick; held[channel].clear(); }
      } else if (a === 7 || a === 11) {
        c[a === 7 ? "volume" : "swell"] = b;
        for (const p of parts.values()) if (p.channel === channel) p.gains.push([tick, loud(c)]);
      } else if (a === 10) c.pan = b;
      else if (a === 100 || a === 101) c.rpn = a === 101 ? (c.rpn & 127) | (b << 7) : (c.rpn & ~127) | b;
      else if (a === 6 && c.rpn === 0) c.range = b;
    }
  }
  const last = list.at(-1)?.tick ?? 0, found = [...parts.values()].filter((p) => p.notes.length);
  if (!found.length) throw new SongError("There are no notes in this MIDI file.");
  for (const p of found) for (const n of p.notes) { n.up ??= last; n.end ??= Math.max(n.up, last); }

  // Bars, as far as the last note that starts or is held.
  const until = Math.max(...found.flatMap((p) => p.notes.map((n) => Math.max(n.on + 1, n.up)))), bars = [];
  let at = 0, m = { top: 4, bottom: 4 }, k = 0;
  do {
    while (k < meters.length && meters[k].tick <= at + ppq / 32) m = meters[k++];
    const length = (ppq * 4 * m.top) / m.bottom;
    // A change of metre part way through a bar cuts it short.
    bars.push({ start: at, length, top: m.top, bottom: m.bottom });
    at += length;
  } while (at < until - ppq / 16 && bars.length < 5000);

  found.sort((p, q) => p.track - q.track || p.channel - q.channel);
  const own = new Map();
  for (const p of found) own.set(p.track, (own.get(p.track) ?? 0) + 1);
  found.forEach((p, index) => {
    p.index = index;
    p.name = p.drums ? "Drums" : PROGRAMS[p.program];
    // A track's name is its part's, unless it holds the whole band.
    const said = names.get(p.track);
    if (said && own.get(p.track) === 1 && found.length > 1 && !/^(track|staff|midi|untitled|channel)\b/i.test(said)) p.name = said.slice(0, 40);
  });
  // The first track's name is meant for the title, and as often says "Master
  // parameters". The file's own name settles which.
  const first = names.get(0) ?? "", file = fileName.replace(/_+/g, " ").trim(), long = (s) => s.toLowerCase().match(/\p{L}{4,}/gu) ?? [];
  const same = long(first).some((w) => long(file).includes(w));
  const said = (kind) => list.filter((e) => e.meta === kind).map((e) => [seconds(e.tick), decode(e.data)]);
  const sung = midiWords(said(5));
  // Karaoke files put the words in plain text events, marked with slashes.
  const lyrics = sung.length || !said(1).some(([, s]) => /^[/\\]/.test(s)) ? sung : midiWords(said(1));
  return { ppq, tempo, seconds, bars, keys, lyrics, parts: found, title: (same || !file ? first : file) || "Untitled" };
}

// --- the song -------------------------------------------------------------------

export function midiSong(bytes, fileName) {
  const midi = readMidi(bytes, fileName), { seconds, bars } = midi;
  const band = midi.parts.map((p) => ({
    index: p.index, drums: p.drums, program: p.program, pan: p.pan,
    notes: p.notes.map((n) => [seconds(n.on), Math.max(seconds(n.on) + 0.03, seconds(n.end)), n.key, n.velocity, n.program]),
    bends: p.bends.map(([t, v]) => [seconds(t), v]), gains: p.gains.map(([t, v]) => [seconds(t), v]),
  }));
  for (const p of midi.parts) fret(midi, p);
  const end = Math.max(seconds(bars.at(-1).start + bars.at(-1).length), ...band.flatMap((p) => p.notes.map((n) => n[1])));
  const pitched = midi.parts.filter((p) => !p.drums).map((p) => ({ index: p.index, label: p.name, family: FAMILY[p.program >> 3], program: p.program, suggested: Boolean(p.frets),
    tuning: p.frets?.tuning ?? [], lanes: (p.frets?.tuning ?? []).map((m) => NOTE_NAMES[m % 12]), notes: p.frets?.notes ?? [] }));
  if (!pitched.length) throw new SongError("This MIDI file has only drums in it.");
  return {
    title: midi.title, artist: "", size: bytes.length, stems: {}, separated: false, engraved: true, lyrics: midi.lyrics, duration: end + 1.5,
    band: { parts: band, duration: end + 1.5 },
    tabs: [{ filename: "", mimetype: "text/x-alphatex", tex: engraveMidi(midi) }], selectedTab: 0,
    sync: {
      version: 1, tab_index: 0, part_index: (pitched.find((p) => p.family === "bass") ?? pitched[0]).index, approximate: false, transpose: 0,
      bars: bars.map((b, i) => [seconds(b.start), seconds(b.start + b.length), i + 1, b.top]), parts: pitched,
    },
  };
}

/** Frets for a guitar or bass, unless some of it cannot be played on one. */
/** The same file as a chart to place in a recording: what readChart (chart.js)
    makes of a Guitar Pro file, with its notation and its words. */
export function midiChart(bytes, fileName) {
  const midi = readMidi(bytes, fileName), { ppq, seconds, bars } = midi, scale = QUARTER / ppq;
  const barOf = (tick) => { let lo = 0, hi = bars.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (bars[mid].start <= tick) lo = mid; else hi = mid - 1; } return lo + 1; };
  for (const p of midi.parts) fret(midi, p);
  const parts = midi.parts.map((p) => {
    const places = new Map((p.written?.chords ?? []).flatMap((c) => (c.places ? c.heard.map((n) => [n, c.places.get(n.key)]) : [])));
    const family = p.drums ? "drums" : FAMILY[p.program >> 3];
    return { index: p.index, name: p.name, label: p.name, family, isBass: family === "bass", drums: p.drums, program: p.program, suggested: Boolean(p.frets), tuning: p.frets?.tuning ?? [],
      notes: p.drums ? [] : p.notes.map((n) => { const [lane, fretted] = (p.frets && places.get(n)) ?? []; return { start: n.on * scale, duration: (n.up - n.on) * scale, midi: n.key, lane, fret: fretted, bar: barOf(n.on) }; }) };
  });
  if (!parts.some((p) => p.notes.length)) throw new SongError("This MIDI file has only drums in it.");
  const tempos = midi.tempo.map((t) => ({ tick: t.tick * scale, bpm: 60 / (t.per * ppq) }));
  return {
    title: midi.title, artist: "", tempo: tempos[0].bpm, tempos, order: bars.map((_, i) => i + 1), parts, bass: parts.find((p) => p.isBass) ?? null,
    bars: bars.map((b, i) => ({ number: i + 1, start: b.start * scale, length: b.length * scale, beats: b.top, repeatStart: false, repeatCount: 0 })),
    tex: engraveMidi(midi), words: { lines: midi.lyrics, bars: bars.map((b) => [seconds(b.start), seconds(b.start + b.length)]) },
  };
}

function fret(midi, p) {
  const family = p.drums ? "" : FAMILY[p.program >> 3], { seconds, bars, ppq } = midi;
  if (family !== "guitar" && family !== "bass") return;
  const { chords } = p.written = quantise(p.notes, bars, UNIT / ppq);
  const found = finger(chords.map((c) => ({ at: seconds(c.heard[0].on), end: seconds(Math.max(...c.heard.map((n) => n.up))), keys: [...c.notes.keys()] })), family);
  if (!found) return;
  chords.forEach((c, i) => { c.places = found.places[i]; });
  p.frets = {
    tuning: found.tuning,
    notes: chords.flatMap((c) => c.heard.map((n) => [seconds(n.on), Math.max(seconds(n.on) + 0.05, seconds(n.up)), ...c.places.get(n.key), n.key])).sort((a, b) => a[0] - b[0]),
  };
}

// --- notation --------------------------------------------------------------------

/** Steps to a beat, and what each costs: a finer grid must earn its keep. */
const GRIDS = [[1, 0], [2, 0.15], [4, 0.3], [3, 0.35], [6, 0.8], [8, 0.9]];
const VALUES = { 96: "1", 72: "2{d}", 48: "2", 36: "4{d}", 24: "4", 18: "8{d}", 12: "8", 9: "16{d}", 6: "16", 3: "32" };
const TRIPLETS = { 16: "4{tu 3}", 8: "8{tu 3}", 4: "16{tu 3}" };

/** One bar's beats: how long, and the grid each is written on. */
function beatsOf({ top, bottom }) {
  const step = (UNIT * 4) / bottom, compound = bottom >= 8 && top % 3 === 0 && top > 3;
  const size = compound ? step * 3 : bottom >= 8 ? step : UNIT, length = step * top;
  return { size, length, compound, count: length / size, top: compound ? top / 3 : length / size };
}

/** A stretch of a bar as note values: [units, tex]. `threes(beat)`: is that beat in triplets? */
export function spell(from, to, bar, threes) {
  const { size, top } = bar, out = [];
  let p = from;
  while (to - p > 0.5) {
    const beat = Math.floor(p / size), o = p - beat * size, left = to - p;
    let value = 0;
    if (threes(beat) && !(o === 0 && left >= size)) {
      value = [16, 8, 4].find((v) => v <= left && o + v <= size && o % (v === 16 ? 8 : 4) === 0);
      if (value) { out.push([value, TRIPLETS[value]]); p += value; continue; }
    }
    value = Object.keys(VALUES).map(Number).sort((a, b) => b - a).find((v) => {
      if (v > left) return false;
      if (o + v <= size) return o + v < size || o === 0 || v < size;
      const over = p + v, whole = over % size === 0;
      if (!whole && threes(Math.floor(over / size))) return false;
      if (o === 0) {
        const n = v / size;
        if (n === 2) return top === 5 ? beat === 0 || beat === 3 : beat % 2 === 0 || top === 3; // five is three and two
        if (n === 3) return beat === 0;
        if (n === 4) return beat % 4 === 0 && top !== 5;
        return n === 1.5 && beat % 2 === 0;
      }
      return v === size && o === size / 2 && beat % 2 === 0; // the middle of quaver, crotchet, quaver
    });
    if (!value) break;
    out.push([value, VALUES[value]]);
    p += value;
  }
  return out;
}

const NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const pitch = (key) => `${NAMES[key % 12]}${Math.max(0, Math.floor(key / 12) - 1)}`;
const MAJOR = { "-7": "Cb", "-6": "Gb", "-5": "Db", "-4": "Ab", "-3": "Eb", "-2": "Bb", "-1": "F", 0: "C", 1: "G", 2: "D", 3: "A", 4: "E", 5: "B", 6: "F#", 7: "C#" };

/** The key signature that leaves the fewest accidentals. */
function guessKey(parts) {
  const count = new Array(12).fill(0);
  for (const p of parts) if (!p.drums) for (const n of p.notes) count[n.key % 12] += Math.min(4, Math.max(0.25, n.up - n.on));
  let best = 0, least = Infinity;
  for (const s of [0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5]) {
    const scale = new Set([0, 2, 4, 5, 7, 9, 11].map((d) => (d + s * 7 + 84) % 12));
    const out = count.reduce((n, c, i) => n + (scale.has(i) ? 0 : c), 0);
    if (out < least - 1e-9) { least = out; best = s; }
  }
  return best;
}

const THIRDS = { 3: 2, 4: 2, 7: 4, 5: 3 }; // semitones to letters apart, as chords are spelt
const SHARP = [0, 0, 1, 1, 2, 3, 3, 4, 4, 5, 5, 6], FLAT = [0, 1, 1, 2, 2, 3, 4, 4, 5, 5, 6, 6];
const BLACK = new Set([1, 3, 6, 8, 10]);

/** D flat or C sharp? Whichever makes a chord of what sounds with it, or if
    nothing does, whatever it was called last or is next. (tick, pitch class)
    => "b", "#" or "". */
function speller(parts) {
  const all = parts.filter((p) => !p.drums).flatMap((p) => p.notes).sort((a, b) => a.on - b.on), found = new Map();
  let live = [];
  for (let i = 0; i < all.length;) {
    const { on } = all[i];
    live = live.filter((n) => n.up > on);
    for (; i < all.length && all[i].on === on; i++) live.push(all[i]);
    const pitches = [...new Set(live.map((n) => n.key % 12))];
    if (!pitches.some((p) => BLACK.has(p))) continue;
    let lean = 0;
    for (const a of pitches) for (const b of pitches) {
      const want = THIRDS[(b - a + 12) % 12];
      if (want) lean += ((FLAT[b] - FLAT[a] + 7) % 7 === want) - ((SHARP[b] - SHARP[a] + 7) % 7 === want);
    }
    found.set(on, { pitches, sign: lean > 0 ? "b" : lean < 0 ? "#" : "" });
  }
  const near = new Map(); // tick -> pitch class -> [sign, how far off]
  for (const ticks of [[...found.keys()], [...found.keys()].reverse()]) {
    const last = new Map();
    for (const t of ticks) {
      const { pitches, sign } = found.get(t), own = near.get(t) ?? near.set(t, new Map()).get(t);
      for (const pc of pitches) {
        if (sign) last.set(pc, [sign, t]);
        const [called, when] = last.get(pc) ?? [];
        if (called && !(own.get(pc)?.[1] <= Math.abs(when - t))) own.set(pc, [called, Math.abs(when - t)]);
      }
    }
  }
  return (tick, pc) => near.get(tick)?.get(pc)?.[0] ?? "";
}

/** Notes put on the grid: [{from, to, keys}] chords, in units from the start. */
function quantise(notes, bars, unit) {
  const beats = []; // {at, size, step, threes}, every beat of the piece
  for (const b of bars) {
    const shape = beatsOf(b), start = Math.round(b.start * unit);
    for (let i = 0; i < Math.ceil(shape.count - 1e-6); i++) beats.push({ at: start + i * shape.size, size: shape.size, step: 1, threes: false });
  }
  const find = (x) => { let lo = 0, hi = beats.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (beats[mid].at <= x) lo = mid; else hi = mid - 1; } return beats[lo]; };
  const onsets = new Map();
  for (const n of notes) { const b = find(n.on * unit); (onsets.get(b) ?? onsets.set(b, []).get(b)).push(n.on * unit - b.at); }
  for (const [b, list] of onsets) {
    let least = Infinity;
    for (const [grid, cost] of GRIDS) {
      const step = b.size / (b.size === 36 ? { 1: 1, 2: 3, 4: 6, 8: 12, 3: 3, 6: 6 }[grid] : grid);
      if (step < 3 || step % 1) continue;
      const miss = list.reduce((s, x) => s + Math.abs(x - Math.round(x / step) * step), 0) / list.length + cost;
      if (miss < least - 1e-9) { least = miss; b.step = step; b.threes = step % 3 > 0; }
    }
  }
  for (const b of beats) if (!onsets.has(b)) b.step = b.size;
  const snap = (x) => { const b = find(x); return b.at + Math.round((x - b.at) / b.step) * b.step; };
  const chords = new Map();
  for (const n of notes) {
    const from = snap(n.on * unit), b = find(from);
    // An ending needs no more than an eighth's precision where nothing starts.
    const e = find(n.up * unit), fine = e.threes ? e.step : Math.min(e.step, e.size === 36 ? 12 : e.size / 2);
    const to = Math.max(from + (b.step < b.size ? b.step : b.size / 2 % 1 ? b.size : b.size === 36 ? 12 : b.size / 2), e.at + Math.round((n.up * unit - e.at) / fine) * fine);
    const id = `${from}`, c = chords.get(id) ?? chords.set(id, { from, notes: new Map(), heard: [] }).get(id);
    c.heard.push(n);
    c.notes.set(n.key, Math.max(to, c.notes.get(n.key) ?? 0));
  }
  const list = [...chords.values()].sort((p, q) => p.from - q.from);
  // Players let go early, and a page of tiny rests says nothing worth reading.
  list.forEach((c, i) => {
    const next = list[i + 1]?.from;
    if (next === undefined) return;
    for (const [key, to] of c.notes) if (to < next && next - to <= Math.max(6, 0.35 * (next - c.from))) c.notes.set(key, next);
  });
  return { chords: list, threes: (x) => find(x).threes };
}

/** Two voices at most: a second one only where a note is held under others. */
function voices(chords) {
  const lines = [[], []], free = [0, 0];
  for (const { from, notes, places } of chords) {
    const ends = new Map(); // notes of one chord let go apart belong to different voices
    for (const [key, to] of notes) (ends.get(to) ?? ends.set(to, []).get(to)).push(key);
    const groups = [...ends].map(([to, keys]) => ({ from, to, keys, places })).sort((p, q) => q.to - p.to);
    while (groups.length > 2 || (groups.length === 2 && free[0] > from)) { const g = groups.pop(); groups.at(-1).keys.push(...g.keys); }
    for (const g of groups) {
      let line = free[0] <= from ? 0 : free[1] <= from ? 1 : -1;
      if (line < 0) { // both busy: the older one gives way
        line = lines[0].at(-1).from <= lines[1].at(-1).from ? 0 : 1;
        const cut = lines[line].at(-1);
        if (cut.from === from) { cut.keys.push(...g.keys); continue; }
        cut.to = from;
      }
      lines[line].push(g);
      free[line] = g.to;
    }
  }
  return lines;
}

/** The upper voice is the one with its stems up. Two may change places only
    at a bar line neither is held over. */
function higherFirst([one, two], bars, unit) {
  if (!two.length) return [one, two];
  const out = [[], []], mean = (list) => (list.length ? list.reduce((s, c) => s + c.keys.reduce((n, k) => n + k, 0) / c.keys.length, 0) / list.length : null);
  let i = 0, j = 0;
  for (const b of bars) {
    const end = Math.round((b.start + b.length) * unit);
    let p = i, q = j;
    while (p < one.length && one[p].from < end) p++;
    while (q < two.length && two[q].from < end) q++;
    if ((p > i && one[p - 1].to > end) || (q > j && two[q - 1].to > end)) if (b !== bars.at(-1)) continue;
    const a = one.slice(i, p), c = two.slice(j, q), swap = c.length > 0 && (mean(a) === null || mean(c) > mean(a));
    out[0].push(...(swap ? c : a));
    out[1].push(...(swap ? a : c));
    i = p; j = q;
  }
  return out;
}

function writeVoice(line, bars, unit, threes, word) {
  let k = 0;
  return bars.map((b) => {
    const shape = beatsOf(b), start = Math.round(b.start * unit), end = start + shape.length, out = [];
    const triple = (beat) => threes(start + beat * shape.size);
    const put = (from, to, chord) => {
      for (const [n, [, value]] of spell(from - start, to - start, shape, triple).entries()) {
        out.push(chord ? word(chord, n > 0 || from > chord.from, value) : `r.${value}`);
      }
    };
    let at = start;
    while (k < line.length && line[k].to <= at) k++;
    while (k < line.length && line[k].from < end) {
      const c = line[k];
      if (c.from > at) put(at, c.from, null);
      put(Math.max(at, c.from), Math.min(end, c.to), c);
      at = Math.min(end, c.to);
      if (c.to > end) break;
      k++;
    }
    if (at === start) return { text: "r.1", empty: true };
    if (at < end) put(at, end, null);
    return { text: out.join(" "), empty: false };
  });
}

const KEYBOARD = (p) => p < 8 || (p >= 16 && p < 24) || p === 46;

export function engraveMidi({ parts, bars, keys, ppq, seconds }) {
  const unit = UNIT / ppq, guess = guessKey(parts), lean = speller(parts), bpm = 60 / ((seconds(bars[0].start + bars[0].length) - seconds(bars[0].start)) / (bars[0].length / ppq));
  const signature = (tick) => keys.findLast((k) => k.tick <= tick + 1)?.sharps ?? guess;
  const out = [`\\tempo ${Math.max(20, Math.min(400, Math.round(bpm)))} .`];
  for (const p of parts) {
    out.push(`\\track "${p.name}"`);
    const pitches = p.notes.map((n) => n.key).sort((a, b) => a - b), middle = pitches[pitches.length >> 1];
    const two = !p.drums && KEYBOARD(p.program) && pitches[0] < 55 && pitches.at(-1) > 64;
    // Basses and guitars are written an octave above where they sound.
    const up = !p.drums && ((p.program >= 24 && p.program < 40) || p.program === 43) ? 12 : 0;
    const staves = two ? [p.notes.filter((n) => n.key >= 60), p.notes.filter((n) => n.key < 60)] : [p.notes];
    staves.forEach((notes, s) => {
      const clef = p.drums ? "neutral" : two ? ["G2", "F4"][s] : p.program === 41 ? "C3" : middle + up < 59 ? "F4" : "G2";
      const strings = p.frets && [...p.frets.tuning].reverse().map(pitch).join(" ");
      out.push(`\\staff {score${strings ? " tabs" : ""}}`, p.drums ? "\\instrument percussion" : `\\tuning ${strings || "piano"} \\instrument ${p.program} \\displaytranspose ${up}`);
      const { chords, threes } = p.written ?? quantise(notes, bars, unit);
      // Said only where it differs from what the key signature would give.
      const accent = ({ from }, key) => {
        const sharps = signature(from / unit), pc = key % 12;
        if (!BLACK.has(pc) || [0, 2, 4, 5, 7, 9, 11].some((d) => (d + sharps * 7 + 84) % 12 === pc)) return "";
        const sign = lean(said.get(from), pc);
        return sign && sign !== (sharps < 0 ? "b" : "#") ? `acc ${sign}` : "";
      };
      const said = new Map(chords.map((c) => [c.from, c.heard[0].on]));
      const word = p.drums
        ? ({ keys: list }, tied, value) => (tied ? `r.${value}` : `${list.length > 1 ? `(${list.join(" ")})` : list[0]}.${value}`)
        : (chord, tied, value) => {
          const each = [...chord.keys].sort((a, b) => a - b).map((key) => {
            const [lane, fretted] = chord.places?.get(key) ?? [], more = [tied && "t", accent(chord, key)].filter(Boolean).join(" ");
            return `${lane === undefined ? pitch(key) : `${fretted}.${p.frets.tuning.length - lane}`}${more && `{${more}}`}`;
          });
          return `${each.length > 1 ? `(${each.join(" ")})` : each[0]}.${value}`;
        };
      const lines = (p.drums ? [drumLine(chords), []] : higherFirst(voices(chords), bars, unit)).map((line) => writeVoice(line, bars, unit, threes, word));
      lines.forEach((line, n) => {
        if (n && line.every((b) => b.empty)) return;
        out.push("\\voice");
        let sharps = null, meter = "", key = 0;
        out.push(line.map((bar, i) => {
          const marks = [], b = bars[i];
          if (!n) {
            while (key < keys.length && keys[key].tick <= b.start + 1) key++;
            const now = keys[key - 1]?.sharps ?? guess, m = `${b.top} ${b.bottom}`;
            if (i === 0) marks.push(`\\clef ${clef}`);
            if (now !== sharps && !p.drums) marks.push(`\\ks ${MAJOR[sharps = now] ?? "C"}`);
            if (m !== meter) marks.push(`\\ts ${meter = m}`);
          }
          return [...marks, n && bar.empty ? "" : bar.text].join(" "); // no rests for a voice that is not there
        }).join(" |\n"));
      });
    });
  }
  return out.join("\n");
}

/** Drums do not sustain, so a hit is written up to the next, or to its beat. */
function drumLine(chords) {
  const known = (key) => key >= 35 && key <= 81;
  const hits = chords.map((c) => ({ from: c.from, keys: [...c.notes.keys()].filter(known) })).filter((c) => c.keys.length);
  return hits.map((c, i) => ({ ...c, to: Math.min(hits[i + 1]?.from ?? Infinity, (Math.floor(c.from / UNIT) + 1) * UNIT) }));
}
