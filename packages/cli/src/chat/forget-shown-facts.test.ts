/**
 * `/forget <what>` lists what it found and asks first. The yes covers that list: a fact that is stored or changed while the
 * question is open stays, and the answer says so in one line.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type MemoryRecord,
  type ModelProvider,
} from "@omega/core";
import { createMemoryTransparencySlashCommand } from "./memory-transparency-surface.js";
import { rememberVerifiedUserFact } from "./memory-operator.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiEventHandlers } from "./tui/types.js";
import type { ChatCommandIo } from "./types.js";

const SCOPE = { projectId: "proj-shown", sessionId: "sess-shown", agentId: "omega-chat" };
const SHOWN = "Apple boxes need green labels";
const LATER = "Pear crates need green labels";
const KEPT_ONE =
  "1 fact came or changed after the preview and was kept; /memory shows what remains.";

/** A store in which another session can rewrite a memory in place. */
class SharedStore extends InMemoryMemoryStore {
  private readonly rewritten = new Map<string, string>();
  rewrite(id: string, content: string): void {
    this.rewritten.set(id, content);
  }
  private read(record: MemoryRecord): MemoryRecord {
    return { ...record, content: this.rewritten.get(record.id) ?? record.content };
  }
  override async list(...args: Parameters<InMemoryMemoryStore["list"]>): Promise<MemoryRecord[]> {
    return (await super.list(...args)).map((record) => this.read(record));
  }
  override async search(
    ...args: Parameters<InMemoryMemoryStore["search"]>
  ): ReturnType<InMemoryMemoryStore["search"]> {
    return (await super.search(...args)).map((hit) => ({ ...hit, record: this.read(hit.record) }));
  }
}

const remember = (store: SharedStore, fact: string) =>
  rememberVerifiedUserFact(store, fact, SCOPE, "user");
const stored = async (store: SharedStore) =>
  (await store.list()).map(({ content }) => content).sort();

function lineMode(
  store: SharedStore,
  options: { readonly json?: boolean; readonly whileOpen?: () => Promise<unknown> } = {},
) {
  const written: string[] = [];
  const { whileOpen } = options;
  const io: ChatCommandIo = {
    stdout: {
      write: (text: string) => {
        written.push(text);
        return true;
      },
    },
    ...(whileOpen !== undefined
      ? {
          confirm: async () => {
            await whileOpen();
            return true;
          },
        }
      : {}),
  };
  const command = createMemoryTransparencySlashCommand({
    io,
    json: options.json === true,
    memory: store,
    ...SCOPE,
  });
  return async (line: string) => {
    written.length = 0;
    await command.run(line, undefined as never);
    return written.join("");
  };
}

describe("/forget in line mode erases what the preview showed", () => {
  it("keeps a matching fact that is stored while the question is open", async () => {
    const store = new SharedStore();
    await remember(store, SHOWN);
    const run = lineMode(store, { whileOpen: () => remember(store, LATER) });
    const text = await run("/forget green labels");
    expect(text).toContain("/forget preview (1 match)");
    expect(text).toContain("forgot 1 fact(s)");
    expect(text.split(KEPT_ONE)).toHaveLength(2);
    expect(await stored(store)).toEqual([LATER]);
  });

  it.each(["/forget confirm", "/forget green labels --yes"])(
    "keeps it with %s after the preview, and a new /forget finds it",
    async (yes) => {
      const store = new SharedStore();
      await remember(store, SHOWN);
      const run = lineMode(store);
      await run("/forget green labels");
      await remember(store, LATER);
      const text = await run(yes);
      expect(text).toContain("forgot 1 fact(s)");
      expect(text).toContain(KEPT_ONE);
      expect(await stored(store)).toEqual([LATER]);
      // The yes is used up: this one is a request of its own.
      expect(await run("/forget green labels --yes")).toContain("forgot 1 fact(s)");
      expect(await stored(store)).toEqual([]);
    },
  );

  it("keeps a shown fact whose text changed, even when it no longer matches", async () => {
    const store = new SharedStore();
    const { id } = await remember(store, SHOWN);
    const run = lineMode(store);
    await run("/forget green labels");
    store.rewrite(id!, "Apple boxes need red paint");
    const text = await run("/forget confirm");
    expect(text).toContain("Nothing was forgotten.");
    expect(text).toContain(KEPT_ONE);
    expect(await stored(store)).toEqual(["Apple boxes need red paint"]);
  });

  it("names the kept facts in the --json answer", async () => {
    const store = new SharedStore();
    await remember(store, SHOWN);
    const run = lineMode(store, { json: true });
    await run("/forget green labels");
    const { id } = await remember(store, LATER);
    const answer = JSON.parse(await run("/forget confirm")) as {
      readonly count: number;
      readonly kept: unknown;
    };
    expect(answer.count).toBe(1);
    expect(answer.kept).toEqual([{ id, content: LATER }]);
  });

  it("does not take a yes for an older preview after a search that found nothing", async () => {
    const store = new SharedStore();
    await remember(store, SHOWN);
    const run = lineMode(store);
    await run("/forget green labels");
    await run("/forget something else entirely");
    expect(await run("/forget confirm")).toContain("No pending /forget to confirm");
    expect(await stored(store)).toEqual([SHOWN]);
  });

  it("says nothing about kept facts when nothing came or changed", async () => {
    const store = new SharedStore();
    await remember(store, SHOWN);
    const run = lineMode(store);
    await run("/forget green labels");
    expect(await run("/forget confirm")).not.toContain("kept");
    expect(await stored(store)).toEqual([]);
  });
});

describe("/forget in the full-screen terminal erases what the preview showed", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  it("keeps a matching fact that is stored after the preview, and returns it as kept", async () => {
    const brainDir = await mkdtemp(path.join(tmpdir(), "omega-forget-shown-"));
    dirs.push(brainDir);
    const store = new SharedStore();
    const provider: ModelProvider = {
      id: "fixture",
      supports: ["text"],
      generate: async () => ({ content: "ok" }),
    };
    const none = () => {};
    const handlers: TuiEventHandlers = {
      onMessage: none,
      onStreamDelta: none,
      onStreamEnd: none,
      onTool: none,
      onThinking: none,
      onStatus: none,
      onApproval: none,
      onModelOptions: none,
      onSocietyTree: none,
      onExit: none,
    };
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: store,
        sessionStore: new InMemoryDurableRunStore(),
        workspace: brainDir,
      },
      args: ["--model", "fixture", "--project", SCOPE.projectId, "--brain-dir", brainDir],
      workspaceRoot: brainDir,
    });
    try {
      await controller.start(handlers);
      const { id } = await remember(store, SHOWN);
      const shown = await controller.previewForgetUserFact!("green labels");
      expect(shown.map((fact) => [fact.id, fact.content])).toEqual([[id, SHOWN]]);
      await remember(store, LATER);
      const answer = await controller.forgetUserFact!("green labels", shown);
      expect(answer.map(({ content, kept }) => [content, kept])).toEqual([
        [SHOWN, undefined],
        [LATER, true],
      ]);
      expect(await stored(store)).toEqual([LATER]);
    } finally {
      await controller.shutdown?.();
    }
  }, 60_000);
});
