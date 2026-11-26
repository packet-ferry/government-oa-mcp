import { readFile, stat } from "node:fs/promises";

const [file] = process.argv.slice(2);
const key = process.env.GEMINI_API_KEY;
if (!file || !key) {
  console.error("Usage: set GEMINI_API_KEY, then run node scripts/gemini-transcribe.mjs sample.wav");
  process.exit(2);
}
try {
  const metadata = await stat(file);
  if (!metadata.isFile() || metadata.size > 14_000_000 || !file.toLowerCase().endsWith(".wav")) {
    throw new Error("Choose a WAV test file smaller than 14 MB.");
  }
  const audio = (await readFile(file)).toString("base64");
  const response = await fetch(
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-transcribe:generateContent",
    {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        contents: [{ parts: [{ inlineData: { mimeType: "audio/wav", data: audio } }] }],
      }),
    },
  );
  if (!response.ok) throw new Error("Gemini Transcribe returned HTTP " + response.status);
  const result = await response.json();
  const transcript = result.candidates?.[0]?.content?.parts
    ?.map((part) => typeof part.text === "string" ? part.text : "").join("").trim();
  if (!transcript) throw new Error("Gemini returned no transcript.");
  console.log(transcript);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
