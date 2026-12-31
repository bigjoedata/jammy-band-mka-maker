// Chart + recording, or a feedpak, in; a .mka out. The server splits the audio
// (server.py). The rest is the Jammy Band player's own code, in lib/.
import { demux, sniff, tagsOf } from "./lib/audio-in.js";
import { isFeedpak, readFeedpak } from "./lib/feedpak.js";
import { chartOf, findTiming, packageSong, stem } from "./lib/make.js";
import { STEMS, SongError, parse } from "./lib/mka.js";
import { writeMka } from "./lib/mka-write.js";

const $ = (id) => document.getElementById(id);
let chart = null, audio = null, turn = 0, job = null, result = null, info = { canSplit: false };

class Refused extends Error {}
const api = async (path, options) => {
  let res;
  try { res = await fetch(`api/${path}`, options); } catch { throw new Refused("MKA Maker has stopped. Start it again, then reload this page."); }
  if (!res.ok) throw new Refused((await res.json().catch(() => ({}))).error || "Something went wrong.");
  return res;
};

api("info").then((r) => r.json()).then((i) => {
  info = i;
  $("device").textContent = i.canSplit ? `Splitting recordings with: ${i.device}` : "Demucs isn't installed, so recordings can't be split into parts.";
}).catch((e) => fail(e));

// --- choosing files ------------------------------------------------------------

function slot(id, file, empty) {
  $(id).classList.toggle("has", Boolean(file));
  $(id).lastElementChild.textContent = file ? file.name : empty;
}

async function take(files) {
  $("error").hidden = true;
  try {
    for (const f of files) {
      const bytes = new Uint8Array(await f.arrayBuffer()), kind = bytes.length > 32 ? sniff(bytes) : null;
      if (kind === "zip" && isFeedpak(bytes)) return run((check) => fromFeedpak(bytes, check));
      if (kind === "zip" || kind === "chart" || kind === "midi") chart = { name: f.name, bytes, read: chartOf(bytes, f.name) };
      else if (kind === "audio" || /^(audio|video)\//.test(f.type)) audio = { name: f.name, bytes };
      else throw new SongError(kind === "mka" ? "That's already an .mka." : `${f.name} isn't a chart, a recording or a feedpak.`);
    }
  } catch (e) { fail(e); }
  slot("chart", chart, "Guitar Pro or MIDI");
  slot("audio", audio, "MP3, FLAC, M4A, WAV…");
  if (chart && audio) run((check) => fromPair(chart, audio, check));
}

for (const id of ["chart", "audio"]) $(id).onclick = () => $("file").click();
$("file").onchange = () => { take([...$("file").files]); $("file").value = ""; };
addEventListener("dragover", (e) => { e.preventDefault(); $("drop").classList.add("over"); });
addEventListener("dragleave", (e) => { if (!e.relatedTarget) $("drop").classList.remove("over"); });
addEventListener("drop", (e) => { e.preventDefault(); $("drop").classList.remove("over"); if (!$("drop").hidden) take([...e.dataTransfer.files]); });

// --- making it -------------------------------------------------------------------

function step(title, note = "", done = 0) {
  $("working").querySelector("h2").textContent = title;
  $("working").querySelector("p").textContent = note;
  $("working").querySelector("i").style.width = `${Math.round(done * 100)}%`;
}

function show(which) { for (const id of ["drop", "working", "done"]) $(id).hidden = id !== which; }

class Stopped extends Error {}

async function run(make) {
  const mine = ++turn;
  show("working");
  step("Starting…");
  try {
    result = await make(() => { if (mine !== turn) throw new Stopped(); });
    if (mine !== turn) return;
    $("done").querySelector("h2").textContent = result.title;
    $("done").querySelector("p").textContent = result.note;
    show("done");
    $("save").focus();
  } catch (e) {
    if (e instanceof Stopped || mine !== turn) return;
    show("drop");
    fail(e);
  }
}

function fail(e) {
  if (!(e instanceof SongError || e instanceof Refused)) console.error(e);
  $("error").textContent = e instanceof SongError || e instanceof Refused ? e.message : "Something went wrong making that song.";
  $("error").hidden = false;
}

/** Sends [[stem or "mix", bytes]]; resolves to {tracks, bass, other}. */
async function split(files, check) {
  const parts = files.map(([name, b]) => `${name}:${b.length}`).join(",");
  const { id } = await (await api(`jobs?parts=${parts}`, { method: "POST", body: new Blob(files.map((f) => f[1])) })).json();
  job = id;
  try {
    for (;;) {
      await new Promise((r) => { setTimeout(r, 500); });
      check();
      const s = await (await api(`jobs/${id}`)).json();
      if (s.state === "failed") throw new Refused(s.error);
      if (s.state === "done") break;
      if (files[0][0] !== "mix") step("Packing the parts…", "", 0.5);
      else if (s.ahead) step("Waiting for another song to finish…");
      else step("Splitting the recording…", s.progress ? "Into drums, bass, vocals and everything else" : "The first time, this downloads the model (about 80 MB)", 0.05 + 0.8 * s.progress);
    }
    const get = async (name) => (await api(`jobs/${id}/${name}`)).arrayBuffer();
    const tracks = await Promise.all(STEMS.map(async (name) => ({ ...demux(new Uint8Array(await get(`${name}.opus`))), name })));
    return { tracks, bass: new Float32Array(await get("bass.listen")), other: new Float32Array(await get("other.listen")) };
  } finally {
    job = null;
    fetch(`api/jobs/${id}`, { method: "DELETE" }).catch(() => {});
  }
}

const TAGS = { jammyband_format_version: 2, jammyband_stems: "separated", jammyband_lossless: 0, jammyband_quality: "balanced", jammyband_selected_tab: 0 };

async function fromPair({ name, bytes, read }, recording, check) {
  step("Sending the recording…");
  const { tracks, ...listen } = await split([["mix", recording.bytes]], check);
  check();
  step("Lining up the chart…", "", 0.9);
  const tags = tagsOf(recording.bytes), [, byName, called] = /^(.+?) - (.+)$/.exec(stem(recording.name)) ?? [];
  const parts = {
    title: tags.title || read.title.trim() || called || stem(recording.name) || "Untitled",
    artist: tags.artist || read.artist.trim() || byName || "",
    seconds: Math.max(...tracks.map((t) => t.seconds)), tracks,
    attachments: [{ filename: name, mimetype: read.tex ? "audio/midi" : "application/x-guitar-pro", data: bytes }],
    tags: { ...TAGS, jammyband_source: recording.name, jammyband_part_index: read.bass?.index ?? 0, jammyband_tab_filename: name },
  };
  const song = parse(await new Blob(writeMka(parts)).arrayBuffer());
  song.unsaved = parts;
  song.sync = (await findTiming(song, listen)).sync;
  check();
  return finished(song, read.order.length);
}

async function fromFeedpak(bytes, check) {
  step("Reading the feedpak…");
  const song = await readFeedpak(bytes);
  const files = Object.entries(song.stems).flatMap(([name, s]) => s.files.map((f) => [name, f]));
  const { tracks } = await split(files, check);
  check();
  // The tab was engraved from the notes; as Guitar Pro, any reader can open it.
  const at = window.alphaTab, settings = new at.Settings(), importer = new at.importer.AlphaTexImporter();
  importer.initFromString(song.tabs[0].tex, settings);
  const score = importer.readScore(), filename = `${[song.artist, song.title].filter(Boolean).join(" - ").replace(/[\\/:*?"<>|]/g, "_")}.gp`;
  score.title = song.title;
  score.artist = song.artist;
  if (song.lyrics?.length) song.sync.lyrics = song.lyrics;
  song.unsaved = {
    title: song.title, artist: song.artist, seconds: Math.max(...tracks.map((t) => t.seconds)), tracks,
    attachments: [{ filename, mimetype: "application/x-guitar-pro", data: new at.exporter.Gp7Exporter().export(score, settings) }],
    tags: { ...TAGS, jammyband_source: "feedpak", jammyband_part_index: song.sync.part_index, jammyband_tab_filename: filename },
  };
  return finished(song, song.sync.bars.length);
}

function finished(song, bars) {
  const { sync } = song, found = sync.bars.length, few = found < 0.9 * bars;
  return {
    title: song.title, blob: packageSong(song),
    name: `${[song.artist, song.title].filter(Boolean).join(" - ").replace(/[\\/:*?"<>|\n]/g, "_").slice(0, 120)}.mka`,
    note: `${few ? `Only ${found} of the chart's ${bars} bars were found in the recording.${found < 0.5 * bars ? " Is this the right chart for it?" : ""}` : `All set: ${found} bars lined up.`}${sync.approximate ? " The timing is a best guess, so give it a listen." : ""}`,
  };
}

$("save").onclick = () => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(result.blob);
  a.download = result.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
};
$("again").onclick = $("cancel").onclick = () => {
  turn++;
  if (job) fetch(`api/jobs/${job}`, { method: "DELETE" }).catch(() => {});
  chart = audio = result = job = null;
  slot("chart", null, "Guitar Pro or MIDI");
  slot("audio", null, "MP3, FLAC, M4A, WAV…");
  show("drop");
};
