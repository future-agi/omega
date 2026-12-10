// The rail's feedback filter when the server refuses the run list (403): said as the server's refusal, never "Something went wrong".
// Deterministic component interactions with the client mocked; not browser evidence.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, StudioClientError } from "@omega/studio-protocol/client";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { FeedbackRuns } from "./FeedbackRuns.js";
import { NO_FILTERS } from "./thread-words.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only" });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api) };
let host: ActionHost | undefined;
beforeEach(() => { vi.useFakeTimers(); vi.spyOn(api, "listRuns").mockRejectedValue(new StudioClientError(403, "forbidden", "Runs are hidden from you")); });
afterEach(() => { host?.unmount(); host = undefined; vi.useRealTimers(); vi.restoreAllMocks(); });

describe("the feedback filter's refused run list", () => {
  it("says a 403 as the server's refusal, never Something went wrong", async () => {
    host = new ActionHost(() => <FeedbackRuns entryId="entry" filters={{ ...NO_FILTERS, feedbackKey: "thumbs" }} change={() => undefined} go={() => undefined} />);
    await vi.advanceTimersByTimeAsync(200); await host.settle();
    const html = renderToStaticMarkup(host.tree);
    expect(html).not.toContain("Something went wrong");
    expect(html).toContain("The server refused this: Runs are hidden from you.");
  });
});
