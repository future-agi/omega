/** `--max-retries` is the most one request is sent again: line mode, `--json` and a command with `--backend`. */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LINE_SURFACES,
  type Reply,
  VENDOR_NAMES,
  WHOLE,
  world,
} from "./chat-model-retry.test-helper.js";

/** The full screen has the same replies in chat-model-retry-full-screen-refused.test.ts and -early-end.test.ts. */
const BEFORE_TEXT = [
  503,
  "reset",
  "end after headers",
  "end after start",
  "drop after start",
] as const;
describe("--max-retries is the most one request is sent again", { timeout: 60_000 }, () => {
  afterEach(() => vi.restoreAllMocks());
  for (const vendor of VENDOR_NAMES)
    for (const [surface, ask] of Object.entries(LINE_SURFACES))
      for (const reply of [500, ...BEFORE_TEXT] as const)
        it(`${vendor}, ${surface}: ${reply}`, async () => {
          for (const retries of [0, 1, 2]) {
            const chat = world(vendor, [reply]);
            const { code } = await ask(chat, ["--max-retries", String(retries)]);
            expect(chat.sent(), `--max-retries ${retries}`).toBe(retries + 1);
            expect(code).toBe(1);
          }
          const unset = world(vendor, [reply, reply, reply, "whole"]);
          expect((await ask(unset, [])).out).toContain(WHOLE);
          expect(unset.sent()).toBe(4);
        });
  for (const vendor of VENDOR_NAMES)
    for (const reply of [500, ...BEFORE_TEXT] as const)
      it(`${vendor}, a command with --backend: ${reply} is sent once with 0`, async () => {
        const chat = world(vendor, [reply, "whole"]);
        await expect(chat.command(["--max-retries", "0"])).rejects.toThrow();
        expect(chat.sent()).toBe(1);
      });
  const everySurface = {
    ...LINE_SURFACES,
    "full screen": (chat: ReturnType<typeof world>, args: readonly string[]) =>
      chat.fullScreen(args),
  };
  for (const [surface, ask] of Object.entries(everySurface))
    it(`${surface}: OMEGA_MODEL_RETRY=off sends a failed request once, whatever --max-retries says`, async () => {
      for (const args of [[], ["--max-retries", "2"]]) {
        const chat = world("openrouter", [500, "whole"], { OMEGA_MODEL_RETRY: "off" });
        const { out } = await ask(chat, args);
        expect(chat.sent(), args.join(" ")).toBe(1);
        expect(out).not.toContain(WHOLE);
      }
    });
  for (const vendor of VENDOR_NAMES)
    for (const [surface, ask] of Object.entries(LINE_SURFACES))
      it(`${vendor}, ${surface}: waits the whole 0.5, 1 and 2 seconds, so that a short outage passes`, async () => {
        for (const status of [500, 503, 429, "reset"] as const) {
          const chat = world(vendor, [status]);
          await ask(chat, []);
          expect(chat.waits.map(Math.round), String(status)).toEqual([500, 1_000, 2_000]);
        }
      });
  // 1.9.0 sent such a request 16 times, with these waits: in groups of four, and by chance up to 2, 4 and 8 s in a group.
  for (const vendor of ["openrouter", "anthropic"] as const)
    for (const [surface, ask] of Object.entries(LINE_SURFACES))
      for (const reply of ["end after headers", "end after start"] as const)
        it(`${vendor}, ${surface}: without a number, ${reply} is sent again for half a minute`, async () => {
          for (const share of [0, 0.5, 1 - Number.EPSILON]) {
            vi.spyOn(Math, "random").mockReturnValue(share);
            const chat = world(vendor, [reply]);
            const { out } = await ask(chat, []);
            expect(chat.sent()).toBe(16);
            const group = [2_000, 4_000, 8_000].map((ms) => Math.round(ms * share));
            expect(chat.waits.map(Math.round)).toEqual([
              ...group,
              500,
              ...group,
              1_000,
              ...group,
              2_000,
              ...group,
            ]);
            if (surface === "line mode") expect(out).toContain("retrying 4/15…");
          }
          const late = world(vendor, [...Array<Reply>(14).fill(reply), 503, "whole"]);
          expect((await ask(late, [])).out).toContain(WHOLE);
          expect(late.sent()).toBe(16);
        });
  // The numbers in brackets are what 1.9.0 sent, measured with its built CLI.
  for (const vendor of ["openrouter", "anthropic"] as const)
    it(`${vendor}: without a number, an empty answer uses up none of the tries for other failures`, async () => {
      const [no, half] = ["end after headers", "end after text"] as const;
      for (const [sent, replies] of [
        [5, [no, 503]], // (5)
        [5, [no, "drop after headers"]], // (5)
        [16, [503, no]], // (13)
        [16, [503, 503, 503, no]], // (7)
        [8, [no, no, no, no, half]], // (7)
        [9, [no, no, no, no, no, 503]], // (8)
        [12, [...Array<Reply>(8).fill(no), 429]], // (10)
        [4, [503, 429, 500]], // (4)
      ] as const) {
        const chat = world(vendor, replies);
        expect((await LINE_SURFACES["--json"](chat, [])).code).toBe(1);
        expect(chat.sent(), replies.join(", then ")).toBe(sent);
        const named = world(vendor, replies);
        await LINE_SURFACES["--json"](named, ["--max-retries", "2"]);
        expect(named.sent(), replies.join(", then ")).toBe(3);
      }
    });
  it("without a number, a usual failure after empty answers waits as it does by itself", async () => {
    const chat = world("openrouter", [...Array<Reply>(4).fill("end after headers"), 503]);
    await LINE_SURFACES["--json"](chat, []);
    expect(chat.waits.slice(4).map(Math.round)).toEqual([500, 1_000, 2_000]);
  });
  it("line mode shows each wait and says how often the request was sent", async () => {
    const recovering = await world("openrouter", [500, 503, "whole"]).line([]);
    expect(recovering.out).toMatch(/↻ transient error \(.*500.*\); retrying 1\/3…/u);
    expect(recovering.out).toMatch(/↻ transient error \(.*503.*\); retrying 2\/3…/u);
    expect(recovering.out).toContain("recovered after 2 retries");
    const failing = await world("openrouter", [500]).line(["--max-retries", "1"], ["hello"]);
    expect(failing.out).toContain("retry budget exhausted after 2/2 attempts");
  });
  it("a script is told on stderr why, and the wait that really follows, also after a cut answer", async () => {
    const chat = world("openrouter", ["drop after text", 503, 500, "whole"]);
    const { err } = await chat.line([]);
    const said = [
      ...err.matchAll(/^omega chat: (.*); trying again in ([\d.]+)s \(retry (\d) of 3\)$/gmu),
    ];
    expect(said.map(([, , wait]) => Number(wait) * 1000)).toEqual(chat.waits);
    expect(said.map(([, why, , retry]) => [retry, why])).toEqual([
      ["1", "the answer broke off"],
      ["2", "the model provider is busy (503)"],
      ["3", "the model provider has a server error (500)"],
    ]);
  });
  it("--json --events writes one run.retry record for each resend", async () => {
    const { out } = await world("openrouter", [500, 503, "whole"]).line(["--json", "--events"]);
    const records = out
      .trim()
      .split("\n")
      .map((row) => JSON.parse(row) as { type: string; attempt?: number });
    expect(records.filter((row) => row.type === "run.retry").map((row) => row.attempt)).toEqual([
      2, 3,
    ]);
    expect(records.filter((row) => row.type === "run.started")).toHaveLength(1);
    expect(records.at(-1)).toMatchObject({ type: "run.finished", status: "completed" });
  });
});
