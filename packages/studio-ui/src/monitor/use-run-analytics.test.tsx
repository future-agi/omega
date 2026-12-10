// The hook that reads run analytics for the Monitor: loading then ready, an error the reader can act on, Retry asking
// again, and an answer for an older query never replacing the newer one. Runs the real hook on the Node lifecycle host
// (presets/actions.test-helpers.ts) against a stubbed connection; no server is involved.
import { readFileSync } from "node:fs";
import { createElement } from "react";
import type { StudioRunAnalytics } from "@omega/studio-protocol";
import { StudioClientError } from "@omega/studio-protocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, deferred } from "../presets/actions.test-helpers.js";
import type { MonitorQuery } from "./monitor-model.js";
import { useRunAnalytics, type MonitorLoad } from "./useRunAnalytics.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
const api = vi.hoisted(() => ({ getRunAnalytics: vi.fn() }));
const link = vi.hoisted(() => ({ epoch: 1 }));
vi.mock("../connection/ConnectionProvider.js", () => {
  const connection = { get epoch() { return link.epoch; }, gate: { kind: "ready" }, call: (request: (client: typeof api) => unknown) => request(api) };
  return { useConnection: () => ({ connection, gate: connection.gate, epoch: link.epoch }) };
});

const fixture = JSON.parse(readFileSync(new URL("../../../studio-protocol/fixtures/run-analytics.json", import.meta.url), "utf8")) as StudioRunAnalytics;
const day: MonitorQuery = { since: "2026-05-01T00:00:00.000Z", until: "2026-05-03T00:00:00.000Z", bucket: "day", by: "entry", zone: undefined };
const hour: MonitorQuery = { ...day, bucket: "hour", by: "model" };
let shown: { load: MonitorLoad; retry: () => void } | undefined;
let query: MonitorQuery = day;
let host: ActionHost | undefined;
function Probe({ query: asked }: { query: MonitorQuery }) {
  shown = useRunAnalytics(asked);
  return null;
}
const mount = () => { host = new ActionHost(() => createElement(Probe, { query })); return host; };
const now = () => shown!.load;
const deploymentRefusal = "You don't have access to run analytics on this deployment. Ask its owner to allow it.";
const ownerDetail = "In the deployment's authorization, give runs:read a filter or add a getRunAnalytics handler.";
const addressRefusal = "Studio refused this page's address. Open Studio from the link omega dev printed.";

beforeEach(() => { api.getRunAnalytics.mockReset(); link.epoch = 1; query = day; shown = undefined; });
afterEach(() => { host?.unmount(); host = undefined; });

describe("useRunAnalytics", () => {
  it("is loading until the answer arrives, then ready with the data and the query it answers", async () => {
    const answer = deferred<StudioRunAnalytics>();
    api.getRunAnalytics.mockReturnValue(answer.promise);
    const h = mount();
    expect(now()).toEqual({ kind: "loading", query: day });
    expect(api.getRunAnalytics).toHaveBeenCalledTimes(1);
    expect(api.getRunAnalytics).toHaveBeenCalledWith({ since: day.since, until: day.until, bucket: "day", by: "entry" });
    answer.resolve(fixture);
    await h.settle();
    expect(now()).toEqual({ kind: "ready", query: day, data: fixture });
    h.render();
    expect(api.getRunAnalytics).toHaveBeenCalledTimes(1);
  });

  it("says what went wrong, and Retry asks again", async () => {
    api.getRunAnalytics.mockRejectedValueOnce(new StudioClientError(500, "internal", "boom"));
    const h = mount();
    await h.settle();
    expect(now()).toEqual({ kind: "error", query: day, message: "Monitor could not read run analytics.", detail: "Server answered 500: boom", status: 500 });
    api.getRunAnalytics.mockResolvedValueOnce(fixture);
    shown!.retry(); h.render();
    expect(now().kind).toBe("loading");
    expect(api.getRunAnalytics).toHaveBeenCalledTimes(2);
    await h.settle();
    expect(now()).toEqual({ kind: "ready", query: day, data: fixture });
  });

  it("names the fix when the range has too many buckets, and words refusals by who refused", async () => {
    query = hour;
    api.getRunAnalytics.mockRejectedValueOnce(new StudioClientError(400, "invalid_request", "The window must fit in 1000 buckets.", { field: "bucket" }));
    const h = mount();
    await h.settle();
    expect(now()).toEqual({ kind: "error", query: hour, message: "This range has too many hourly buckets. Choose Day or a shorter range." });
    api.getRunAnalytics.mockRejectedValueOnce(new StudioClientError(403, "forbidden", "no"));
    shown!.retry(); h.render(); await h.settle();
    expect(now()).toEqual({ kind: "error", query: hour, message: deploymentRefusal, detail: ownerDetail, status: 403 });
    api.getRunAnalytics.mockRejectedValueOnce(new StudioClientError(401, "unauthorized", "no"));
    shown!.retry(); h.render(); await h.settle();
    expect(now()).toEqual({ kind: "error", query: hour, message: "This page's key is not accepted. Open Studio again from the link omega dev printed." });
    api.getRunAnalytics.mockRejectedValueOnce(new StudioClientError(400, "invalid_request", "since must be before until.", { field: "since" }));
    shown!.retry(); h.render(); await h.settle();
    const backwards = now();
    expect(backwards.kind === "error" && backwards.message).toMatch(/start .*before .*end/i);
  });

  // omega serve refuses run analytics with 403 {error: {code: "forbidden", message: <reason>}} and no details (front-server.ts
  // sendError); its run analytics reason is SERVE_RUN_ANALYTICS_REASON in agent-server serve/auth/actions.ts. Studio's own 403
  // on this route is its Host/Origin guard, coded host_forbidden or origin_forbidden (studio http/local-guard.ts).
  it("words a deployment's refusal as the deployment's, and Retry after it reads again", async () => {
    api.getRunAnalytics.mockRejectedValueOnce(new StudioClientError(403, "forbidden", "Run analytics needs a runs:read filter or a getRunAnalytics handler."));
    const h = mount();
    await h.settle();
    expect(now()).toEqual({ kind: "error", query: day, message: deploymentRefusal, detail: ownerDetail, status: 403 });
    api.getRunAnalytics.mockResolvedValueOnce(fixture);
    shown!.retry(); h.render();
    expect(now().kind).toBe("loading");
    expect(api.getRunAnalytics).toHaveBeenCalledTimes(2);
    await h.settle();
    expect(now()).toEqual({ kind: "ready", query: day, data: fixture });
  });

  it("words Studio's own Host or Origin refusal as the page's address, not the deployment", async () => {
    for (const code of ["host_forbidden", "origin_forbidden"]) {
      api.getRunAnalytics.mockReset().mockRejectedValueOnce(new StudioClientError(403, code, "is not this local server"));
      const h = mount();
      await h.settle();
      expect(now()).toEqual({ kind: "error", query: day, message: addressRefusal, status: 403 });
      h.unmount(); host = undefined;
    }
  });

  it("ignores the answer to a query that has since changed, and keeps the last data while the new one loads", async () => {
    const first = deferred<StudioRunAnalytics>(), second = deferred<StudioRunAnalytics>(), third = deferred<StudioRunAnalytics>();
    api.getRunAnalytics.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockReturnValueOnce(third.promise);
    const h = mount();
    query = hour; h.render();
    expect(api.getRunAnalytics).toHaveBeenCalledTimes(2);
    expect(api.getRunAnalytics).toHaveBeenLastCalledWith({ since: hour.since, until: hour.until, bucket: "hour", by: "model" });
    first.resolve(fixture);
    await h.settle();
    expect(now()).toEqual({ kind: "loading", query: hour });
    const newer = { ...fixture, read: 7 };
    second.resolve(newer);
    await h.settle();
    expect(now()).toEqual({ kind: "ready", query: hour, data: newer });
    query = day; h.render();
    expect(now()).toEqual({ kind: "loading", query: day, previous: newer });
    third.reject(new Error("offline"));
    await h.settle();
    expect(now().kind).toBe("error");
  });

  it("reads again when the connection's epoch moves, and drops the answer from the old epoch", async () => {
    const old = deferred<StudioRunAnalytics>(), fresh = deferred<StudioRunAnalytics>();
    api.getRunAnalytics.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
    const h = mount();
    link.epoch = 2; h.render();
    expect(api.getRunAnalytics).toHaveBeenCalledTimes(2);
    old.resolve({ ...fixture, read: 1 });
    await h.settle();
    expect(now().kind).toBe("loading");
    fresh.resolve(fixture);
    await h.settle();
    expect(now()).toEqual({ kind: "ready", query: day, data: fixture });
  });

  it("drops an answer that arrives after the hook unmounted", async () => {
    const answer = deferred<StudioRunAnalytics>();
    api.getRunAnalytics.mockReturnValue(answer.promise);
    const h = mount();
    h.unmount(); host = undefined;
    answer.resolve(fixture);
    await h.settle();
    expect(now().kind).toBe("loading");
  });
});
