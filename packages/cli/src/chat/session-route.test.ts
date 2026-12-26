import { InMemoryDurableRunStore, type DurableRunRecord, type DurableRunStore } from "@omega/core";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  chatSessionRoute,
  isOwnSessionRoute,
  keepSessionRouteInFork,
  mayOpenAt,
  otherPayer,
  routeWasRead,
  sameSessionRoute,
  saveSessionRoute,
  saveWhereItIsSaid,
  savedSessionRoute,
  sessionRouteLost,
  sessionRouteModelNames,
} from "./session-route.js";

const openai = (endpointId: string, modelId = "gpt-6.2-sol") =>
  ({ route: { providerId: "openai", endpointId, modelId } }) as never;
const record = (chatRoute: unknown): DurableRunRecord =>
  ({ id: "r1", metadata: { chatRoute } }) as never;

const scratch = mkdtempSync(path.join(tmpdir(), "omega-route-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const home = (name: string) => ({ HOME: scratch, OMEGA_HOME: path.join(scratch, name) });

describe("the provider, model and payer kept with a chat", () => {
  it("are what --backend and --model take", () => {
    expect(chatSessionRoute("groq", "llama-4", {})).toEqual({
      provider: "groq",
      model: "llama-4",
      payer: "key",
    });
    expect(chatSessionRoute("openai", "openai/api/gpt-6.2-sol", openai("api"))).toEqual({
      provider: "openai",
      model: "gpt-6.2-sol",
      payer: "key",
      endpoint: "api",
    });
    // Started with `--model openai/api/gpt-6.2-sol` and no `--backend`; the demo stays what it is.
    expect(chatSessionRoute("echo", "openai/api/gpt-6.2-sol", openai("api"))).toEqual(
      chatSessionRoute("openai", "openai/api/gpt-6.2-sol", openai("api")),
    );
    expect(chatSessionRoute("echo", "echo", {}).provider).toBe("echo");
    expect(chatSessionRoute("openrouter", "openrouter/auto", {}).model).toBe("openrouter/auto");
    expect(chatSessionRoute("anthropic", "m1", { billingSource: "managed" }).payer).toBe("gateway");
  });

  it("are written once, and again after a change", async () => {
    const store = new InMemoryDurableRunStore();
    const { id } = await store.create({
      agent: { id: "chat", name: "chat", instructions: "chat", model: "m1" },
      input: { input: "hello" },
      metadata: { title: "a chat" },
    });
    let writes = 0;
    const update = store.update.bind(store);
    store.update = async (...args) => (writes++, await update(...args));
    const saved = async () => savedSessionRoute((await store.get(id))!);
    const env = home("one");
    const groq = chatSessionRoute("groq", "llama-4", {});
    await saveSessionRoute(store, id, groq, env);
    await saveSessionRoute(store, id, { ...groq }, env);
    expect(writes).toBe(1);
    expect(await saved()).toMatchObject({ ...groq, recordId: id });
    expect((await store.get(id))!.metadata).toMatchObject({ title: "a chat" });
    await saveSessionRoute(store, id, { ...groq, model: "llama-5" }, env);
    expect((await saved())?.model).toBe("llama-5");
    // The offline echo is no model to go back to.
    await saveSessionRoute(store, id, chatSessionRoute("echo", "echo", {}), env);
    expect((await saved())?.model).toBe("llama-5");
  });

  it("are not read from a record that says something else", () => {
    const good = { provider: "groq", model: "llama-4", payer: "key" };
    const read = { ...good, recordId: "r1" };
    expect(savedSessionRoute(record(good))).toEqual(read);
    for (const bad of [
      undefined,
      "groq",
      [good],
      { ...good, payer: "somebody" },
      { ...good, model: "" },
      { ...good, model: "-p" },
      { ...good, model: "--mode=full-access" },
      { ...good, model: "a\u001b[2Jb" },
      { ...good, model: "a\nb" },
      { ...good, provider: "x".repeat(201) },
      { provider: "groq", payer: "key" },
    ])
      expect(savedSessionRoute(record(bad)), JSON.stringify(bad)).toBeUndefined();
    expect(savedSessionRoute(record({ ...good, endpoint: "other" }))).toEqual(read);
    // A local server and Claude Code name their models like this.
    for (const model of ["Qwen 2.5 (Q4).gguf", "opus[1m]", "library/llama3.3:70b-instruct-q4_K_M"])
      expect(savedSessionRoute(record({ ...good, model }))?.model).toBe(model);
  });

  it("count only as this person's Omega has written them, for this very chat", async () => {
    const store = new InMemoryDurableRunStore();
    const agent = { id: "chat", name: "chat", instructions: "chat", model: "m1" };
    const { id } = await store.create({ agent, input: { input: "hello" } });
    const env = home("mine");
    await saveSessionRoute(store, id, chatSessionRoute("openrouter", "some/model", {}), env);
    const mine = savedSessionRoute((await store.get(id))!)!;
    expect(isOwnSessionRoute(mine, env)).toBe(true);
    // Another person, or a home that has signed nothing yet.
    await saveSessionRoute(store, "no-such-chat", mine, home("theirs"));
    expect(isOwnSessionRoute(mine, home("theirs"))).toBe(false);
    expect(isOwnSessionRoute(mine, home("new"))).toBe(false);
    const { signature: _none, ...unsigned } = mine;
    for (const changed of [
      unsigned,
      { ...mine, signature: "00" },
      { ...mine, model: "some/model:free" },
      { ...mine, provider: "groq" },
      { ...mine, payer: "gateway" as const },
      { ...mine, endpoint: "api" as const },
      { ...mine, recordId: "of-another-chat" },
    ])
      expect(isOwnSessionRoute(changed, env), JSON.stringify(changed)).toBe(false);
  });

  it("go with a fork, signed for it, and only when they are this person's", async () => {
    const store = new InMemoryDurableRunStore();
    const agent = { id: "chat", name: "chat", instructions: "chat", model: "m1" };
    const [chat, fork, theirs] = await Promise.all(
      ["one", "two", "three"].map((input) => store.create({ agent, input: { input } })),
    );
    const env = home("forks");
    const saved = async (id: string) => savedSessionRoute((await store.get(id))!);
    await keepSessionRouteInFork(store, chat!.id, fork!.id, env);
    expect(await saved(fork!.id)).toBeUndefined();
    await saveSessionRoute(store, chat!.id, chatSessionRoute("openai", "m1", openai("api")), env);
    await keepSessionRouteInFork(store, chat!.id, theirs!.id, home("another"));
    expect(await saved(theirs!.id)).toBeUndefined();
    await keepSessionRouteInFork(store, chat!.id, fork!.id, env);
    const kept = (await saved(fork!.id))!;
    expect(kept).toMatchObject({ provider: "openai", payer: "key", endpoint: "api" });
    expect(isOwnSessionRoute(kept, env)).toBe(true);
    expect(isOwnSessionRoute({ ...kept, recordId: chat!.id }, env)).toBe(false);
    // The copy of a chat that ran on somebody else's computer says that much, and no more.
    const local = { provider: "ollama", model: "qwen3:8b", payer: "key" } as const;
    await saveSessionRoute(store, chat!.id, local, home("another"));
    await keepSessionRouteInFork(store, chat!.id, theirs!.id, env);
    const copied = (await saved(theirs!.id))!;
    expect(isOwnSessionRoute(copied, env)).toBe(false);
    expect(mayOpenAt(copied, "provider", env)).toBe(false);
    expect(mayOpenAt(kept, "provider", env)).toBe(true);
  });

  it("count without a place as well, and are judged by the name of the provider then", () => {
    const env = home("no-place");
    mkdirSync(env.OMEGA_HOME, { recursive: true });
    writeFileSync(path.join(env.OMEGA_HOME, "approval-rules.key"), "5a".repeat(32), {
      mode: 0o600,
    });
    // These bytes were not made by the function under test.
    const signature = "1b4e207e9859328fecb725d6cb4945400fd171ff6f14e3506f9411685acb83f4";
    const kept = savedSessionRoute(
      record({ provider: "ollama", model: "qwen3:8b", payer: "key", signature }),
    )!;
    expect(isOwnSessionRoute(kept, env)).toBe(true);
    expect(isOwnSessionRoute({ ...kept, place: "provider" }, env)).toBe(false);
    expect(mayOpenAt(kept, "provider", env)).toBe(false);
  });

  it("say where a message went that has no answer, when that was no provider", async () => {
    const store = new InMemoryDurableRunStore();
    const agent = { id: "chat", name: "chat", instructions: "chat", model: "m1" };
    const { id } = await store.create({ agent, input: { input: "hello" } });
    const env = home("unanswered");
    const last = async () => savedSessionRoute((await store.get(id))!)!;
    const cloud = chatSessionRoute("groq", "llama-4", {});
    const local = { provider: "ollama", model: "qwen3:8b", payer: "key" } as const;
    await saveSessionRoute(store, id, cloud, env);
    await saveWhereItIsSaid(store, id, { ...cloud, model: "llama-5" }, env, "provider");
    expect(await last()).toMatchObject(cloud);
    await saveWhereItIsSaid(store, id, local, env, "this-computer");
    expect(await last()).toMatchObject(local);
    expect(isOwnSessionRoute(await last(), env)).toBe(true);
    expect(mayOpenAt(await last(), "provider", env)).toBe(false);
    // The person goes back to the provider in the same window, and it answers.
    await saveSessionRoute(store, id, cloud, env);
    expect(await last()).toMatchObject(cloud);
    expect(mayOpenAt(await last(), "provider", env)).toBe(true);
  });

  it("stay with what another window of the chat said on a local model", async () => {
    const store = new InMemoryDurableRunStore();
    const agent = { id: "chat", name: "chat", instructions: "chat", model: "m1" };
    const { id } = await store.create({ agent, input: { input: "hello" } });
    const env = home("windows");
    const last = async () => savedSessionRoute((await store.get(id))!)!;
    const cloud = chatSessionRoute("groq", "llama-4", {});
    const local = { provider: "ollama", model: "qwen3:8b", payer: "key" } as const;
    /** Each window has the store open for itself, and reads the chat when it opens it. */
    const open = async () => {
      const own = {
        get: async (chat: string) => await store.get(chat),
        update: async (...change: Parameters<DurableRunStore["update"]>) =>
          await store.update(...change),
      } as DurableRunStore;
      routeWasRead(own, (await own.get(id))!);
      return {
        says: async () => await saveWhereItIsSaid(own, id, local, env, "this-computer"),
        hears: async (from: typeof cloud) => await saveSessionRoute(own, id, from, env),
      };
    };
    const here = await open();
    await here.says();
    await here.hears(local);
    // Opened with --backend: the person sends to the provider what is in the chat by now.
    const there = await open();
    await there.hears(cloud);
    expect(await last()).toMatchObject(cloud);
    await here.says();
    expect(await last()).toMatchObject(local);
    await here.hears(local);
    for (const model of ["llama-4", "llama-5"]) await there.hears({ ...cloud, model });
    expect(await last()).toMatchObject(local);
    // Something is said here while the other window waits for its first answer.
    const second = await open();
    await here.says();
    await second.hears(cloud);
    expect(await last()).toMatchObject(local);
    expect(isOwnSessionRoute(await last(), env)).toBe(true);
    // A message of its own on the local model does not make that window read what was said here.
    await second.says();
    await second.hears(local);
    await second.hears(cloud);
    expect(await last()).toMatchObject(local);
    // Whoever opens it now has all of it in front of them.
    await (await open()).hears(cloud);
    expect(await last()).toMatchObject(cloud);
  });

  it("say when somebody else would pay", () => {
    const onKey = chatSessionRoute("openai", "gpt-6.2-sol", openai("api"));
    const onSignIn = chatSessionRoute("openai", "gpt-6.2-sol", openai("codex"));
    expect(otherPayer(onKey, openai("api"))).toBeUndefined();
    expect(otherPayer(onSignIn, openai("codex"))).toBeUndefined();
    expect(otherPayer(onSignIn, openai("api"))).toMatch(/and here an API key would pay$/u);
    expect(otherPayer(onKey, openai("codex"))).toMatch(/^it was paid by an API key/u);
    const groq = chatSessionRoute("groq", "llama-4", {});
    expect(otherPayer(groq, { billingSource: "managed" })).toBe(
      "it was paid by an API key, and here the gateway would pay",
    );
    expect(sameSessionRoute(onKey, onSignIn)).toBe(false);
    expect(sameSessionRoute(undefined, onKey)).toBe(false);
  });

  it("have a name that is sure of the key, and a sentence for a person", () => {
    const onKey = chatSessionRoute("openai", "gpt-6.2-sol", openai("api"));
    expect(sessionRouteModelNames(onKey)).toEqual(["gpt-6.2-sol", "openai/api/gpt-6.2-sol"]);
    expect(sessionRouteModelNames(chatSessionRoute("groq", "llama-4", {}))).toEqual(["llama-4"]);
    const lost = "This chat ran on openai/gpt-6.2-sol. It cannot go on there: No key for openai.";
    expect(
      sessionRouteLost(onKey, "No key for openai.\n", chatSessionRoute("groq", "llama-4", {})),
    ).toBe(`${lost} It goes on with groq/llama-4.`);
    expect(sessionRouteLost(onKey, "No key for openai.")).toBe(lost);
    expect(
      sessionRouteLost(onKey, "No key for openai.", chatSessionRoute("echo", "echo", {})),
    ).toBe(lost);
  });
});
