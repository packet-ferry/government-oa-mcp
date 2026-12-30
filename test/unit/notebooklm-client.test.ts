import { afterEach, describe, expect, it, vi } from "vitest";
import { NotebookLMClient } from "../../src/notebook/notebooklm-client.js";

describe("NotebookLMClient", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("checks health and lists notebooks with Bearer token", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get("authorization");
      expect(auth).toBe("Bearer secret-token");
      if (url.endsWith("/health")) {
        return new Response(JSON.stringify({ ok: true, account_email: "user@gmail.com" }), { status: 200 });
      }
      if (url.endsWith("/notebooks")) {
        return new Response(
          JSON.stringify({
            notebooks: [
              { id: "nb-1", name: "政务知识库", description: "", archived: false, source_count: 5, note_count: 1 },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    });

    const client = new NotebookLMClient({ baseUrl: "http://127.0.0.1:5056", password: "secret-token" });
    expect(await client.health()).toEqual({ ok: true });
    const nbs = await client.listNotebooks();
    expect(nbs).toHaveLength(1);
    expect(nbs[0]?.name).toBe("政务知识库");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("executes chat and streams delta callback with citations", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          session_id: "nlm_sess_1",
          conversation_id: "conv_1",
          answer: "根据现行办法，奖补标准为每平方米200元。",
          citations: [{ index: 1, source_id: "src-1", title: "2026老旧小区改造办法", excerpt: "每平方米200元" }],
        }),
        { status: 200 },
      ),
    );

    const client = new NotebookLMClient({ baseUrl: "http://127.0.0.1:5056" });
    const deltas: string[] = [];
    const res = await client.executeChat(
      { session_id: "nlm_sess_1", notebook_id: "nb-1", message: "奖补标准？", source_ids: ["src-1"] },
      (chunk) => deltas.push(chunk),
    );
    expect(res.answer).toContain("200元");
    expect(res.citations).toHaveLength(1);
    expect(res.citations[0]?.title).toBe("2026老旧小区改造办法");
    expect(deltas.join("")).toBe(res.answer);
  });

  it("uploads file with encoded filename headers and proxies podcast audio with Range", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/sources/file")) {
        const hdrs = new Headers(init?.headers);
        expect(decodeURIComponent(hdrs.get("x-filename") || "")).toBe("政策文件.pdf");
        return new Response(
          JSON.stringify({
            source: { id: "src-pdf", notebook_ids: ["nb-1"], title: "政策文件.pdf", source_type: "upload", status: "processing" },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/podcasts/nb-1__art-1/audio")) {
        expect(new Headers(init?.headers).get("range")).toBe("bytes=0-1023");
        return new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 206,
          headers: { "content-type": "audio/mp4", "content-range": "bytes 0-3/4", "content-length": "4" },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const client = new NotebookLMClient({ baseUrl: "http://127.0.0.1:5056" });
    const src = await client.createFileSource({
      notebook_id: "nb-1",
      filename: "政策文件.pdf",
      mime_type: "application/pdf",
      data: Buffer.from("%PDF-1.4"),
    });
    expect(src.id).toBe("src-pdf");

    const audio = await client.streamPodcastAudio("nb-1__art-1", "bytes=0-1023");
    expect(audio.status).toBe(206);
    expect(audio.headers["content-type"]).toBe("audio/mp4");
  });
});
