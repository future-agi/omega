import type {
  DurableRunController,
  DurableRunRecord,
  DurableRunStore,
  DurableRunWorker,
} from "@omega/core";
import { printableLine } from "./chat/terminal-text-sanitizer.js";
import { CLI_VENDOR_PROVIDER_KINDS } from "./cli-model-providers.js";
import { wordToCopy } from "./copy-line.js";
import { maskEchoedSpan } from "./environment-variable-name.js";
import { shellWord, withoutFlag } from "./worker-exit-code.js";

/**
 * `omega worker` leaves a queued run alone when it has no provider for the run's model: claiming it could only fail it for
 * good, while another worker on the same store may serve it. The queue the controller reads is the store's list without
 * those runs, and stderr says what is missing and the command that serves it: at once for the first runs of a model, and in
 * one line for each later one that has waited a minute, so that a run another worker takes makes no line.
 *
 * What a script sees stays as it was when such a run was claimed and failed: a run the worker would have claimed within
 * `--max-runs` still makes the exit code 2, and a worker with nothing else to do stops where it stopped, `--watch` with
 * `--max-runs` included. A run beyond `--max-runs` is neither named nor counted.
 */
export function passOverUnservedRuns(input: {
  readonly store: DurableRunStore;
  readonly controller: DurableRunController;
  readonly worker: DurableRunWorker;
  /** The ids of the worker's providers: a run is served by the provider whose id is its `model`. */
  readonly serves: readonly string[];
  readonly argv: readonly string[];
  readonly writeErr: (text: string) => void;
  /** How long a run waits before it is named, when its model was named already (60,000 ms). */
  readonly nameAfterMs?: number;
}): { readonly stillWaiting: () => Promise<readonly string[]> } {
  const { store, controller, worker } = input;
  const serves = (run: DurableRunRecord) => input.serves.includes(run.agent.model);
  const list = store.list.bind(store);
  const claimNext = controller.claimNext.bind(controller);
  const passed = new Map<string, number>(); // when it was first passed over
  const named = new Set<string>(),
    models = new Set<string>();
  let claimed = 0;

  controller.claimNext = async (options) => {
    const run = await claimNext(options);
    if (run !== undefined) claimed += 1;
    return run;
  };
  store.list = async (status) => {
    const runs = await list(status);
    if (status !== "queued") return runs;
    const due = runs.filter((run) => !retryLater(run));
    const slots = worker.maxRuns === undefined ? due.length : worker.maxRuns - claimed;
    const left = due.slice(0, slots).filter((run) => !serves(run));
    const now = Date.now();
    for (const run of left) if (!passed.has(run.id)) passed.set(run.id, now);
    const later = left.filter(
      (run) =>
        !named.has(run.id) &&
        models.has(run.agent.model) &&
        now - passed.get(run.id)! >= (input.nameAfterMs ?? 60_000),
    );
    for (const run of later) {
      named.add(run.id);
      input.writeErr(
        `omega worker: queued run ${run.id} needs model '${shownModel(run.agent.model)}', too. It stays queued.\n`,
      );
    }
    for (const model of new Set(left.map((run) => run.agent.model))) {
      if (models.has(model)) continue;
      models.add(model);
      const runIds = left.filter((run) => run.agent.model === model).map((run) => run.id);
      for (const id of runIds) named.add(id);
      input.writeErr(
        unservedRunLines({ runIds, model, serves: input.serves, argv: input.argv }).join("\n") +
          "\n",
      );
    }
    // Every run it may still take is one it passed over: stop at this poll instead of watching a queue it cannot drain.
    if (worker.maxRuns !== undefined && slots > 0 && left.length >= slots && !due.some(serves)) {
      Object.assign(worker, { idleTimeoutMs: 0 });
    }
    return runs.filter(serves);
  };

  return {
    stillWaiting: async () => {
      if (passed.size === 0) return [];
      const queued = await list("queued").catch(() => undefined);
      return queued === undefined
        ? [...passed.keys()]
        : queued.filter((run) => passed.has(run.id)).map((run) => run.id);
    },
  };
}

/** What stderr says about runs of one model that this worker leaves in the queue. */
export function unservedRunLines(input: {
  readonly runIds: readonly string[];
  readonly model: string;
  readonly serves: readonly string[];
  readonly argv: readonly string[];
}): string[] {
  const one = input.runIds.length === 1;
  const named = input.model === "echo" || vendorOf(input.model) !== undefined;
  const command = workerCommandFor(input.model, input.argv);
  return [
    `omega worker: ${one ? `queued run ${input.runIds[0]} needs` : `${input.runIds.length} queued runs need`} model '${shownModel(input.model)}', ` +
      `and this worker has no provider for it (it serves ${input.serves.map((id) => maskEchoedSpan(id)).join(", ")}). ${one ? "The run stays" : "The runs stay"} queued.`,
    command === undefined
      ? `To run ${one ? "it" : "them"}, start omega worker with a provider for that model. Its name cannot stand in a command as it is, so none is shown.`
      : `To run ${one ? "it" : "them"}: ${command}`,
    ...(named
      ? []
      : [
          "Set --provider to the provider that serves the model. For your own endpoint, use --provider chat-completions --base-url <url>, with its key in OMEGA_MODEL_API_KEY.",
        ]),
    ...(input.argv.includes("--backend")
      ? ["omega worker does not read --backend: --provider names its provider."]
      : []),
  ];
}

const PROVIDER_FLAGS = [
  "--provider",
  "--base-url",
  "--api-key-env",
  "--service-account",
  "--project",
  "--location",
];

/**
 * The command of a worker that serves `model`: this worker's own flags with the provider and the model changed. A
 * `vendor:model` id names its provider, and `--provider-id` registers it under the whole id. For any other id a worker with
 * a real provider keeps that provider, and an echo worker gets a `<kind>` to fill in. The built-in `echo` model is what a
 * worker without `--provider` serves.
 *
 * A project gives the model, and a person pastes the command whole. So there is none, undefined, for a name that a shell
 * could read as something else, and for one that is masked where it is shown.
 */
export function workerCommandFor(model: string, argv: readonly string[]): string | undefined {
  const echo = model === "echo";
  const vendor = vendorOf(model);
  const name = vendor === undefined ? model : model.slice(vendor.length + 1);
  if (maskEchoedSpan(model) !== model || [model, name].some((word) => wordToCopy(word, "") === ""))
    return undefined;
  const kind = argv[argv.indexOf("--provider") + 1];
  const keepsProvider =
    !echo &&
    vendor === undefined &&
    argv.includes("--provider") &&
    kind !== undefined &&
    kind !== "echo";
  const dropped = [
    "--backend",
    "--model",
    "--provider-id",
    ...(keepsProvider ? [] : PROVIDER_FLAGS),
  ];
  const kept = dropped.reduce<readonly string[]>(withoutFlag, argv);
  return [
    "omega worker",
    ...kept.filter((arg) => arg !== "--json").map(shellWord),
    ...(keepsProvider || echo ? [] : [`--provider ${vendor ?? "<kind>"}`]),
    ...(echo
      ? []
      : vendor === undefined
        ? [`--model ${wordToCopy(name, "MODEL")}`]
        : [`--model ${wordToCopy(name, "MODEL")} --provider-id ${wordToCopy(model, "MODEL")}`]),
  ].join(" ");
}

/** The name in a sentence: masked, on one line, and with nothing in it that a terminal acts on. */
function shownModel(model: string): string {
  return printableLine(maskEchoedSpan(model));
}

/** The `--provider` kind a `vendor:model` id names, when it is one. `qwen3:8b` names none. */
function vendorOf(model: string): string | undefined {
  const vendor = /^([a-z][a-z0-9-]*):./u.exec(model)?.[1];
  return vendor !== undefined &&
    ["anthropic", "vertex", ...(CLI_VENDOR_PROVIDER_KINDS as readonly string[])].includes(vendor)
    ? vendor
    : undefined;
}

/** A queued run waiting for its next attempt (runs.ts `retryDeferred`): no worker claims it yet. */
function retryLater(run: DurableRunRecord): boolean {
  const metadata = run.metadata;
  const retry =
    metadata !== undefined && Object.hasOwn(metadata, "durableRunRetry")
      ? metadata.durableRunRetry
      : undefined;
  if (typeof retry !== "object" || retry === null || !Object.hasOwn(retry, "notBefore"))
    return false;
  const notBefore = (retry as { readonly notBefore?: unknown }).notBefore;
  return typeof notBefore !== "string" || !(Date.parse(notBefore) <= Date.now());
}
