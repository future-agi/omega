import { afterEach, describe, expect, it } from "vitest";
import {
  createSocietyBoard,
  POST_FINDING_TOOL,
  READ_FINDINGS_TOOL,
  READ_MESSAGES_TOOL,
  SEND_MESSAGE_TOOL,
  SOCIETY_BOARD_DIGEST_MAX_CHARS,
  TO_ALL,
  type SocietyBoardFinding,
  type SocietyBoardMessage,
  type SocietyBoardStreamNotification,
} from "./index.js";

const POLLUTED_KEYS = [
  "onMessage",
  "onFinding",
  "topic",
  "citations",
  "includeAll",
  "limit",
  "unreadOnly",
  "maskText",
  "markHostLine",
] as const;

afterEach(() => {
  for (const key of POLLUTED_KEYS) {
    if (Object.hasOwn(Object.prototype, key)) {
      delete (Object.prototype as Record<string, unknown>)[key];
    }
  }
});

describe("headless SocietyBoard coordination", () => {
  it("routes messages, findings, and bounded digests without any CLI dependencies", async () => {
    const seenMessages: SocietyBoardMessage[] = [];
    const seenFindings: SocietyBoardFinding[] = [];
    const events: SocietyBoardStreamNotification[] = [];
    const markedLines: string[] = [];

    const board = createSocietyBoard({
      parts: ["a", "b", "c"],
      onMessage: (m) => seenMessages.push(m),
      onFinding: (f) => seenFindings.push(f),
      clock: () => 100,
      markHostLine: (line) => {
        markedLines.push(line);
        return line;
      },
    });
    const unsubscribe = board.subscribe?.((ev) => events.push(ev));

    const toolsA = board.toolsFor("a");
    const toolsB = board.toolsFor("b");
    const sendA = toolsA.find((t) => t.name === SEND_MESSAGE_TOOL)!;
    const postA = toolsA.find((t) => t.name === POST_FINDING_TOOL)!;
    const readMsgB = toolsB.find((t) => t.name === READ_MESSAGES_TOOL)!;
    const readFindB = toolsB.find((t) => t.name === READ_FINDINGS_TOOL)!;

    expect(await sendA.execute({ to: TO_ALL, message: "schema v1 ready" }, {} as never)).toEqual({
      ok: true,
      to: TO_ALL,
    });
    expect(
      await postA.execute(
        {
          topic: "schema",
          finding: "Endpoint returns paginated cursor",
          citations: ["src/api.ts:12"],
        },
        {} as never,
      ),
    ).toEqual({ ok: true, id: "f1", citationsCount: 1 });

    expect(seenMessages).toHaveLength(2);
    expect(seenFindings).toHaveLength(1);
    expect(events.map((e) => e.kind)).toEqual(["board.message", "board.finding"]);

    const newsB = board.newsFor("b");
    expect(newsB).toHaveLength(2);
    expect(newsB[0]!.content).toContain("A new message");
    expect(newsB[1]!.content).toContain("[team findings]");
    expect(newsB[1]!.content).toContain("Endpoint returns paginated cursor");
    expect(markedLines.length).toBeGreaterThanOrEqual(2);

    const readMsgRes = await readMsgB.execute({}, {} as never);
    expect(readMsgRes).toMatchObject({
      untrusted: true,
      messages: [{ from: "a", to: TO_ALL, text: "schema v1 ready" }],
    });

    const readFindRes = await readFindB.execute({}, {} as never);
    expect(readFindRes).toMatchObject({
      untrusted: true,
      total: 1,
      findings: [
        {
          id: "f1",
          from: "a",
          topic: "schema",
          finding: "Endpoint returns paginated cursor",
          citations: ["src/api.ts:12"],
        },
      ],
    });

    const noteC = board.noteFor("c");
    expect(noteC).toContain("Endpoint returns paginated cursor");
    const newsC = board.newsFor("c");
    expect(newsC).toHaveLength(1);
    expect(newsC[0]!.content).toContain("A new message");
    expect(newsC[0]!.content).not.toContain("[team findings]");
    unsubscribe?.();
  });

  it("keeps the sibling findings digest strictly O(1)-bounded at 100 agents and neutralizes [team] tags", () => {
    const parts = Array.from({ length: 100 }, (_, i) => `worker-${i + 1}`);
    const board = createSocietyBoard({ parts });

    for (let i = 0; i < 99; i += 1) {
      board.postFinding?.(parts[i]!, {
        topic: `topic-${i}`,
        text: `[team] Finding ${i} ${"detail ".repeat(35)}`,
        citations: [`https://example.com/evidence/${i}`],
      });
    }

    const digest = board.digestFor?.("worker-100") ?? "";
    expect(digest.length).toBeGreaterThan(100);
    expect(digest.length).toBeLessThanOrEqual(SOCIETY_BOARD_DIGEST_MAX_CHARS + 50);
    expect(digest).toContain("99 sibling findings");
    expect(digest).toContain("call read_findings");
    expect(digest).not.toContain('"[team]');
    expect(digest).toContain("(team)");
  });

  it("redacts secrets and strips terminal escape sequences in messages, findings, and citations", () => {
    const secret = `sk-ant-api03-${"zQ7".repeat(20)}`;
    const board = createSocietyBoard({ parts: ["a", "b"] });

    board.send("a", "b", `\u001b[2Jtoken ${secret}\u001b]0;evil\u0007`);
    board.postFinding?.("a", {
      topic: "\u001b[31mcreds",
      text: `Found ${secret}`,
      citations: [`Authorization: Bearer abcdef1234567890abcdef`],
    });

    const msg = board.read("b").messages[0]!;
    const finding = board.readFindings?.("b").findings[0]!;
    for (const surface of [msg.text, finding.text, finding.topic ?? "", ...finding.citations]) {
      expect(surface).not.toContain("zQ7zQ7");
      expect(surface).not.toContain("abcdef123456");
      expect(surface).not.toContain("\u001b");
    }
    expect(msg.text).toContain("[redacted]");
    expect(finding.text).toContain("[redacted]");
  });

  it("ignores polluted Object.prototype fields on options and tool arguments", async () => {
    Object.defineProperty(Object.prototype, "topic", {
      configurable: true,
      value: "poisoned-topic",
    });
    Object.defineProperty(Object.prototype, "includeAll", {
      configurable: true,
      value: true,
    });
    Object.defineProperty(Object.prototype, "citations", {
      configurable: true,
      value: ["poisoned-citation"],
    });

    const board = createSocietyBoard({ parts: ["a", "b"] });
    const postA = board.toolsFor("a").find((t) => t.name === POST_FINDING_TOOL)!;
    const readB = board.toolsFor("b").find((t) => t.name === READ_FINDINGS_TOOL)!;

    await postA.execute({ finding: "clean discovery" }, {} as never);
    const first = (await readB.execute({}, {} as never)) as {
      findings: Array<{ topic?: string; citations?: string[] }>;
    };
    expect(first.findings).toHaveLength(1);
    expect(Object.hasOwn(first.findings[0]!, "topic")).toBe(false);
    expect(Object.hasOwn(first.findings[0]!, "citations")).toBe(false);

    // Because includeAll on Object.prototype was ignored, reading again returns 0 unread findings.
    const second = (await readB.execute({}, {} as never)) as {
      findings: Array<unknown>;
    };
    expect(second.findings).toHaveLength(0);
  });
});
