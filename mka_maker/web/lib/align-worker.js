import { place } from "./align.js";

onmessage = ({ data: { chart, bass, rest, mixed } }) => {
  // Structured cloning made `bass` a separate object from its entry in parts.
  chart.bass = chart.parts.find((p) => p.index === chart.bass?.index) ?? null;
  postMessage(place(chart, bass, rest, { mixed }));
};
