// Words to sing, in time. Charts, MIDI files and feedpaks each hang syllables on
// the music in their own way; all come here as [seconds, text] and leave as lines.

const GAP = 2.2;   // seconds of rest that end a line, where the file marks none
const LONG = 40;   // letters, about what a phone shows on one row

/** The words of an alphaTab score over the bars as played: the part with most of them.
    `bars`: [[start, end, printed number], ...]. A repeat sings its next verse. */
export function chartWords(score, bars) {
  let best = null, most = 3; // a stray word or two is a note to the player
  for (const t of score.tracks) for (const s of t.staves) {
    const sung = s.bars.map((bar) => bar.voices.flatMap((v) => v.beats).filter((b) => b.lyrics?.some((x) => x?.trim())));
    const n = sung.reduce((k, list) => k + list.length, 0);
    if (n > most) { most = n; best = sung; }
  }
  if (!best) return [];
  const passes = new Map(), out = [];
  for (const [start, end, number] of bars) {
    const beats = best[number - 1] ?? [], pass = passes.get(number) ?? 0;
    passes.set(number, pass + 1);
    for (const b of beats) {
      const verses = b.lyrics.filter((x) => x?.trim());
      const through = b.playbackStart / b.voice.bar.masterBar.calculateDuration();
      if (through >= 0 && through < 1) out.push([start + through * (end - start), verses[Math.min(pass, verses.length - 1)]]);
    }
  }
  return toLines(out.sort((p, q) => p[0] - q[0]).map(([t, text]) => (/-$/.test(text) ? [t, text.replace(/-$/, "")] : [t, `${text} `])));
}

/** A MIDI file's: lyric events, or karaoke's text events. Spaces belong to the
    syllables, and a line starts with / or \, or ends with a line break. */
export function midiWords(events) {
  const spaced = events.some(([, s]) => /^ | $/.test(s));
  const out = [];
  for (const [t, raw] of events) {
    if (/^@|^\[/.test(raw)) continue; // karaoke's own headers, and section names
    const text = raw.replace(/^[/\\]/, "").replace(/[\r\n]+/g, "");
    if (/^[/\\\r\n]/.test(raw)) out.at(-1)?.splice(2, 1, true);
    if (text) out.push([t, spaced ? text : /-$/.test(text) ? text.replace(/-$/, "") : `${text} `, false]);
    if (/[\r\n]$/.test(raw)) out.at(-1)?.splice(2, 1, true);
  }
  return out.length > 3 ? toLines(out, out.some((w) => w[2])) : [];
}

/** A feedpak's: "-" joins a syllable to the next, "+" ends a line. */
export function feedpakWords(list) {
  if (!Array.isArray(list)) return [];
  const words = list.filter((x) => Number.isFinite(x?.t) && typeof x.w === "string").sort((p, q) => p.t - q.t)
    .map(({ t, w }) => [t, w.replace(/[-+]+$/, "") + (/-$/.test(w) ? "" : " "), /\+$/.test(w)]);
  return toLines(words, words.some((w) => w[2]));
}

/** [[seconds, text, ends a line]] -> [{start, words: [[seconds, text]]}]. */
function toLines(words, marked = false) {
  const lines = [];
  let line = null, letters = 0;
  words.forEach(([t, text, ends], i) => {
    const before = words[i - 1], whole = !before || /\s$/.test(before[1]) || before[2];
    const full = letters + text.length > (marked ? 1.25 : 1) * LONG;
    // Unmarked, a phrase ends at its comma or a rest.
    const phrase = !marked && before && ((letters >= LONG / 2 && /[,.;:!?]["”’)]*\s*$/.test(before[1])) || t - before[0] > GAP);
    if (!line || before[2] || (whole && (full || phrase))) {
      lines.push(line = { start: t, words: [] });
      letters = 0;
    }
    line.words.push([t, text]);
    letters += text.length;
  });
  return lines;
}

/** Lines timed against `from`, bars as [start, end], moved to where the recording
    has those bars: [start, end, number]. Words in a bar it skips are dropped. */
export function moveLines(lines, from, to) {
  const at = new Map(to.map(([start, end, number]) => [number, [start, end]]));
  const move = (t) => {
    const i = Math.max(0, from.findLastIndex((b) => b[0] <= t + 1e-6)), here = at.get(i + 1);
    return here && here[0] + ((t - from[i][0]) / (from[i][1] - from[i][0])) * (here[1] - here[0]);
  };
  return lines.map((l) => l.words.map(([t, text]) => [move(t), text]).filter((w) => w[0] !== undefined))
    .filter((words) => words.length).map((words) => ({ start: words[0][0], words }));
}

/** Shows the line being sung and the next. */
export class Lyrics {
  constructor(root) {
    this.root = root;
    [this.now, this.next] = root.children;
    this.set([]);
  }

  set(lines) { this.lines = lines; this.at = this.word = -2; this.show(0); }

  show(t) {
    if (!this.lines.length) return;
    // A line comes up a little early, to be read before it is sung.
    let k = this.lines.findLastIndex((l) => l.start <= t + 0.6);
    const last = this.lines[k]?.words.at(-1)[0] ?? 0;
    if (k >= 0 && this.lines[k + 1] && t > last + 1.5 && this.lines[k + 1].start - t < 4) k++;
    if (k !== this.at) {
      this.at = k;
      this.word = -2;
      this.now.replaceChildren(...(this.lines[Math.max(0, k)].words.map(([, text]) => Object.assign(document.createElement("span"), { textContent: text }))));
      this.next.textContent = this.lines[Math.max(0, k) + 1]?.words.map((w) => w[1]).join("") ?? "";
    }
    const word = k < 0 ? -1 : this.lines[k].words.findLastIndex((w) => w[0] <= t + 0.05);
    if (word === this.word) return;
    this.word = word;
    [...this.now.children].forEach((el, i) => el.classList.toggle("sung", i <= word));
  }
}
