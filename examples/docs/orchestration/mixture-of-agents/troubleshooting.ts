// Reproduce four mixture failures without an API key or a network call.
import { agent, createMixtureOfAgents, createOmega, MixtureOfAgentsError, type OmegaAppRunOptions, type RunOutput } from "@omega/core";
import { functionModel } from "@omega/core/testing";

const task = "Review the plan.";
type Intercept = (id: string, run: () => Promise<RunOutput>) => Promise<RunOutput>;

function fixture(intercept?: Intercept) {
  const model = functionModel({
    respond: ({ agent: { id } }) => (id === "critic" ? new Error("Critic is down.") : `${id} ok`)
  });
  const app = createOmega({
    agents: ["analyst", "critic", "editor"].map((id) =>
      agent({ id, name: id, instructions: "Answer.", model: model.id })
    ),
    providers: [model]
  });
  return {
    app: intercept === undefined ? app : {
      run: (id: string, input: string, options?: OmegaAppRunOptions) => intercept(id, () => app.run(id, input, options))
    },
    proposers: ["analyst", "critic"],
    aggregator: "editor"
  };
}

const describe = (error: unknown) =>
  error instanceof Error ? { name: error.name, message: error.message } : undefined;

async function capture(run: Promise<unknown>) {
  try {
    await run;
  } catch (error) {
    if (!(error instanceof MixtureOfAgentsError)) throw error;
    return {
      message: error.message,
      stage: error.stage,
      layer: error.layer,
      aborted: error.aborted,
      cause: describe(error.cause),
      failures: error.failures.map(({ layer, agentId, error }) => ({ layer, agentId, ...describe(error) }))
    };
  }
  throw new Error("Expected a MixtureOfAgentsError.");
}

export async function main() {
  const quorum = await capture(createMixtureOfAgents({ ...fixture(), minAnswers: 2 }).run(task));

  // This adapter ignores cancellation and does not complete. The mixture stops waiting.
  const slow = fixture(() => new Promise<RunOutput>(() => {}));
  const timeout = await capture(createMixtureOfAgents({ ...slow, proposers: ["analyst"], timeoutMs: 5 }).run(task));

  // Simulate a run output with text cut off by the context window.
  const cutoff = fixture(async (_id, run) => ({ ...await run(), truncated: true }));
  const incomplete = await capture(createMixtureOfAgents({ ...cutoff, proposers: ["analyst"] }).run(task));

  const controller = new AbortController();
  const cancelled = fixture(async () => {
    controller.abort(new Error("Cancelled by the user."));
    throw new Error("Participant did not finish.");
  });
  const abort = await capture(createMixtureOfAgents({ ...cancelled, maxConcurrency: 1 })
    .run(task, { signal: controller.signal }));

  return { quorum, timeout, incomplete, abort };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
