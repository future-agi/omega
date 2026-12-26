// Add a model (STUDIO-10X §6.16): the sheet's three ways, its words for each outcome, the requests it makes, and where
// a pasted key goes: only into one POST body to omega dev, never into browser storage.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { StudioClientError, type StudioClient } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { afterFailure, afterKeyCheck, initialSheet, isTyping, keyFieldType, needLine, ownAddress, phaseLine, waysFor, wayTitle } from "./add-model-state.js";
import { AddModelSheet } from "./AddModelSheet.js";
import { chooseModel, choicePath, giveSessionKey, KEYS_PATH, needPath, readKeyLabels, readModelNeed, type StudioModelNeed } from "./model-access.js";

const NEED: StudioModelNeed = {
  entryId: "support", model: "vertex:gemini-3.5-flash", ready: false, provider: { id: "google", name: "Google", keyLabel: "Gemini API key" },
  alternatives: [{ model: "openai:gpt-5-mini", variable: "OPENAI_API_KEY" }], setupCommand: "gcloud auth application-default login"
};
const SECRET = "AIza-this-is-not-a-real-key-0123456789";

/** A client that records what it was asked and answers from `answer`. */
function fakeClient(answer: (method: string, path: string, body: unknown) => unknown) {
  const sent: Array<{ method: string; path: string; body: unknown }> = [];
  const api = { send: async (method: string, requestPath: string, body?: unknown) => { sent.push({ method, path: requestPath, body }); return answer(method, requestPath, body); } };
  return { api: api as unknown as StudioClient, sent };
}

describe("the sheet's words and ways", () => {
  it("says what the agent is written for and what is missing, by provider name", () => {
    expect(needLine("Support", NEED)).toBe("Support is written for vertex:gemini-3.5-flash. Studio found no Google credentials in the environment it runs in.");
    expect(needLine("Support", { ...NEED, provider: null })).toBe("Support is written for vertex:gemini-3.5-flash. Studio found no credentials for it in the environment it runs in.");
    // Opened from a failure card whose model refused the credentials found: it never says none were found.
    expect(needLine("Support", { ...NEED, ready: true }, true)).toBe("Support is written for vertex:gemini-3.5-flash. Google refused the credentials Studio found on this machine.");
    expect(needLine("Support", { ...NEED, ready: true, provider: null }, true)).toBe("Support is written for vertex:gemini-3.5-flash. The provider refused the credentials Studio found on this machine.");
  });

  it("offers another model only when Studio found another key", () => {
    expect(waysFor(NEED)).toEqual(["paste", "other", "self"]);
    expect(waysFor({ ...NEED, alternatives: [] })).toEqual(["paste", "self"]);
    expect(initialSheet(NEED)).toEqual({ way: "paste", phase: "idle", other: "openai:gpt-5-mini" });
  });

  it("words each outcome of a key check as §6.16 does", () => {
    const sheet = initialSheet(NEED);
    expect(phaseLine("checking", NEED)).toBe("Checking…");
    expect(phaseLine(afterKeyCheck(sheet, "refused").phase, NEED)).toBe("Google refused this key.");
    expect(phaseLine(afterKeyCheck(sheet, "unreachable").phase, NEED)).toBe("Couldn't check this key with Google just now. It is kept for this session: press Send anyway to use it, or Continue to check it again.");
    expect(phaseLine("still-missing", NEED)).toBe("Studio still finds no Google credentials in the environment it runs in.");
    expect(phaseLine("still-missing", { ...NEED, setupNeedsRestart: true }))
      .toBe("Studio still finds no Google credentials in the environment it runs in. What the setup sets is read when omega dev starts: start it again, then open the link it prints.");
    expect(afterKeyCheck(sheet, "kept").phase).toBe("idle");
  });

  it("says a failed request in omega dev's words and leaves the sheet usable, never stuck on Checking", () => {
    const failed = afterFailure({ ...initialSheet(NEED), way: "other", phase: "checking" }, new StudioClientError(409, "model_unknown", "openai:gpt-5-mini is not a model here"));
    expect(failed).toMatchObject({ way: "other", phase: "failed", other: "openai:gpt-5-mini" });
    expect(phaseLine(failed.phase, NEED, failed.problem)).toBe("That did not go through (openai:gpt-5-mini is not a model here). Press Continue to try again.");
    expect(phaseLine(afterFailure(initialSheet(NEED), new TypeError("")).phase, NEED)).toBe("That did not go through (no answer). Press Continue to try again.");
    // A key file path the server cannot read is said in its own words, without its full stop inside the brackets.
    const unreadable = afterFailure(initialSheet(NEED), new StudioClientError(400, "invalid_request", "There is no readable file at /k/key.json."));
    // omega dev refused what was given (a 4xx): it says what is wrong and to change it, never to press Continue again as it is.
    expect(unreadable.refusedInput).toBe(true);
    expect(phaseLine(unreadable.phase, NEED, unreadable.problem, unreadable.refusedInput)).toBe("There is no readable file at /k/key.json. Change it, then press Continue.");
    expect(afterFailure(initialSheet(NEED), new TypeError("")).refusedInput).toBe(false);
    // The article follows the key's name: "an OpenRouter API key", "a Gemini API key".
    expect(wayTitle("paste", { ...NEED, provider: { id: "openrouter", name: "OpenRouter", keyLabel: "OpenRouter API key" } } as never)).toBe("Paste an OpenRouter API key for this session");
    expect(wayTitle("paste", NEED)).toBe("Paste a Gemini API key for this session");
  });

  it("treats r as a command on the radio just picked or a button, and as text in a field or a list", () => {
    expect(isTyping({ tagName: "INPUT", type: "radio" } as unknown as EventTarget)).toBe(false);
    expect(isTyping({ tagName: "BUTTON", type: "submit" } as unknown as EventTarget)).toBe(false);
    expect(isTyping({ tagName: "FORM" } as unknown as EventTarget)).toBe(false);
    expect(isTyping({ tagName: "INPUT", type: "password" } as unknown as EventTarget)).toBe(true);
    expect(isTyping({ tagName: "INPUT", type: "text" } as unknown as EventTarget)).toBe(true);
    expect(isTyping({ tagName: "SELECT" } as unknown as EventTarget)).toBe(true);
    expect(isTyping(null)).toBe(false);
  });
});

describe("what the sheet asks omega dev", () => {
  it("reads the need, gives a key in one POST body, and chooses a model", async () => {
    const { api, sent } = fakeClient((_method, requestPath) => (requestPath === needPath("support") ? NEED : undefined));
    expect(await readModelNeed(api, "support")).toEqual(NEED);
    expect(await giveSessionKey(api, "google", SECRET)).toBe("kept");
    await chooseModel(api, "support", "openai:gpt-5-mini");
    expect(sent).toEqual([
      { method: "GET", path: "/studio/v1/entries/support/model-need", body: undefined },
      { method: "POST", path: KEYS_PATH, body: { provider: "google", key: SECRET } },
      { method: "POST", path: choicePath("support"), body: { model: "openai:gpt-5-mini" } }
    ]);
    expect(sent.filter((item) => JSON.stringify(item).includes(SECRET)).map((item) => item.path)).toEqual([KEYS_PATH]);
  });

  it("tells a refused key from a provider it could not reach, and passes anything else on", async () => {
    // As lane L3 serves it: 422 key_refused, 503 provider_unreachable; a 401 is this page's key, never a refused model key.
    const answers = [
      new StudioClientError(422, "key_refused", "refused"), new StudioClientError(503, "provider_unreachable", "down"), new TypeError("fetch failed"),
      new StudioClientError(400, "invalid_request", "bad"), new StudioClientError(401, "unauthorized", "no valid token")
    ];
    const results: unknown[] = [];
    for (const failure of answers) {
      const { api } = fakeClient(() => { throw failure; });
      results.push(await giveSessionKey(api, "google", SECRET).catch((error: Error) => `threw ${error.message}`));
    }
    expect(results).toEqual(["refused", "unreachable", "unreachable", "threw bad", "threw no valid token"]);
  });

  it("names the address of one's own that a key goes to: in the way, a refusal and a check that did not come through", async () => {
    const moved = { ...NEED, provider: { id: "openai", name: "OpenAI", keyLabel: "API key for http://gateway.example.com:8080" } } as never;
    expect(wayTitle("paste", moved)).toBe("Paste an API key for http://gateway.example.com:8080 for this session");
    expect(phaseLine("refused", moved)).toBe("http://gateway.example.com:8080 refused this key.");
    expect(phaseLine("unreachable", moved)).toBe("Couldn't check this key with http://gateway.example.com:8080 just now. It is kept for this session: press Send anyway to use it, or Continue to check it again.");
    expect([ownAddress("API key for gateway.example.com"), ownAddress("OpenAI API key"), ownAddress(undefined)]).toEqual(["gateway.example.com", undefined, undefined]);
    const { api } = fakeClient(() => ({ providers: [{ id: "google", keyLabel: "Gemini API key" }, { id: "openai", keyLabel: "API key for gateway.example.com" }, { id: "old" }] }));
    expect([...await readKeyLabels(api)]).toEqual([["google", "Gemini API key"], ["openai", "API key for gateway.example.com"]]);
  });

  it("never touches browser storage, cookies or URLs anywhere in the add-model module", () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const source = readdirSync(dir).filter((name) => /\.tsx?$/.test(name) && !name.includes(".test.")).map((name) => readFileSync(path.join(dir, name), "utf8")).join("\n");
    expect(source).not.toMatch(/localStorage|sessionStorage|indexedDB|document\.cookie|history\.(push|replace)State|location\.hash\s*=/);
  });
});

describe("the sheet", () => {
  it("opens on Paste with a password field, the three ways, and one primary action; it holds no key in its markup", () => {
    const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
    const html = renderToStaticMarkup(<ConnectionProvider connection={connection}><AddModelSheet agent="Support" need={NEED} done={() => undefined} /></ConnectionProvider>);
    const words = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
    expect(words).toContain("Support needs a model");
    expect(words).toContain("Paste a Gemini API key for this session");
    expect(words).toContain("omega dev sets it for this session; it is gone when omega dev stops.");
    expect(words).toContain("Use a model you already have a key for");
    expect(words).toContain("Set it up yourself, then press r");
    expect(html).toContain('type="password"');
    expect(html.match(/data-variant="primary"/g)).toHaveLength(1);
    expect(html).not.toContain(SECRET);
  });

  it("for Vertex (as lane L3 names it) asks for a key file's path in a plain field, and says a setup read at start needs a restart", () => {
    const vertex: StudioModelNeed = {
      ...NEED, alternatives: [], setupNeedsRestart: true, setupCommand: "export GOOGLE_APPLICATION_CREDENTIALS=<path to a service-account key file>",
      provider: { id: "vertex", name: "Google Vertex AI", keyLabel: "service-account key file (its path on this machine)", credential: "service-account-file" }
    };
    expect(waysFor(vertex)).toEqual(["paste", "self"]);
    expect(wayTitle("paste", vertex)).toBe("Give the path of a service-account key file for this session");
    expect(wayTitle("self", vertex)).toBe("Set it up yourself, then start omega dev again");
    expect(keyFieldType(vertex)).toBe("text");
    const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
    const html = renderToStaticMarkup(<ConnectionProvider connection={connection}><AddModelSheet agent="Support" need={vertex} done={() => undefined} /></ConnectionProvider>);
    expect(html).toContain('type="text"');
    expect(html).not.toContain("Use a model you already have");
    expect(html).not.toContain("press r");
  });
});
