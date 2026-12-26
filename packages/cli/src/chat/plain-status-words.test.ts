import { afterEach, describe, expect, it } from "vitest";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import { createCostSlashCommand, formatCostStatus, type ChatCostSnapshot } from "./cost-surface.js";
import { rememberLaunch } from "./go-on-command.js";
import {
  CHAT_PERMISSION_MODES,
  createDefaultChatOperatorState,
  describePermissionMode,
  operatorSnapshot,
} from "./operator-state.js";
import { LEVEL_NAMES, modeForPerson } from "./plain-mode-words.js";
import { contextForPerson, costForPerson, statusForPerson } from "./plain-status-words.js";
import type { ChatRequestLedgerRow } from "./request-ledger.js";
import { createPermissionModeSlashCommand } from "./slash-command-composition.js";
import {
  CONTEXT_TRANSCRIPT_TURNS,
  type ChatContextSnapshot,
  type ChatSessionStatus,
} from "./status-formatters.js";
import { createStatusSlashCommand, formatStatusSurface } from "./status-surface.js";

/** Words of Omega's own making. None of them tells a person anything. */
const INNER =
  /physical|\blead\b|\btok\b|context pack|needs-|repair|metadata|receipt|verify-tree|trajectdb:|local-fallback|living memory|\bdreams?\b(?<!\/dream)|episode|source refs|tool schema|prompt,|omega-chat|operator|telemetry/iu;

const rows = (text: string): readonly string[] =>
  text
    .trim()
    .split("\n")
    .map((row) => row.slice(0).replace(/^ {2}/u, ""));

const request = (over: Partial<ChatRequestLedgerRow> = {}): ChatRequestLedgerRow => ({
  kind: "lead",
  model: "gpt-6.3-astra",
  provider: "gpt-6.3-astra",
  inputTokens: 1_000,
  outputTokens: 50,
  costUsd: 0.001,
  ...over,
});

const cost = (over: Partial<ChatCostSnapshot> = {}): ChatCostSnapshot => ({
  outcomes: { submitted: 5, completed: 4, interrupted: 1, failed: 0 },
  inputTokens: 48_210,
  outputTokens: 1_920,
  usd: 0.0139,
  priced: true,
  requests: Array.from({ length: 13 }, () => request()),
  ...over,
});

const status = (over: Partial<ChatSessionStatus> = {}): ChatSessionStatus => ({
  sessionId: "chat-1",
  agentId: "omega-chat",
  model: "gpt-6.3-astra",
  provider: "openai",
  projectId: "default",
  workspaceRoot: "/work/shop",
  turns: 5,
  cost: cost(),
  operator: operatorSnapshot(createDefaultChatOperatorState()),
  verifyTree: { mode: "fast", lastVerdict: "warn" },
  trajectDb: {
    mode: "local-fallback",
    connected: false,
    recallEnabled: true,
    totalTrajectories: 12,
  },
  livingMemory: {
    enabled: true,
    recallCount: 1,
    episodesCaptured: 2,
    episodesSinceLastDream: 2,
    dreamCount: 0,
    dreamReadyThreshold: 5,
    dreamReady: false,
  },
  ...over,
});

const context = (over: Partial<ChatContextSnapshot> = {}): ChatContextSnapshot =>
  ({
    protocol: "omega-chat-context/v0",
    model: "gpt-6.3-astra",
    contextWindow: { tokens: 400_000, source: "catalog" },
    historyMessages: 6,
    userTurns: 3,
    assistantTurns: 3,
    pinnedContexts: [],
    budget: {
      estimatedHistoryTokens: 12_100,
      estimatedSystemPromptTokens: 5_300,
      estimatedToolSchemaTokens: 6_000,
    },
    contextPack: { status: "needs-repair", repairLinks: [], next: "/add <path>" },
    tools: { total: 64, mcp: 0, readOnly: 20 },
    backgroundTasks: [],
    ...over,
  }) as unknown as ChatContextSnapshot;

describe("/cost for a person", () => {
  it("says what was used in one row for a chat with one model, however many requests it took", () => {
    const text = costForPerson(cost());
    expect(rows(text)).toEqual([
      "this chat: 48,210 tokens in · 1,920 out · about $0.0139",
      "your messages: 5 sent · 4 answered · 1 stopped",
      "last message: 13 requests to gpt-6.3-astra for the answer · 13,000 tokens in · 650 out · about $0.0130",
      "The price is an estimate. What counts is the bill of your provider.",
    ]);
    expect(text).not.toMatch(INNER);
  });

  it("names each purpose once when the last message needed more than one", () => {
    const requests: readonly ChatRequestLedgerRow[] = [
      request(),
      request(),
      { kind: "helper", model: "gpt-5-mini", inputTokens: 1_000, outputTokens: 50 },
      request({ kind: "recovery", completed: false }),
    ];
    expect(rows(costForPerson(cost({ requests }))).slice(2, 6)).toEqual([
      "last message: 4 requests",
      "  2 requests to gpt-6.3-astra for the answer · 2,000 tokens in · 100 out · about $0.0020",
      "  1 request to gpt-5-mini for checks · 1,000 tokens in · 50 out",
      "  1 request to gpt-6.3-astra to try again · 1,000 tokens in · 50 out · about $0.0010 · 1 not finished",
    ]);
  });

  it("says why there is no price, and what is in the sum without one", () => {
    const plan = cost({
      priced: false,
      usd: 0,
      requests: [],
      unpricedTurns: 5,
      unpricedReasons: ["billed by your plan, not per token"],
    });
    expect(rows(costForPerson(plan))).toEqual([
      "this chat: 48,210 tokens in · 1,920 out · billed by your plan, not per token",
      "your messages: 5 sent · 4 answered · 1 stopped",
    ]);
    expect(costForPerson(cost({ unpricedTurns: 1 }))).toContain(
      "about $0.0139, and 1 message without a price",
    );
    expect(costForPerson(cost({ usd: 0 }))).toContain("1,920 out · $0\n");
    expect(costForPerson(cost({ usd: 0.00001 }))).toContain("less than $0.0001");
    expect(costForPerson(cost({ usd: 12.345 }))).toMatch(/about \$12\.3[45]\b/u);
  });

  it("shows the part of background work, and nothing before the first message", () => {
    const child = { model: "gpt-5-mini", inputTokens: 20, outputTokens: 8, usd: 0.1, priced: true };
    const children = [
      { ...child, id: "foreground" },
      { ...child, id: "bg-1" },
      { ...child, id: "btw", inputTokens: 0, outputTokens: 0 },
    ];
    expect(rows(costForPerson(cost({ children })))[1]).toBe(
      "  background task bg-1: 20 tokens in · 8 out · about $0.1000",
    );
    const empty = { inputTokens: 0, outputTokens: 0, usd: 0, priced: false };
    expect(rows(costForPerson(empty))).toEqual(["this chat: no tokens counted yet"]);
  });
});

describe("/context for a person", () => {
  it("says what is left and what fills it, the largest first", () => {
    const text = contextForPerson(context());
    expect(rows(text)).toEqual([
      "94% context left",
      "counted roughly: this chat 3% · what Omega can use 2% · instructions 1%",
      "/compact shortens the chat: a summary takes the place of older messages.",
    ]);
    expect(text).not.toMatch(INNER);
    expect(rows(contextForPerson(context(), undefined, undefined, "~97% context left"))[0]).toBe(
      "~97% context left",
    );
    const small = context({ budget: { estimatedHistoryTokens: 40 } } as never);
    expect(rows(contextForPerson(small))[1]).toContain("this chat under 1%");
    const nobodyKnows = contextForPerson(context(), undefined, undefined, "");
    expect(nobodyKnows).toContain(
      "nothing says how much this model can read at once; omega models edit <id> --context 200k sets it",
    );
    expect(nobodyKnows).not.toContain("%");
    const unknown = { ...context(), contextWindow: undefined } as unknown as ChatContextSnapshot;
    expect(rows(contextForPerson(unknown))[0]).toBe(
      "counted roughly: this chat 12,100 tokens · what Omega can use 6,000 tokens · instructions 5,300 tokens",
    );
  });

  it("names the files in view with the command that takes each out, and a summary of older messages", () => {
    const text = contextForPerson(
      context({
        [CONTEXT_TRANSCRIPT_TURNS]: { live: 2, summarized: 5, summaries: 1, uncountedSummaries: 0 },
        pinnedContexts: [
          { path: "src/cart.js", mode: "editable", source: "/add" },
          { path: "docs/a.md", mode: "read-only", source: "/read-only" },
        ],
        backgroundTasks: [{}],
      } as Partial<ChatContextSnapshot>),
    );
    expect(text).toContain(
      "2 messages as written, and a summary of 5 earlier messages · /history shows it",
    );
    expect(text).toContain("  src/cart.js · /drop src/cart.js takes it out\n");
    expect(text).toContain("  docs/a.md (only to read) · /drop docs/a.md takes it out\n");
  });

  it("names the project's own instruction files, and /compact only when it has something to do", () => {
    const source = (title: string, included = true) => ({ kind: "file", title, included });
    const project = (...sources: object[]) =>
      ({ sources }) as unknown as Parameters<typeof contextForPerson>[2];
    const said = (...sources: object[]): string =>
      contextForPerson(context(), undefined, project(...sources));
    expect(said(source("AGENTS.md"))).toContain("instructions of your own: AGENTS.md\n");
    expect(said(source("AGENTS.md", false))).not.toContain("of your own");
    expect(said(source("a.md"), source("b.md"), source("c.md"))).toContain(
      "instructions of your own: 3 files, /instructions shows them\n",
    );
    expect(contextForPerson(context({ historyMessages: 4 }))).not.toContain("/compact");
  });

  it("shows memory blocks to a person who made some, and says when they cannot be read", () => {
    const none = contextForPerson(context(), { projectId: "shop", blocks: [] });
    expect(none).not.toContain("memory blocks");
    expect(
      contextForPerson(context(), { projectId: "shop", blocks: undefined, error: "disk full" }),
    ).toContain("memory blocks    : read failed · disk full");
  });
});

describe("/status for a person", () => {
  afterEach(() => rememberLaunch([], {}));

  const now = {
    version: "1.14.2",
    branch: "main",
    isTrusted: true,
    context: "62% context left",
    backgroundTasks: 1,
  };

  it("names the way back with the protection and the limits of the start", () => {
    rememberLaunch(["--backend", "openai", "--preaction-deny", "--max-budget-usd", "5"], {
      OMEGA_PROFILE: "work",
    });
    expect(rows(statusForPerson(status())).slice(-2)).toEqual([
      "to come back to the last chat here: omega chat --continue --backend openai --preaction-deny --max-budget-usd 5",
      "Keep OMEGA_PROFILE set as now.",
    ]);
  });

  it("answers what a person asks for, in at most ten rows and without an id or a path of Omega", () => {
    const quota = { remainingUsd: 4, ceilingUsd: 20, warning: true, source: "gateway" } as never;
    const text = statusForPerson(
      status({
        forPerson: now,
        monthlyQuota: quota,
        stateDirectory: "/home/me/.omega/x",
        sandbox: { shell: { writeConfinement: "unenforced" } } as never,
      }),
    );
    expect(rows(text)).toEqual([
      "model: gpt-6.3-astra from openai, medium effort",
      "Omega asks first · /mode changes that",
      "Commands can change files outside this folder.",
      "folder: /work/shop, branch main",
      "62% context left",
      "money: about $0.0139 · 48,210 tokens in, 1,920 out · $4.00 of $20.00 left this month",
      "runs now: 1 background task · /tasks shows them",
      "Omega 1.14.2",
      "to come back to the last chat here: omega chat --continue",
    ]);
    expect(text).not.toMatch(INNER);
    expect(text).not.toMatch(/chat-1|\.omega/u);
  });

  it("says that a folder is not trusted, and nothing about commands where none runs or all stay in it", () => {
    const text = statusForPerson(
      status({ forPerson: { ...now, branch: undefined, isTrusted: false, backgroundTasks: 0 } }),
    );
    expect(text).toContain("  folder: /work/shop, not trusted, /trust changes that\n");
    expect(text).not.toContain("runs now");
    const outside = "Commands can change files outside this folder.";
    const shell = (writeConfinement: string) => ({ shell: { writeConfinement } }) as never;
    expect(statusForPerson(status({ sandbox: shell("enforced") }))).not.toContain(outside);
    const planning = createDefaultChatOperatorState();
    planning.permissionMode = "plan";
    expect(
      statusForPerson(
        status({ sandbox: shell("unenforced"), operator: operatorSnapshot(planning) }),
      ),
    ).not.toContain(outside);
  });
});

describe("a script and /verbose", () => {
  const run = (command: ChatSlashCommand<undefined>, line: string): void => {
    void command.run(line, undefined);
  };

  it("keep every row of /cost and /status, byte for byte", () => {
    for (const person of [undefined, () => false]) {
      const said: string[] = [];
      const io = { stdout: { write: (text: string) => said.push(text) > 0 } };
      const asked = person === undefined ? {} : { person };
      run(createCostSlashCommand({ io, json: false, getCost: () => cost(), ...asked }), "/cost");
      run(
        createStatusSlashCommand({ io, json: false, buildStatus: () => status(), ...asked }),
        "/status",
      );
      expect(said).toEqual([formatCostStatus(cost(), false), formatStatusSurface(status(), false)]);
    }
  });

  it("get JSON for --json also where a person reads", () => {
    const said: string[] = [];
    const io = { stdout: { write: (text: string) => said.push(text) > 0 } };
    run(
      createCostSlashCommand({ io, json: false, person: () => true, getCost: () => cost() }),
      "/cost --json",
    );
    expect(said).toEqual([formatCostStatus(cost(), true)]);
  });

  it("keep the words of /mode, and a person gets a sentence", () => {
    const state = createDefaultChatOperatorState();
    const answer = (isTTY: boolean): string => {
      let said = "";
      const stdout = { isTTY, write: (text: string) => ((said += text), true) };
      run(createPermissionModeSlashCommand({ stdout }, false, state), "/mode");
      return said;
    };
    expect(answer(false)).toContain(`  mode: ${describePermissionMode("default")}\n`);
    expect(answer(true)).toContain(
      `  ❯ ${modeForPerson("default")}\n    ${modeForPerson("auto-edit")}\n`,
    );
    state.verboseMode = true;
    expect(answer(true)).toContain(`  mode: ${describePermissionMode("default")}\n`);
  });

  it("each mode has a sentence that begins with its name", () => {
    for (const mode of CHAT_PERMISSION_MODES) {
      expect(modeForPerson(mode)).toMatch(new RegExp(`^${LEVEL_NAMES[mode]} · [A-Z].+\\.$`, "u"));
    }
  });
});
