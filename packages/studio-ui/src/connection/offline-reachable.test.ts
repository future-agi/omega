// @vitest-environment jsdom
// The browser's offline event is a hint: omega dev on this machine can still answer with the network gone.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { StudioConnection } from "./connection.js";

let online: boolean;

beforeEach(() => {
  online = true;
  vi.spyOn(window.navigator, "onLine", "get").mockImplementation(() => online);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ protocol: "studio-protocol/1.0", supported: ["1.0"], project: { name: "Example" } })));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("goes back to ready when the server answers after the browser reports offline", async () => {
  const studio = new StudioConnection(window.location.origin, "x".repeat(43));
  await studio.probe();
  expect(studio.gate.kind).toBe("ready");
  online = false;
  studio.networkGone();
  expect(studio.gate.kind).toBe("offline");
  await vi.waitFor(() => expect(studio.gate.kind).toBe("ready"));
});

it("stays offline while the server does not answer", async () => {
  const studio = new StudioConnection(window.location.origin, "x".repeat(43));
  await studio.probe();
  online = false;
  vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
  studio.networkGone();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(studio.gate.kind).toBe("offline");
});
