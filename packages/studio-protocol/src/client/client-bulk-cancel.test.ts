import { describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioClientOptions } from "./client.js";

describe("StudioClient bulk cancel", () => {
  it("cancelRuns posts a thread selector or run ids to /studio/v1/runs/cancel and returns cancelled and skipped", async () => {
    const result = { cancelled: ["a"], skipped: ["b"] };
    const fetch = vi.fn<NonNullable<StudioClientOptions["fetch"]>>(async () =>
      new Response(JSON.stringify(result), { status: 200, headers: { "content-type": "application/json" } }));
    const client = new StudioClient({ baseUrl: "http://127.0.0.1:4190", fetch });
    const sent = () => JSON.parse(String(fetch.mock.calls.at(-1)?.[1]?.body));

    expect(await client.cancelRuns({ threadId: "t 1", status: "all" })).toEqual(result);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[0]).toBe("http://127.0.0.1:4190/studio/v1/runs/cancel");
    expect(fetch.mock.calls[0]?.[1]?.method).toBe("POST");
    expect(sent()).toEqual({ threadId: "t 1", status: "all", action: "interrupt" });

    await client.cancelRuns({ runIds: ["a", "b"] });
    expect(sent()).toEqual({ runIds: ["a", "b"], action: "interrupt" });

    fetch.mockClear();
    await expect(client.cancelRuns({ runIds: [] } as never)).rejects.toMatchObject({ code: "invalid_request" });
    expect(fetch).not.toHaveBeenCalled();
  });
});
