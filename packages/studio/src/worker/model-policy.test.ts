// The host's model policy in the worker: which providers answer once the host refused a model. Deterministic: scripted models.
import { describe, expect, it } from "vitest";
import {
  createOmega,
  createProviderFailover,
  createRetryingModelProvider,
  createScopedSpendBudgetedModelProvider,
  createSpendBudgetedModelProvider,
  createSpendBudgetLedger,
  modelRouter,
  OMEGA_MODEL_PROVIDER_PHYSICAL_MAP,
  ProviderRegistry,
  withModelFallback,
  withModelFallbacks,
  withToolChoiceNoneRecovery,
  type ModelProvider,
} from "@omega/core";
import { withCallBudget } from "@omega/core/testing";
import type { StudioWorkflowFixture } from "../server.js";
import {
  applyModelPolicy,
  modelRefusalAnswers,
  registeredModelRefusals,
  type AskModelRefusals,
  type StudioServedModel,
} from "./model-policy.js";

const calls: string[] = [];
const model = (id: string, requestModel?: string): ModelProvider => ({
  id,
  supports: ["text"],
  ...(requestModel === undefined ? {} : { requestModel }),
  generate: async () => {
    calls.push(id);
    return { content: "ok" };
  },
});
const fixture = (app: unknown) =>
  ({
    workflow: { id: "w", name: "W", nodes: [], edges: [] },
    app,
  }) as unknown as StudioWorkflowFixture;
const refuse =
  (...ids: string[]): AskModelRefusals =>
  async (models) =>
    models.map(({ id }) => (ids.includes(id) ? `${id} is refused` : null));

describe("applyModelPolicy", () => {
  it("makes a refused model fail with the host's words and leaves the others", async () => {
    calls.length = 0;
    const app = createOmega({
      providers: [model("a:x"), model("a:y")],
      agents: [
        { id: "x", name: "X", instructions: "x", model: "a:x", tools: [] },
        { id: "y", name: "Y", instructions: "y", model: "a:y", tools: [] },
      ],
    });
    await applyModelPolicy([fixture(app)], undefined, refuse("a:x"));
    await expect(app.run("x", "hi")).rejects.toThrow("a:x is refused");
    expect((await app.run("y", "hi")).content).toBe("ok");
    expect(calls).toEqual(["a:y"]);
    await applyModelPolicy([fixture(app)], undefined, refuse());
    expect((await app.run("x", "hi")).content).toBe("ok"); // the rule was removed
  });

  it("tells the host what each provider requests, also after an earlier refusal", async () => {
    const asked: (readonly StudioServedModel[])[] = [];
    const providers = new ProviderRegistry().register(model("house", "gpt-5"));
    const ask: AskModelRefusals = async (models) => {
      asked.push(models);
      return models.map(() => "no");
    };
    const route = { providerId: "openai", modelId: "gpt-5", endpointId: "e" };
    const billingSource = "managed" as const;
    const runner = new ProviderRegistry().register({ ...model("routed"), route, billingSource });
    const fixtures = [
      fixture({ providers }),
      fixture({ runtime: { providers } }),
      {
        ...fixture(undefined),
        runnerOptions: { runtime: { providers: runner } },
      } as unknown as StudioWorkflowFixture,
    ];
    const models = [
      { id: "house", requestModel: "gpt-5" },
      { id: "routed", route, billingSource },
    ];
    for (let round = 0; round < 2; round += 1) await applyModelPolicy(fixtures, undefined, ask);
    expect(asked).toEqual([[], models, [], models]); // the empty question: is there a policy?
    await expect(runner.get("routed").generate({ messages: [] } as never)).rejects.toThrow("no");
  });

  it("keeps a run's refusal while a run that did not know the model gets its answer", async () => {
    calls.length = 0;
    const providers = new ProviderRegistry().register(model("a:x"));
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const asks: (readonly StudioServedModel[])[] = [];
    const plain = applyModelPolicy([fixture({ providers })], undefined, async (models) => {
      asks.push(models);
      if (models.length > 0) await held;
      return models.map(() => null);
    });
    await expect.poll(() => asks.length).toBe(2); // its models are named and its answer is on the way
    await applyModelPolicy([fixture({ providers })], "a:late", refuse("a:late", "a:x"));
    providers.register(model("a:late"));
    release();
    await plain;
    // "a:x" too: the plain run asked before the other did, so its answer is the older one.
    for (const id of ["a:late", "a:x"])
      await expect(providers.get(id).generate({ messages: [] } as never)).rejects.toThrow(
        `${id} is refused`,
      );
    expect(calls).toEqual([]);
  });

  it("lets a run use the model its own, newer answer permits", async () => {
    const providers = new ProviderRegistry().register(model("a:x"));
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let first = true;
    const slow = applyModelPolicy([fixture({ providers })], undefined, async (models) => {
      if (first) await held;
      first = false;
      return models.map(() => null);
    });
    await applyModelPolicy([fixture({ providers })], undefined, refuse("a:x"));
    release();
    await slow; // it asked about its models after the other run had its answer
    expect(await providers.get("a:x").generate({ messages: [] } as never)).toEqual({
      content: "ok",
    });
  });
  it("refuses the selected model that another run registered while the host was asked", async () => {
    const providers = new ProviderRegistry();
    await applyModelPolicy([fixture({ providers })], "a:late", async (models) => {
      if (models.length > 0) providers.register(model("a:late"));
      return refuse("a:late")(models);
    });
    await expect(providers.get("a:late").generate({ messages: [] } as never)).rejects.toThrow(
      "a:late is refused",
    );
  });

  it("judges by its id a model whose provider the project cannot build, and runs the others", async () => {
    class Lazy extends ProviderRegistry {
      override list() {
        return [...super.list(), "acme:unset"];
      }
      override get(id: string) {
        if (id === "acme:unset") throw new Error("ACME_KEY is not set");
        return super.get(id);
      }
    }
    const providers = new Lazy().register(model("a:x"));
    const asked: (readonly StudioServedModel[])[] = [];
    await applyModelPolicy([fixture({ providers })], undefined, async (models) => {
      asked.push(models);
      return refuse("acme:unset")(models);
    });
    expect(asked.at(-1)).toEqual([{ id: "a:x" }, { id: "acme:unset" }]);
    expect(await providers.get("a:x").generate({ messages: [] } as never)).toEqual({
      content: "ok",
    });
    await expect(providers.get("acme:unset").generate({ messages: [] } as never)).rejects.toThrow(
      "acme:unset is refused",
    );
  });

  it("looks at no provider while the host has no policy, and lifts what an earlier policy refused", async () => {
    calls.length = 0;
    const providers = new ProviderRegistry().register(model("a:x"));
    await applyModelPolicy([fixture({ providers })], undefined, refuse("a:x"));
    const looked: string[] = [];
    const list = providers.list.bind(providers);
    providers.list = () => {
      looked.push("list");
      return list();
    };
    const none: AskModelRefusals = async (models) => modelRefusalAnswers(undefined, models);
    expect(await applyModelPolicy([fixture({ providers })], "a:x", none)).toBeUndefined();
    expect(looked).toEqual([]);
    await providers.get("a:x").generate({ messages: [] } as never);
    expect(calls).toEqual(["a:x"]);
  });

  it("gives an Omega Agents entry the host's check, asked when its run asks", async () => {
    const app: { modelRefusal?: (id: string) => Promise<string | undefined> } = {};
    const entry = {
      ...fixture(app),
      workflow: { id: "w", nodes: [], edges: [], metadata: { studioAdapter: "omega-agent" } },
    } as unknown as StudioWorkflowFixture;
    let ask = refuse("a:x");
    await applyModelPolicy([entry], undefined, (models) => ask(models));
    expect(await app.modelRefusal?.("a:x")).toBe("a:x is refused");
    expect(await app.modelRefusal?.("a:y")).toBeUndefined();
    ask = async () => null;
    expect(await app.modelRefusal?.("a:x")).toBeUndefined();
  });

  it("refuses the selected model that is registered later, and says why", async () => {
    calls.length = 0;
    const providers = new ProviderRegistry();
    expect(await applyModelPolicy([fixture({ providers })], "a:late", refuse("a:late"))).toBe(
      "a:late is refused",
    );
    providers.register(model("a:late"));
    await expect(providers.get("a:late").generate({ messages: [] } as never)).rejects.toThrow(
      "a:late is refused",
    );
    expect(calls).toEqual([]);
    expect(await applyModelPolicy([fixture({ providers })], "a:late", refuse())).toBeUndefined();
    expect(providers.get("a:late").generate).toBeTypeOf("function");
  });

  it("touches no registry while no model is refused", async () => {
    const providers = new ProviderRegistry().register(model("a:x")),
      { get } = providers;
    await applyModelPolicy([fixture({ providers })], "a:x", refuse());
    expect(providers.get).toBe(get);
  });
});

describe("a provider made of other providers", () => {
  // What a spend budget asks of the provider it calls.
  const counted = (id: string): ModelProvider => ({
    ...model(id),
    honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: () => 1 },
  });
  const [open, blocked] = [counted("a:open"), counted("a:blocked")];
  const router = modelRouter({ id: "desk", providers: [open, blocked] });
  const layer = (inner: ModelProvider): ModelProvider =>
    Object.create(inner, { generate: { value: inner.generate.bind(inner) } });
  const price = { inputPerMillionUsd: 1, outputPerMillionUsd: 1 };
  const budget = (inner: ModelProvider) =>
    createSpendBudgetedModelProvider(
      inner,
      createSpendBudgetLedger({
        id: "desk",
        policy: { maxRunUsd: 50, priceTable: { "a:open": price, "a:blocked": price } },
      }),
    );
  const fallbacks = withModelFallbacks(open, [blocked]);
  const wrappers: [string, ModelProvider][] = [
    ["a router", router],
    ["a fallback list", fallbacks],
    ["a list of providers to try in turn", withModelFallback([open, blocked])],
    ["a failover", createProviderFailover({ providers: [open, blocked] })],
    ["a router inside a fallback list", withModelFallbacks(open, [router])],
    ["a router that retries", createRetryingModelProvider(router)],
    ["a layer over a router", layer(router)],
    ["a budget over a layer over a fallback list", budget(withToolChoiceNoneRecovery(fallbacks))],
    ["a budget over a call budget", budget(withCallBudget(fallbacks, { label: "test" }))],
    [
      "a budget over a project's own layer over a failover",
      budget(layer(createProviderFailover({ providers: [open, blocked] }))),
    ],
    ["a router under a scoped budget", createScopedSpendBudgetedModelProvider(router)],
  ];
  it.each(wrappers)(
    "%s is refused for one model in it, and runs without",
    async (_name, wrapper) => {
      calls.length = 0;
      const providers = new ProviderRegistry().register(wrapper).register(model("a:other"));
      const run = (id: string) => providers.get(id).generate({ messages: [] } as never);
      await applyModelPolicy([fixture({ providers })], undefined, refuse("a:blocked"));
      await expect(run(wrapper.id)).rejects.toThrow("a:blocked is refused");
      expect(calls).toEqual([]);
      expect((await run("a:other")).content).toBe("ok"); // the answers stay with their own model
      expect(
        await applyModelPolicy([fixture({ providers })], wrapper.id, refuse("a:blocked")),
      ).toBe("a:blocked is refused");
      await applyModelPolicy([fixture({ providers })], undefined, refuse("a:else"));
      expect((await run(wrapper.id)).content).toBe("ok");
      expect(calls).toEqual(["a:other", "a:open"]);
    },
  );
  it("is refused wherever the refused model stands in it, beside a selected model", async () => {
    const all = [model("a:one"), model("a:two"), model("a:three")];
    for (const { id } of all) {
      const providers = new ProviderRegistry()
        .register(modelRouter({ id: "desk", providers: all }))
        .register(model("a:other"));
      const apply = (selected: string, ...ids: string[]) =>
        applyModelPolicy([fixture({ providers })], selected, refuse(...ids));
      expect(await apply("a:other", id)).toBeUndefined();
      await expect(providers.get("desk").generate({ messages: [] } as never)).rejects.toThrow(
        `${id} is refused`,
      );
      expect(await apply("a:late", "a:late")).toBe("a:late is refused"); // not registered yet
      expect(await apply("a:late", id)).toBeUndefined();
    }
  });
  it("is asked about as itself and as each model in it", async () => {
    const asked: (readonly StudioServedModel[])[] = [];
    const route = { providerId: "openai", modelId: "gpt-5", endpointId: "e" };
    const house = model("house", "gpt-5-mini");
    const providers = new ProviderRegistry()
      .register(modelRouter({ id: "desk", providers: [house, { ...model("routed"), route }] }))
      // A fallback list has the id of its first model and does not say what that one requests.
      .register(withModelFallbacks(house, [model("a:late")]));
    await applyModelPolicy([fixture({ providers })], undefined, async (models) => {
      asked.push(models);
      return models.map(() => null);
    });
    const first = { id: "house", requestModel: "gpt-5-mini" };
    expect(asked.at(-1)).toEqual([
      { id: "desk" },
      first,
      { id: "routed", route },
      first,
      { id: "a:late" },
    ]);
  });
  it("is refused when it does not say which models are in it, and the others run", async () => {
    const closed: ModelProvider = {
      ...model("a:closed"),
      [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: () => {
        throw new Error("no");
      },
    };
    const itself: ModelProvider = {
      ...model("a:itself"),
      [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: (map) => map(itself),
    };
    // Neither an id nor a requested model: there is nothing to ask the host about.
    const unnamed = { supports: ["text"], generate: open.generate } as unknown as ModelProvider;
    const nameless: ModelProvider = {
      ...model("nameless"),
      [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: (map) => map(unnamed),
    };
    const providers = new ProviderRegistry().register(closed).register(itself).register(nameless);
    const run = (id: string) => providers.get(id).generate({ messages: [] } as never);
    await applyModelPolicy([fixture({ providers })], undefined, refuse());
    await expect(run("a:closed")).rejects.toThrow(
      'Model "a:closed" is refused: the model policy cannot tell which models it uses.',
    );
    expect((await run("a:itself")).content).toBe("ok");
    await expect(run("nameless")).rejects.toThrow("cannot tell which models it uses");
    await applyModelPolicy([fixture({ providers })], undefined, async () => null);
    expect((await run("a:closed")).content).toBe("ok");
    // The policy goes away between the two questions.
    const gone: AskModelRefusals = async (models) => (models.length === 0 ? [] : null);
    await applyModelPolicy([fixture({ providers })], undefined, gone);
    expect((await run("a:closed")).content).toBe("ok");
  });
});
it("asks the host's check only while its policy is in force", () => {
  let inForce = false;
  const check = Object.assign(({ id }: StudioServedModel) => (id === "a:x" ? "no" : undefined), {
    inForce: () => inForce,
  });
  const models = [{ id: "a:x" }, { id: "a:y" }];
  expect(modelRefusalAnswers(check, models)).toBeNull();
  inForce = true;
  expect(modelRefusalAnswers(check, models)).toEqual(["no", null]);
  expect(modelRefusalAnswers(({ id }) => id, models)).toEqual(["a:x", "a:y"]); // no `inForce`: always asked
});

describe("registeredModelRefusals", () => {
  it("names each refused model once, also one in a router, and changes nothing", async () => {
    calls.length = 0;
    const router = modelRouter({ id: "r:router", providers: [model("a:x")] });
    const providers = new ProviderRegistry()
      .register(model("a:x"))
      .register(model("a:y"))
      .register(router);
    const fixtures = [fixture({ providers }), fixture({ runtime: { providers } })];
    expect(await registeredModelRefusals(fixtures, refuse("a:x"))).toEqual(["a:x is refused"]);
    expect(await registeredModelRefusals(fixtures, refuse())).toEqual([]);
    expect((await providers.get("a:x").generate({ messages: [] } as never)).content).toBe("ok");
    expect(calls).toEqual(["a:x"]);
  });

  it("looks at no model while the host has no policy", async () => {
    const providers = { list: () => expect.unreachable(), get: () => expect.unreachable() };
    expect(await registeredModelRefusals([fixture({ providers })], async () => null)).toEqual([]);
  });
});
