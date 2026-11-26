import type { AudioSegment } from "./types.js";
/** Conservative lossless display cleanup. Facts always cite the raw segment. */
export function cleanTranscript(segments: AudioSegment[]) {
  return segments.map((s) => ({
    ...s,
    rawText: s.text,
    text: s.text
      .replace(/^[\s，,]*(?:嗯+|呃+|额+)[，,\s]+/u, "")
      .replace(/[ \t]+/g, " ")
      .trim(),
  }));
}
