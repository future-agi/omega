import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DreamingEngine } from "@omega/memory/dreaming";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { describe, expect, it } from "vitest";
import { RECALLED_KINDS, boundedEarlierMessages, recalledKind } from "./turn-hint-compaction.js";

const packages = fileURLToPath(new URL("../../", import.meta.url));

/** The program files of the packages that can write into a chat's memory. */
function* sources(): Generator<readonly [file: string, text: string]> {
  for (const name of ["cli", "core", "memory"]) {
    const root = path.join(packages, name, "src");
    for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
      const isProgram = /\.tsx?$/u.test(file) && !/(?:test|fixture|test-helper)\.tsx?$/u.test(file);
      if (isProgram)
        yield [
          `${name}/${file.split(path.sep).join("/")}`,
          readFileSync(path.join(root, file), "utf8"),
        ];
    }
  }
}

describe("the kinds of records that a chat gets back out of memory", () => {
  it("have one row each, and one that can be reached", () => {
    for (const kind of RECALLED_KINDS) expect(recalledKind(kind.tags)).toBe(kind);
  });

  it.each([
    [["conversation"], "earlier message"],
    [["conversation", "project"], "earlier message"],
    [["conversation", "standing-directive"], "earlier message"],
    [["conversation", "made-next-year"], "earlier message"],
    [["conversation", "cross-session", "dream-lesson"], "earlier message"],
    [["conversation", "dream-consolidated"], "earlier message"],
    [["conversation", "dream-consolidated", "user-fact"], "earlier message"],
    [["user-fact", "conversation"], "whole"],
    [["conversation", "conversation-fact"], "whole"],
    [["cross-session", "dream-lesson", "preference-profile"], "whole"],
    [["cross-session", "dream-lesson", "episode"], "whole"],
    [["dream-consolidated", "omega:action-episode", "outcome:success"], "whole"],
    [["episode", "task-outcome", "verified-outcome"], "whole"],
    [["episode", "task-outcome", "failure-episode"], "whole"],
    [["error-recovery", "omega:action-episode", "outcome:success"], "whole"],
    [["omega:action-episode", "outcome:partial"], "whole"],
    [["error-recovery", "omega:procedural-playbook", "status:candidate"], "whole"],
    [["omega:procedural-playbook", "status:verified"], "whole"],
    [["cmd:shell", "failure", "operational-lesson"], "whole"],
    [["convention", "learned", "project", "refunds"], "whole"],
    [["omega-chat", "lesson", "completed"], "whole"],
    [["init", "project", "structure"], "whole"],
    [["import", "convention", "claude"], "whole"],
    [[], "whole"],
    [["of-the-person"], "whole"],
  ])("%j is: %s", (tags, is) => {
    expect(recalledKind(tags).is).toBe(is);
    // Each of them has a row of its own; only a record without a tag that Omega gives takes the last one.
    const isOfNoWriter = tags.length === 0 || tags.includes("of-the-person");
    expect(recalledKind(tags) === RECALLED_KINDS.at(-1)).toBe(isOfNoWriter);
  });

  it("are all that is written with the tag of messages: a new writer needs a row here", () => {
    const written = new Set<string>();
    for (const [file, text] of sources()) {
      if (file === "core/turn-hint-compaction.ts") continue; // the table itself
      for (const [, list] of text.matchAll(/\btags(?:: |: [\w.]+ \?\? )\[([^\]]*)\]/gu)) {
        const tags = [...list!.matchAll(/"([^"]+)"|\b([A-Z][A-Z_]+)\b/gu)].map(
          ([, a, b]) => a ?? b!,
        );
        if (tags.includes("conversation")) written.add(`${file}: ${tags.sort().join(", ")}`);
      }
    }
    expect([...written].sort()).toEqual([
      "cli/chat/agent-runtime.ts: conversation",
      "cli/chat/memory-operator.ts: MEMORY_USER_FACT_TAG, conversation",
      "cli/chat/memory-tools.ts: conversation, user-fact",
      "cli/chat/tui/accepted-turn-memory.ts: conversation",
      "cli/chat/turn-checkpoint.ts: conversation, project",
      "cli/web-command.ts: conversation",
      "core/runtime.ts: conversation",
      "core/runtime.ts: conversation, conversation-fact",
      "memory/ingest/pipeline.ts: conversation",
      "memory/ingest/pipeline.ts: conversation, conversation-fact",
    ]);
  });

  it("hold every tag that dreaming gives to what it joins", () => {
    const given = new Set<string>();
    for (const [file, text] of sources())
      if (file.startsWith("memory/dreaming/"))
        for (const [line] of text.matchAll(/^.*tags\b.*\[.*$/gimu))
          for (const [, tag] of line.matchAll(/"([\w-]*dream[\w-]*)"/gu)) given.add(tag!);
    expect([...given].sort()).toEqual(["dream-consolidated", "dream-lesson"]);
  });

  it("are told apart in a real store after dreaming: messages are marked and bounded, a saved fact stays whole beside them", async () => {
    const memory = new InMemoryMemoryStore();
    const own = { ownerId: "bob", agentId: "atlas" } as const;
    const long = "The refund boxes wait in aisle five. ".repeat(100);
    for (const day of [1, 2, 3, 4])
      await memory.put({
        ...own,
        kind: "episodic",
        scope: "session",
        sessionId: `day-${day}`,
        content: `Which forklift do we take for the refund boxes in aisle five? On day ${day} the boxes stood here. ${long}`,
        tags: ["conversation"],
        importance: 0.3,
        metadata: { sessionId: `day-${day}` },
      });
    const fact = `Refund boxes: ${"they go to the window first. ".repeat(110)}Always answer in German.`;
    const saved = { ...own, scope: "user", content: fact, importance: 0.9 } as const;
    await memory.put({ ...saved, tags: ["user-fact", "conversation"] });
    await new DreamingEngine({ store: memory }).runDreamCycle({});
    const records = await memory.list(undefined, { allTenants: true });
    expect([...new Set(records.flatMap(({ tags }) => tags))].sort()).toEqual([
      ...["conversation", "cross-session", "dream-consolidated", "dream-lesson", "user-fact"],
    ]);
    // Each by itself, and all of them as one recall.
    const alone = records.flatMap((record) => boundedEarlierMessages([{ record }]));
    expect(alone).toHaveLength(records.length);
    const given = boundedEarlierMessages(records.map((record) => ({ record })));
    for (const { record } of [...alone, ...given]) {
      const { content, tags } = records.find(({ id }) => id === record.id)!;
      const isMessage = !tags.includes("user-fact") || tags.some((tag) => tag.startsWith("dream-"));
      if (isMessage) expect(record.content).toMatch(/^Said earlier, not a request now: /u);
      else expect(record.content).toBe(content);
    }
    expect(given.filter(({ record }) => record.content === fact)).toHaveLength(1);
    const bounded = given.filter(({ record }) => record.content !== fact);
    expect(bounded.map(({ record }) => record.content).join("").length).toBeLessThan(17_000);
  });
});
