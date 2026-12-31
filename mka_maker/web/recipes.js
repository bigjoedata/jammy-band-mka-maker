// What goes into a song file, whoever is asking: the page (maker.js) or a whole
// folder at once (batch.mjs).
import { tagsOf } from "./lib/audio-in.js";
import { readFeedpak } from "./lib/feedpak.js";
import { findTiming, packageSong, stem } from "./lib/make.js";
import { parse } from "./lib/mka.js";
import { writeMka } from "./lib/mka-write.js";

const tagsFor = (quality) => ({ jammyband_format_version: 2, jammyband_stems: "separated", jammyband_lossless: quality === "lossless" ? 1 : 0, jammyband_quality: quality, jammyband_selected_tab: 0 });

/**
 * `split([[stem or "mix", bytes]])` resolves to {tracks, bass, other}; `check`
 * throws if the song is no longer wanted. `known` {title, artist} beats what
 * the files say.
 */
export async function fromPair({ name, bytes, read }, recording, { split, check, step, quality, known = {} }) {
  const { tracks, ...listen } = await split([["mix", recording.bytes]]);
  check();
  step("Lining up the chart…", "", 0.9);
  const tags = tagsOf(recording.bytes), [, byName, called] = /^(.+?) - (.+)$/.exec(stem(recording.name)) ?? [];
  const parts = {
    title: known.title || tags.title || read.title.trim() || called || stem(recording.name) || "Untitled",
    artist: known.artist || tags.artist || read.artist.trim() || byName || "",
    seconds: Math.max(...tracks.map((t) => t.seconds)), tracks,
    attachments: [{ filename: name, mimetype: read.tex ? "audio/midi" : "application/x-guitar-pro", data: bytes }],
    tags: { ...tagsFor(quality), jammyband_source: recording.name, jammyband_part_index: read.bass?.index ?? 0, jammyband_tab_filename: name },
  };
  const song = parse(await new Blob(writeMka(parts)).arrayBuffer());
  song.unsaved = parts;
  song.sync = (await findTiming(song, listen)).sync;
  check();
  return finished(song, read.order.length);
}

export async function fromFeedpak(bytes, { split, check, step, quality }) {
  step("Reading the feedpak…");
  const song = await readFeedpak(bytes);
  const files = Object.entries(song.stems).flatMap(([name, s]) => s.files.map((f) => [name, f]));
  const { tracks } = await split(files);
  check();
  // The tab was engraved from the notes; as Guitar Pro, any reader can open it.
  const at = globalThis.alphaTab, settings = new at.Settings(), importer = new at.importer.AlphaTexImporter();
  importer.initFromString(song.tabs[0].tex, settings);
  const score = importer.readScore(), filename = `${[song.artist, song.title].filter(Boolean).join(" - ").replace(/[\\/:*?"<>|]/g, "_")}.gp`;
  score.title = song.title;
  score.artist = song.artist;
  if (song.lyrics?.length) song.sync.lyrics = song.lyrics;
  song.unsaved = {
    title: song.title, artist: song.artist, seconds: Math.max(...tracks.map((t) => t.seconds)), tracks,
    attachments: [{ filename, mimetype: "application/x-guitar-pro", data: new at.exporter.Gp7Exporter().export(score, settings) }],
    tags: { ...tagsFor(quality), jammyband_source: "feedpak", jammyband_part_index: song.sync.part_index, jammyband_tab_filename: filename },
  };
  return finished(song, song.sync.bars.length);
}

function finished(song, bars) {
  const { sync } = song, found = sync.bars.length, few = found < 0.9 * bars;
  return {
    title: song.title, found, bars, approximate: sync.approximate, blob: packageSong(song),
    name: `${[song.artist, song.title].filter(Boolean).join(" - ").replace(/[\\/:*?"<>|\n]/g, "_").slice(0, 120)}.mka`,
    note: `${few ? `Only ${found} of the chart's ${bars} bars were found in the recording.${found < 0.5 * bars ? " Is this the right chart for it?" : ""}` : `All set: ${found} bars lined up.`}${sync.approximate ? " The timing is a best guess, so give it a listen." : ""}`,
  };
}
