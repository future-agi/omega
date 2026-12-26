import { describe, expect, it, vi } from "vitest";
import { StudioClient } from "./client/client.js";
import {
  parseStudioRunSteerRequest, studioSteerDeliveredReceipt, studioSteerNotDeliveredReceipt, studioSteerResendCommand, studioSteerResendTemplate
} from "./index.js";

describe("steer a running agent turn (step 4)", () => {
  it("accepts exactly { message } and trims it", () => {
    expect(parseStudioRunSteerRequest({ message: "  Check the totals  " })).toEqual({ message: "Check the totals" });
    expect(() => parseStudioRunSteerRequest({ message: "" })).toThrow("non-empty");
    expect(() => parseStudioRunSteerRequest({ message: "x", actor: "someone" })).toThrow('unknown field "actor"');
    expect(() => parseStudioRunSteerRequest({ message: "x".repeat(2_001) })).toThrow("limit is 2000");
  });

  it("words the receipts and the resend command", () => {
    expect(studioSteerDeliveredReceipt("Reviewer", 2)).toBe("Steer delivered to Reviewer at step 2");
    expect(studioSteerNotDeliveredReceipt("Reviewer")).toBe("Not delivered: Reviewer finished first. Resend:");
    expect(studioSteerResendCommand("run_1", "Check the totals", "http://127.0.0.1:8800"))
      .toBe('omega runs steer run_1 "Check the totals" --server http://127.0.0.1:8800');
    expect(studioSteerResendCommand("run_1", "it's \"late\"")).toBe(`omega runs steer run_1 'it'\\''s "late"'`);
    expect(studioSteerResendCommand("run_1", "Stop!")).toBe("omega runs steer run_1 'Stop!'");
    expect(studioSteerResendCommand("run_1", "Go on", "http://[::1]:8800")).toBe('omega runs steer run_1 "Go on" --server "http://[::1]:8800"');
    // Neither the id nor the address of a server stands there when a shell could read a part of it as something else.
    expect(studioSteerResendCommand("run;1", "Go on", "http://a;b")).toBe('omega runs steer RUN "Go on" --server URL');
    expect(studioSteerResendTemplate("run;1")).toBe('omega runs steer RUN "<message>"');
    for (const line of [studioSteerDeliveredReceipt("Reviewer", 12), studioSteerNotDeliveredReceipt("Reviewer")]) {
      expect(line.length).toBeLessThanOrEqual(80);
    }
  });

  it("posts the message to the run's steer route", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ runId: "run_1", status: "queued", receipt: "q" }), {
      status: 200, headers: { "content-type": "application/json" }
    }));
    const client = new StudioClient({ baseUrl: "http://127.0.0.1:1", fetch: fetchMock as unknown as typeof fetch });
    await expect(client.steer("run_1", "Check the totals")).resolves.toMatchObject({ status: "queued" });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(String(url)).toBe("http://127.0.0.1:1/studio/v1/runs/run_1/steer");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ message: "Check the totals" });
  });
});
