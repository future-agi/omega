// A buffered Studio answer that passes the preset read decision is bounded by the route's own body limit, and an answer that is
// not JSON cannot be reduced. Both answer one fixed error, the same on every route, and never pass the upstream body through.
import { PassThrough } from "node:stream";
import type { IncomingMessage } from "node:http";
import { STUDIO_DEFAULT_MAX_BODY_BYTES } from "@omega/studio-protocol";
import { describe, expect, it } from "vitest";
import { answerWithPresetRead, PRESET_REPLY_UNAVAILABLE, PRESET_REPLY_MAX_BYTES } from "./mounts/preset-read.js";
import type { ServeMountContext } from "./mounts/types.js";

const SECRET = "Secret instructions text";

function upstream(status: number, body: string | Buffer, chunks = 1): IncomingMessage {
  const stream = new PassThrough() as unknown as IncomingMessage & PassThrough;
  Object.assign(stream, { statusCode: status, headers: { "content-type": "application/json" } });
  const buffer = Buffer.from(body);
  const size = Math.ceil(buffer.length / chunks);
  queueMicrotask(() => { for (let at = 0; at < buffer.length; at += size) stream.write(buffer.subarray(at, at + size)); stream.end(); });
  return stream;
}

async function answer(operationId: string, status: number, body: string | Buffer, chunks = 1) {
  const sent: Array<{ status: number; code: string; message: string }> = [];
  const written: { head?: { status: number }; body?: Buffer } = {};
  const context = {
    cors: {}, sendError: (code: number, name: string, message: string) => { sent.push({ status: code, code: name, message }); },
    res: { writeHead: (code: number) => { written.head = { status: code }; }, end: (out: Buffer) => { written.body = out; } }
  } as unknown as ServeMountContext;
  await answerWithPresetRead(context, operationId, upstream(status, body, chunks), async () => false);
  return { sent, written };
}

describe("the preset reply buffer", () => {
  it("is bounded by the Studio route body limit", () => {
    expect(PRESET_REPLY_MAX_BYTES).toBe(STUDIO_DEFAULT_MAX_BODY_BYTES);
  });
  it.each(["listPresets", "searchPresets", "createPreset", "updatePreset", "createPresetVersion", "activatePresetVersion", "setDefaultPreset", "getChat"])(
    "%s: a body over the bound answers the fixed error and passes nothing through", async (operationId) => {
      const big = JSON.stringify({ presets: [{ id: "p", entryId: "e", name: "n", instructions: SECRET.repeat(Math.ceil(PRESET_REPLY_MAX_BYTES / SECRET.length) + 1) }] });
      const result = await answer(operationId, 200, big, 8);
      expect(result.written.body).toBeUndefined();
      expect(result.sent).toEqual([PRESET_REPLY_UNAVAILABLE]);
    });
  it.each(["listPresets", "searchPresets", "createPreset", "updatePreset", "createPresetVersion", "activatePresetVersion", "setDefaultPreset", "getChat"])(
    "%s: a body that is not JSON answers the same fixed error and passes nothing through", async (operationId) => {
      const result = await answer(operationId, 200, `not json ${SECRET}`);
      expect(result.written.body).toBeUndefined();
      expect(result.sent).toEqual([PRESET_REPLY_UNAVAILABLE]);
    });
  it("the fixed error is one status and code, with a message that carries no body text", () => {
    expect(PRESET_REPLY_UNAVAILABLE).toEqual({ status: 502, code: "preset_reply_unavailable", message: expect.stringMatching(/^[^\n]+$/) });
    expect(PRESET_REPLY_UNAVAILABLE.message).not.toMatch(/Secret/);
  });
  it("a body at the bound is still reduced and answered", async () => {
    const pad = "x".repeat(PRESET_REPLY_MAX_BYTES - JSON.stringify({ id: "p", entryId: "e", name: "n", pad: "" }).length);
    const result = await answer("createPreset", 200, JSON.stringify({ id: "p", entryId: "e", name: "n", pad }), 4);
    expect(result.sent).toEqual([]);
    expect(JSON.parse(result.written.body!.toString("utf8"))).toEqual({ id: "p", entryId: "e", name: "n" });
  });
  it("a non-2xx answer still goes through as it came", async () => {
    const result = await answer("createPreset", 409, JSON.stringify({ error: { code: "preset_exists", message: "taken" } }));
    expect(result.sent).toEqual([]);
    expect(result.written.head?.status).toBe(409);
  });
});
