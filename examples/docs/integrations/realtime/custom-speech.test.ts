// The custom provider against a real HTTP server on loopback that plays the speech service.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { main } from "./custom-speech.ts";

test("runOmegaVoiceTurn calls the provider's transcribe, then run, then synthesize, passing the stage options", async (t) => {
  const seen: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    seen.push(`${req.method} ${req.url}`);
    if (req.url?.startsWith("/stt")) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ text: body.toString("utf8") }));
      return;
    }
    const { text, voice } = JSON.parse(body.toString("utf8")) as { text: string; voice: string };
    seen.push(`voice=${voice}`);
    res.writeHead(200, { "content-type": "audio/wav" }).end(Buffer.from(text));
  }).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const turn = await main(base, new TextEncoder().encode("is the branch open"));
  assert.equal(turn.transcript, "is the branch open");
  assert.equal(turn.responseText, "You asked: is the branch open");
  assert.equal(new TextDecoder().decode(turn.responseAudio), "You asked: is the branch open");
  assert.deepEqual([turn.audioFormat, turn.audioContentType], ["wav", "audio/wav"]);
  assert.deepEqual(seen, ["POST /stt?lang=en", "POST /tts", "voice=calm"]);
});
