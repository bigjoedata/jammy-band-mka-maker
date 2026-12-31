// Turns what the player picked into a song: a .mka as it stands, a feedpak, or
// an audio file and its Guitar Pro chart, which become a .mka in memory.
//
// A new song is written as a .mka and read straight back, rather than played
// from the original file. Decoders trim an MP3's or AAC's first few
// milliseconds according to what wraps it, so timing found against the
// original would be off when the saved song was opened.
import { midiChart, midiSong } from "./midi.js";
import { demux, pcmTrack, sniff, tagsOf } from "./audio-in.js";
import { addTechniques, buildSync, readChart } from "./chart.js";
import { place, wrongSong } from "./align.js";
import { SongError, parse } from "./mka.js";
import { writeMka } from "./mka-write.js";
import { isFeedpak, readFeedpak } from "./feedpak.js";

const GP = "application/x-guitar-pro";

/** {song} when complete, else {audio} or {chart, read}: the half still held. */
export async function gather(files, held, engine) {
  let { audio, chart } = held ?? {}, midi = null;
  for (const f of files) {
    const bytes = new Uint8Array(f.bytes);
    let kind = bytes.length > 32 ? sniff(bytes) : null;
    if (kind === "zip") kind = isFeedpak(bytes) ? "feedpak" : "chart"; // .gp is a zip too
    if (kind === "mka") return { song: named(parse(f.bytes), f.name) };
    if (kind === "feedpak") return { song: await readFeedpak(bytes) };
    if (kind === "midi") midi = { name: f.name, bytes };
    else if (kind === "chart") chart = { name: f.name, bytes };
    else if (kind === "audio") audio = { name: f.name, bytes };
    else throw new SongError("Jammy Band can't open that. Pick a Guitar Pro chart, a MIDI file, an audio file, or a saved Jammy Band song.");
  }
  // MIDI is a whole song, unless there is a recording for it to go with.
  if (midi && !audio && !held) return { song: midiSong(midi.bytes, stem(midi.name)) };
  chart = midi ?? chart;
  // Read now, so a bad chart is refused before a recording is asked for.
  if (chart) chart.read ??= chartOf(chart.bytes, chart.name);
  if (!audio || !chart) return { audio, chart };
  return { song: await create(audio, chart, engine), audio, chart };
}

export const stem = (name) => (name || "").replace(/^.*\//, "").replace(/\.[a-z0-9]{2,5}$/i, "").trim();

export const chartOf = (bytes, name) => (sniff(bytes) === "midi" ? midiChart(bytes, stem(name)) : readChart(bytes.slice()));

function named(song, name) {
  song.title ||= stem(name); // older saves can be missing one
  engraveTabs(song);
  const tab = song.tabs[song.sync?.tab_index ?? 0];
  if (song.sync && !song.sync.techniques && tab?.data && !tab.tex) {
    try { addTechniques(song.sync, readChart(tab.data.slice())); } catch { /* plain notes, as before */ }
  }
  return song;
}

/** A MIDI file among the charts is drawn from notation made here. */
function engraveTabs(song) {
  for (const tab of song.tabs) if (tab.data?.length > 32 && sniff(tab.data) === "midi") tab.tex = chartOf(tab.data, tab.filename).tex;
}

async function create(audio, chart, engine) {
  const { read } = chart;
  let track = demux(audio.bytes);
  if (!track) track = pcmTrack(await engine.decode(audio.bytes.slice()));
  const tags = tagsOf(audio.bytes);
  const [, byName, titleName] = /^(.+?) - (.+)$/.exec(stem(audio.name)) ?? [];
  const parts = {
    title: tags.title || read.title.trim() || titleName || stem(audio.name) || "Untitled",
    artist: tags.artist || read.artist.trim() || byName || "",
    seconds: track.seconds,
    tracks: [{ ...track, name: "mix" }],
    attachments: [{ filename: chart.name || "chart.gp", mimetype: read.tex ? "audio/midi" : GP, data: chart.bytes }],
    tags: {
      jammyband_source: audio.name || "", jammyband_stems: "mix", jammyband_part_index: read.bass?.index ?? 0,
      jammyband_format_version: 2, jammyband_lossless: /FLAC|PCM/.test(track.codec) ? 1 : 0, jammyband_quality: "source",
      jammyband_selected_tab: 0, jammyband_tab_filename: chart.name || "chart.gp",
    },
  };
  const song = parse(await new Blob(writeMka(parts)).arrayBuffer());
  song.unsaved = parts;
  engraveTabs(song);
  return song;
}

/** The parts of a separated save, from a song whose stems were just made. */
export function separatedParts(song, { tracks, seconds }) {
  const tab = song.tabs[song.selectedTab];
  return {
    title: song.title, artist: song.artist, seconds, tracks,
    attachments: [...song.tabs, ...song.pictures],
    tags: {
      jammyband_source: "", jammyband_part_index: song.sync.part_index, jammyband_selected_tab: song.selectedTab,
      jammyband_tab_filename: tab.filename, ...song.unsaved?.tags,
      jammyband_format_version: 2, jammyband_stems: "separated", jammyband_lossless: 0, jammyband_quality: "balanced",
    },
  };
}

/** The finished file, with the timing found for it. Sync goes last. */
export function packageSong(song) {
  const sync = { filename: "jammyband-sync.json", mimetype: "application/json", data: new TextEncoder().encode(JSON.stringify(song.sync)) };
  const tags = { ...song.unsaved.tags, jammyband_part_index: song.sync.part_index };
  return new Blob(writeMka({ ...song.unsaved, tags, attachments: [...song.unsaved.attachments, sync] }), { type: "audio/x-matroska" });
}

/**
 * Finds where the chart falls in the recording. `listen` is what the engine
 * heard while decoding. Every attached chart gets a turn, the chosen one first.
 */
export async function findTiming(song, listen, remembered) {
  const mixed = !song.separated;
  const order = [song.selectedTab, ...song.tabs.keys()].filter((v, i, a) => a.indexOf(v) === i);
  if (!song.tabs.length) throw new SongError("This song has no chart in it.");
  for (const index of order) {
    let chart;
    try { chart = chartOf(song.tabs[index].data, song.tabs[index].filename); } catch (e) { if (order.length === 1) throw e; continue; }
    let placed = remembered?.tab === index ? remembered.placed : null;
    if (!placed) {
      placed = await inWorker({ chart, bass: listen.bass, rest: listen.other, mixed });
      if (wrongSong(chart, placed)) continue;
    }
    return { sync: buildSync(chart, placed, index), found: { tab: index, placed } };
  }
  throw Object.assign(new SongError(song.unsaved ? "This chart doesn't fit this recording."
    : "The chart in this file doesn't match its recording."), { clash: true });
}

function inWorker(message) {
  // Not in a browser: MKA Maker's batch.mjs, with nothing to keep responsive.
  if (typeof Worker === "undefined") return place(message.chart, message.bass, message.rest, { mixed: message.mixed });
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./align-worker.js", import.meta.url), { type: "module" });
    worker.onmessage = ({ data }) => { worker.terminate(); resolve(data); };
    worker.onerror = (e) => { worker.terminate(); reject(new Error(e.message || "alignment failed")); };
    worker.postMessage(message);
  });
}
