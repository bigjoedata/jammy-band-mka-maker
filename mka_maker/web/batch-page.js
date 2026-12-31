// The page's side of making a whole folder of songs. Only the program shows
// this: a web page can't read folders, or write to one.
const $ = (id) => document.getElementById(id);
const call = async (method, body) => {
  const res = await fetch("api/batch", { method, ...(body && { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }) });
  const got = await res.json();
  if (!res.ok) throw new Error(got.error);
  return got;
};

export function start() {
  $("batch").hidden = false;
  $("batch").innerHTML = `<details><summary>Do a whole folder</summary><form>
    <p>Finds the chart that belongs to each recording by name, artist and length, and makes a song file from every pair. Files already in the output folder are left alone.</p>
    <fieldset><legend>Your charts are</legend><label><input type="radio" name="from" value="charts" checked> Guitar Pro or MIDI files</label><label><input type="radio" name="from" value="feedpaks"> Feedpaks, with their own audio</label></fieldset>
    <label><span>Chart folder</span><input name="folder" required spellcheck="false" placeholder="/full/path/to/charts"></label>
    <label id="music"><span>Music folder</span><input name="music" required spellcheck="false" placeholder="/full/path/to/music"></label>
    <label><span>Output folder</span><input name="out" required spellcheck="false" placeholder="/full/path/to/songs"></label>
    <label id="match"><span>Match at least</span><input name="match" type="number" min="50" max="100" value="80"> <small>out of 100. Lower finds more songs, and more wrong ones</small></label>
    <p>Sound quality is as chosen above. Subfolders are searched too.</p>
    <div><button class="primary" value="go">Make the songs</button> <button value="look">Just show the matches</button></div></form>
    <div id="going" hidden><p role="status"></p><progress max="1" value="0" aria-label="Songs done"></progress><button class="plain">Stop</button><ol></ol></div></details>`;
  const form = $("batch").querySelector("form"), going = $("going"), [status, bar, stop, list] = going.children;
  let shown = 0;
  form.onchange = () => { const packs = form.from.value === "feedpaks"; $("music").hidden = $("match").hidden = form.music.disabled = packs; };
  form.onsubmit = async (e) => {
    e.preventDefault();
    const feedpaks = form.from.value === "feedpaks";
    try {
      await call("POST", { [form.from.value]: form.folder.value, ...(!feedpaks && { music: form.music.value, match: Number(form.match.value) }),
        out: form.out.value, quality: $("quality").value, dry_run: e.submitter?.value === "look" });
      list.replaceChildren();
      shown = 0;
      follow();
    } catch (err) { going.hidden = false; status.textContent = err.message; bar.hidden = stop.hidden = true; }
  };
  stop.onclick = () => { stop.disabled = true; call("DELETE").catch(() => {}); };

  async function follow() {
    going.hidden = false;
    let s;
    try { s = await call("GET"); } catch { status.textContent = "MKA Maker has stopped. Start it again, then reload this page."; return; }
    if (!s.total && !s.running && !s.status) { going.hidden = true; return; }
    for (const { song, state, note } of s.done.slice(shown)) {
      const li = document.createElement("li"), b = document.createElement("b");
      li.className = state;
      b.textContent = song;
      li.append(b, ` ${note}`);
      list.append(li);
    }
    shown = s.done.length;
    status.textContent = s.status;
    bar.value = s.total ? shown / s.total : 0;
    bar.hidden = stop.hidden = !s.running;
    stop.disabled = false;
    for (const b of form.querySelectorAll("button")) b.disabled = s.running;
    if (s.running) setTimeout(follow, 1000);
  }
  call("GET").then((s) => { if (s.running) { $("batch").firstElementChild.open = true; follow(); } }).catch(() => {});
}
