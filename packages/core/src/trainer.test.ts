import { describe, expect, it, vi } from "vitest";
import {
  EchoOmegaTrainer,
  OMEGA_ECHO_TRAINER_ID,
  OMEGA_OPENAI_FINETUNE_TRAINER_ID,
  OMEGA_TRAINER_PROTOCOL,
  OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL,
  OpenAiFineTuneTrainer,
  createOmegaWeakTaskTrainingCohort,
  isOmegaTrainerResult,
  omegaTrainerResultToJson,
  parseOmegaTrainerResult,
  weakTaskCohortToTrainingExport,
  type OmegaFetchLike,
  type OmegaFetchLikeInit,
  type OmegaFetchLikeResponse,
  type OmegaWeakTaskDatasetRow
} from "./index.js";

let counter = 0;
function datasetRow(over: Partial<OmegaWeakTaskDatasetRow> = {}): OmegaWeakTaskDatasetRow {
  counter += 1;
  const n = counter;
  return {
    protocol: OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL,
    rowId: `row-${n}`,
    fingerprint: `fp-${n}`,
    createdAt: `2026-06-02T00:00:${String(n % 60).padStart(2, "0")}.000Z`,
    capability: "code.repair",
    judgeKind: "correctness",
    taskInput: `task ${n}`,
    correction: `fix ${n}`,
    failedJudge: { kind: "correctness", reason: "wrong output" },
    evidenceRefs: [],
    sourceExperienceId: `exp-${n}`,
    ...over
  };
}

/** Build a small but real cohort + JSONL from the actual spine, so the trainer consumes the real shape. */
function sampleTrainingJsonl(): { jsonl: string; cohort: ReturnType<typeof createOmegaWeakTaskTrainingCohort> } {
  const rows = Array.from({ length: 6 }, () => datasetRow());
  const cohort = createOmegaWeakTaskTrainingCohort({ rows, policy: { minRowsPerCapability: 5, minTotalRows: 6 } });
  const exported = weakTaskCohortToTrainingExport(cohort, rows);
  return { jsonl: exported.jsonl, cohort };
}

function jsonResponse(body: unknown, status = 200): OmegaFetchLikeResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body)
  };
}

function errorResponse(status: number, body: string): OmegaFetchLikeResponse {
  return {
    ok: false,
    status,
    json: async () => JSON.parse(body),
    text: async () => body
  };
}

describe("EchoOmegaTrainer", () => {
  it("is deterministic: same jsonl + baseModel -> same candidate id (across instances, ignoring `at`)", async () => {
    const { jsonl } = sampleTrainingJsonl();
    const a = await new EchoOmegaTrainer({ at: "2026-06-02T00:00:00.000Z" }).train({ jsonl, baseModel: "omega-base-1" });
    const b = await new EchoOmegaTrainer({ at: "2030-01-01T00:00:00.000Z" }).train({ jsonl, baseModel: "omega-base-1" });
    expect(a.candidateModelId).toBe(b.candidateModelId);
    expect(a.trainerId).toBe(OMEGA_ECHO_TRAINER_ID);
    expect(a.protocol).toBe(OMEGA_TRAINER_PROTOCOL);
    expect(a.baseModel).toBe("omega-base-1");
    expect(a.candidateModelId.startsWith("omega-base-1:omega-echo-")).toBe(true);
    expect(isOmegaTrainerResult(a)).toBe(true);
  });

  it("produces different candidate ids for different jsonl or different base model", async () => {
    const { jsonl } = sampleTrainingJsonl();
    const trainer = new EchoOmegaTrainer();
    const base = await trainer.train({ jsonl, baseModel: "omega-base-1" });
    const otherJsonl = await trainer.train({ jsonl: jsonl + "\nextra", baseModel: "omega-base-1" });
    const otherModel = await trainer.train({ jsonl, baseModel: "omega-base-2" });
    expect(base.candidateModelId).not.toBe(otherJsonl.candidateModelId);
    expect(base.candidateModelId).not.toBe(otherModel.candidateModelId);
  });

  it("counts examples, carries cohort provenance, and marks itself synthetic/succeeded", async () => {
    const { jsonl, cohort } = sampleTrainingJsonl();
    const result = await new EchoOmegaTrainer().train({ jsonl, baseModel: "omega-base-1", cohort });
    expect(result.metadata?.exampleCount).toBe(6);
    expect(result.metadata?.synthetic).toBe(true);
    expect(result.metadata?.status).toBe("succeeded");
    expect(result.metadata?.cohortId).toBe(cohort.cohortId);
    expect(parseOmegaTrainerResult(omegaTrainerResultToJson(result)).candidateModelId).toBe(result.candidateModelId);
  });

  it("rejects empty jsonl and empty base model", async () => {
    const trainer = new EchoOmegaTrainer();
    await expect(trainer.train({ jsonl: "   ", baseModel: "omega-base-1" })).rejects.toThrow(/jsonl/i);
    await expect(trainer.train({ jsonl: "{}", baseModel: "" })).rejects.toThrow(/baseModel/i);
  });
});

describe("OpenAiFineTuneTrainer", () => {
  it("uploads the jsonl, creates a job referencing the file, and returns the trained model id when resolved", async () => {
    const { jsonl } = sampleTrainingJsonl();
    const calls: Array<{ url: string; init?: OmegaFetchLikeInit }> = [];
    const fetchMock: OmegaFetchLike = async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith("/v1/files")) {
        return jsonResponse({ id: "file-abc", purpose: "fine-tune" });
      }
      if (url.endsWith("/v1/fine_tuning/jobs")) {
        return jsonResponse({ id: "ftjob-123", status: "succeeded", fine_tuned_model: "ft:omega-base-1:abc123" });
      }
      throw new Error(`unexpected url ${url}`);
    };

    const trainer = new OpenAiFineTuneTrainer({ fetch: fetchMock, apiKey: "test-key", at: "2026-06-02T00:00:00.000Z" });
    const result = await trainer.train({ jsonl, baseModel: "omega-base-1" });

    // Two calls: upload then create-job.
    expect(calls.map((c) => c.url)).toEqual([
      "https://api.openai.com/v1/files",
      "https://api.openai.com/v1/fine_tuning/jobs"
    ]);

    // The upload is the multipart/form-data the Files API takes: a `purpose` field and a `file` part.
    const uploadBody = calls[0]!.init!.body;
    expect(uploadBody).toBeInstanceOf(FormData);
    const form = uploadBody as FormData;
    expect(form.get("purpose")).toBe("fine-tune");
    const filePart = form.get("file");
    expect(filePart).toBeInstanceOf(Blob);
    expect((filePart as File).name).toBe("training.jsonl");
    expect(await (filePart as Blob).text()).toBe(jsonl);
    // No content-type of our own: fetch sets the multipart boundary.
    expect(calls[0]!.init!.headers!["content-type"]).toBeUndefined();

    // The job references the uploaded file id + the base model.
    const jobBody = JSON.parse(calls[1]!.init!.body as string);
    expect(jobBody.training_file).toBe("file-abc");
    expect(jobBody.model).toBe("omega-base-1");

    // API key only ever comes from the injected config -> auth header.
    expect(calls[0]!.init!.headers!.authorization).toBe("Bearer test-key");

    expect(result.trainerId).toBe(OMEGA_OPENAI_FINETUNE_TRAINER_ID);
    expect(result.candidateModelId).toBe("ft:omega-base-1:abc123");
    expect(result.metadata?.status).toBe("succeeded");
    expect(result.metadata?.pending).toBe(false);
    expect(result.metadata?.jobId).toBe("ftjob-123");
    expect(result.metadata?.trainingFileId).toBe("file-abc");
  });

  describe("waitForCompletion", () => {
    function pollingFetch(states: Array<Record<string, unknown>>) {
      const calls: Array<{ url: string; init?: OmegaFetchLikeInit }> = [];
      let poll = 0;
      const fetchMock: OmegaFetchLike = async (url, init) => {
        calls.push({ url, init });
        if (url.endsWith("/v1/files")) return jsonResponse({ id: "file-p" });
        if (url.endsWith("/v1/fine_tuning/jobs")) return jsonResponse({ id: "ftjob-p", status: "validating_files", fine_tuned_model: null });
        if (url.endsWith("/v1/fine_tuning/jobs/ftjob-p")) return jsonResponse({ id: "ftjob-p", ...states[Math.min(poll++, states.length - 1)] });
        throw new Error(`unexpected url ${url}`);
      };
      return { calls, fetchMock };
    }
    function fakeClock() {
      let now = 0;
      const sleeps: number[] = [];
      return { sleeps, now: () => now, sleep: async (ms: number) => { sleeps.push(ms); now += ms; } };
    }

    it("polls the job until it succeeds and returns the trained model", async () => {
      const { calls, fetchMock } = pollingFetch([
        { status: "running", fine_tuned_model: null },
        { status: "succeeded", fine_tuned_model: "ft:gpt-4o-mini:org::abc" }
      ]);
      const clock = fakeClock();
      const trainer = new OpenAiFineTuneTrainer({
        fetch: fetchMock, apiKey: "k", waitForCompletion: { intervalMs: 5_000 }, sleep: clock.sleep, now: clock.now
      });
      const result = await trainer.train({ jsonl: sampleTrainingJsonl().jsonl, baseModel: "gpt-4o-mini" });
      expect(calls.slice(2).map((c) => [c.url, c.init?.method])).toEqual([
        ["https://api.openai.com/v1/fine_tuning/jobs/ftjob-p", "GET"],
        ["https://api.openai.com/v1/fine_tuning/jobs/ftjob-p", "GET"]
      ]);
      expect(calls[2]!.init!.headers!.authorization).toBe("Bearer k");
      expect(clock.sleeps).toEqual([5_000, 5_000]);
      expect(result.candidateModelId).toBe("ft:gpt-4o-mini:org::abc");
      expect(result.metadata).toMatchObject({ status: "succeeded", pending: false, providerStatus: "succeeded", jobId: "ftjob-p" });
    });

    it("throws when the job ends failed or cancelled", async () => {
      const { fetchMock } = pollingFetch([{ status: "failed", error: { message: "invalid training file" } }]);
      const clock = fakeClock();
      const trainer = new OpenAiFineTuneTrainer({ fetch: fetchMock, waitForCompletion: true, sleep: clock.sleep, now: clock.now });
      await expect(trainer.train({ jsonl: sampleTrainingJsonl().jsonl, baseModel: "gpt-4o-mini" }))
        .rejects.toThrow(/ftjob-p ended failed: invalid training file/);
    });

    it("returns the pending result, marked waitTimedOut, when the job outlives timeoutMs", async () => {
      const { fetchMock } = pollingFetch([{ status: "running", fine_tuned_model: null }]);
      const clock = fakeClock();
      const trainer = new OpenAiFineTuneTrainer({
        fetch: fetchMock, waitForCompletion: { intervalMs: 1_000, timeoutMs: 3_000 }, sleep: clock.sleep, now: clock.now
      });
      const result = await trainer.train({ jsonl: sampleTrainingJsonl().jsonl, baseModel: "gpt-4o-mini" });
      expect(clock.sleeps).toEqual([1_000, 1_000, 1_000]);
      expect(result.candidateModelId).toBe("ftjob-p");
      expect(result.metadata).toMatchObject({ status: "pending", pending: true, providerStatus: "running", waitTimedOut: true });
    });

    it("stops waiting when its signal aborts", async () => {
      const { fetchMock } = pollingFetch([{ status: "running", fine_tuned_model: null }]);
      const controller = new AbortController();
      const trainer = new OpenAiFineTuneTrainer({
        fetch: fetchMock,
        waitForCompletion: { signal: controller.signal },
        sleep: async () => { controller.abort(new Error("stop waiting")); }
      });
      await expect(trainer.train({ jsonl: sampleTrainingJsonl().jsonl, baseModel: "gpt-4o-mini" })).rejects.toThrow(/stop waiting/);
    });
  });

  it("falls back to the job id and marks pending when the model is not yet trained (async reality)", async () => {
    const { jsonl } = sampleTrainingJsonl();
    const fetchMock: OmegaFetchLike = async (url) => {
      if (url.endsWith("/v1/files")) return jsonResponse({ id: "file-xyz" });
      // Freshly created job: fine_tuned_model is null, status is still validating.
      return jsonResponse({ id: "ftjob-999", status: "validating_files", fine_tuned_model: null });
    };
    const trainer = new OpenAiFineTuneTrainer({ fetch: fetchMock });
    const result = await trainer.train({ jsonl, baseModel: "omega-base-1" });
    expect(result.candidateModelId).toBe("ftjob-999");
    expect(result.metadata?.pending).toBe(true);
    expect(result.metadata?.status).toBe("pending");
    expect(result.metadata?.providerStatus).toBe("validating_files");
  });

  it("throws a descriptive error on a non-2xx response (error path)", async () => {
    const { jsonl } = sampleTrainingJsonl();
    const fetchMock: OmegaFetchLike = async () =>
      errorResponse(401, JSON.stringify({ error: { message: "invalid api key" } }));
    const trainer = new OpenAiFineTuneTrainer({ fetch: fetchMock, apiKey: "bad-key" });
    await expect(trainer.train({ jsonl, baseModel: "omega-base-1" })).rejects.toThrow(/file upload failed with status 401/i);
  });

  it("throws when the job response has no job id", async () => {
    const { jsonl } = sampleTrainingJsonl();
    const fetchMock: OmegaFetchLike = async (url) => {
      if (url.endsWith("/v1/files")) return jsonResponse({ id: "file-1" });
      return jsonResponse({ status: "queued" }); // no id
    };
    const trainer = new OpenAiFineTuneTrainer({ fetch: fetchMock });
    await expect(trainer.train({ jsonl, baseModel: "omega-base-1" })).rejects.toThrow(/job id/i);
  });

  it("requires an injected fetch client (never reads the network implicitly)", () => {
    // @ts-expect-error intentionally omitting fetch to prove it is required
    expect(() => new OpenAiFineTuneTrainer({ apiKey: "k" })).toThrow(/fetch/i);
  });

  it("does not call the fetch client when inputs are invalid (no network on bad input)", async () => {
    const fetchMock = vi.fn<OmegaFetchLike>(async () => jsonResponse({ id: "x" }));
    const trainer = new OpenAiFineTuneTrainer({ fetch: fetchMock });
    await expect(trainer.train({ jsonl: "", baseModel: "omega-base-1" })).rejects.toThrow(/jsonl/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
