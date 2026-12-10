import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { setDefaultMemoryEmbedderSource, type ModelProvider } from "@omega/core";

import { main } from "./memory-eval-cli.js";
import { MEMORY_EVAL_PROVIDER_KINDS, resolveMemoryEvalProvider } from "./memory-eval-provider.js";

const dirs: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-memory-eval-provider-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  setDefaultMemoryEmbedderSource(undefined);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const noCodex = async (): Promise<never> => {
  throw new Error("the codex credential must not be read");
};

describe("resolveMemoryEvalProvider", () => {
  it("keeps codex as the default kind and its default model", async () => {
    const setup = await resolveMemoryEvalProvider(undefined, undefined, {}, {
      readCodexCredential: async () => ({ accessToken: "t", accountId: "a", origin: "/fake/auth.json" })
    });
    expect(setup.modelId).toBe("gpt-5.6-terra");
    expect(setup.provider.id).toBe("gpt-5.6-terra");
    expect(setup.route).toBe("Codex OAuth (/fake/auth.json)");
  });

  it("refuses an unknown kind, a vendor without --model and a vendor without its key", async () => {
    await expect(resolveMemoryEvalProvider("stub", undefined, {}, { readCodexCredential: noCodex })).rejects.toThrow(
      /Unknown --provider 'stub'/
    );
    await expect(resolveMemoryEvalProvider("openai", undefined, {}, { readCodexCredential: noCodex })).rejects.toThrow(
      /needs --model/
    );
    await expect(resolveMemoryEvalProvider("openai", "gpt-x", {}, { readCodexCredential: noCodex })).rejects.toThrow(
      /needs OPENAI_API_KEY/
    );
  });

  it("builds a vendor provider from its API key without calling it", async () => {
    const setup = await resolveMemoryEvalProvider("openai", "gpt-x", { OPENAI_API_KEY: "sk-test" }, { readCodexCredential: noCodex });
    expect(setup.provider.id).toBe("openai:gpt-x");
    expect(setup.modelId).toBe("gpt-x");
    expect(MEMORY_EVAL_PROVIDER_KINDS[0]).toBe("codex");
  });

  it("builds a Vertex Gemini provider from a service-account file without calling it", async () => {
    await expect(resolveMemoryEvalProvider("vertex", undefined, {}, { readCodexCredential: noCodex })).rejects.toThrow(
      /needs a service-account key file/
    );
    const keyFile = path.join(scratch(), "sa.json");
    writeFileSync(
      keyFile,
      JSON.stringify({ client_email: "eval@example.iam.gserviceaccount.com", private_key: "not-a-real-key", project_id: "p-eval" })
    );
    const setup = await resolveMemoryEvalProvider("vertex", undefined, { OMEGA_VERTEX_SA: keyFile }, { readCodexCredential: noCodex });
    expect(setup.modelId).toBe("gemini-3.5-flash");
    expect(setup.route).toBe("Vertex AI (project p-eval, location global)");
  });
});

describe("memory-eval --answer with an injected provider", () => {
  it("runs the LongMemEval answering and judge lanes on any ModelProvider, keyless", async () => {
    const root = scratch();
    await mkdir(path.join(root, "longmemeval", "data"), { recursive: true });
    const session = (id: string, user: string, hasAnswer: boolean) => [
      { role: "user", content: user, has_answer: hasAnswer },
      { role: "assistant", content: "Noted." }
    ];
    const question = (id: string, text: string, answer: string, evidence: string) => ({
      question_id: id,
      question_type: "single-session-user",
      question: text,
      answer,
      question_date: "2023/05/30 (Tue) 10:00",
      haystack_session_ids: [`answer_${id}`, `other_${id}`],
      haystack_dates: ["2023/05/20 (Sat) 09:00", "2023/05/21 (Sun) 09:00"],
      haystack_sessions: [session(`answer_${id}`, evidence, true), session(`other_${id}`, "I like hiking in the hills.", false)],
      answer_session_ids: [`answer_${id}`]
    });
    writeFileSync(
      path.join(root, "longmemeval", "data", "longmemeval_oracle.json"),
      JSON.stringify([
        question("q1", "What colour did I paint my bike?", "blue", "I painted my bike blue last weekend."),
        question("q2", "Which city did I move to?", "Lisbon", "I moved to Lisbon in March.")
      ])
    );
    const prompts: string[] = [];
    const provider = {
      id: "scripted-eval-model",
      async generate(request: { messages: { content: unknown }[] }) {
        const prompt = request.messages.map((message) => String(message.content)).join("\n");
        prompts.push(prompt);
        return { content: "yes", usage: { inputTokens: 1, outputTokens: 1 } };
      }
    } as unknown as ModelProvider;
    const out = path.join(root, "out");
    await main(
      [
        "--dataset-root", root,
        "--benchmarks", "longmemeval",
        "--answer",
        "--answerer-max-output-tokens", "256",
        "--concurrency", "1",
        // A model with no entry in the price table must be priced explicitly; a test model costs nothing.
        "--price-in", "0",
        "--price-out", "0",
        "--out", out
      ],
      { provider, env: {} }
    );
    const suite = JSON.parse(readFileSync(path.join(out, "report.json"), "utf8")) as {
      reports: { benchmarkId: string; systemUnderTest: string; denominator: { scored: number } }[];
    };
    const answering = suite.reports.find((report) => report.benchmarkId === "longmemeval" && /answer/i.test(report.systemUnderTest));
    expect(answering?.denominator.scored).toBe(2);
    expect(prompts.some((prompt) => prompt.includes("I painted my bike blue last weekend."))).toBe(true);
    expect(readFileSync(path.join(out, "report.md"), "utf8")).toMatch(/Live model calls: [1-9]\d* \(failures 0\)/);
  });
});

describe("memory-eval --store", () => {
  const holdout = async (extra: readonly string[]) => {
    const out = path.join(scratch(), "out");
    await main(["--benchmarks", "holdout", "--out", out, ...extra], { env: {} });
    const suite = JSON.parse(readFileSync(path.join(out, "report.json"), "utf8")) as {
      reports: { benchmarkId: string; systemUnderTest: string; metrics: unknown[] }[];
    };
    return suite.reports.find((report) => report.benchmarkId === "omega-mem-holdout")!;
  };

  it("measures SqliteVectorMemoryStore, labelled, with the same results as the in-memory store", async () => {
    const memory = await holdout([]);
    const sqlite = await holdout(["--store", "sqlite-vector"]);
    expect(memory.systemUnderTest).toMatch(/^omega InMemoryMemoryStore /);
    expect(sqlite.systemUnderTest).toBe(memory.systemUnderTest.replace("InMemoryMemoryStore", "SqliteVectorMemoryStore"));
    expect(sqlite.metrics).toEqual(memory.metrics);
  });

  it("refuses an unknown store", async () => {
    await expect(main(["--benchmarks", "holdout", "--store", "postgres", "--out", scratch()], { env: {} })).rejects.toThrow(
      /Unknown --store "postgres"/
    );
  });
});
