import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenNotebookClient } from "../../src/notebook/open-notebook.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OpenNotebookClient", () => {
  it("lists notebooks, uploads files via multipart FormData, and sends Bearer token", async () => {
    const calls: { url: string; method: string; auth: string | null; isFormData: boolean }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit = {}) => {
        const headers = new Headers(init.headers);
        calls.push({
          url: String(url),
          method: init.method ?? "GET",
          auth: headers.get("authorization"),
          isFormData: init.body instanceof FormData,
        });
        if (String(url).endsWith("/api/notebooks")) {
          return Response.json([{ id: "notebook:1", name: "政策与办事依据", description: "desc", source_count: 3, note_count: 1 }]);
        }
        if (String(url).endsWith("/api/sources")) {
          return Response.json({ id: "source:9", title: "办法.pdf", notebooks: ["notebook:1"], status: "completed", type: "upload" });
        }
        return Response.json({});
      }),
    );

    const client = new OpenNotebookClient({ baseUrl: "http://127.0.0.1:5055/", password: "secret-token" });
    const nbs = await client.listNotebooks();
    expect(nbs).toHaveLength(1);
    expect(nbs[0]!.id).toBe("notebook:1");
    expect(calls[0]!.auth).toBe("Bearer secret-token");

    const src = await client.createFileSource({
      notebook_id: "notebook:1",
      filename: "办法.pdf",
      mime_type: "application/pdf",
      data: Buffer.from("%PDF-1.4"),
    });
    expect(src.id).toBe("source:9");
    expect(src.source_type).toBe("upload");
    expect(calls[1]!.isFormData).toBe(true);
  });

  it("streams SSE chat deltas and parses inline + structured citations", async () => {
    const sseText = [
      'data: {"delta":"根据政策规定，"}\n\n',
      'data: {"delta":"每平方米补助 100 元 [source:s1]。"}\n\n',
      'data: {"citations":[{"source_id":"source:s1","title":"改造办法","excerpt":"补助100元"}]}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sseText));
        controller.close();
      },
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("/api/chat/context")) return Response.json({ context: { sources: ["source:s1"] } });
        if (String(url).includes("/api/chat/execute/stream")) {
          return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } });
        }
        return Response.json({});
      }),
    );

    const client = new OpenNotebookClient({ baseUrl: "http://127.0.0.1:5055" });
    const deltas: string[] = [];
    const res = await client.executeChat(
      { session_id: "chat:1", notebook_id: "notebook:1", message: "补助多少", source_ids: ["source:s1"] },
      (d) => deltas.push(d),
    );
    expect(deltas.join("")).toContain("补助 100 元");
    expect(res.answer).toContain("补助 100 元");
    expect(res.citations).toHaveLength(1);
    expect(res.citations[0]!.source_id).toBe("source:s1");
  });

  it("proxies podcast audio with Range header preservation", async () => {
    let seenRange: string | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit = {}) => {
        seenRange = new Headers(init.headers).get("range");
        return new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 206,
          headers: {
            "content-type": "audio/mpeg",
            "content-length": "4",
            "content-range": "bytes 0-3/100",
            "accept-ranges": "bytes",
          },
        });
      }),
    );

    const client = new OpenNotebookClient({ baseUrl: "http://127.0.0.1:5055" });
    const audio = await client.streamPodcastAudio("episode:1", "bytes=0-3");
    expect(seenRange).toBe("bytes=0-3");
    expect(audio.status).toBe(206);
    expect(audio.headers["content-range"]).toBe("bytes 0-3/100");
  });
});
