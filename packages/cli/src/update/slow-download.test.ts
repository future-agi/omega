/** The download of a new version over a slow connection: it goes on as long as something comes. Each server is on this machine. */
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { performBundleUpdate } from "./bundle-update.js";
import { downloadLines, loadWhole } from "./slow-download.js";

const PACKAGE = Buffer.alloc(4_000, "omega ");
let server: Server;
let answer: (response: ServerResponse) => void;
let url = "";
beforeEach(async () => {
  server = createServer((_request, response) => answer(response));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/omega.tgz`;
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Sends the package in ten parts, with a break before each. */
const slowly =
  (breakMs: number, parts = 10) =>
  async (response: ServerResponse): Promise<void> => {
    response.writeHead(200, { "content-length": PACKAGE.length });
    for (let index = 0; index < parts; index += 1) {
      await wait(breakMs);
      response.write(PACKAGE.subarray(index * 400, (index + 1) * 400));
    }
    if (parts === 10) response.end();
  };
const load = (limits: { silenceMs: number; wholeMs: number }, onProgress = vi.fn()) =>
  loadWhole(
    (signal) => fetch(url, { signal }),
    limits,
    () => undefined,
    onProgress,
  );

describe("loadWhole", () => {
  it("goes on for much longer than the silence it allows, as long as something comes", async () => {
    answer = slowly(60);
    const seen = vi.fn();
    const bytes = await load({ silenceMs: 400, wholeMs: 60_000 }, seen);
    expect(Buffer.from(bytes as Uint8Array).equals(PACKAGE)).toBe(true);
    expect(seen).toHaveBeenLastCalledWith(4_000, 4_000);
  });

  it("gives up when nothing comes any more in the middle, and says so", async () => {
    answer = slowly(1, 3);
    await expect(load({ silenceMs: 200, wholeMs: 60_000 })).rejects.toThrow("nothing came for");
  });

  it("gives up when the server never answers", async () => {
    answer = () => undefined;
    await expect(load({ silenceMs: 200, wholeMs: 60_000 })).rejects.toThrow("nothing came for");
  });

  it("does not wait for ever for a server that sends a little now and then", async () => {
    answer = slowly(100);
    await expect(load({ silenceMs: 5_000, wholeMs: 300 })).rejects.toThrow("it took longer than");
  });

  it.each([
    ["the answer is much too large", { bytes: 1_000 }, undefined, "much larger than a release"],
    [
      "a listener fails",
      {},
      () => {
        throw new Error("listener");
      },
      "listener",
    ],
  ])("closes the connection when %s", async (_name, limit, onProgress, why) => {
    let closed = (): void => undefined;
    const isClosed = new Promise<void>((resolve) => (closed = resolve));
    answer = (response) => {
      response.on("close", closed);
      response.writeHead(200);
      response.write(PACKAGE);
    };
    const loading = loadWhole(
      (signal) => fetch(url, { signal }),
      { silenceMs: 60_000, wholeMs: 60_000, ...limit },
      () => undefined,
      onProgress,
    );
    await expect(loading).rejects.toThrow(why);
    await isClosed;
  });

  it("does not load an answer that is refused by its head", async () => {
    answer = (response) => void response.writeHead(500).write("x");
    const limits = { silenceMs: 60_000, wholeMs: 60_000 };
    const refused = await loadWhole(
      (signal) => fetch(url, { signal }),
      limits,
      ({ status }) => (status === 200 ? undefined : `HTTP ${status}`),
    );
    expect(refused).toBe("HTTP 500");
  });

  it("does not name a size that the server gives for the packed form only", async () => {
    const seen = vi.fn();
    const packed = {
      url,
      headers: new Headers({ "content-encoding": "gzip", "content-length": "10" }),
      body: new Blob([PACKAGE]).stream(),
    } as unknown as Response;
    await loadWhole(
      () => Promise.resolve(packed),
      { silenceMs: 60_000, wholeMs: 60_000 },
      () => undefined,
      seen,
    );
    expect(seen).toHaveBeenLastCalledWith(4_000, undefined);
  });
});

describe("omega update", () => {
  const update = (bodyFor: (signal: AbortSignal) => ReadableStream<Uint8Array>) =>
    performBundleUpdate({
      currentVersion: "1.0.0",
      installDir: "/nowhere/omega",
      confirmed: true,
      env: { OMEGA_RELEASE_BASE_URL: "https://r.example" },
      seams: {
        nodeMajor: 22,
        checkInstallOwner: () => ({ ok: true }),
        computeSha256: () => "a".repeat(64),
        writeTempTarball: () => Promise.resolve("/nowhere/omega.tgz"),
        applySwap: () => Promise.resolve(),
        fetchImpl: (async (asked: string | URL | Request, init?: RequestInit) => {
          if (String(asked).endsWith("latest.json"))
            return Response.json({
              version: "2.0.0",
              url: "https://r.example/o.tgz",
              sha256: "a".repeat(64),
            });
          return new Response(bodyFor(init!.signal!), { headers: { "content-length": "150" } });
        }) as typeof fetch,
      },
    } as unknown as Parameters<typeof performBundleUpdate>[0]);

  it("installs a version whose download takes longer than two minutes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    // A limit for the whole request runs on the clock of this test as well.
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const limit = new AbortController();
      setTimeout(() => limit.abort(new DOMException("timed out", "TimeoutError")), ms);
      return limit.signal;
    });
    let sent = 0;
    const slowly = (signal: AbortSignal): ReadableStream<Uint8Array> =>
      new ReadableStream({
        async pull(controller) {
          await vi.advanceTimersByTimeAsync(1_000);
          if (signal.aborted) return controller.error(signal.reason);
          sent += 1;
          controller.enqueue(new Uint8Array(1));
          if (sent === 150) controller.close();
        },
      });
    const outcome = await update(slowly);
    expect(outcome).toMatchObject({ kind: "swapped", fromVersion: "1.0.0", toVersion: "2.0.0" });
    expect(sent).toBe(150);
  });
});

describe("downloadLines", () => {
  it("says nothing about a quick download, and every fifteen seconds how far a slow one is", () => {
    const lines: string[] = [];
    let now = 0;
    const seen = downloadLines(
      (line) => lines.push(line),
      () => now,
    );
    for (; now < 40_000; now += 1_000) seen(now * 250, 16_500_000);
    expect(lines).toEqual([
      "  downloading: 1.3 of 16.5 MB (7%)\n",
      "  downloading: 5.0 of 16.5 MB (30%)\n",
      "  downloading: 8.8 of 16.5 MB (53%)\n",
    ]);
    seen(1_000_000, undefined);
    expect(lines).toHaveLength(3);
    now += 60_000;
    seen(9_900_000, undefined);
    expect(lines.at(-1)).toBe("  downloading: 9.9 MB\n");
  });
});
