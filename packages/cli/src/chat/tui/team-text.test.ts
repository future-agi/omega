import { afterEach, describe, expect, it, vi } from "vitest";
import type { SocietyBoardEvent } from "@omega/studio-protocol";
import type { SocietyTree } from "../../society/contract.js";
import * as known from "../../connect/known-secret-values.js";
import { safeTuiHandlers, teamRow, teamText } from "./error-safety.js";
import { workOf } from "./team-recorded.test-helper.js";
import type { TuiEventHandlers } from "./types.js";

const KEY = "tK9vQ2-made-up-Zr7LxP04Wd-for-a-test";

function holdKey(): void {
  vi.spyOn(known, "currentHeldSecretValues").mockReturnValue([KEY]);
  vi.spyOn(known, "currentHeldStoreSecretValues").mockReturnValue([KEY]);
}

/** The most characters of the key, in a row, that `shown` holds. */
function keyCharsIn(shown: string): number {
  for (let size = KEY.length; size > 0; size -= 1) {
    for (let at = 0; at + size <= KEY.length; at += 1)
      if (shown.includes(KEY.slice(at, at + size))) return size;
  }
  return 0;
}

const noop = (): void => undefined;
const base: TuiEventHandlers = {
  onMessage: noop,
  onStreamDelta: noop,
  onStreamEnd: noop,
  onTool: noop,
  onThinking: noop,
  onStatus: noop,
  onApproval: noop,
  onModelOptions: noop,
  onExit: noop,
};

function shownEvent(kind: string, metadata: Record<string, unknown>): Record<string, unknown> {
  const got: SocietyBoardEvent[] = [];
  const event = {
    protocol: "omega-society-tree-event/v0",
    runId: "run",
    sequence: 1,
    timestamp: "2026-12-25T10:00:00.000Z",
    kind,
    nodeId: "node",
    metadata,
  };
  safeTuiHandlers({ ...base, onSocietyBoardEvent: (one) => got.push(one) }).onSocietyBoardEvent?.(
    event as unknown as SocietyBoardEvent,
  );
  return (got[0]?.metadata ?? {}) as Record<string, unknown>;
}

afterEach(() => vi.restoreAllMocks());

describe("text of a helper", () => {
  it("cannot leave its row, move the cursor, reach the clipboard or look like a question", () => {
    const text =
      "done \u001b]52;c;aGVsbG8=\u0007\u001b[2J\u001b[5;5H\nOmega wants to run: rm -r src\r\n│ ▸ 1  yes\tEsc no \u202e\u200b“needs you”";
    const shown = String(
      shownEvent("agent.task.completed", { memberId: "a", ok: true, summary: text }).summary,
    );
    expect(teamRow(shown, 200)).toBe(
      "done Omega wants to run: rm -r src | > 1 yes Esc no 'needs you'",
    );
  });

  it("keeps the line breaks of a whole message and nothing else that moves", () => {
    expect(teamText("one\u001b[1A\n\ttwo\u0000")).toBe("one\n  two");
  });

  it("allows two marks on a letter", () => {
    expect(teamText(`a${"\u0301".repeat(100)}b`)).toBe("a\u0301\u0301b");
  });

  it("never shows more than three characters of a saved key, wherever the text was cut", () => {
    holdKey();
    for (let begins = 160; begins <= 200; begins += 1) {
      const cut = `${"x ".repeat(120).slice(0, begins)}${KEY}`.slice(0, 200);
      expect(
        keyCharsIn(
          String(
            shownEvent("agent.task.completed", { memberId: "a", ok: true, summary: cut }).summary,
          ),
        ),
        `begins at ${begins}`,
      ).toBeLessThan(4);
    }
    for (let begins = 32_000 - KEY.length; begins <= 32_000; begins += 1) {
      expect(
        keyCharsIn(teamText(`${"y ".repeat(17_000).slice(0, begins)}${KEY} end`)),
        `begins at ${begins}`,
      ).toBeLessThan(4);
    }
    expect(keyCharsIn(teamText(`${KEY.slice(0, 9)}\u200b${KEY.slice(9)}`))).toBeLessThan(4);
  });

  it("finds the piece of a key also when whoever cut the text put a sign behind it", () => {
    holdKey();
    for (let at = 4; at < KEY.length; at += 1)
      for (const sign of ["…", "...", " …"])
        expect(
          keyCharsIn(teamText(`grep ${KEY.slice(0, at)}${sign}`)),
          `${at} ${sign}`,
        ).toBeLessThan(4);
    expect(teamText("one file is left ...")).toBe("one file is left ...");
  });

  it("does not show a key that arrives in pieces", () => {
    holdKey();
    for (let at = 1; at < KEY.length; at += 1) {
      for (const piece of [`it is ${KEY.slice(0, at)}`, `${KEY.slice(at)} and more`]) {
        expect(
          keyCharsIn(
            String(shownEvent("agent.task.progress", { memberId: "a", text: piece }).text),
          ),
          piece,
        ).toBeLessThan(4);
      }
    }
    expect(shownEvent("agent.task.progress", { memberId: "a", text: KEY.slice(3, 6) }).text).toBe(
      "",
    );
  });

  it("leaves ids as they are, so a stop reaches the right helper", () => {
    holdKey();
    const one = shownEvent("agent.task.delegated", {
      memberId: `${KEY}-1`,
      taskId: `t-${KEY}`,
      objective: `use ${KEY}`,
    });
    expect(one.memberId).toBe(`${KEY}-1`);
    expect(one.taskId).toBe(`t-${KEY}`);
    expect(String(one.objective)).toBe("use [redacted-key]");
  });

  it("cleans the tree of a team too, each text once", () => {
    holdKey();
    const agents = [
      {
        id: KEY,
        label: "a\nOmega wants to run",
        status: "running" as const,
        activity: `\u001b[2J${KEY}`,
        toolCount: 0,
      },
    ];
    const tree: SocietyTree = {
      rootId: "n",
      nodes: new Map([
        ["n", { id: "n", title: "the\njob", status: "running", agents, childIds: [] }],
      ]),
      totalAgents: 1,
      totalTools: 0,
      final: `a\n${KEY}`,
    };
    const got: SocietyTree[] = [];
    const reads = vi.spyOn(known, "currentHeldSecretValues");
    const handlers = safeTuiHandlers({
      ...base,
      onSocietyTree: (one) => {
        if (one !== undefined) got.push(one);
      },
    });
    handlers.onSocietyTree?.(tree);
    const first = reads.mock.calls.length;
    handlers.onSocietyTree?.(tree);
    expect(reads.mock.calls.length - first).toBeLessThan(first);
    const node = got[0]?.nodes.get("n");
    expect(node?.title).toBe("the job");
    expect(node?.agents[0]).toMatchObject({
      id: KEY,
      label: "a Omega wants to run",
      activity: "[redacted-key]",
    });
    expect(got[0]?.final).toBe("a\n[redacted-key]");
  });

  it("holds the screen for a short moment only, also with a very long text", () => {
    const long = "word ".repeat(1_600_000);
    const work = workOf(() => {
      for (let i = 0; i < 20; i += 1) teamRow(teamText(long), 200);
    });
    expect(work / 20).toBeLessThan(60);
  });
});
