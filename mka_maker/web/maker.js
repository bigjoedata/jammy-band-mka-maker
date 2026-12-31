// Chart + recording, or a feedpak, in; a .mka out. The same page runs in two
// places: MKA Maker on someone's computer, where a server splits the audio
// (local-engine.js), and jammyband.com/maker, where the browser does it
// (browser-engine.js). The rest is the Jammy Band player's own code, in lib/.
import { sniff } from "./lib/audio-in.js";
import { isFeedpak } from "./lib/feedpak.js";
import { chartOf } from "./lib/make.js";
import { SongError } from "./lib/mka.js";
import { fromFeedpak, fromPair } from "./recipes.js";

const hosted = Boolean(document.querySelector('meta[name="split"]'));
const engine = await import(hosted ? "./browser-engine.js" : "./local-engine.js");
const { Refused } = engine;

const $ = (id) => document.getElementById(id);
let chart = null, audio = null, turn = 0, result = null;

engine.about().then(({ text, blocked, local, batch }) => {
  if (!local) $("quality").querySelector("[value=lossless]").remove();
  if (batch) import("./batch-page.js").then((page) => page.start());
  $("about").textContent = text;
  if (blocked) { $("drop").hidden = $("how").hidden = true; fail(new Refused(blocked)); }
}).catch(fail);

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
      if (kind === "zip" && isFeedpak(bytes)) return run((how) => fromFeedpak(bytes, how));
      if (kind === "zip" || kind === "chart" || kind === "midi") chart = { name: f.name, bytes, read: chartOf(bytes, f.name) };
      else if (kind === "audio" || /^(audio|video)\//.test(f.type)) audio = { name: f.name, bytes };
      else throw new SongError(kind === "mka" ? "That's already an .mka." : `${f.name} isn't a chart, a recording or a feedpak.`);
    }
  } catch (e) { fail(e); }
  slot("chart", chart, "Guitar Pro or MIDI");
  slot("audio", audio, "MP3, FLAC, M4A, WAV…");
  if (chart && audio) run((how) => fromPair(chart, audio, how));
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
  $("bar").value = done;
}

function show(which) { for (const id of ["drop", "working", "done"]) $(id).hidden = id !== which; $("how").hidden = which !== "drop"; }

class Stopped extends Error {}

async function run(make) {
  const mine = ++turn;
  show("working");
  step("Starting…");
  try {
    const check = () => { if (mine !== turn) throw new Stopped(); }, quality = $("quality").value;
    result = await make({ check, step, quality, split: (files) => engine.split(files, { check, step, quality }) });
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

$("save").onclick = () => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(result.blob);
  a.download = result.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
};
$("again").onclick = $("cancel").onclick = () => {
  turn++;
  engine.cancel();
  chart = audio = result = null;
  slot("chart", null, "Guitar Pro or MIDI");
  slot("audio", null, "MP3, FLAC, M4A, WAV…");
  show("drop");
};
