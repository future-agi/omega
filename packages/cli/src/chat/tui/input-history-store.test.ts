import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  fileTuiInputHistoryStore,
  INPUT_HISTORY_CAP,
  INPUT_HISTORY_MAX_ENTRY_BYTES,
  INPUT_HISTORY_MAX_FILE_BYTES,
  memoryTuiInputHistoryStore,
  parseInputHistoryJsonl,
  scrubInputHistoryFile,
  tuiInputHistoryFilePath,
} from "./input-history-store.js";
import { InMemoryMemoryStore } from "@omega/core";
import { forgetUserFactsReport, rememberVerifiedUserFact } from "../memory-operator.js";
import { erasePastTurns, withConfirmedForgetPromptScrub } from "../past-turns-erasure.js";

describe("tuiInputHistoryFilePath (W1-13)", () => {
  it("lives in the Omega home dir and honors OMEGA_HOME", () => {
    expect(tuiInputHistoryFilePath({ OMEGA_HOME: "/tmp/omega-hist-home" } as NodeJS.ProcessEnv)).toBe(
      path.resolve("/tmp/omega-hist-home", "chat-input-history.jsonl"),
    );
    expect(
      tuiInputHistoryFilePath({} as NodeJS.ProcessEnv).endsWith(path.join(".omega", "chat-input-history.jsonl")),
    ).toBe(true);
  });
});

describe("parseInputHistoryJsonl", () => {
  it("parses {text} lines oldest→newest", () => {
    const raw = `${JSON.stringify({ at: "2026-07-04T00:00:00Z", text: "a" })}\n${JSON.stringify({ text: "b" })}\n`;
    expect(parseInputHistoryJsonl(raw)).toEqual(["a", "b"]);
  });

  it("a corrupt line loses ONE entry, never the whole history", () => {
    expect(parseInputHistoryJsonl('{"text":"a"}\nnot json at all\n{"text":"b"}\n')).toEqual(["a", "b"]);
    expect(parseInputHistoryJsonl('{"text":42}\n{"text":"ok"}\n')).toEqual(["ok"]);
  });

  it("collapses consecutive duplicates and applies the cap (newest win)", () => {
    expect(parseInputHistoryJsonl('{"text":"x"}\n{"text":"x"}\n{"text":"y"}\n')).toEqual(["x", "y"]);
    const raw = Array.from({ length: 12 }, (_, i) => JSON.stringify({ text: `t${i}` })).join("\n");
    expect(parseInputHistoryJsonl(raw, 5)).toEqual(["t7", "t8", "t9", "t10", "t11"]);
  });

  it("finding 17 — skips entries over the per-entry byte cap (pre-cap giant pastes never reach the composer)", () => {
    const giant = "y".repeat(INPUT_HISTORY_MAX_ENTRY_BYTES + 1);
    const raw = `${JSON.stringify({ text: "small" })}\n${JSON.stringify({ text: giant })}\n${JSON.stringify({ text: "recent" })}\n`;
    expect(parseInputHistoryJsonl(raw)).toEqual(["small", "recent"]);
  });
});

describe("fileTuiInputHistoryStore", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "omega-input-history-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const file = (): string => path.join(dir, "chat-input-history.jsonl");

  it("append → load round-trips across store instances (cross-session recall)", () => {
    const store = fileTuiInputHistoryStore(file());
    store.append("first prompt");
    store.append("/help");
    store.append("!ls -la");
    expect(fileTuiInputHistoryStore(file()).load()).toEqual(["first prompt", "/help", "!ls -la"]);
    expect(store.persistent).toBe(true);
  });

  const key = `sk-ant-${"api03-"}${"aB3dE5gH7jK9".repeat(7)}9f2c`; // made up

  it("never stores a line that holds a key", () => {
    const store = fileTuiInputHistoryStore(file());
    store.append("before");
    store.append(`use ${key}`);
    store.append(`first line\n${key}`);
    store.append("behind");
    expect(readFileSync(file(), "utf8")).not.toContain("9f2c");
    expect(fileTuiInputHistoryStore(file()).load()).toEqual(["before", "behind"]);
  });

  it("never stores what /mcp add gives a server in a header or a variable, also when it looks like no key", () => {
    const store = fileTuiInputHistoryStore(file());
    store.append('/mcp add docs https://h.example/mcp --header "X-Api-Key: plain words"');
    store.append('/mcp add {\n "mcpServers": { "box": { "command": "npx", "env": { "NAME": "plain" } } }\n}');
    store.append("/mcp add box --env=NAME=plain npx -y pkg");
    store.append('/mcp add {"mcpServers":{"box":{"command":"npx","args":["--pin","plain"]}}}');
    store.append("/mcp add box npx -y pkg --api-key plain");
    store.append("/mcp add box npx -y pkg");
    expect(fileTuiInputHistoryStore(file()).load()).toEqual(["/mcp add box npx -y pkg"]);
  });

  it("puts blanks in the place of the lines with a key in the file of an earlier version, and no other byte moves", () => {
    const line = (text: string) => `${JSON.stringify({ at: "2025-12-01T00:00:00.000Z", text })}\n`;
    const rest = `${line("one")}not a line of ours\n${line("two")}`;
    writeFileSync(file(), `${line(`my key ${key}`)}${rest}${line(`a paste\n${key}\nend`)}`, { mode: 0o640 });
    chmodSync(file(), 0o640);
    const blanks = (text: string) => " ".repeat(line(text).length - 1) + "\n";
    const pasted = `a paste\n${key}\nend`;
    expect(fileTuiInputHistoryStore(file()).load()).toEqual(["one", "two"]);
    expect(readFileSync(file(), "utf8")).toBe(`${blanks(`my key ${key}`)}${rest}${blanks(pasted)}`);
    writeFileSync(file(), `${line('/mcp add docs https://h.example/mcp --header "X-Shop: plain words"')}${rest}`);
    expect(fileTuiInputHistoryStore(file()).load()).toEqual(["one", "two"]);
    expect(readFileSync(file(), "utf8").trimStart()).toBe(rest);
    expect(statSync(file()).size).toBeGreaterThan(rest.length);
    if (process.platform !== "win32") expect(statSync(file()).mode & 0o777).toBe(0o640);
  });

  it("leaves every other byte as it was", () => {
    const broken = Buffer.from([0x7b, 0xff, 0xc3, 0x28, 0x0d, 0x0a]);
    const own = Buffer.from(`${JSON.stringify({ text: "grüße 日本語" })}\r\n`);
    const old = Buffer.from(`${JSON.stringify({ text: key })}\r\n`);
    writeFileSync(file(), Buffer.concat([broken, old, own]));
    expect(fileTuiInputHistoryStore(file()).load()).toEqual(["grüße 日本語"]);
    const blanks = Buffer.from(`${" ".repeat(old.length - 1)}\n`);
    expect(readFileSync(file())).toEqual(Buffer.concat([broken, blanks, own]));
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "recalls the other lines of a file that can not be written",
    () => {
      const old = `${JSON.stringify({ text: "one" })}\n${JSON.stringify({ text: key })}\n`;
      writeFileSync(file(), old, { mode: 0o400 });
      expect(fileTuiInputHistoryStore(file()).load()).toEqual(["one"]);
      expect(readFileSync(file(), "utf8")).toBe(old);
    },
  );

  it("does not write a file in which no key stands", () => {
    const old = JSON.stringify({ text: "look at 85ddc353d73453d537231b160902adcfc311e1ae" });
    writeFileSync(file(), old);
    const { mtimeNs } = statSync(file(), { bigint: true });
    fileTuiInputHistoryStore(file()).load();
    expect(readFileSync(file(), "utf8")).toBe(old);
    expect(statSync(file(), { bigint: true }).mtimeNs).toBe(mtimeNs);
  });

  it("skips consecutive duplicates — including against the previous session's newest entry", () => {
    const first = fileTuiInputHistoryStore(file());
    first.append("same");
    first.append("same");
    const second = fileTuiInputHistoryStore(file()); // fresh process, no load() yet
    second.append("same");
    second.append("other");
    expect(fileTuiInputHistoryStore(file()).load()).toEqual(["same", "other"]);
  });

  it("skips empty lines", () => {
    const store = fileTuiInputHistoryStore(file());
    store.append("");
    store.append("real");
    expect(fileTuiInputHistoryStore(file()).load()).toEqual(["real"]);
  });

  it("creates the file owner-only", () => {
    fileTuiInputHistoryStore(file()).append("secretish");
    expect(statSync(file()).mode & 0o777).toBe(0o600);
  });

  it("missing file → empty history; corrupt lines are skipped on load", () => {
    expect(fileTuiInputHistoryStore(file()).load()).toEqual([]);
    writeFileSync(file(), 'garbage\n{"text":"kept"}\n');
    expect(fileTuiInputHistoryStore(file()).load()).toEqual(["kept"]);
  });

  it("compacts the file back down to the cap once it overflows the slack", () => {
    const cap = 5;
    const store = fileTuiInputHistoryStore(file(), cap);
    for (let i = 0; i < cap + 64 + 1; i += 1) {
      store.append(`entry ${i}`); // all unique — every append lands
    }
    const rawLines = readFileSync(file(), "utf8").split("\n").filter((l) => l.trim().length > 0);
    expect(rawLines.length).toBe(cap);
    expect(fileTuiInputHistoryStore(file(), cap).load()).toEqual(
      Array.from({ length: cap }, (_, i) => `entry ${64 + 1 + i}`),
    );
  });

  it("loses no line to the ones that stand twice after a window ended in the middle of a compaction", () => {
    const cap = 5;
    const line = (text: string) => `${JSON.stringify({ text })}\n`;
    const all = Array.from({ length: 70 }, (_, i) => line(`entry ${i}`));
    writeFileSync(file(), [...all.slice(65, 69), ...all.slice(4)].join("")); // the beginning is written over, the rest not yet cut off
    writeFileSync(`${file()}.new`, "writing over the beginning\n");
    utimesSync(`${file()}.new`, 1, 1);
    const store = fileTuiInputHistoryStore(file(), cap);
    store.append("entry 68"); // one that stands there already
    expect(fileTuiInputHistoryStore(file(), cap).load()).toEqual(["entry 65", "entry 66", "entry 67", "entry 69", "entry 68"]);
  });

  it("exports the advertised cap of 1000", () => {
    expect(INPUT_HISTORY_CAP).toBe(1000);
  });

  // Finding 17 — the exact scenario: a user pastes a huge log ('[pasted N lines]'), submits, and
  // App appends the EXPANDED payload. The multi-megabyte text must never persist to ~/.omega —
  // one ↑ press would dump it back into the composer, and the file would balloon unbounded.
  it("finding 17 — a >64KiB expanded paste payload is never persisted, and ↑ recall never returns it", () => {
    const store = fileTuiInputHistoryStore(file());
    const expandedPaste = "x".repeat(INPUT_HISTORY_MAX_ENTRY_BYTES + 1); // what "[pasted N lines]" expands to
    store.append("before paste");
    store.append(expandedPaste); // paste submitted while the fix skips the oversized payload
    store.append("after paste");
    expect(fileTuiInputHistoryStore(file()).load()).toEqual(["before paste", "after paste"]);
    expect(statSync(file()).size).toBeLessThan(1024); // the payload never reached the disk
  });

  it("finding 17 — a rewrite bounds the whole FILE by bytes, keeping the newest entries", () => {
    // Every append record (`{"at":"<24-char ISO>","text":"eN"}\n` = 46 bytes) exceeds a 45-byte
    // budget, so every append triggers a byte-cap rewrite; compact lines (`{"text":"eN"}\n` = 14
    // bytes) then fit 3 to the budget. Deterministic: the newest 3 always survive, file ≤ 45 bytes.
    const maxFileBytes = 45;
    const store = fileTuiInputHistoryStore(file(), 5, INPUT_HISTORY_MAX_ENTRY_BYTES, maxFileBytes);
    for (let i = 0; i < 10; i += 1) {
      store.append(`e${i}`);
    }
    expect(statSync(file()).size).toBeLessThanOrEqual(maxFileBytes);
    expect(fileTuiInputHistoryStore(file(), 5, INPUT_HISTORY_MAX_ENTRY_BYTES, maxFileBytes).load()).toEqual([
      "e7",
      "e8",
      "e9",
    ]);
  });

  it("exports the byte bounds: 64 KiB per entry · 4 MiB per file", () => {
    expect(INPUT_HISTORY_MAX_ENTRY_BYTES).toBe(64 * 1024);
    expect(INPUT_HISTORY_MAX_FILE_BYTES).toBe(4 * 1024 * 1024);
  });
});

describe("memoryTuiInputHistoryStore", () => {
  it("is session-only and never claims durability", () => {
    const store = memoryTuiInputHistoryStore();
    expect(store.persistent).toBe(false);
    store.append("a");
    store.append("a");
    store.append("b");
    expect(store.load()).toEqual(["a", "b"]);
  });

  it("sanitizes its initial entries (empties out, consecutive dups collapsed, cap applied)", () => {
    const store = memoryTuiInputHistoryStore(["", "x", "x", "y", "z"], 2);
    expect(store.load()).toEqual(["y", "z"]);
  });

  it("finding 17 — skips oversized entries like the file store (same contract)", () => {
    const giant = "g".repeat(INPUT_HISTORY_MAX_ENTRY_BYTES + 1);
    const store = memoryTuiInputHistoryStore([giant, "kept"]);
    store.append(giant);
    store.append("also kept");
    expect(store.load()).toEqual(["kept", "also kept"]);
  });
});

describe("confirmed /forget scrubs ~/.omega/chat-input-history.jsonl to zero plaintext bytes", () => {
  it("scrubInputHistoryFile and confirmed forgetUserFactsReport leave 0 plaintext bytes of remembered fact and /forget command", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-hist-forget-"));
    try {
      const omegaHome = path.join(dir, "omega-home");
      const env = { ...process.env, OMEGA_HOME: omegaHome } as NodeJS.ProcessEnv;
      const histFile = tuiInputHistoryFilePath(env);
      const store = fileTuiInputHistoryStore(histFile);
      const fact = "My favorite sailboat name is lagoon-7Q48.";
      store.append("unrelated previous prompt");
      store.append(`/remember ${fact}`);
      store.append("What is my favorite sailboat name?");
      store.append("/forget lagoon-7Q48");

      const memory = new InMemoryMemoryStore();
      const scope = { projectId: "proj-sailboat", sessionId: "sess-1", agentId: "omega-chat" };
      await rememberVerifiedUserFact(memory, fact, scope, "slash");

      const report = await forgetUserFactsReport(memory, "lagoon-7Q48", scope);
      expect(report.erased).toHaveLength(1);
      expect(report.erased[0]!.verified).toBe(true);
      const turns = withConfirmedForgetPromptScrub("lagoon-7Q48", () =>
        erasePastTurns(
          { userId: undefined, workspaceRoot: dir, env, files: [] },
          () => false,
          report.erased.map((e) => e.content),
        ),
      );
      expect(turns.lines).toEqual([]);
      expect(turns.isClean).toBe(true);

      const rawBytes = readFileSync(histFile, "utf8");
      expect(rawBytes).not.toContain("lagoon-7Q48");
      expect(rawBytes).not.toContain("/forget lagoon-7Q48");
      // Unrelated history entries stay intact and readable!
      const remaining = fileTuiInputHistoryStore(histFile).load();
      expect(remaining).toContain("unrelated previous prompt");
      expect(remaining).toContain("What is my favorite sailboat name?");
      expect(remaining.some((line) => line.includes("lagoon-7Q48"))).toBe(false);

      // Direct unit check on scrubInputHistoryFile idempotency
      expect(scrubInputHistoryFile(histFile, [fact], "lagoon-7Q48").scrubbed).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["second-person recall paraphrase", "Your favorite sailboat name is lagoon-7Q48."],
    ["exact first-person recall", "My favorite sailboat name is lagoon-7Q48."],
  ])(
    "3-session live controller confirmed /forget (%s) leaves 0 plaintext bytes across home+project, emits 0 false shared-session warnings, and keeps unrelated sessions byte-identical",
    async (_label, assistantRecallReply) => {
      const { createLiveTuiController } = await import("./live-controller.js");
      const { CHAT_AGENT_ID } = await import("../chat-agent-id.js");
      const { mkdirSync, readdirSync, statSync } = await import("node:fs");

      const root = mkdtempSync(path.join(tmpdir(), "omega-forget-3sess-"));
      try {
        const omegaHome = path.join(root, "home");
        const workspaceRoot = path.join(root, "project");
        mkdirSync(omegaHome, { recursive: true });
        mkdirSync(workspaceRoot, { recursive: true });
        const omegaBrain = path.join(root, "brain");
        mkdirSync(omegaBrain, { recursive: true });
        const env = { ...process.env, OMEGA_HOME: omegaHome, OMEGA_BRAIN_DIR: omegaBrain } as NodeJS.ProcessEnv;

        const fact = "My favorite sailboat name is lagoon-7Q48.";

        const makeProvider = (replyFn: (systemAndUser: string) => string) => ({
          id: "openrouter:openai/gpt-4o-mini",
          supports: ["text" as const],
          async generate(req: { readonly messages: readonly { readonly content: unknown }[] }) {
            const joined = req.messages.map((m) => String(m.content)).join("\n");
            return { content: replyFn(joined) };
          },
        });

        const runController = async (
          provider: ReturnType<typeof makeProvider>,
          fn: (ctx: {
            ctrl: ReturnType<typeof createLiveTuiController>;
            messages: { role: string; text: string }[];
            waitAssistant: (needle: string) => Promise<void>;
          }) => Promise<void>,
        ) => {
          const messages: { role: string; text: string }[] = [];
          const deltas: string[] = [];
          const ctrl = createLiveTuiController({
            args: ["--backend", "openrouter", "--model", "openai/gpt-4o-mini", "--trust-directory", "trusted"],
            workspaceRoot,
            io: {
              env,
              workspace: workspaceRoot,
              provider: provider as never,
              stdin: process.stdin,
              stdout: process.stdout,
              stderr: process.stderr,
            } as never,
          });
          await ctrl.start({
            onMessage: (m) => messages.push({ role: m.role, text: m.text }),
            onStreamDelta: (d) => deltas.push(d),
            onStreamEnd: () => undefined,
            onTool: () => undefined,
            onThinking: () => undefined,
            onStatus: () => undefined,
            onApproval: (req) => ctrl.resolveApproval(req.id, "once"),
            onModelOptions: () => undefined,
            onExit: () => undefined,
          });
          ctrl.setWorkflowMode?.("direct");
          const waitAssistant = async (needle: string) => {
            const deadline = Date.now() + 15_000;
            while (Date.now() < deadline) {
              const all = [deltas.join(""), ...messages.filter((m) => m.role === "assistant").map((m) => m.text)].join("\n");
              if (all.includes(needle)) return;
              await new Promise((r) => setTimeout(r, 25));
            }
            throw new Error(`Timed out waiting for assistant text containing: ${needle}`);
          };
          try {
            await fn({ ctrl, messages, waitAssistant });
          } finally {
            await ctrl.shutdown?.();
          }
          return { messages };
        };

        // Session 0: unrelated chat (must remain 100% byte-identical!)
        await runController(
          makeProvider(() => "Copper record noted cleanly."),
          async ({ ctrl, waitAssistant }) => {
            ctrl.submit("Keep track of the copper ledger.");
            await waitAssistant("Copper record noted cleanly.");
          },
        );
        const recDir = path.join(workspaceRoot, ".omega", "chat-sessions.v2", "records");
        const unrelatedFiles = readdirSync(recDir).filter((f) => f.endsWith(".json"));
        expect(unrelatedFiles.length).toBeGreaterThanOrEqual(1);
        const unrelatedPath = path.join(recDir, unrelatedFiles[0]!);
        const unrelatedBefore = readFileSync(unrelatedPath);

        // Session 1: /remember fact
        await runController(
          makeProvider(() => "Acknowledged."),
          async ({ ctrl }) => {
            const saved = await ctrl.rememberUserFact!(fact);
            expect(saved.ok).toBe(true);
            fileTuiInputHistoryStore(tuiInputHistoryFilePath(env)).append(`/remember ${fact}`);
          },
        );

        // Session 2: ask -> assistant recalls canary -> confirmed /forget -> zero false multi-window warning!
        let sawCanaryInSession2 = false;
        const sess2 = await runController(
          makeProvider((joined) => {
            if (joined.includes("lagoon-7Q48")) {
              sawCanaryInSession2 = true;
              return assistantRecallReply;
            }
            return "I do not know.";
          }),
          async ({ ctrl, waitAssistant }) => {
            ctrl.submit("What is my favorite sailboat name?");
            await waitAssistant("lagoon-7Q48");
            expect(sawCanaryInSession2).toBe(true);
            fileTuiInputHistoryStore(tuiInputHistoryFilePath(env)).append("/forget lagoon-7Q48");
            const erased = await ctrl.forgetUserFact!("lagoon-7Q48");
            expect(erased).toHaveLength(1);
            expect(erased[0]!.verified).toBe(true);
          },
        );
        expect(
          sess2.messages.some((m) => /another window is also saving/iu.test(m.text)),
          `Unexpected shared-session warning: ${sess2.messages.map((m) => m.text).join(" | ")}`,
        ).toBe(false);

        // Session 3: ask again -> canary MUST NOT be sent!
        let sawCanaryInSession3 = false;
        await runController(
          makeProvider((joined) => {
            if (joined.includes("lagoon-7Q48")) sawCanaryInSession3 = true;
            return "I have no record of a sailboat name.";
          }),
          async ({ ctrl, waitAssistant }) => {
            ctrl.submit("What is my favorite sailboat name?");
            await waitAssistant("no record of a sailboat name");
          },
        );
        expect(sawCanaryInSession3).toBe(false);

        // Unrelated Session 0 file is 100% byte-identical!
        expect(Buffer.compare(readFileSync(unrelatedPath), unrelatedBefore)).toBe(0);

        // Scan EVERY regular file in BOTH omegaHome and workspaceRoot: ZERO plaintext bytes of lagoon-7Q48!
        const leaked: string[] = [];
        const walk = (dirPath: string) => {
          for (const entry of readdirSync(dirPath)) {
            const full = path.join(dirPath, entry);
            const st = statSync(full);
            if (st.isDirectory()) walk(full);
            else if (st.isFile()) {
              if (readFileSync(full).includes(Buffer.from("lagoon-7Q48", "utf8"))) {
                leaked.push(full);
              }
            }
          }
        };
        walk(omegaHome);
        walk(workspaceRoot);
        expect(leaked, `Plaintext leaked in: ${leaked.join(", ")}`).toEqual([]);
        void CHAT_AGENT_ID;
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    45_000,
  );
});
