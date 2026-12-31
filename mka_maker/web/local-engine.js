// Splitting by the MKA Maker program this page came from (server.py): Demucs,
// on the computer's graphics card if it can.
import { demux } from "./lib/audio-in.js";
import { STEMS } from "./lib/mka.js";
import { howLong } from "./lib/web-split.js";

export class Refused extends Error {}
let job = null;

const api = async (path, options) => {
  let res;
  try { res = await fetch(`api/${path}`, options); } catch { throw new Refused("MKA Maker has stopped. Start it again, then reload this page."); }
  if (!res.ok) throw new Refused((await res.json().catch(() => ({}))).error || "Something went wrong.");
  return res;
};

export async function about() {
  const { canSplit, device, batch } = await (await api("info")).json();
  return { local: true, batch, text: `${canSplit ? `Splitting recordings with: ${device}.` : "Demucs isn't installed, so recordings can't be split into parts."} Files stay on the computer running MKA Maker, and are deleted once your song is made.` };
}

export function cancel() {
  if (job) fetch(`api/jobs/${job}`, { method: "DELETE" }).catch(() => {});
  job = null;
}

export async function split(files, { check, step, quality }) {
  step("Reading the recording…");
  const parts = files.map(([name, b]) => `${name}:${b.length}`).join(",");
  const { id } = await (await api(`jobs?quality=${quality}&parts=${parts}`, { method: "POST", body: new Blob(files.map((f) => f[1])) })).json();
  job = id;
  let began = 0;
  try {
    for (;;) {
      await new Promise((r) => { setTimeout(r, 500); });
      check();
      const s = await (await api(`jobs/${id}`)).json();
      if (s.state === "failed") throw new Refused(s.error);
      if (s.state === "done") break;
      if (files[0][0] !== "mix") step("Packing the parts…", "", 0.5);
      else if (s.ahead) step("Waiting for another song to finish…");
      else if (!s.progress) step("Splitting into parts…", "The first time, this downloads the model (about 80 MB)");
      else {
        began ||= performance.now() - 1;
        const each = (performance.now() - began) / 1000 / s.progress;
        step("Splitting into parts…", howLong(s.progress, 1, performance.now() - began > 2000 ? each : 0), 0.9 * s.progress);
      }
    }
    const get = async (name) => (await api(`jobs/${id}/${name}`)).arrayBuffer();
    const tracks = await Promise.all(STEMS.map(async (name) => ({ ...demux(new Uint8Array(await get(`${name}.audio`))), name })));
    return { tracks, bass: new Float32Array(await get("bass.listen")), other: new Float32Array(await get("other.listen")) };
  } finally {
    if (job === id) cancel();
  }
}
