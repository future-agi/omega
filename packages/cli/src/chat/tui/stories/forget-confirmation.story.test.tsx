/**
 * Story: `/forget <what>` states re-read confirmation only for erases whose receipt is verified,
 * and shows no proof field when the store keeps no digest (a store with no data key).
 *
 * Drives ChatApp through the public forgetUserFact hook (no surface edits).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { NOTHING_ERASED } from "../../memory-operator.js";
import { ChatApp } from "../App.js";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { createMockTuiController } from "../mock-controller.js";
import { STORY_STATUS, submitSlashLine } from "./story-helpers.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

describe("story: /forget confirmation honesty (ChatApp)", () => {
  it("claims re-read confirmation only for verified erases and shows no empty proof", async () => {
    const base = createMockTuiController({ schedule: (fn) => { fn(); } });
    const controller = {
      ...base,
      async forgetUserFact(_query: string) {
        return [
          { content: "fact alpha keyed", proofSha256: "a".repeat(64), verified: true },
          { content: "fact bravo keyless", proofSha256: "", verified: true },
          { content: "fact charlie residual", proofSha256: "", verified: false }
        ];
      }
    };
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STORY_STATUS} columns={110} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));

    await submitSlashLine(stdin, lastFrame, "/forget fact");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("fact charlie residual"));
    const lines = (lastFrame() ?? "").split("\n");
    const at = (needle: string): number => lines.findIndex((l) => l.includes(needle));
    const header = at("forgot 3 things");
    const alpha = at("fact alpha keyed");
    const bravo = at("fact bravo keyless");
    const charlie = at("fact charlie residual");
    expect(header, "the /forget header is shown").toBeGreaterThanOrEqual(0);
    // The header covers every item, so it must not claim confirmation for all of them.
    expect(lines[header]).not.toContain("re-read-confirmed");

    // Verified erases sit under a confirmed section; the unverified one sits under "not confirmed".
    const confirmedHeader = at("re-read-confirmed absent");
    const unconfirmedHeader = lines.findIndex((l, i) => i > header && l.includes("not confirmed") && !l.includes("fact "));
    expect(confirmedHeader).toBeGreaterThan(header);
    expect(confirmedHeader).toBeLessThan(alpha);
    expect(confirmedHeader).toBeLessThan(bravo);
    expect(unconfirmedHeader, "an unconfirmed section precedes the unverified item").toBeGreaterThan(Math.max(alpha, bravo));
    expect(unconfirmedHeader).toBeLessThan(charlie);
    // No confirmation claim between the unconfirmed section header and the unverified item.
    for (let i = unconfirmedHeader; i <= charlie; i += 1) expect(lines[i]).not.toContain("re-read-confirmed");

    // Per item: the unverified one is labelled "not confirmed" and never ticked.
    expect(lines[charlie]).toContain("not confirmed");
    expect(lines[charlie]).not.toContain("✓");
    expect(lines[alpha]).toContain("✓");
    expect(lines[bravo]).toContain("✓");

    // Proof only when the store kept a digest.
    expect(lines[alpha]).toContain(`proof ${"a".repeat(12)}…`);
    expect(lines[bravo]).not.toContain("proof");
    expect(lines[charlie]).not.toContain("proof");
  });

  it("says that nothing was forgotten, not that memory could not be read, when no erase went through", async () => {
    const controller = {
      ...createMockTuiController({ schedule: (fn) => { fn(); } }),
      forgetUserFact: () => Promise.reject(new Error(NOTHING_ERASED))
    };
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STORY_STATUS} columns={110} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/forget fact");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("nothing was forgotten"));
    expect(lastFrame() ?? "").not.toContain("could not read memory");
  });
});
