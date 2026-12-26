import { request } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OmegaSpeechProvider } from "@omega/core";
import { createWebChatServer, type WebChatServerHandle } from "./web-command.js";

/** Characters of one, two, three and four bytes. */
const TEXT = "a é न 你 😀 z";

describe("omega web: a request body that arrives in parts", () => {
  let handle: WebChatServerHandle;
  const heard = vi.fn((_input: { readonly mimeType?: string }) => ({ text: "ok" }));
  beforeEach(async () => {
    const speechProvider = {
      id: "speech-test",
      transcribe: async (input: { readonly mimeType?: string }) => heard(input),
      synthesize: async () => {
        throw new Error("not used");
      },
    } as unknown as OmegaSpeechProvider;
    handle = await createWebChatServer({ backend: "echo", speechProvider });
  });
  afterEach(async () => {
    heard.mockClear();
    await handle.close();
  });

  /** Sends `parts` as chunks of their own, which the server reads one by one however the network joins them. */
  const post = (route: string, parts: readonly Buffer[]): Promise<string> =>
    new Promise((resolve, reject) => {
      const sent = request(
        `${handle.url}${route}`,
        { method: "POST", headers: { cookie: handle.cookie } },
        (res) => {
          let text = "";
          res
            .setEncoding("utf8")
            .on("data", (part: string) => {
              text += part;
            })
            .on("end", () => resolve(text));
        },
      );
      sent.on("error", reject);
      for (const part of parts) sent.write(part);
      sent.end();
    });

  it.each([
    ["/api/chat", { message: TEXT, sessionId: "s" }],
    ["/api/chat/stream", { message: TEXT, sessionId: "s" }],
    ["/api/eval", { cases: [{ input: TEXT }] }],
    ["/api/speech/transcribe", { audio: "AQID", mimeType: TEXT }],
  ])("%s reads the same text wherever the body is split", async (route, body) => {
    const bytes = Buffer.from(JSON.stringify(body));
    const splits = [
      ...Array.from({ length: bytes.length - 1 }, (_, at) => [
        bytes.subarray(0, at + 1),
        bytes.subarray(at + 1),
      ]),
      [...bytes].map((byte) => Buffer.from([byte])),
    ];
    for (const parts of splits) {
      const answer = await post(route, parts);
      const read = route.startsWith("/api/speech") ? heard.mock.lastCall![0].mimeType : answer;
      expect(read, `first part: ${String(parts[0]!.length)} bytes`).toContain(TEXT);
    }
  });

  it("keeps every character of a long message", async () => {
    const message = "नमस्ते दुनिया 你好 😀 ".repeat(5_000);
    const answer = await fetch(`${handle.url}/api/chat`, {
      method: "POST",
      headers: { cookie: handle.cookie },
      body: JSON.stringify({ message }),
    });
    const { reply } = (await answer.json()) as { reply: string };
    expect(reply).not.toContain("\uFFFD");
    expect(reply).toContain(message.trim());
  });
});
