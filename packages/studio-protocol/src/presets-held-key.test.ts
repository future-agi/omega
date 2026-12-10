// A preset's metadata is merged into every run it starts. `channelHeldByStop` is published on a run view only when
// omega serve's channel client recorded that a deployment stop held the run's message, so a preset may not carry it.
import { describe, expect, it } from "vitest";
import { StudioProtocolError } from "./errors.js";
import { parseStudioPresetCreate } from "./presets.js";

describe("a preset cannot claim a run was held by a deployment stop", () => {
  it("refuses metadata.channelHeldByStop on create, as a server-written key", () => {
    const request = { name: "forged", config: {}, metadata: { channelHeldByStop: { releasedAt: "2026-11-29T12:07:04.000Z" } } };
    let caught: unknown;
    try { parseStudioPresetCreate(request); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(StudioProtocolError);
    expect((caught as StudioProtocolError).status).toBe(400);
    expect((caught as StudioProtocolError).details).toMatchObject({ field: "metadata.channelHeldByStop", reserved: true });
  });

  it("keeps other metadata", () => {
    expect(() => parseStudioPresetCreate({ name: "ok", config: {}, metadata: { team: "room" } })).not.toThrow();
  });
});
