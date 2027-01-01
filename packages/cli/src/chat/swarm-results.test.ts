import { didBefore, savedWhatItDid, withSavedDeeds, withWhatItDid } from "./finished-steps.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import {
  ChatCompletionsCompatibleProvider,
  InMemoryMemoryStore,
  InMemoryDurableRunStore,
  type JsonObject,
  type Message,
  type ModelProvider,
  type ModelRequest,
} from "@omega/core";
import { describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { bringsOutsideText, isSettledResultsRow, secretsReadIn } from "./settled-lane-results.js";
import { withoutTeamResults } from "./team-results.js";
import {
  appendSwarmEvidenceToAnswer,
  buildSwarmEvidenceRecord,
  formatCompletedSwarmFollowUp,
  formatSwarmEvidenceForHistory,
  parseSwarmEvidenceFromHistory,
  parseSwarmEvidenceMetadata,
  recalledSwarmEvidenceRow,
  serializeSwarmEvidenceRecords,
  shouldIncludeCompletedSwarmEvidence,
  SWARM_EVIDENCE_METADATA_KEY,
  SWARM_EVIDENCE_TURN_TAG,
  swarmEvidenceContextRow,
  SwarmResults,
  type SwarmEvidenceRecord,
} from "./swarm-results.js";

describe("SwarmResults durable handoff and completed-swarm evidence", () => {
  it("indexes a structured SwarmEvidenceRecord on add() and retains it after settled()", () => {
    const recorded: Array<{ chat: string; records: readonly SwarmEvidenceRecord[] }> = [];
    const results = new SwarmResults({
      chat: () => "chat-1",
      isFree: () => false,
      send: () => undefined,
      told: () => undefined,
      numbers: () => ({ tasks: 4, worked: 4, done: 3, noResult: 1 }),
      onRecorded: (chat, records) => recorded.push({ chat, records }),
      clock: () => 1_700_000_000_000,
    });

    results.add(
      {
        chat: "chat-1",
        id: "bg-swarm-42",
        job: "Deep-dive Series A fundraising benchmarks for AI devtools",
        text: JSON.stringify({
          mergedArtifact:
            "- Median Series A round in 2026 is $18M at $85M post-money (https://example.com/series-a-2026)\n- Devtools multiples range 22x-35x ARR in src/benchmarks/fundraising.md:14",
        }),
        hasRead: true,
      },
      1_699_999_990_000,
    );

    expect(results.hasPending("chat-1")).toBe(true);
    expect(recorded).toHaveLength(1);
    expect(results.completedOf("chat-1")).toEqual([
      expect.objectContaining({
        id: "bg-swarm-42",
        status: "completed",
        goal: "Deep-dive Series A fundraising benchmarks for AI devtools",
        agents: expect.objectContaining({ total: 4, completed: 3, failed: 1 }),
        findings: expect.arrayContaining([
          expect.stringContaining("Median Series A round in 2026 is $18M"),
        ]),
        citations: expect.arrayContaining([
          "https://example.com/series-a-2026",
          "src/benchmarks/fundraising.md:14",
        ]),
        artifactPointer: expect.stringContaining("bg-swarm-42"),
      }),
    ]);

    // First delivery turn (SWARMS_HAVE_ENDED) gets verbatim report + durableEvidenceText
    const firstTurn = results.forTurn("chat-1");
    expect(firstTurn).toBeDefined();
    expect(firstTurn!.text).toContain("End of what the swarms reported");
    expect(firstTurn!.durableEvidenceText).toContain("- swarm_evidence ");
    expect(firstTurn!.isFollowUpEvidence).toBeUndefined();

    // Settling the turn drains waiting queue WITHOUT wiping completed evidence index
    results.settled("chat-1", true);
    expect(results.hasPending("chat-1")).toBe(false);
    expect(results.completedOf("chat-1")).toHaveLength(1);

    // Follow-up Turn N+1 ("result?") gets concise grounded provenance (never claiming no swarm ran)
    const followUp = results.forTurn("chat-1", () => true, "result?");
    expect(followUp).toBeDefined();
    expect(followUp!.isFollowUpEvidence).toBe(true);
    expect(followUp!.text).toContain("bg-swarm-42");
    expect(followUp!.text).toContain("status=completed");
    expect(followUp!.text).toContain("completed=3, failed=1, total=4");
    expect(followUp!.text).toContain("Median Series A round in 2026 is $18M");
    expect(followUp!.text).toContain("https://example.com/series-a-2026");
    expect(followUp!.text).toContain("inspect_background_tasks");
    expect(followUp!.text).not.toContain("End of what the swarms reported");

    // Follow-up Turn N+2 ("what citations did the swarm find?") STILL receives verified provenance
    const followUp2 = results.forTurn("chat-1", () => true, "what citations did the swarm find?");
    expect(followUp2).toBeDefined();
    expect(followUp2!.text).toContain("https://example.com/series-a-2026");

    // Unrelated long prompt does not trigger extra follow-up injection
    expect(
      results.forTurn(
        "chat-1",
        () => true,
        "Please help me write a quick helper function in TypeScript to parse ISO week numbers cleanly.",
      ),
    ).toBeUndefined();

    results.stop();
  });

  it("persists into durable history and session metadata, hides raw JSON on UI repaint, and restores after omega chat -c", () => {
    const record = buildSwarmEvidenceRecord({
      result: {
        chat: "chat-resume",
        id: "bg-swarm-99",
        job: "Audit API auth middlewares",
        text: "Found missing rate limit on /v1/login in packages/api/auth.ts:71\nRef: https://docs.example.com/security",
        hasRead: true,
      },
      status: "completed",
      completedAt: 1_700_000_001_000,
      numbers: { tasks: 12, done: 12, noResult: 0 },
    });

    const durableBlock = formatSwarmEvidenceForHistory([record]);
    expect(durableBlock).toBeDefined();

    const storedAssistantText = appendSwarmEvidenceToAnswer(
      "The 12-agent audit finished and identified the missing rate limit.",
      durableBlock,
    );
    // Human-facing UI repaint hides raw JSON via withoutTeamResults
    const repainted = withoutTeamResults(storedAssistantText);
    expect(repainted).not.toContain("swarm_evidence");
    expect(repainted).toContain("The 12-agent audit finished");

    // Durable history still parses back into exact structured SwarmEvidenceRecord
    const history: Message[] = [
      { role: "user", content: "audit api auth" },
      { role: "assistant", content: storedAssistantText },
    ];
    expect(parseSwarmEvidenceFromHistory("chat-resume", history)).toEqual([
      expect.objectContaining({
        id: "bg-swarm-99",
        status: "completed",
        agents: expect.objectContaining({ total: 12, completed: 12, failed: 0 }),
        citations: expect.arrayContaining([
          "https://docs.example.com/security",
          "packages/api/auth.ts:71",
        ]),
      }),
    ]);

    // Session store metadata round-trip + fresh SwarmResults instance (simulating omega chat -c)
    const metadata: JsonObject = {
      [SWARM_EVIDENCE_METADATA_KEY]: serializeSwarmEvidenceRecords([record]),
    };
    expect(parseSwarmEvidenceMetadata("chat-resume", metadata)).toHaveLength(1);

    const fresh = new SwarmResults({
      chat: () => "chat-resume",
      isFree: () => true,
      send: () => undefined,
      told: () => undefined,
    });
    fresh.restore("chat-resume", history, metadata);
    expect(fresh.completedOf("chat-resume")).toHaveLength(1);
    const afterResume = fresh.forTurn("chat-resume", () => true, "result?");
    expect(afterResume).toBeDefined();
    expect(afterResume!.text).toContain("bg-swarm-99");
    expect(afterResume!.text).toContain("completed=12, failed=0, total=12");
    expect(afterResume!.text).toContain("packages/api/auth.ts:71");
    fresh.stop();
  });

  it("respects ranAt privacy boundary, redacts secrets, bounds per-chat index, and clears on forget()", () => {
    const secret = `sk-ant-api03-${"zQ8".repeat(20)}`;
    const results = new SwarmResults({
      chat: () => "chat-priv",
      isFree: () => false,
      send: () => undefined,
      told: () => undefined,
      clock: () => 500,
    });

    for (let i = 1; i <= 15; i += 1) {
      results.add(
        {
          chat: "chat-priv",
          id: `bg-${i}`,
          job: `Job ${i}`,
          text: `Finding ${i} with secret ${secret}`,
          hasRead: true,
          ...(i === 15 ? { ranAt: "local-ollama" } : {}),
        },
        100 + i,
      );
    }
    results.forTurn("chat-priv");
    results.settled("chat-priv", true);

    // Bounded to 12 records per chat (FIFO eviction of oldest 3)
    const kept = results.completedOf("chat-priv");
    expect(kept).toHaveLength(12);
    expect(kept[0]!.id).toBe("bg-4");
    expect(kept.at(-1)!.id).toBe("bg-15");

    // Secrets redacted everywhere
    expect(JSON.stringify(kept)).not.toContain("zQ8zQ8");
    expect(JSON.stringify(kept)).toContain("[redacted]");

    // Privacy boundary respected on follow-up formatting
    const formatted = formatCompletedSwarmFollowUp(kept, (ranAt) => ranAt !== "local-ollama");
    expect(formatted).toContain(
      "[bg-15] status=completed | It ran on a model of the person's own computer",
    );
    expect(formatted).not.toContain("Finding 15");
    expect(formatted).toContain("Finding 14");

    // forget() wipes both waiting and completed records
    results.forget("chat-priv", new Date(1_000).toISOString());
    expect(results.completedOf("chat-priv")).toEqual([]);
    expect(results.forTurn("chat-priv", () => true, "result?")).toBeUndefined();
    expect(shouldIncludeCompletedSwarmEvidence("result?", [])).toBe(false);
    results.stop();
  });

  it("strips raw worker-ID bracket tags from findings and summaries while preserving metrics and citation IDs", () => {
    const record = buildSwarmEvidenceRecord({
      result: {
        chat: "chat-fundraise",
        id: "bg-swarm-fundraise",
        job: "Analyze Series A fundraise docs",
        text: JSON.stringify({
          mergedArtifact: [
            "- [fundraise-agent-01] Lead investor is Sequoia Capital ($24M at $120M post-money, thread-sequoia-ts)",
            "- [fundraise-agent-02]: Current ARR is $4.8M with 82% gross margin (page-fundraise-memo)",
            "* [worker_3] [sub-a] Net dollar retention is 138% (thread-ndr-q4)",
          ].join("\n"),
          citations: ["thread-sequoia-ts", "page-fundraise-memo", "thread-ndr-q4"],
        }),
        hasRead: true,
      },
      status: "completed",
      completedAt: 1_700_000_005_000,
      numbers: { tasks: 20, done: 20, noResult: 0 },
    });

    expect(record.findings).toEqual([
      "Lead investor is Sequoia Capital ($24M at $120M post-money, thread-sequoia-ts)",
      "Current ARR is $4.8M with 82% gross margin (page-fundraise-memo)",
      "Net dollar retention is 138% (thread-ndr-q4)",
    ]);
    expect(record.summary).not.toContain("[fundraise-agent-01]");
    expect(record.summary).not.toContain("[fundraise-agent-02]");
    expect(record.summary).toContain("Sequoia Capital");
    expect(record.citations).toEqual(["thread-sequoia-ts", "page-fundraise-memo", "thread-ndr-q4"]);

    // Legacy persisted records containing raw [worker-id] prefixes are also normalized on restore & format
    const legacyMeta: JsonObject = {
      [SWARM_EVIDENCE_METADATA_KEY]: [
        {
          id: "bg-legacy-1",
          status: "completed",
          goal: "Fundraise diligence",
          completedAt: 1_700_000_006_000,
          findings: [
            "[fundraise-agent-01] Lead investor is Sequoia Capital ($24M, thread-sequoia-ts)",
          ],
          citations: ["thread-sequoia-ts"],
          artifactPointer: "background task bg-legacy-1",
          summary: "Sequoia leads $24M",
          hasRead: true,
        },
      ],
    };
    const parsedLegacy = parseSwarmEvidenceMetadata("chat-fundraise", legacyMeta);
    expect(parsedLegacy[0]?.findings).toEqual([
      "Lead investor is Sequoia Capital ($24M, thread-sequoia-ts)",
    ]);
    const formatted = formatCompletedSwarmFollowUp(parsedLegacy);
    expect(formatted).not.toContain("[fundraise-agent-01]");
    expect(formatted).toContain("Lead investor is Sequoia Capital ($24M, thread-sequoia-ts)");
  });

  it("injects swarmEvidenceContextRow as system role with security tainting and keeps user prompt untouched on strict-order servers", async () => {
    const evidenceText = formatCompletedSwarmFollowUp([
      buildSwarmEvidenceRecord({
        result: {
          chat: "chat-strict",
          id: "bg-strict-1",
          job: "Fundraise benchmarks",
          text: "[fundraise-agent-01] Sequoia leads $24M round (thread-sequoia-ts)",
          hasRead: true,
          secrets: "mcp-env",
        },
        status: "completed",
        completedAt: 1_700_000_010_000,
      }),
    ]);
    const row = swarmEvidenceContextRow(evidenceText, true, "mcp-env");
    expect(row.role).toBe("system");
    expect(row.metadata?.omegaSyntheticTurn).toBe(SWARM_EVIDENCE_TURN_TAG);
    expect(isSettledResultsRow(row)).toBe(true);
    expect(bringsOutsideText(row)).toBe(true);
    expect(secretsReadIn(row)).toBe("mcp-env");

    // Verify strict-order provider (Mistral) merges leading system rows into messages[0] and keeps trailing user turn literally "result?"
    let capturedBody: { messages?: Array<{ role: string; content: unknown }> } | undefined;
    const provider = new ChatCompletionsCompatibleProvider({
      id: "mistral-test",
      baseUrl: "https://api.mistral.ai/v1",
      apiKey: "test-key",
      model: "mistral-large-latest",
      fetch: (async (_url, init) => {
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as typeof capturedBody;
        return new Response(
          JSON.stringify({
            id: "cmpl-1",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "Sequoia leads $24M." },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });
    await provider.generate({
      agent: {
        id: "chat",
        name: "chat",
        model: "mistral-large-latest",
        instructions: "You are Omega.",
      },
      messages: [
        { role: "system", content: "You are Omega." },
        row,
        { role: "user", content: "Run a fundraise swarm" },
        { role: "assistant", content: "Swarm completed." },
        { role: "user", content: "result?" },
      ],
      tools: [],
      modalities: ["text"],
    });
    expect(capturedBody?.messages).toBeDefined();
    const sent = capturedBody!.messages!;
    expect(sent[0]?.role).toBe("system");
    expect(String(sent[0]?.content)).toContain("Completed swarms in this session");
    expect(String(sent[0]?.content)).toContain("thread-sequoia-ts");
    expect(String(sent[0]?.content)).not.toContain("[fundraise-agent-01]");
    expect(sent.at(-1)).toEqual({ role: "user", content: "result?" });
  });

  it("recalls durable swarm evidence into system context on headless omega chat -c -p without mutating the resumed user prompt", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-chat-c-evidence-"));
    const prevOmegaHome = process.env["OMEGA_HOME"];
    process.env["OMEGA_HOME"] = path.join(dir, "home");
    try {
      const store = new InMemoryDurableRunStore();
      const requests: ModelRequest[] = [];
      const provider: ModelProvider = {
        id: "fixture-resume",
        supports: ["text"],
        generate: async (request) => {
          requests.push(request);
          return {
            content:
              "Confirmed: Sequoia leads $24M, ARR $4.8M (thread-sequoia-ts, page-fundraise-memo).",
          };
        },
      };
      const sink = () => {
        let buf = "";
        return {
          stream: new Writable({
            write(chunk, _enc, cb) {
              buf += String(chunk);
              cb();
            },
          }),
          text: () => buf,
        };
      };

      // Turn 1: create a real durable session in `store`
      const out1 = sink();
      const err1 = sink();
      const code1 = await chatCommand(
        [
          "--model",
          "fixture-resume",
          "--session",
          "fundraise-resume-1",
          "-p",
          "Run fundraise research",
        ],
        {
          stdout: out1.stream,
          stderr: err1.stream,
          isTty: false,
          stdinIsTty: false,
          provider,
          workspace: dir,
          memory: new InMemoryMemoryStore(),
          sessionStore: store,
        },
      );
      expect(code1).toBe(0);

      // Persist a SwarmEvidenceRecord containing raw worker bracket tags into the saved session metadata
      const saved = await store.list();
      expect(saved.length).toBeGreaterThan(0);
      const record = buildSwarmEvidenceRecord({
        result: {
          chat: "fundraise-resume-1",
          id: "bg-fundraise-20",
          job: "Audit Series A fundraise mail and Notion",
          text: JSON.stringify({
            mergedArtifact: [
              "- [fundraise-agent-01] Lead investor is Sequoia Capital ($24M at $120M post-money, thread-sequoia-ts)",
              "- [fundraise-agent-02] Current ARR is $4.8M (page-fundraise-memo)",
            ].join("\n"),
            citations: ["thread-sequoia-ts", "page-fundraise-memo"],
          }),
          hasRead: true,
        },
        status: "completed",
        completedAt: Date.now(),
        numbers: { tasks: 20, done: 20, noResult: 0 },
      });
      await store.update(saved[0]!.id, {
        metadata: {
          ...(saved[0]!.metadata ?? {}),
          [SWARM_EVIDENCE_METADATA_KEY]: serializeSwarmEvidenceRecords([record]),
        },
      });

      // Turn 2: headless `omega chat -c -p "confirm the lead investor, round size, and ARR"`
      const resumedPrompt = "confirm the lead investor, round size, and ARR";
      const out2 = sink();
      const err2 = sink();
      const code2 = await chatCommand(["--model", "fixture-resume", "-c", "-p", resumedPrompt], {
        stdout: out2.stream,
        stderr: err2.stream,
        isTty: false,
        stdinIsTty: false,
        provider,
        workspace: dir,
        memory: new InMemoryMemoryStore(),
        sessionStore: store,
      });
      expect(code2).toBe(0);

      const turn2Req = requests.at(-1);
      expect(turn2Req).toBeDefined();
      const msgText = (content: unknown): string =>
        typeof content === "string" ? content : JSON.stringify(content);
      const lastUser = [...turn2Req!.messages].reverse().find((m) => m.role === "user");
      expect(lastUser).toBeDefined();
      expect(msgText(lastUser!.content).trim()).toBe(resumedPrompt);
      expect(msgText(lastUser!.content)).not.toContain("Completed swarms in this session");

      const systemEvidence = turn2Req!.messages.find(
        (m) =>
          m.role === "system" &&
          msgText(m.content).includes("Completed swarms in this session") &&
          msgText(m.content).includes("thread-sequoia-ts") &&
          msgText(m.content).includes("page-fundraise-memo"),
      );
      expect(systemEvidence).toBeDefined();
      expect(msgText(systemEvidence!.content)).toContain("$24M");
      expect(msgText(systemEvidence!.content)).toContain("$4.8M");
      expect(msgText(systemEvidence!.content)).not.toContain("[fundraise-agent-01]");
      expect(msgText(systemEvidence!.content)).not.toContain("[fundraise-agent-02]");

      // Direct helper sanity check
      expect(
        recalledSwarmEvidenceRow({
          chat: "fundraise-resume-1",
          history: [],
          metadata: { [SWARM_EVIDENCE_METADATA_KEY]: serializeSwarmEvidenceRecords([record]) },
          userPrompt: resumedPrompt,
        })?.role,
      ).toBe("system");
    } finally {
      if (prevOmegaHome === undefined) delete process.env["OMEGA_HOME"];
      else process.env["OMEGA_HOME"] = prevOmegaHome;
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("strips leading [worker-id] bracket tags from summary in toPersistedEvidence, parsePersistedEvidence, and follow-up formatting while preserving numbers and citations", () => {
    const rawRecord = {
      id: "bg-summary-clean-1",
      chat: "c-summary",
      status: "completed" as const,
      goal: "Audit Series A fundraise",
      completedAt: 1_700_000_000_000,
      findings: ["[fundraise-agent-01] Lead investor is Sequoia Capital ($24M, thread-sequoia-ts)"],
      citations: ["thread-sequoia-ts", "page-fundraise-memo"],
      artifactPointer:
        'background task bg-summary-clean-1 (inspect via inspect_background_tasks with id "bg-summary-clean-1")',
      summary:
        "- [fundraise-agent-01] Lead investor is Sequoia Capital ($24M, thread-sequoia-ts)\n- [fundraise-agent-02] ARR is $4.8M (page-fundraise-memo)",
      hasRead: true,
    };

    // toPersistedEvidence via serializeSwarmEvidenceRecords
    const serialized = serializeSwarmEvidenceRecords([rawRecord]) as unknown as JsonObject[];
    expect(serialized).toHaveLength(1);
    const persistedSummary = String(serialized[0]!["summary"]);
    expect(persistedSummary).not.toContain("[fundraise-agent-01]");
    expect(persistedSummary).not.toContain("[fundraise-agent-02]");
    expect(persistedSummary).toContain("$24M");
    expect(persistedSummary).toContain("$4.8M");
    expect(persistedSummary).toContain("thread-sequoia-ts");
    expect(persistedSummary).toContain("page-fundraise-memo");

    // parsePersistedEvidence via parseSwarmEvidenceMetadata with legacy tagged summary
    const legacyMetadata: JsonObject = {
      [SWARM_EVIDENCE_METADATA_KEY]: [
        {
          id: "bg-legacy-1",
          status: "completed",
          goal: "Audit Series A fundraise",
          completedAt: 1_700_000_000_000,
          findings: [],
          citations: ["thread-sequoia-ts", "page-fundraise-memo"],
          summary:
            "[worker-09] Lead is Sequoia ($24M, thread-sequoia-ts); ARR $4.8M (page-fundraise-memo)",
          hasRead: true,
        },
      ],
    };
    const parsedMeta = parseSwarmEvidenceMetadata("c-summary", legacyMetadata);
    expect(parsedMeta).toHaveLength(1);
    expect(parsedMeta[0]!.summary).not.toContain("[worker-09]");
    expect(parsedMeta[0]!.summary).toContain("$24M");
    expect(parsedMeta[0]!.summary).toContain("$4.8M");
    expect(parsedMeta[0]!.summary).toContain("thread-sequoia-ts");
    expect(parsedMeta[0]!.summary).toContain("page-fundraise-memo");

    // formatCompletedSwarmFollowUp fallback to summary when findings are empty
    const formatted = formatCompletedSwarmFollowUp(parsedMeta);
    expect(formatted).not.toContain("[worker-09]");
    expect(formatted).toContain(
      "summary: Lead is Sequoia ($24M, thread-sequoia-ts); ARR $4.8M (page-fundraise-memo)",
    );

    // parsePersistedEvidence via parseSwarmEvidenceFromHistory
    const historyLine = `- swarm_evidence ${JSON.stringify((legacyMetadata[SWARM_EVIDENCE_METADATA_KEY] as JsonObject[])[0])}`;
    const parsedHistory = parseSwarmEvidenceFromHistory("c-summary", [
      { role: "assistant", content: `Done.\n\n${historyLine}` },
    ]);
    expect(parsedHistory).toHaveLength(1);
    expect(parsedHistory[0]!.summary).not.toContain("[worker-09]");
    expect(parsedHistory[0]!.summary).toContain("$24M");
    expect(parsedHistory[0]!.summary).toContain("thread-sequoia-ts");
  });
});

describe("P2-6: clears stale 'started, not known how it ended' swarm record once a swarm finishes", () => {
  it("clears delegate_to_society started record on the next turn immediately after SwarmResults.add, and on restored sessions after evidence is persisted", () => {
    const startedAnswer = JSON.stringify({
      ok: true,
      started: true,
      id: "bg-p2-6-done",
      agents: 4,
    });
    const turn1Assistant = withWhatItDid(
      { role: "assistant", content: "Started the 4-agent swarm." },
      [
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "tc-1", name: "delegate_to_society", arguments: { task: "Audit" } }],
        },
        { role: "tool", name: "delegate_to_society", toolCallId: "tc-1", content: startedAnswer },
      ],
    );
    const historyTurn1 = [{ role: "user" as const, content: "Run a swarm" }, turn1Assistant];

    // While still running, didBefore records that the swarm started.
    expect(didBefore(historyTurn1)).toContain("started, not known how it ended");

    // A second still-running swarm launched in a separate turn remains recorded until IT ends.
    const runningAnswer = JSON.stringify({
      ok: true,
      started: true,
      id: "bg-p2-6-still-running",
      agents: 2,
    });
    const turn1bAssistant = withWhatItDid({ role: "assistant", content: "Started second swarm." }, [
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "tc-2", name: "delegate_to_society", arguments: { task: "Audit 2" } }],
      },
      { role: "tool", name: "delegate_to_society", toolCallId: "tc-2", content: runningAnswer },
    ]);

    // Swarm 1 finishes -> SwarmResults.add marks bg-p2-6-done ended.
    const results = new SwarmResults({
      chat: () => "chat-p2-6",
      isFree: () => false,
      send: () => undefined,
      told: () => undefined,
    });
    results.add(
      {
        chat: "chat-p2-6",
        id: "bg-p2-6-done",
        job: "Audit",
        text: JSON.stringify({ mergedArtifact: "Verified finding [cite:src-1]" }),
        hasRead: false,
      },
      Date.now(),
    );

    // On the very next turn (beside the finished results), swarm 1's stale record is GONE!
    expect(didBefore(historyTurn1)).not.toContain("started, not known how it ended");
    // Meanwhile, swarm 2 (still running) keeps its record until it ends.
    expect(didBefore([...historyTurn1, turn1bAssistant])).toContain(
      "started, not known how it ended",
    );

    // Resumed session case (withSavedDeeds loses in-memory swarm IDs, but history contains durable swarm_evidence):
    const saved = savedWhatItDid(turn1Assistant);
    const restoredTurn1 = withSavedDeeds(
      { role: "assistant", content: "Started the 4-agent swarm." },
      saved,
    );
    const row = results.forTurn("chat-p2-6");
    expect(row?.durableEvidenceText).toBeDefined();
    const turn2WithEvidence = {
      role: "assistant" as const,
      content: appendSwarmEvidenceToAnswer("Swarm complete.", row?.durableEvidenceText),
    };
    const resumedHistory = [
      { role: "user" as const, content: "Run a swarm" },
      restoredTurn1,
      { role: "user" as const, content: "result?" },
      turn2WithEvidence,
    ];
    expect(didBefore(resumedHistory)).not.toContain("started, not known how it ended");
  });
});
