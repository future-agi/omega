// The host's model policy, applied where the project's code runs: one concern. The process that starts the worker may
// refuse models (the omega CLI passes the check of the managed settings file). The worker cannot read that policy: its
// environment has none of the host's OMEGA_MANAGED_ variables. So before each run and each try it asks the host about
// every model the project's registries list, and every model a listed router or fallback list can send to. A refused
// model then answers each call with the host's words and sends nothing. Asked per run, so a rule that changes applies to
// a server that is already running. While the host has no policy, no provider is looked at; while no model is refused, no
// registry is touched.
//
// Runs share the registries, and two of them can ask at the same time. So an answer only changes the models it was
// asked about: a run never lifts the refusal of a model it did not know of.

import {
  OMEGA_MODEL_PROVIDER_PHYSICAL_MAP,
  type ModelProvider,
  type ProviderRegistry,
  wrappedProviderForDetection,
} from "@omega/core";
import { isOmegaAgentWorkflow } from "../chat/omega-agent-admission.js";
import type { StudioWorkflowFixture } from "../server.js";

/**
 * A model as its provider is registered: the id agents name, and what its requests name and who pays for them when the
 * provider says so.
 */
export type StudioServedModel = Pick<
  ModelProvider,
  "id" | "requestModel" | "route" | "billingSource"
>;
/** Why the host refuses a model, or undefined when it may be used. */
export interface StudioModelRefusal {
  (model: StudioServedModel): string | undefined;
  /** False while the host has no policy: then no model is looked at or asked about. */
  readonly inForce?: () => boolean;
  /** Told after each load of the project why models it registers are refused, each reason once; not called for none. */
  readonly onLoaded?: (reasons: readonly string[]) => void;
}
/** The host's answers over the worker's channel, in the order asked: null permits, and null for all is no policy. */
export type AskModelRefusals = (
  models: readonly StudioServedModel[],
) => Promise<readonly (string | null)[] | null>;

type Registry = Pick<ProviderRegistry, "get" | "list">;
interface Refusal {
  readonly why: string;
  /** Which question got this answer; the answer to an earlier one does not lift it. */
  readonly question: number;
}
interface Gate {
  readonly get: Registry["get"];
  readonly refused: Map<string, Refusal>;
}
const gates = new WeakMap<Registry, Gate>();
let questions = 0;

/** What the host is asked with `modelRefusals`, answered from its check. */
export function modelRefusalAnswers(
  refusal: StudioModelRefusal | undefined,
  models: readonly StudioServedModel[],
): readonly (string | null)[] | null {
  if (refusal === undefined || refusal.inForce?.() === false) return null;
  return models.map((model) => refusal(model) ?? null);
}

/**
 * Asks the host about every registered model and about `selected` (one a run or a try names, which may be registered
 * later), and gates the registries by the answers. Returns why `selected` is refused, if it is.
 */
export async function applyModelPolicy(
  fixtures: Iterable<StudioWorkflowFixture>,
  selected: string | undefined,
  ask: AskModelRefusals,
): Promise<string | undefined> {
  const registries = new Set<Registry>();
  for (const fixture of fixtures) {
    const app = fixtureApp(fixture);
    for (const registry of fixtureRegistries(fixture)) registries.add(registry);
    // An Omega Agents entry builds its handle inside each run, so its adapter asks then.
    if (app !== undefined && isOmegaAgentWorkflow(fixture.workflow))
      app.modelRefusal = async (id) => (await ask([{ id }]))?.[0] ?? undefined;
  }
  let question = (questions += 1);
  if ((await ask([])) === null) {
    for (const registry of registries)
      for (const id of [...(gates.get(registry)?.refused.keys() ?? [])])
        settle(registry, id, undefined, question);
    return undefined;
  }
  const served = [...registries].flatMap((registry) =>
    registry.list().map((id) => servedModel(registry, id)),
  );
  question = questions += 1;
  const answers = await ask([
    ...served.flatMap(({ models }) => models),
    ...(selected === undefined ? [] : [{ id: selected }]),
  ]);
  const refusals = refusalsOf(served, answers);
  served.forEach(({ registry, id }, index) => settle(registry, id, refusals[index], question));
  if (selected === undefined) return undefined;
  const named = answers?.at(-1) ?? undefined;
  // By what was listed when it was asked: another run may have registered the model since.
  for (const registry of registries)
    if (!served.some((model) => model.registry === registry && model.id === selected))
      settle(registry, selected, named, question);
  const listed = refusals.filter((_why, index) => served[index]?.id === selected);
  return listed.length === 0 ? named : listed.find((why) => why !== undefined);
}

/**
 * Why the host refuses the models these entries register now, each reason once: a start and a reload name them before a
 * run does. It changes no registry; each run asks for itself.
 */
export async function registeredModelRefusals(
  fixtures: Iterable<StudioWorkflowFixture>,
  ask: AskModelRefusals,
): Promise<readonly string[]> {
  if ((await ask([])) === null) return [];
  const served = [...new Set([...fixtures].flatMap(fixtureRegistries))].flatMap((registry) =>
    registry.list().map((id) => servedModel(registry, id)),
  );
  const refusals = refusalsOf(served, await ask(served.flatMap(({ models }) => models)));
  return [...new Set(refusals.filter((why) => why !== undefined))];
}

type FixtureApp = {
  providers?: Registry;
  runtime?: { providers?: Registry };
  modelRefusal?: (id: string) => Promise<string | undefined>;
};
const fixtureApp = (fixture: StudioWorkflowFixture) => fixture.app as FixtureApp | undefined;

/** The registries an entry's runs take their models from. */
function fixtureRegistries(fixture: StudioWorkflowFixture): readonly Registry[] {
  const app = fixtureApp(fixture);
  const runner = fixture.runnerOptions?.runtime as { readonly providers?: Registry } | undefined;
  return [app?.providers, app?.runtime?.providers, runner?.providers].filter(
    (registry): registry is Registry =>
      typeof registry?.list === "function" && typeof registry.get === "function",
  );
}

/** Why each of `served` is refused by the host's answers, which come in the order of their models. */
function refusalsOf(
  served: readonly Served[],
  answers: readonly (string | null)[] | null,
): readonly (string | undefined)[] {
  let next = 0;
  // One refused model refuses the wrapper it is in: only the wrapper knows which one a call goes to.
  return served.map(({ models, unreadable }) => {
    if (answers === null) return undefined; // the policy went away since
    const words = answers.slice(next, (next += models.length));
    return words.find((why) => typeof why === "string") ?? unreadable;
  });
}

/** A listed model with what the host is asked about it. */
interface Served {
  readonly registry: Registry;
  readonly id: string;
  /** The model itself, then each model in it when it is a router, a fallback list or another wrapper. */
  readonly models: readonly StudioServedModel[];
  /** Why it is refused whatever the host answers: it does not say which models are in it. */
  readonly unreadable?: string;
}

function servedModel(registry: Registry, id: string): Served {
  let provider: ModelProvider;
  try {
    provider = (gates.get(registry)?.get ?? registry.get.bind(registry))(id);
  } catch {
    return { registry, id, models: [{ id }] }; // the project cannot build it (a key not set): judged by its id alone
  }
  const found: StudioServedModel[] = [];
  const seen = new Set<ModelProvider>();
  // A wrapper hands each provider in it to the function it is given; this one only takes note.
  const look = (model: ModelProvider, name: string): ModelProvider => {
    if (seen.has(model)) return model;
    seen.add(model);
    const { requestModel, route, billingSource } = model;
    if (typeof name !== "string" && requestModel === undefined && route === undefined)
      throw new Error("a provider without an id or a requested model");
    found.push({
      id: name,
      ...(requestModel === undefined ? {} : { requestModel }),
      ...(route === undefined ? {} : { route }),
      ...(billingSource === undefined ? {} : { billingSource }),
    });
    model[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]?.((inner) => look(inner, inner.id));
    // A budget over a layer with its own `generate` lists nothing; Omega's wrappers record what they wrap.
    const wrapped = wrappedProviderForDetection(model) as ModelProvider | undefined;
    if (wrapped !== undefined) look(wrapped, wrapped.id);
    return model;
  };
  try {
    look(provider, id);
  } catch {
    const unreadable = `Model "${id}" is refused: the model policy cannot tell which models it uses.`;
    return { registry, id, models: found, unreadable };
  }
  // A fallback list has the id of its first model, which says more: what it requests.
  const says = (model: StudioServedModel) => (model.requestModel ?? model.route) !== undefined;
  const models = found.filter(
    (model) => says(model) || !found.some((other) => other.id === model.id && says(other)),
  );
  return { registry, id, models };
}

/** Records the answer to `question` about one model, unless a later question already had it refused. */
function settle(registry: Registry, id: string, why: string | undefined, question: number): void {
  const refused = gates.get(registry)?.refused;
  if ((refused?.get(id)?.question ?? 0) > question) return;
  if (why === undefined) refused?.delete(id);
  else gate(registry).set(id, { why, question });
}

/** The refused ids of a registry whose `get` answers them with a refusing provider. */
function gate(registry: Registry): Map<string, Refusal> {
  const known = gates.get(registry);
  if (known !== undefined) return known.refused;
  const get = registry.get.bind(registry);
  const refused = new Map<string, Refusal>();
  registry.get = (id) => {
    const why = refused.get(id)?.why;
    return why === undefined
      ? get(id)
      : { id, supports: supportsOf(get, id), generate: () => Promise.reject(new Error(why)) };
  };
  gates.set(registry, { get, refused });
  return refused;
}

function supportsOf(get: Registry["get"], id: string): ModelProvider["supports"] {
  try {
    return get(id).supports;
  } catch {
    return ["text"];
  }
}
