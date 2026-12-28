// A request that got no answer says which server it asked, not the browser's own words, and is still read as a lost connection.
import { afterEach, expect, it, vi } from "vitest";
import { StudioConnection } from "./connection.js";
import { gateForFailure } from "./gate.js";

afterEach(() => vi.unstubAllGlobals());
const TOKEN = "k".repeat(43);
const info = (name: string) => ({
  supported: ["1.0"],
  server: { name, version: "1" },
  project: { name: "p", source: "manifest" },
  store: { kind: "sqlite", location: "/p" },
});

it.each([["omega dev"], ["omega serve"]])(
  "names %s when a form is saved while it is stopped",
  async (name) => {
    let stopped = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        if (stopped) throw new TypeError("Failed to fetch");
        return new Response(JSON.stringify(info(name)), {
          headers: { "content-type": "application/json" },
        });
      }),
    );
    const connection = new StudioConnection("http://127.0.0.1:4191", TOKEN);
    expect((await connection.probe()).kind).toBe("ready");
    stopped = true;
    const save = connection.call((api) =>
      api.send("POST", "/studio/v1/entries/support/presets", { name: "Mine" }),
    );
    const failure = await save.then(
      () => undefined,
      (error: unknown) => error as Error,
    );
    expect(failure!.message).toBe(
      `${name} did not answer, so this may or may not have been done. Once this page is connected, look whether it was done before you try again.`,
    );
    expect(gateForFailure(failure, true)).toEqual({ kind: "unreachable" });
    await expect(connection.api.info()).rejects.toThrow(
      `${name} did not answer. Try again once this page is connected.`,
    );
    await expect(
      connection.requestJson("/studio/v1/x", { method: "PUT", body: "{}" }),
    ).rejects.toThrow("did not answer, so this may or may not have been done");
  },
);

it("says the server where none has named itself, and leaves a cancelled request as it is", async () => {
  const cancelled = new DOMException("The operation was aborted.", "AbortError");
  const fetcher = vi
    .fn()
    .mockRejectedValueOnce(new TypeError("Load failed"))
    .mockRejectedValueOnce(cancelled);
  vi.stubGlobal("fetch", fetcher);
  const connection = new StudioConnection("http://127.0.0.1:4191", TOKEN);
  await expect(connection.api.info()).rejects.toThrow("The server did not answer.");
  await expect(connection.api.info()).rejects.toBe(cancelled);
});
