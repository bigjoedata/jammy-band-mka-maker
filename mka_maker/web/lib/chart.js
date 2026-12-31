// Reads a Guitar Pro file into what alignment and the highway need: bars in
// ticks, the order they are played, and each part's notes. The counterpart of
// score/gp.py, which it is tested against note for note; alphaTab does the
// parsing, so anything it can draw can be read.
import { moveLines } from "./lyrics.js";
import { SongError } from "./mka.js";
import { leaving, settle, techniquesOf } from "./techniques.js";

export const QUARTER = 960;
const GUITAR = [40, 45, 50, 55, 59, 64];
const FAMILIES = ["piano", "chromatic percussion", "organ", "guitar", "bass", "strings", "ensemble", "brass",
  "reed", "pipe", "synth lead", "synth pad", "synth effects", "ethnic", "percussive", "sound effects"];
const BASS_MAX_OPEN = 47; // score/gp.py
export const NOTE_NAMES = ["C", "C♯", "D", "E♭", "E", "F", "F♯", "G", "A♭", "A", "B♭", "B"];

export const laneNames = (tuning) => tuning.map((m) => NOTE_NAMES[m % 12]);

/** Bars in the order they are heard. See build_play_order in score/gp.py. */
export function playOrder(bars) {
  const order = [];
  let block = [];
  for (const bar of bars) {
    if (bar.repeatStart && block.length) { order.push(...block); block = []; }
    block.push(bar.number);
    if (bar.repeatCount > 0) {
      for (let k = 0; k < Math.max(2, bar.repeatCount); k++) order.push(...block);
      block = [];
    }
  }
  return [...order, ...block];
}

function readPart(track, index) {
  const staff = track.staves[0];
  const drums = Boolean(staff?.isPercussion);
  const strings = [...(staff?.tuning ?? [])].reverse(); // lowest first
  const n = strings.length;
  // Tuning says "bass" more reliably than the name does (score/gp.py).
  const low = n >= 4 && n <= 6 && strings[0] > 0 && strings[n - 1] <= BASS_MAX_OPEN;
  const isBass = !drums && n > 0 && (low || /bass|bajo|basso/i.test(track.name || ""));
  const family = drums ? "drums" : isBass ? "bass" : FAMILIES[Math.min(track.playbackInfo.program, 127) >> 3];
  const notes = [];
  const ringing = new Map();
  if (!drums) {
    for (const bar of staff?.bars ?? []) {
      bar.voices.forEach((voice, v) => {
        for (const beat of voice.beats) {
          const start = bar.masterBar.start + beat.playbackStart;
          for (const note of beat.notes) {
            if (!note.isStringed) continue;
            const fret = Math.max(0, note.fret); // -1 marks a dead note
            const key = v * 16 + note.string, held = ringing.get(key);
            if (note.isTieDestination && held) {
              leaving(held.how, note, start - held.start);
              held.duration = start + beat.playbackDuration - held.start;
              continue;
            }
            const made = { start, duration: beat.playbackDuration, midi: note.realValue + fret - note.fret, lane: note.string - 1, fret, bar: bar.index + 1, how: techniquesOf(note) };
            ringing.set(key, made);
            notes.push(made);
          }
        }
      });
    }
  }
  for (const x of notes) x.how = settle(x.how, x.duration);
  notes.sort((a, b) => a.start - b.start);
  let tuning = strings;
  // A bass left on the editor's default guitar strings: the frets are right,
  // the two unused strings and the octave are not.
  if (family === "bass" && String(tuning) === String(GUITAR) && notes.every((x) => x.lane < 4)) {
    tuning = tuning.slice(0, 4).map((m) => m - 12);
    for (const x of notes) x.midi -= 12;
  }
  const name = (track.name || "").trim();
  const detail = n ? `${n}-string` : "";
  const label = name ? `${name} (${[family, detail].filter(Boolean).join(", ")})`
    : `${family[0].toUpperCase()}${family.slice(1)} ${index + 1}${detail ? ` (${detail})` : ""}`;
  return { index, name, label, family, isBass, drums, tuning, notes, program: track.playbackInfo.program };
}

/** Guitar Pro 3 to 5 wrote text in Windows' own encoding; later ones in UTF-8. */
export const textEncoding = (bytes) =>
  (new TextDecoder("latin1").decode(bytes.subarray(1, 19)) === "FICHIER GUITAR PRO" ? "windows-1252" : "utf-8");

function parse(bytes) {
  const at = globalThis.alphaTab;
  try {
    const settings = new at.Settings();
    settings.importer.encoding = textEncoding(bytes);
    return at.importer.ScoreLoader.loadScoreFromBytes(bytes, settings);
  } catch {
    throw new SongError("That chart couldn't be read. Guitar Pro files work best.");
  }
}

export function readChart(bytes) {
  const score = parse(bytes);
  const bars = score.masterBars.map((b) => ({
    number: b.index + 1, start: b.start, length: b.calculateDuration(),
    beats: b.timeSignatureNumerator, repeatStart: b.isRepeatStart, repeatCount: b.repeatCount,
  }));
  const tempos = score.masterBars.flatMap((b) => (b.tempoAutomations ?? []).map((a) => ({
    tick: b.start + a.ratioPosition * b.calculateDuration(), bpm: a.value,
  })));
  const parts = score.tracks.map(readPart);
  // A piano's left hand is often written on a bass's strings.
  const bass = parts.find((p) => p.isBass && p.program >> 3 === 4) || parts.find((p) => p.isBass) || parts.find((p) => p.family === "bass" && p.notes.length);
  return { title: score.title, artist: score.artist, tempo: score.tempo || 120, tempos, bars, order: playOrder(bars), parts, bass: bass ?? null };
}

/** Tick -> nominal seconds, through every tempo change. */
export function tempoMap(chart) {
  const marks = [{ tick: chart.bars[0]?.start ?? 0, bpm: chart.tempo, sec: 0 }];
  for (const { tick, bpm } of [...chart.tempos].sort((a, b) => a.tick - b.tick)) {
    if (!(bpm >= 20 && bpm <= 400)) continue;
    const last = marks.at(-1);
    if (tick <= last.tick) last.bpm = bpm;
    else marks.push({ tick, bpm, sec: last.sec + ((tick - last.tick) * 60) / (last.bpm * QUARTER) });
  }
  return (tick) => {
    let k = marks.length - 1;
    while (k > 0 && marks[k].tick > tick) k--;
    return marks[k].sec + ((tick - marks[k].tick) * 60) / (marks[k].bpm * QUARTER);
  };
}

/**
 * What band.js needs to play a chart itself, and the timing to follow it by.
 * alphaTab performs it: strums, slides, bends and alternate endings included.
 */
export function perform(chart, bytes) {
  const at = globalThis.alphaTab, score = parse(bytes);
  const parts = score.tracks.map((t) => ({
    index: t.index, program: t.playbackInfo.program, drums: t.staves.some((s) => s.isPercussion),
    pan: Math.max(-1, Math.min(1, (t.playbackInfo.balance - 8) / 8)), notes: [], bends: [], gains: [], keyBends: new Map(),
  }));
  const tempos = [], log = [], wheel = new Map(), range = new Map();
  const bend = (list, tick, value, channel) => {
    const v = ((value - 8192) / 8192) * (range.get(channel) ?? 2);
    if ((list.at(-1)?.[1] ?? 0) !== v) list.push([tick, v]);
  };
  const hear = {
    addNote: (track, start, length, key, velocity) => parts[track].notes.push([start, start + length, key, velocity]),
    addTempo: (tick, bpm) => tempos.push({ tick, bpm }),
    addControlChange(track, tick, channel, controller, value) {
      if (controller === 6) range.set(channel, value); // alphaTab sets nothing else this way
      if (controller === 7 && tick === 0) parts[track].level = Math.min(1.6, (value / 100) ** 2);
      if (controller === 11 || (controller === 7 && tick > 0)) parts[track].gains.push([tick, (value / (controller === 11 ? 127 : 100)) ** 2]);
    },
    addBend: (track, tick, channel, value) => wheel.set(track, [...(wheel.get(track) ?? []), [tick, value, channel]]),
    addNoteBend: (track, tick, channel, key, value) => log.push([track, tick, channel, key, value]),
    addProgramChange() {}, addTimeSignature() {}, addRest() {}, finishTrack() {}, addTickShift() {}, addMetronome() {},
  };
  const generator = new at.midi.MidiFileGenerator(score, new at.Settings(), hear);
  generator.generate();
  for (const [track, list] of wheel) for (const [tick, value, channel] of list) bend(parts[track].bends, tick, value, channel);
  for (const [track, tick, channel, key, value] of log.sort((a, b) => a[1] - b[1])) {
    const own = parts[track].keyBends;
    bend(own.get(key) ?? own.set(key, []).get(key), tick, value, channel);
  }
  const played = generator.tickLookup.masterBars;
  const sec = tempoMap({ bars: [{ start: 0 }], tempo: chart.tempo, tempos });
  for (const p of parts) {
    for (const list of [p.notes, p.bends, p.gains, ...p.keyBends.values()]) for (const x of list) x[0] = sec(x[0]);
    for (const n of p.notes) { n[1] = Math.max(n[0] + 0.03, sec(n[1])); n[3] *= Math.sqrt(p.level ?? 1); }
    for (const [key, list] of p.keyBends) if (!list.length) p.keyBends.delete(key);
  }
  const order = played.map((b) => b.masterBar.index + 1), end = sec(played.at(-1)?.end ?? 0);
  const bars = played.map((b, index) => ({ index, start: sec(b.start), end: sec(b.end) }));
  // The last notes ring on past the bar line.
  return { sync: buildSync({ ...chart, order }, { bars, trusted: true, transpose: 0 }), band: { parts, duration: end + 1.5 } };
}

/** Songs saved before timing kept techniques: the same notes, read again from
    the chart, on the bars already found. */
export function addTechniques(sync, chart) {
  const again = buildSync({ ...chart, order: sync.bars.map((b) => b[2]) },
    { bars: sync.bars.map(([start, end], index) => ({ index, start, end })), trusted: true, transpose: 0 });
  for (const part of sync.parts) {
    const found = again.parts.find((p) => p.index === part.index);
    if (found?.notes.length === part.notes.length) part.notes = found.notes;
  }
  sync.techniques = true;
}

/** The sync document package/sync.py writes, from a placement made here. */
export function buildSync(chart, placed, tabIndex = 0) {
  const r = (v) => Math.round(v * 1e4) / 1e4;
  const played = placed.bars; // [{index, start, end}]
  const parts = chart.parts.filter((p) => !p.drums && p.tuning.length && p.notes.length).map((p) => {
    const byBar = new Map();
    for (const x of p.notes) (byBar.get(x.bar) ?? byBar.set(x.bar, []).get(x.bar)).push(x);
    const notes = [];
    for (const { index, start, end } of played) {
      const bar = chart.bars[chart.order[index] - 1], span = end - start;
      for (const x of byBar.get(bar.number) ?? []) {
        const at = start + ((x.start - bar.start) / bar.length) * span;
        notes.push([r(at), r(at + Math.max(0.05, (x.duration / bar.length) * span)), x.lane, x.fret, x.midi, ...(x.how ? [x.how] : [])]);
      }
    }
    notes.sort((a, b) => a[0] - b[0]);
    return { index: p.index, label: p.label, family: p.family, ...(p.suggested && { suggested: true }), tuning: p.tuning, lanes: laneNames(p.tuning), notes };
  });
  return {
    version: 1, techniques: true, tab_index: tabIndex,
    part_index: chart.bass ? chart.bass.index : parts[0]?.index ?? 0,
    approximate: !placed.trusted, transpose: placed.transpose,
    bars: played.map(({ index, start, end }) => [r(start), r(end), chart.order[index], chart.bars[chart.order[index] - 1].beats]),
    parts,
    ...(chart.words?.lines.length && { lyrics: moveLines(chart.words.lines, chart.words.bars, played.map(({ index, start, end }) => [start, end, chart.order[index]])) }),
  };
}
