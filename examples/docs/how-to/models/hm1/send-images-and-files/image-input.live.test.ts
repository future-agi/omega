// Send images and files, live. The test draws a PNG (a red square) in memory, writes it to a temp
// file and sends it with imagePart(): first with the page's command on OpenAI (needs
// OPENAI_API_KEY; it bills your account), then to a real model that takes images with no OpenAI key.
//
//   OMEGA_DOCS_LIVE=1 OPENAI_API_KEY=... OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/models/hm1/send-images-and-files/image-input.live.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import { runAgent } from "@omega/core";
import { keySkip, runCommand } from "../../../../_shared/live-command.ts";
import { liveLog, liveModel, liveText } from "../../../../_shared/live-model.ts";
import { imagePart } from "./image-input.ts";

/** A 64x64 PNG filled with one RGB colour. */
function solidPng(r: number, g: number, b: number): Buffer {
  const crc = (bytes: Buffer) => {
    let c = ~0;
    for (const byte of bytes) {
      c ^= byte;
      for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return ~c >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc(body), body.length + 4);
    return out;
  };
  const size = 64;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: size }, () => [r, g, b]).flat())]);
  const pixels = Buffer.concat(Array.from({ length: size }, () => row));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0))]);
}

const file = join(mkdtempSync(join(tmpdir(), "omega-image-")), "red.png");
writeFileSync(file, solidPng(220, 20, 20));

test("the page's command on OpenAI sends the PNG and gets an answer", { skip: keySkip("OPENAI_API_KEY") }, () => {
  const run = runCommand("node", ["--import", "tsx", "examples/docs/how-to/models/hm1/send-images-and-files/image-input.ts", file]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /^answer: /m);
});

const live = liveModel();

test("a real model sees the image imagePart() read from disk", { skip: live.skip }, async () => {
  const result = await runAgent(
    { name: "Reader", instructions: "Answer from the image only.", model: live.id! },
    [{ type: "text", text: "What colour fills this image? Answer with one word." }, await imagePart(file)],
    { providers: [live.provider!] }
  );
  liveLog(`model: ${live.label}`);
  liveLog(`answer: ${liveText(result.content)}`);
  assert.match(liveText(result.content), /red/i);
});
