/** `--max-retries` is the most one request is sent again: line mode, `--json` and a command with `--backend`. */
import { describe, expect, it } from "vitest";
import { LINE_SURFACES, VENDOR_NAMES, WHOLE, world } from "./chat-model-retry.test-helper.js";

/** The full screen has the same replies in chat-model-retry-full-screen-refused.test.ts and -early-end.test.ts. */
const BEFORE_TEXT = [
  503,
  "reset",
  "end after headers",
  "end after start",
  "drop after start",
] as const;
describe("--max-retries is the most one request is sent again", { timeout: 60_000 }, () => {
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
