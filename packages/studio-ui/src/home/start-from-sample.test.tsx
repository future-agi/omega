// The sample slot is absent only when the connection does not advertise it. An advertised catalog has a loading
// state before its effect runs; an empty catalog's explanation and the read-failure view are in home-render.test.tsx.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { STUDIO_SAMPLES_CAPABILITY } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { StartFromSample } from "./StartFromSample.js";

const KEY = "A".repeat(20) + "_-" + "b".repeat(21);

async function rendered(capabilities: string[]): Promise<string> {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
    protocol: "studio-protocol/1.0", supported: ["1.0"], capabilities
  }), { status: 200, headers: { "content-type": "application/json" } })));
  vi.stubGlobal("window", { location: { origin: "http://127.0.0.1:4190" } });
  const connection = new StudioConnection("http://127.0.0.1:4190", KEY);
  await connection.probe();
  expect(connection.gate.kind).toBe("ready");
  return renderToStaticMarkup(<ConnectionProvider connection={connection}><StartFromSample project="scratch" /></ConnectionProvider>);
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("the advertised sample catalog", () => {
  it("does not show a sample card when the capability is unsupported", async () => {
    expect(await rendered([])).toBe("");
  });

  it("keeps a loading slot while the advertised catalog has not answered", async () => {
    const html = await rendered([STUDIO_SAMPLES_CAPABILITY]);
    expect(html).toContain('data-testid="start-sample-notice"');
    expect(html).not.toContain('data-testid="start-sample"');
    expect(html).toContain('data-state="loading"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('role="status"');
    expect(html).not.toContain("<button");
  });
});
