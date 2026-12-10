import { describe, expect, it } from "vitest";
import { serveGroupOf } from "./disabled-groups.js";

describe("serveGroupOf", () => {
  it.each([
    ["/studio/v1/presets", "studio", "assistants"], ["/studio/v1/entries/greet", "studio", "assistants"],
    ["/studio/v1/threads", "studio", "threads"], ["/studio/v1/threads/t1/state", "studio", "threads"], ["/studio/v1/threads/prune", "studio", "threads"],
    ["/studio/v1/runs", "studio", "runs"], ["/studio/v1/runs/r1/events", "studio", "runs"], ["/studio/v1/threads/t1/runs", "studio", ["threads", "runs"]],
    ["/studio/v1/threads/t1/runs/r1", "studio", ["threads", "runs"]], ["/studio/v1/crons", "studio", "runs"], ["/studio/v1/interrupts/i1", "studio", "runs"],
    ["/studio/v1/store/items", "studio", "store"], ["/v1/memories", "memories", "store"],
    ["/studio/v1/info", "studio", "meta"], ["/studio/v1/openapi.json", "studio", "meta"], ["/docs", "studio", "meta"],
    ["/", "studio", "ui"], ["/index.html", "studio", "ui"], ["/assets/app.js", "studio", "ui"],
    ["/mcp", "mcp", "mcp"], ["/mcp/greet", "mcp", "mcp"], ["/a2a", "a2a", "a2a"], ["/.well-known/jwks.json", "a2a", "a2a"],
    ["/channels/slack/greet", "channels-slack", "webhooks"], ["/channels/teams/greet", "channels-teams", "webhooks"]
  ])("puts %s (mount %s) in %s", (pathname, mount, group) => {
    expect(serveGroupOf(pathname, mount)).toEqual(typeof group === "string" ? [group] : group);
  });
  it.each([
    ["/threads", "threads"], ["/threads/", "threads"], ["/threads/search", "threads"], ["/threads/t1", "threads"], ["/threads/t1/state", "threads"], ["/threads/t1/history", "threads"], ["/threads/t1/copy", "threads"],
    ["/threads/t1/runs", ["threads", "runs"]], ["/threads/t1/runs/", ["threads", "runs"]], ["/threads/t1/runs/stream", ["threads", "runs"]], ["/threads/t1/runs/wait", ["threads", "runs"]], ["/threads/t1/runs/r1", ["threads", "runs"]],
    ["/threads/t1/runs/r1/join", ["threads", "runs"]], ["/threads/t1/runs/r1/cancel", ["threads", "runs"]], ["/threads/t1/runs/crons", ["threads", "runs"]],
    ["/runs", "runs"], ["/runs/", "runs"], ["/runs/stream", "runs"], ["/runs/wait", "runs"], ["/runs/batch", "runs"], ["/runs/cancel", "runs"],
    ["/runs/crons", "runs"], ["/runs/crons/search", "runs"], ["/store/items", "store"], ["/store/items/search", "store"], ["/store/namespaces", "store"],
    ["/assistants", "assistants"], ["/assistants/", "assistants"], ["/assistants/search", "assistants"], ["/assistants/a1/versions", "assistants"], ["/info", "meta"], ["/openapi.json", "meta"]
  ])("puts the LangGraph wire path %s in %s", (pathname, group) => {
    expect(serveGroupOf(pathname, "langgraph")).toEqual(typeof group === "string" ? [group] : group);
  });
  it.each(["/ok", "/threadsX", "/runsfoo", "/assistantsX", "/information", "/threads%2Fx", "/%74hreads", "//threads", "/Threads", "/threads%2Ft1%2Fruns", "/threads%2Fsearch", "/threads%2Ft1%2Fstate", "/storeX"])(
    "leaves the LangGraph wire mount's %s in no group (it is /ok, or no wire route at all)", pathname => {
      expect(serveGroupOf(pathname, "langgraph")).toEqual([]);
    });
  it("does not group a project's own route at a wire path: only the LangGraph mount's paths are wire paths", () => {
    expect(serveGroupOf("/threads", "custom")).toEqual([]);
    expect(serveGroupOf("/info", "custom")).toEqual([]);
  });
  it.each([["/health", "health"], ["/metrics", "metrics"], ["/studio/v1/deployment/stop", "studio"], ["/studio/v1/receipts", "studio"], ["/studio/v1/datasets", "studio"]])(
    "never classifies %s, so no toggle can switch it off", (pathname, mount) => {
      expect(serveGroupOf(pathname, mount)).toEqual([]);
    });
});
