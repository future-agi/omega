// StudioClient checks an orchestration-script run record or event before sending it: a key the protocol does not name
// (script text, args, output) is refused in the client as 400 invalid_request naming the key, and nothing is sent.
import { describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioClientOptions } from "./client.js";
import type { StudioScriptRunEvent, StudioScriptRunRecord } from "../script-run.js";

const record = { kind: "orchestration-script", status: "running", startedAt: "2026-11-29T10:00:00.000Z", title: "Fan out" } as const;
const receipt = {
  kind: "script.receipt", backend: null, image: null, network: "none", probe: "not_run", attempt: 0, status: "refused", reason: "network_disabled", lanes: { done: 0, failed: 0 }
} as const;

describe("StudioClient orchestration-script run bodies", () => {
  it("refuses an unknown key in a record or an event before sending anything", async () => {
    const fetch = vi.fn<NonNullable<StudioClientOptions["fetch"]>>(async () => new Response("{}", { status: 200 }));
    const client = new StudioClient({ baseUrl: "https://studio.invalid", token: "fixture", fetch });
    await expect(client.recordScriptRun("osr-abcdefghijklmnop", { ...record, script: "console.log(1)" } as unknown as StudioScriptRunRecord))
      .rejects.toMatchObject({ status: 400, code: "invalid_request", details: { field: "script" } });
    await expect(client.appendScriptRunEvent("osr-abcdefghijklmnop", { ...receipt, lanes: { done: 0, failed: 0, output: "x" } } as unknown as StudioScriptRunEvent))
      .rejects.toMatchObject({ status: 400, code: "invalid_request", details: { field: "lanes.output" } });
    await expect(client.recordScriptRun("osr-abcdefghijklmnop", { ...record, status: "done" })).rejects.toMatchObject({ status: 400, details: { field: "endedAt" } });
    expect(fetch).not.toHaveBeenCalled();
  });
});
