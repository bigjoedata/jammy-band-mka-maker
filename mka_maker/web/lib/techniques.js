// How a note is played, beyond where and when: what a chart says about slides,
// bends, hammer-ons and the rest, in the form the timing document keeps
// (docs/mka-format.md) and the highway draws.
//
//   slide 7 (to that fret)  legato (that slide's end is not picked)  out +1/-1 (slides away)  in +1/-1 (slides up/down into it)
//   bend [[0..1 through the note, semitones], ...]  whammy, the same  vibrato 1/2  tremolo  trill (the other fret)
//   hammer  pull  slid (reached by a legato slide)  tap  slap  pop  lefttap
//   palm  dead  ghost  harmonic "natural"/"pinch"/"artificial"/"tap"/"semi"/"feedback"  accent 1/2  staccato  ring  grace  fade
//   strum "down"/"up"  roll (the strum is spread out)
// Only what applies is there; a plain note has none of it.

const HARMONICS = ["", "natural", "artificial", "pinch", "tap", "semi", "feedback"];
const pointsOf = (points, length) => points.map((p) => [(p.offset / 60) * length, p.value / 2]); // in ticks; quarter tones -> semitones

/** From an alphaTab note. Bends are in ticks from its start until settle(). */
export function techniquesOf(note) {
  const { beat } = note, how = {}, length = beat.playbackDuration;
  leaving(how, note, 0);
  if (note.hammerPullOrigin) how[note.fret >= note.hammerPullOrigin.fret ? "hammer" : "pull"] = true;
  if (note.slideOrigin?.slideOutType === 2) how.slid = true;
  if (note.slideInType) how.in = note.slideInType === 1 ? 1 : -1;
  if (note.isLeftHandTapped) how.lefttap = true;
  if (beat.tap) how.tap = true;
  if (beat.slap) how.slap = true;
  if (beat.pop) how.pop = true;
  if (note.isPalmMute) how.palm = true;
  if (note.isDead || beat.deadSlapped) how.dead = true;
  if (note.isGhost) how.ghost = true;
  if (note.harmonicType) how.harmonic = HARMONICS[note.harmonicType] ?? "natural";
  if (note.accentuated) how.accent = note.accentuated === 2 ? 2 : 1;
  if (note.isStaccato) how.staccato = true;
  if (note.isLetRing) how.ring = true;
  if (note.isTrill && note.trillFret >= 0) how.trill = note.trillFret;
  if (beat.isTremolo) how.tremolo = true;
  if (beat.graceType) how.grace = true;
  if (beat.fade) how.fade = true;
  if (beat.brushType) { how.strum = beat.brushType % 2 ? "up" : "down"; if (beat.brushType > 2) how.roll = true; }
  if (beat.hasWhammyBar) how.whammy = pointsOf(beat.whammyBarPoints, length);
  return how;
}

/** What can also happen on the later half of a tied note, `after` ticks in. */
export function leaving(how, note, after) {
  const { beat } = note, out = note.slideOutType;
  if ((out === 1 || out === 2) && note.slideTarget) { how.slide = Math.max(0, note.slideTarget.fret); if (out === 2) how.legato = true; }
  else if (out > 2) how.out = out === 3 || out === 6 ? 1 : -1;
  if (note.hasBend && note.bendPoints?.length) how.bend = [...(how.bend ?? []), ...pointsOf(note.bendPoints, beat.playbackDuration).map(([t, v]) => [t + after, v])];
  if (note.vibrato || beat.vibrato) how.vibrato = Math.max(how.vibrato ?? 0, note.vibrato, beat.vibrato);
}

/** Bends as fractions of the whole note, ties included. Nothing at all for a plain note. */
export function settle(how, duration) {
  for (const key of ["bend", "whammy"]) {
    if (!how[key]) continue;
    how[key] = how[key].map(([t, v]) => [Math.round((1000 * t) / Math.max(1, duration)) / 1000, v]);
    if (how[key].every(([, v]) => !v)) delete how[key];
  }
  return Object.keys(how).length ? how : undefined;
}

/** From a feedpak note, whose names for these are two letters or three. */
export function feedpakTechniques(n) {
  const how = {}, last = Math.max(n.sus || 0, 0.12);
  if (n.sl >= 0) { how.slide = n.sl; if (n.ln) how.legato = true; } else if (n.slu >= 0) how.out = n.slu >= n.f ? 1 : -1;
  if (n.bnv?.length) how.bend = n.bnv.map((p) => [Math.min(1, p.t / last), p.v]);
  else if (n.bn > 0) how.bend = [[0, 0], [0.3, n.bn], [1, n.bn]];
  for (const [from, to] of [["ho", "hammer"], ["po", "pull"], ["tp", "tap"], ["slp", "slap"], ["plk", "pop"], ["pm", "palm"], ["tr", "tremolo"]]) if (n[from]) how[to] = true;
  if (n.mt || n.fhm) how.dead = true;
  if (n.hm || n.hp) how.harmonic = n.hp ? "pinch" : "natural";
  if (n.vb) how.vibrato = 1;
  if (n.ac) how.accent = 1;
  return Object.keys(how).length ? how : undefined;
}

/** Value at `u` (0..1) of [[0..1, value], ...]. */
export function along(points, u) {
  if (!points?.length) return 0;
  const i = points.findIndex(([t]) => t > u);
  if (i === 0) return points[0][1];
  if (i < 0) return points.at(-1)[1];
  const [t0, v0] = points[i - 1], [t1, v1] = points[i];
  return v0 + ((v1 - v0) * (u - t0)) / (t1 - t0);
}

const PARTS = { 0.5: "¼", 1: "½", 1.5: "¾" };
/** A bend as players say it: "½", "1", "1½" whole steps. */
export function steps(semitones) {
  const whole = Math.floor(semitones / 2), rest = Math.round((semitones - whole * 2) * 2) / 2;
  return rest === 2 ? String(whole + 1) : `${whole || ""}${PARTS[rest] ?? ""}` || "¼";
}
