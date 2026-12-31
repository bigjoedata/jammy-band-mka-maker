// Where to play a part that comes with notes but no frets, as MIDI does. The
// recording or file cannot say which position a player used, so this is a
// suggestion: the one that moves the hand least. Four fingers cover four
// frets, so what costs is shifting the hand, not reaching within it.
export const TUNINGS = {
  bass: [[28, 33, 38, 43], [26, 33, 38, 43], [27, 32, 37, 42], [26, 31, 36, 41], [23, 28, 33, 38, 43], [23, 28, 33, 38, 43, 48]],
  guitar: [[40, 45, 50, 55, 59, 64], [38, 45, 50, 55, 59, 64], [39, 44, 49, 54, 58, 63], [38, 43, 48, 53, 57, 62], [35, 40, 45, 50, 55, 59, 64]],
};
const FRETS = 24, SPAN = 3, FIRST = 9; // frets beyond the first finger's; the highest hand an open string is played from

/** Every way to put these keys, low to high, on strings of their own. */
export function shapes(keys, tuning) {
  const out = [];
  const place = (i, from, list) => {
    if (i === keys.length) { out.push(list); return; }
    for (let lane = from; lane < tuning.length; lane++) {
      const fret = keys[i] - tuning[lane];
      if (fret >= 0 && fret <= FRETS) place(i + 1, lane + 1, [...list, [lane, fret]]);
    }
  };
  place(0, 0, []);
  return out.flatMap((places) => {
    const held = places.map(([, f]) => f).filter(Boolean), low = Math.min(...held), high = Math.max(...held);
    const lane = places.reduce((n, [l]) => n + l, 0) / places.length, open = held.length < places.length ? 0.3 : 0;
    const hands = []; // where the first finger can be
    if (!held.length) for (let h = 1; h <= FIRST; h++) hands.push(h);
    else for (let h = Math.max(1, Math.min(low, high - SPAN)); h <= low; h++) hands.push(h);
    // Open strings help low down, and are out of place in a chord high up.
    const wide = held.length ? Math.max(0, high - low - SPAN) : 0;
    return hands.map((hand) => ({ places, hand, lane, wide, cost: 0.05 * hand + (held.length && hand > 4 ? 5 * open : -open) + 2 * wide }));
  });
}

/**
 * `chords`: [{at, end, keys}] in seconds, in order. Returns {tuning, places},
 * places[i] being a Map from key to [lane, fret], or null when it does not
 * lie on the instrument.
 */
export function finger(chords, family) {
  if (!chords.length) return null;
  const low = Math.min(...chords.flatMap((c) => c.keys));
  const tuning = TUNINGS[family]?.find((t) => t[0] <= low);
  if (!tuning) return null;
  const known = new Map(), layers = [];
  for (const [i, c] of chords.entries()) {
    const keys = [...c.keys].sort((a, b) => a - b), id = keys.join();
    if (!known.has(id)) known.set(id, shapes(keys, tuning));
    const options = known.get(id);
    if (!options.length) return null;
    const before = layers[i - 1], rest = before ? Math.exp(-Math.max(0, c.at - chords[i - 1].end) / 0.5) : 0;
    layers.push(options.map((shape) => {
      let least = 0, from = 0;
      if (before) {
        least = Infinity;
        before.forEach((b, k) => {
          const cost = b.total + rest * (Math.abs(b.shape.hand - shape.hand) + 0.1 * Math.abs(b.shape.lane - shape.lane));
          if (cost < least) { least = cost; from = k; }
        });
      }
      return { shape, from, total: least + shape.cost };
    }));
  }
  const places = new Array(chords.length);
  let k = layers.at(-1).reduce((best, x, i, all) => (x.total < all[best].total ? i : best), 0);
  for (let i = chords.length - 1; i >= 0; i--) {
    const { shape, from } = layers[i][k];
    places[i] = new Map([...chords[i].keys].sort((a, b) => a - b).map((key, n) => [key, shape.places[n]]));
    k = from;
  }
  return { tuning, places };
}
