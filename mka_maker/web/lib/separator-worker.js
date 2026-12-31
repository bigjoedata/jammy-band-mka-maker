// The browser's stand-in for the Android app's Separator.kt: runs the same
// model with ONNX Runtime Web, on the graphics card where that works and the
// processor where it does not. web-split.js talks to it.
//
// In:  {load: the folder it is all in}, then {id, mix: ArrayBuffer} per window (split.js).
// Out: {progress}, {ready}, {id, stems, on} or {id, error}, {failed}.
const CACHE = "jammyband-split";
let BASE, ort, parts, session, on, queue = Promise.resolve();

onmessage = ({ data }) => {
  queue = queue.then(() => (data.load ? load(data.load) : separate(data)));
};

async function load(base) {
  BASE = base;
  try {
    const list = await (await fetch(new URL("files.json", BASE), { cache: "no-cache" })).json();
    parts = await fetchAll(list);
    ort = await import(new URL(list.runtime, BASE));
    ort.env.logLevel = "error";
    ort.env.wasm.wasmPaths = { mjs: new URL(list.loader, BASE).href };
    ort.env.wasm.wasmBinary = parts.wasm;
    // Half the processors: the page has a song to play and draw meanwhile.
    ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.max(1, Math.min(8, Math.ceil(navigator.hardwareConcurrency / 2))) : 1;
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" }).catch(() => null);
    if (!adapter || adapter.info?.isFallbackAdapter || !await start("webgpu")) await start("wasm", true);
    postMessage({ ready: true });
  } catch (err) { postMessage({ failed: String(err?.message ?? err) }); }
}

async function start(provider, last = false) {
  try {
    await session?.release();
    session = null;
    session = await ort.InferenceSession.create(new Uint8Array(parts.model), { executionProviders: [provider] });
    on = provider;
    return true;
  } catch (err) { if (last) throw err; return false; }
}

/** Every file comes in pieces, for Cloudflare's 25 MB limit; kept for next time. */
async function fetchAll({ version, files }) {
  const cache = await caches.open(CACHE).catch(() => null), out = {};
  const total = Object.values(files).flat().reduce((n, p) => n + p.size, 0);
  let have = 0;
  // An older model is of no more use.
  for (const key of await cache?.keys() ?? []) if (!key.url.includes(version)) await cache.delete(key);
  for (const [name, pieces] of Object.entries(files)) {
    const whole = new Uint8Array(pieces.reduce((n, p) => n + p.size, 0));
    let at = 0;
    for (const { file, size } of pieces) {
      const url = new URL(file, BASE).href;
      let bytes = await (await cache?.match(url))?.arrayBuffer();
      if (bytes?.byteLength !== size) {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`${res.status} for ${file}`);
        const got = new Uint8Array(size), reader = res.body.getReader();
        let n = 0;
        for (let r; !(r = await reader.read()).done; n += r.value.length) {
          if (n + r.value.length > size) throw new Error(`${file} is too long`);
          got.set(r.value, n);
          postMessage({ progress: (have + n) / total });
        }
        if (n !== size) throw new Error(`${file} is cut short`);
        bytes = got.buffer;
        await cache?.put(url, new Response(bytes.slice(0))).catch(() => {}); // no room is no matter
      }
      whole.set(new Uint8Array(bytes), at);
      at += size;
      have += size;
      postMessage({ progress: have / total });
    }
    out[name] = whole.buffer;
  }
  return out;
}

async function separate({ id, mix }) {
  try {
    const pcm = new Int16Array(mix), input = Float32Array.from(pcm, (v) => v / 32768);
    let stems = null;
    try { stems = await run(input); } catch (err) { if (on === "wasm") throw err; }
    if (on === "webgpu" && !(stems && addsUp(input, stems))) {
      await start("wasm", true);
      stems = await run(input);
    }
    const out = new Int16Array(stems.length);
    for (let i = 0; i < out.length; i++) out[i] = Math.max(-32768, Math.min(32767, stems[i] * 32768));
    postMessage({ id, stems: out.buffer, on }, [out.buffer]);
  } catch (err) { postMessage({ id, error: String(err?.message ?? err) }); }
}

async function run(input) {
  const out = await session.run({ mix: new ort.Tensor("float32", input, [1, 2, input.length / 2]) });
  const tensor = out[session.outputNames[0]], stems = (await tensor.getData()).slice();
  tensor.dispose();
  return stems;
}

/** Some graphics drivers return nonsense without an error. The stems of a
    right answer add up to nearly the recording (measured: 20 dB below it). */
function addsUp(mix, stems) {
  let off = 0, power = 0;
  for (let i = 0; i < mix.length; i += 7) {
    let sum = 0;
    for (let s = 0; s < 4; s++) sum += stems[s * mix.length + i];
    off += (sum - mix[i]) ** 2;
    power += mix[i] ** 2;
  }
  const n = mix.length / 7;
  return power / n < 1e-6 ? off / n < 1e-6 : off < 0.25 * power; // false for NaN, too
}
