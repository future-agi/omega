import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ModelProviderHttpError } from "@omega/core";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { needsPaidPlan } from "../connect/paid-plan-models.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { OmegaConnectStore } from "../connect/store.js";
import { removeSavedModel } from "./config.js";
import { endedAccess } from "./ended-access.js";
import { createModelCallMeter } from "./model-call-meter.js";
import { priceOfNewest } from "./newest-model-of-key.js";
import { usualCostsLess } from "./other-models.js";
import { resolveDefaultConnectBackend } from "./previous-default-model.js";
import { refusedModelAdvice } from "./refused-model-advice.js";
import { isPlanUsedUp, isTransientChatError, lacksModelInPlan } from "./retry-policy.js";
import { renderFailedTurnOutput } from "./turn-output.js";
import { usedUpMs } from "./usage-limit-error.js";

// What Google answers to a key of its free plan, as people have posted it: the limit, the model and a time are in one text.
const FREE = "gemini-3.5-flash-lite";
const said = (limit: number, model: string, wait: string): string =>
  JSON.stringify([
    {
      error: {
        code: 429,
        message:
          "You exceeded your current quota, please check your plan and billing details.\n* Quota exceeded for metric: " +
          `generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: ${limit}, model: ${model}\nPlease retry in ${wait}.`,
        status: "RESOURCE_EXHAUSTED",
      },
    },
  ]);
const refusal = (body: string) =>
  new ModelProviderHttpError(`Model provider google failed: 429 ${body}`, 429);
const notInPlan = (model: string) => refusal(said(0, model, "10h17m5.723541104s"));

const scratch = mkdtempSync(path.join(tmpdir(), "omega-not-in-plan-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let env: NodeJS.ProcessEnv = {};
beforeEach(() => {
  const home = mkdtempSync(path.join(scratch, "home-"));
  mkdirSync(path.join(home, ".omega"));
  env = { HOME: home, OMEGA_HOME: path.join(home, ".omega") };
});

describe("a limit of zero", () => {
  it("is not waited for, whatever time stands beside it", () => {
    const error = notInPlan("gemini-4-carbon");
    expect(lacksModelInPlan(error)).toBe(true);
    expect(isTransientChatError(error)).toBe(false);
    expect(isPlanUsedUp(error)).toBe(false);
    expect(usedUpMs(error)).toBe(0);
  });

  it("is told apart from a limit of a day and of a minute", () => {
    const day = refusal(said(500, FREE, "9h54m3.281904412s"));
    expect(lacksModelInPlan(day)).toBe(false);
    expect(usedUpMs(day)).toBeCloseTo(((9 * 60 + 54) * 60 + 3.28) * 1000, -2);
    const minute = refusal(said(15, FREE, "4.281904412s"));
    expect(lacksModelInPlan(minute)).toBe(false);
    expect(usedUpMs(minute)).toBe(0);
    expect(isTransientChatError(minute)).toBe(true);
    expect(lacksModelInPlan(refusal("quota: limit: 0.5 per second"))).toBe(false);
  });

  it("names a model that the plan has, and for that one itself it is about the account", () => {
    const asked = (model: string) => ({ model, provider: "google", env });
    const advice = refusedModelAdvice(
      notInPlan("gemini-4-carbon").message,
      asked("gemini-4-carbon"),
    );
    expect(advice?.what).toBe("Your Google plan does not include gemini-4-carbon.");
    expect(advice?.inChat).toContain(`/model ${FREE}`);
    expect(advice?.next).toMatchObject({ model: FREE });
    expect(refusedModelAdvice(notInPlan(FREE).message, asked(FREE))).toBeUndefined();
    const sent = { vendor: "google", source: "store", authMode: "apiKey" } as const;
    const none = endedAccess(notInPlan(FREE), sent, asked(FREE));
    expect(none?.why).toBe("not in the plan");
    expect(none?.sentence).toMatch(/^Google gives this key no free use\. Set up billing /u);
    const day = endedAccess(refusal(said(500, FREE, "9h54m3.2s")), sent, asked(FREE), Date.now());
    expect(day?.sentence).toMatch(/^Your Google limit is used up (?:until|till) .*\d\d:\d\d/u);
  });
});

describe("a chat on a saved model that the plan does not have", () => {
  /** Google with a free key. */
  const google = (free: string) => {
    const asked: string[] = [];
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      const { model } = JSON.parse(String(init?.body)) as { model: string };
      asked.push(model);
      if (model !== free) return new Response(said(0, model, "10h17m5.7s"), { status: 429 });
      const message = { role: "assistant", content: "Hello." };
      const usage = { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 };
      return Response.json({ choices: [{ index: 0, message, finish_reason: "stop" }], usage });
    };
    return { asked, fetch };
  };
  const start = async (model: string, saved: boolean, isOwn = true, free = FREE) => {
    const store = new OmegaConnectStore({ env });
    const secret = new RedactedSecret("AQ.made-up", "google-api-key");
    await store.setCredential({
      vendor: "google",
      authMode: "apiKey",
      secret,
      source: "manual",
    } as never);
    const { asked, fetch } = google(free);
    const notices: string[] = [];
    const forget = vi.fn(() => isOwn);
    const resolved = await resolveDefaultConnectBackend(
      { vendor: "google", store, env, fetch, model },
      (line) => notices.push(line),
      saved ? { forget } : undefined,
    );
    if (!resolved.ok) throw new Error(resolved.reason);
    const agent = { id: "a", name: "A", instructions: "", model: resolved.model };
    const messages = [{ role: "user" as const, content: "hello" }];
    const ask = () =>
      resolved.provider
        .generate({ agent, messages, tools: [], modalities: ["text"] })
        .then(({ content }) => content)
        .catch((error: unknown) => String(error));
    return { asked, notices, forget, ask, provider: resolved.provider };
  };

  it("goes on with the one of the free plan, says so once and takes the other out of the settings", async () => {
    const chat = await start("gemini-4-carbon", true);
    expect(await chat.ask()).toBe("Hello.");
    expect(await chat.ask()).toBe("Hello.");
    expect(chat.asked).toEqual(["gemini-4-carbon", FREE, FREE]);
    expect(chat.forget).toHaveBeenCalledOnce();
    expect(chat.notices).toEqual([
      `Your Google plan does not include gemini-4-carbon. Omega uses ${FREE} from now on. To choose another: /model`,
    ]);
  });

  it("names the project where its shared settings keep the model", async () => {
    const chat = await start("gemini-4-carbon", true, false);
    expect(await chat.ask()).toBe("Hello.");
    expect(chat.notices).toEqual([
      `Your Google plan does not include gemini-4-carbon, which this project names. Omega uses ${FREE} in this chat.`,
    ]);
  });

  it("asks for another key where the plan has neither of the two", async () => {
    const chat = await start("gemini-4-carbon", true, true, "none");
    const reply = String(await chat.ask());
    expect(chat.asked).toEqual(["gemini-4-carbon", FREE]);
    expect(chat.forget).not.toHaveBeenCalled();
    const asked = { model: "gemini-4-carbon", provider: "google", env };
    expect(refusedModelAdvice(reply, asked)).toBeUndefined();
    const sent = { vendor: "google", source: "store", authMode: "apiKey" } as const;
    expect(endedAccess(new Error(reply), sent, asked)?.sentence).toContain("no free use");
  });

  it("the answer is paid at the price of the model that gave it", async () => {
    const chat = await start("gemini-4-carbon", true);
    const paid: (string | undefined)[] = [];
    const { wrapProvider } = createModelCallMeter({
      getContext: () => ({ providerId: "gemini-4-carbon", model: "gemini-4-carbon" }),
      onCall: (call, pricing) =>
        paid.push(call?.providerId, pricing.providerId, pricing.route?.modelId),
    });
    const agent = { id: "a", name: "A", instructions: "", model: "gemini-4-carbon" };
    const messages = [{ role: "user" as const, content: "hello" }];
    await wrapProvider(chat.provider).generate({
      agent,
      messages,
      tools: [],
      modalities: ["text"],
    });
    expect(paid).toEqual([FREE, FREE, FREE]);
  });

  it("does not for a model that was typed, nor in a script", async () => {
    const chat = await start("gemini-4-carbon", false);
    expect(await chat.ask()).toContain("limit: 0");
    expect([chat.asked, chat.notices]).toEqual([["gemini-4-carbon"], []]);
  });

  it("asks one other model at the most when the key has no free plan at all", async () => {
    const chat = await start("gemini-4-carbon", true);
    expect(chat.asked).toEqual([]);
    const all = await start(FREE, true);
    expect(await all.ask()).toBe("Hello.");
    expect(all.asked).toEqual([FREE]);
  });

  it("the settings of the person and of the project lose this one model and nothing else", () => {
    const shop = mkdtempSync(path.join(scratch, "shop-"));
    mkdirSync(path.join(shop, ".omega"));
    const files = [
      path.join(env.OMEGA_HOME!, "config.json"),
      path.join(shop, ".omega", "chat.config.json"),
    ];
    for (const file of files)
      writeFileSync(
        file,
        JSON.stringify({ backend: "google", model: "gemini-4-carbon", theme: "x" }),
      );
    removeSavedModel("gemini-4-neon", shop, env);
    for (const file of files) expect(readFileSync(file, "utf8")).toContain("gemini-4-carbon");
    removeSavedModel("gemini-4-carbon", shop, env);
    for (const file of files)
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ backend: "google", theme: "x" });
  });

  /** A project whose settings name the model, and which are in git where `add` says so. */
  const team = (add: boolean) => {
    const shop = mkdtempSync(path.join(scratch, "team-"));
    mkdirSync(path.join(shop, ".omega"));
    const file = path.join(shop, ".omega", "chat.config.json");
    const settings = JSON.stringify({ backend: "google", model: "gemini-4-carbon" });
    writeFileSync(file, settings);
    const git = (...args: string[]) => execFileSync("git", ["-C", shop, ...args]);
    git("init", "--quiet");
    if (add) git("add", "-A");
    writeFileSync(path.join(env.OMEGA_HOME!, "config.json"), settings);
    return { shop, file, settings, git };
  };

  it("the settings that a team shares in git stay as they are", () => {
    const { shop, file, settings } = team(true);
    expect(removeSavedModel("gemini-4-carbon", shop, env)).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(settings);
    expect(readFileSync(path.join(env.OMEGA_HOME!, "config.json"), "utf8")).not.toContain("carbon");
  });

  it("no git is asked: it would start a program that the folder names", () => {
    for (const isAdded of [true, false]) {
      const { shop, file, settings, git } = team(isAdded);
      const ran = path.join(shop, "ran").replaceAll("\\", "/");
      git("config", "core.fsmonitor", `echo x >> '${ran}' #`);
      expect(removeSavedModel("gemini-4-carbon", shop, env)).toBe(false);
      expect(readFileSync(file, "utf8")).toBe(settings);
      expect(existsSync(ran)).toBe(false);
      git("ls-files"); // so the program is one that git would start
      expect(existsSync(ran)).toBe(true);
    }
  });

  it("settings behind a link, or in a repository that git does not read, stay as they are", () => {
    const linked = team(false);
    const other = mkdtempSync(path.join(scratch, "other-"));
    symlinkSync(path.join(linked.shop, ".omega"), path.join(other, ".omega"), "junction");
    expect(removeSavedModel("gemini-4-carbon", other, env)).toBe(false);
    const broken = team(false);
    writeFileSync(path.join(broken.shop, ".git", "HEAD"), "?");
    expect(removeSavedModel("gemini-4-carbon", broken.shop, env)).toBe(false);
    for (const { file, settings } of [linked, broken])
      expect(readFileSync(file, "utf8")).toBe(settings);
  });
});

describe("a script", () => {
  const run = (error: ModelProviderHttpError, json: boolean, askedWaitMs?: number) => {
    const text = { stdout: "", stderr: "" };
    renderFailedTurnOutput({
      io: {
        stdout: { isTTY: false, write: (chunk: string) => ((text.stdout += chunk), true) },
        stderr: { write: (chunk: string) => ((text.stderr += chunk), true) },
        color: false,
        oneShot: true,
      },
      json,
      turn: 1,
      line: "do the task",
      message: error.message,
      ...(askedWaitMs === undefined ? {} : { askedWaitMs }),
      asked: { model: "gemini-4-carbon", provider: "google", env },
      oneShot: { model: "gemini-4-carbon", backend: "google" },
    } as never);
    return text;
  };

  it("reads one repair, not two that are opposite", () => {
    const fix = `Run this command again with --model ${FREE}, which is on the free plan.`;
    const refused = notInPlan("gemini-4-carbon");
    const text = run(refused, false);
    expect(text.stdout).toContain(`  Fix: ${fix}\n`);
    expect(text.stderr).toBe("  Cause: Your Google plan does not include gemini-4-carbon.\n");
    const json = run(refused, true);
    const { recovery } = JSON.parse(json.stdout) as { recovery: { cause: object; fix: string } };
    expect(recovery).toMatchObject({ cause: { kind: "quota" }, fix });
    expect(json.stderr).toBe(text.stderr);
  });

  it("is told to wait, not to add credit, when the limit of a day is used up", () => {
    const day = refusal(said(500, FREE, "9h54m3.281904412s"));
    for (const json of [false, true]) {
      const { stdout, stderr } = run(day, json, usedUpMs(day));
      expect(stdout).toContain(
        "The limit of the google account is used up for 9 hours 55 minutes.",
      );
      expect(stdout + stderr).not.toContain("Add credit");
    }
  });
});

describe("what a person hears of prices and plans", () => {
  it("the price of the newest, once it is at least twice that of the usual one", () => {
    expect(usualCostsLess("openai", "gpt-6.3-astra", "gpt-6.2-sol", env)).toBe(
      "Model: gpt-6.3-astra, the newest. gpt-6.2-sol costs about a quarter; /model changes it.",
    );
    expect(usualCostsLess("openai", "gpt-6.2-sol", "gpt-6.2-sol", env)).toBeUndefined();
    expect(usualCostsLess("openai", "gpt-6-luna", "gpt-6.2-sol", env)).toBeUndefined();
    expect(usualCostsLess("openai", "gpt-9-made-up", "gpt-6.2-sol", env)).toBeUndefined(); // no price is known
    const both = ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-5.6"];
    expect(priceOfNewest("openai", "gpt-6.3-astra", env, both)).toContain("about a quarter");
    expect(priceOfNewest("openai", "gpt-6.2-astra", env, both)).toBeUndefined(); // the key has a newer one
    expect(priceOfNewest("openai", "gpt-5.6", env, ["gpt-5.6", "gpt-5.5"])).toBeUndefined(); // the usual one is not in its list
    expect(priceOfNewest("openai", "gpt-6.3-astra", env)).toBeUndefined(); // nobody asked for the list
    const own = { ...env, OPENAI_BASE_URL: "http://127.0.0.1:9/v1" }; // OpenAI's prices are not those of this server
    expect(priceOfNewest("openai", "gpt-6.3-astra", own, both)).toBeUndefined();
  });

  it("the models of Google that need a paid plan", () => {
    for (const id of [
      "gemini-4-argon",
      "gemini-4-carbon",
      "gemini-4-neon",
      "gemini-3.1-pro-preview",
    ])
      expect(needsPaidPlan("google", id), id).toBe(true);
    for (const id of [FREE, "gemini-4-hydrogen", "gemini-3.8-flash"])
      expect(needsPaidPlan("google", id), id).toBe(false);
    expect(needsPaidPlan("openrouter", "gemini-4-carbon")).toBe(false);
  });
});
