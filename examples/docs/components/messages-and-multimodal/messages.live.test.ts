// The messages-and-multimodal page, live: an image part sent inline (base64) to a real vision model.
// The test draws the image itself, so the right answer is known.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json \
//     node --import tsx --test examples/docs/components/messages-and-multimodal/messages.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import { runAgent } from "@omega/core";
import { liveLog, liveModel, liveText } from "../../_shared/live-model.ts";

const live = liveModel();

/** A 64x64 PNG, left half red and right half blue. */
function twoColourPng(): string {
  const size = 64;
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes: Buffer) => {
    let c = 0xffffffff;
    for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc(body), 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8-bit RGB
  const rows: number[] = [];
  for (let y = 0; y < size; y++) {
    rows.push(0);
    for (let x = 0; x < size; x++) rows.push(...(x < size / 2 ? [220, 20, 20] : [20, 40, 220]));
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.from(rows))),
    chunk("IEND", Buffer.alloc(0))
  ]).toString("base64");
}

test("a real model reads an inline image part", { skip: live.skip }, async () => {
  const result = await runAgent(
    { name: "Image reader", instructions: "Answer from the image only, in one sentence.", model: live.id! },
    [
      { type: "text", text: "Which two colours does this image show, and which one is on the left?" },
      { type: "image", data: twoColourPng(), mimeType: "image/png" }
    ],
    { providers: [live.provider!] }
  );
  liveLog(`model: ${live.label}`);
  liveLog(`answer: ${result.content}`);
  assert.match(liveText(result.content), /red/i);
  assert.match(liveText(result.content), /blue/i);
  assert.match(liveText(result.content), /red[^.]*left|left[^.]*red/i);
});
