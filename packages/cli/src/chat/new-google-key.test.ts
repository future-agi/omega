import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { verifyVendorApiKey } from "../providers/live-key-check.js";
import { apiKeyRefusalNotice } from "./auth-actions.js";
import { decorateTurnError } from "./auth-error-hint.js";
import { knownChatTurnCause, knownTurnCause } from "./known-turn-cause.js";
import { createLiveTuiController } from "./tui/live-controller.js";

const NEW_KEY = "AQ.made-up-key-of-the-new-kind-0123456789";
const OLD_KEY = "AIzaSy-made-up-key-of-the-old-kind-012345";
const WAITS =
  "Google does not accept this key yet. A new key can need a minute, so Omega keeps trying. Ctrl+C stops waiting.";
const BOTH =
  "Google does not accept this key. If it is new, try again in a few minutes; otherwise copy the whole key and paste it again.";
const refused = (code: number, message: string) =>
  Response.json([{ error: { code, message, status: "x" } }], { status: code });

/** Google that knows the key after `ms`. */
const google = (
  ms: number,
  answer = () => refused(401, "Request had invalid authentication credentials."),
) => {
  const begun = Date.now();
  const asked: number[] = [];
  const fetch = (async () => {
    asked.push(Date.now() - begun);
    return Date.now() - begun >= ms ? Response.json({ data: [] }) : answer();
  }) as typeof globalThis.fetch;
  return { asked, fetch };
};

describe("a Google key that was made a moment ago", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const check = async (
    vendor: "google" | "groq",
    key: string,
    fetch: typeof globalThis.fetch,
    isPerson = true,
  ) => {
    const said: string[] = [];
    const whileNew = isPerson ? { whileNew: { say: (line: string) => void said.push(line) } } : {};
    const running = verifyVendorApiKey(vendor, key, { env: {}, fetch, ...whileNew });
    await vi.runAllTimersAsync();
    return { said, answer: await running };
  };

  it("is asked about again until it works", async () => {
    const { asked, fetch } = google(25_000);
    const { said, answer } = await check("google", NEW_KEY, fetch);
    expect(answer.status).toBe("verified");
    expect(said).toEqual([WAITS]);
    expect(asked).toEqual([0, 5_000, 10_000, 15_000, 20_000, 25_000]);
  });

  it("gets a sentence for both cases after a minute", async () => {
    const { asked, fetch } = google(Number.POSITIVE_INFINITY);
    const { said, answer } = await check("google", NEW_KEY, fetch);
    expect(answer).toMatchObject({ status: "rejected", httpStatus: 401, sentence: BOTH });
    expect(said).toEqual([WAITS]);
    expect(asked.at(-1)).toBe(60_000);
  });

  it("is not waited for in a script, which gets the sentence at once", async () => {
    const { asked, fetch } = google(Number.POSITIVE_INFINITY);
    const { answer } = await check("google", NEW_KEY, fetch, false);
    expect(answer).toMatchObject({ status: "rejected", sentence: BOTH });
    expect(asked).toEqual([0]);
    expect(await apiKeyRefusalNotice("google", NEW_KEY, { env: {}, fetch })).toBe(BOTH);
  });

  it("ends at once when the person stops it, and nothing is asked after that", async () => {
    const { asked, fetch } = google(Number.POSITIVE_INFINITY);
    const stops = new AbortController();
    const said: string[] = [];
    const whileNew = {
      say: (line: string) => void said.push(line),
      stop: "Esc",
      signal: stops.signal,
    };
    const running = verifyVendorApiKey("google", NEW_KEY, { env: {}, fetch, whileNew });
    await vi.advanceTimersByTimeAsync(7_000);
    stops.abort();
    expect(await running).toMatchObject({ status: "rejected", sentence: BOTH });
    await vi.runAllTimersAsync();
    expect(asked).toEqual([0, 5_000]);
    expect(said[0]).toMatch(/ Esc stops waiting\.$/u);
  });

  it("a limit, an error of the server or no answer in between does not end the minute", async () => {
    let n = 0;
    const between = [
      () => refused(429, "Resource has been exhausted"),
      () => refused(500, "Internal error"),
      () => refused(403, "Forbidden"),
      () => {
        throw new TypeError("fetch failed");
      },
    ];
    const { asked, fetch } = google(30_000, () =>
      n++ === 0 ? refused(401, "invalid") : between[(n - 2) % between.length]!(),
    );
    const { answer } = await check("google", NEW_KEY, fetch);
    expect(answer.status).toBe("verified");
    expect(asked.at(-1)).toBe(30_000);
  });

  it("a country that Google does not serve ends it", async () => {
    let n = 0;
    const { asked, fetch } = google(Number.POSITIVE_INFINITY, () =>
      n++ === 0
        ? refused(401, "invalid")
        : refused(400, "User location is not supported for the API use."),
    );
    expect((await check("google", NEW_KEY, fetch)).answer.status).toBe("offline");
    expect(asked).toEqual([0, 5_000]);
  });

  it("no other refusal is waited for", async () => {
    const wrong = () => refused(400, "Please pass a valid API key");
    for (const [vendor, key, answer] of [
      ["google", OLD_KEY, wrong],
      ["google", NEW_KEY, wrong],
      ["google", OLD_KEY, undefined],
      ["groq", NEW_KEY, undefined],
    ] as const) {
      const { asked, fetch } = google(Number.POSITIVE_INFINITY, answer);
      const { said, answer: got } = await check(vendor, key, fetch);
      expect(got.status).toBe("rejected");
      expect(got).not.toHaveProperty("sentence");
      expect([said, asked]).toEqual([[], [0]]);
    }
  });
});

describe("a country that Google does not serve", () => {
  const body = (text: string) =>
    `Model provider google failed: 400 [{"error":{"code":400,"message":"${text}","status":"FAILED_PRECONDITION"}}]`;
  const message = body("User location is not supported for the API use.");

  it("leads to another service, not to another model", () => {
    const input = { message, asked: undefined, untrustedCertificate: false };
    const what = "Google does not offer this where you are.";
    expect(knownChatTurnCause(input)).toMatchObject({
      what,
      inChat: "Type /login to use another service.",
    });
    expect(knownTurnCause(input)?.again).toContain("--backend");
    expect(decorateTurnError(message)).toMatch(
      /^Message failed: Google does not offer this where you are\.\nFix: type \/login to use another service\./u,
    );
    expect(decorateTurnError(message)).not.toContain("/model");
  });

  it("is not read out of another refusal", () => {
    expect(
      knownTurnCause({
        message: body("Precondition check failed."),
        asked: undefined,
        untrustedCertificate: false,
      }),
    ).toBeUndefined();
  });
});

describe("two keys for Google, one after the other", () => {
  const [FIRST, SECOND] = [`${NEW_KEY}-first`, `${NEW_KEY}-second`];
  const wait = () => ({ stop: "Esc", onWaiting: vi.fn() });
  /** `answer` is what Google says to the first key; the second one is right. */
  const chat = (answer: () => Response | Promise<Response>) => {
    const workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-two-keys-"));
    const env: NodeJS.ProcessEnv = {
      OMEGA_HOME: path.join(workspaceRoot, ".home"),
      OMEGA_MODELS_DEV_REFRESH: "0",
      OMEGA_NO_UPDATE_CHECK: "1",
    };
    const asked: string[] = [];
    const fetch = (async (_input: unknown, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const sent = `${headers.get("authorization")} ${headers.get("x-goog-api-key")}`;
      const isFirst = sent.includes(FIRST!);
      asked.push(isFirst ? "first" : "second");
      return isFirst ? await answer() : Response.json({ data: [], models: [] });
    }) as typeof globalThis.fetch;
    const args = ["--no-society-auto"];
    const controller = createLiveTuiController({ args, workspaceRoot, io: { env, fetch } });
    const saved = () => readFileSync(path.join(workspaceRoot, ".home", "connect.json"), "utf8");
    return {
      controller,
      asked,
      saved,
      end: () => rmSync(workspaceRoot, { recursive: true, force: true }),
    };
  };

  it("the second one ends the wait for the first, which is not asked about again", async () => {
    const { controller, asked, saved, end } = chat(() => refused(401, "invalid"));
    const first = wait();
    const waiting = controller.loginApiKey!("google", FIRST, first);
    await vi.waitFor(() => expect(first.onWaiting).toHaveBeenCalledOnce());
    expect(await controller.loginApiKey!("google", SECOND, wait())).toMatchObject({ ok: true });
    expect(await waiting).toEqual({ ok: false, vendor: "google", replaced: true });
    await new Promise((resolve) => setTimeout(resolve, 5_500));
    expect(asked.filter((one) => one === "first")).toHaveLength(1);
    expect(saved()).toContain(SECOND);
    expect(saved()).not.toContain(FIRST);
    end();
  }, 30_000);

  it("the second one counts also when the first is accepted later", async () => {
    let accept = (_: Response) => {};
    const { controller, saved, end } = chat(() => new Promise((resolve) => (accept = resolve)));
    const first = controller.loginApiKey!("google", FIRST, wait());
    expect(await controller.loginApiKey!("google", SECOND, wait())).toMatchObject({ ok: true });
    accept(Response.json({ data: [] }));
    expect(await first).toEqual({ ok: false, vendor: "google", replaced: true });
    expect(saved()).toContain(SECOND);
    expect(saved()).not.toContain(FIRST);
    end();
  }, 30_000);
});
