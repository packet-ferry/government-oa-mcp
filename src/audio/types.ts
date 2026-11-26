export interface AudioSegment {
  id: string;
  startMs: number;
  endMs: number;
  text: string;
}
export interface Transcript {
  segments: AudioSegment[];
  durationS: number;
  speechS: number;
  model: string;
}
export interface AudioProbe {
  durationS: number;
  format: string;
  recordedAt: string | null;
  timeSource: "manifest" | "container" | "filename" | "birthtime" | "import";
  timeUncertain: boolean;
  birthtime: string | null;
}
