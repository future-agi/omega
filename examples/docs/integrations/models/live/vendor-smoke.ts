// One live smoke per `vendor:` route. Each `<vendor>.live.test.ts` calls `defineVendorSmoke`, which
// registers two tests:
//
//  1. keyless: the route's first requests, captured from a stub `fetch` that answers 401, go to the
//     vendor's endpoint, and the model request carries the structured-output field this route sends;
//  2. live: the smoke against the vendor, run only when every credential variable is set, and
//     skipped otherwise with a KEY-PENDING message naming them. The docs runner always skips it, even
//     with the variables set (see `liveGate`). OMEGA_LIVE_RECORD=1 also writes the exchanges to
//     live/fixtures/<file>.json, with the values of `hide` variables, the `hideValues` values and
//     token-reply identifiers (access tokens, IBM's ims_user_id, a token's jti) replaced.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createProviderFromModel } from "@omega/core";
import { type LiveNeed, assertSmoke, describeRecording, liveGate, nativeFormatField, recordingFetch, runSmoke, saveRecording } from "./smoke.ts";

export interface VendorSmoke {
  /** The vendor's name in test titles and the skip message. */
  readonly vendor: string;
  /** The fixture's file name, without `.json`. */
  readonly file: string;
  /** The model string, as a reader writes it. A function reads it from the environment. */
  readonly model: string | ((env: Record<string, string | undefined>) => string);
  /** Every credential the live run needs; see `LiveNeed` for alternatives and pairs. */
  readonly needs: readonly LiveNeed[];
  /** Variables whose values are hidden in a recording (endpoints, project ids). */
  readonly hide?: readonly string[];
  /**
   * More values to hide, by the label that replaces them: values that sit inside a variable rather
   * than being one, such as the hosts a JSON service key names.
   */
  readonly hideValues?: (env: Record<string, string | undefined>) => Record<string, string>;
  /** The environment the keyless check builds the provider with: stand-in values only. */
  readonly standIn: Record<string, string>;
  /** The URL of the first request the route sends, with the stand-in environment. */
  readonly firstUrl: string;
  /** The structured-output field the model request carries on this route. */
  readonly structuredOutput: string;
  /**
   * An output cap sent with every model request. Set it where the vendor reserves credit for the model's
   * whole output length when a request has no cap (OpenRouter).
   */
  readonly maxOutputTokens?: number;
  /** A 200 JSON reply for a stand-in request the route must pass first (a token, a deployment list). */
  readonly standInReply?: (url: string) => unknown;
}


const TOKEN_FIELD = /"(access_token|id_token|refresh_token|ims_user_id|jti)"\s*:\s*("[^"]*"|\d+)/g;

/** Hides `hide` variables' values and `extra` values behind `<label>`, and redacts token-reply fields. */
export function hider(names: readonly string[], env: Record<string, string | undefined>, extra: Record<string, string> = {}) {
  const values = [...names.map((name) => [name, env[name]] as const), ...Object.entries(extra)]
    .filter((entry): entry is readonly [string, string] => (entry[1] ?? "").length > 0);
  return (text: string) =>
    values.reduce((out, [name, value]) => out.split(value).join(`<${name}>`), text).replace(TOKEN_FIELD, '"$1":"<redacted>"');
}

const modelOf = (smoke: VendorSmoke, env: Record<string, string | undefined>) => (typeof smoke.model === "string" ? smoke.model : smoke.model(env));

/** What the route sent before the stub's 401 stopped the run: each URL, and the model request's body. */
export async function firstRequests(smoke: VendorSmoke) {
  const seen: { url: string; body: string }[] = [];
  const stub: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    seen.push({ url, body: typeof init?.body === "string" ? init.body : "" });
    const reply = smoke.standInReply?.(url);
    if (reply !== undefined) return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify({ error: { message: "stub: unauthorized" } }), { status: 401, headers: { "content-type": "application/json" } });
  };
  const provider = createProviderFromModel(modelOf(smoke, smoke.standIn), { env: smoke.standIn, fetch: stub });
  await assert.rejects(runSmoke(provider));
  return seen;
}

export function defineVendorSmoke(smoke: VendorSmoke): void {
  const gate = liveGate(smoke.vendor, smoke.needs);

  test(`${smoke.vendor} live smoke, keyless: the route calls ${new URL(smoke.firstUrl).host} and sends ${smoke.structuredOutput}`, async () => {
    const seen = await firstRequests(smoke);
    assert.equal(seen[0]?.url, smoke.firstUrl);
    const modelRequest = seen.find((request) => request.body.startsWith("{") && request.body.includes('"add"'));
    assert.ok(modelRequest !== undefined, `a model request offering the add tool (saw ${seen.map((request) => request.url).join(", ")})`);
    assert.equal(nativeFormatField(JSON.parse(modelRequest.body)), smoke.structuredOutput);
    assert.deepEqual(liveGate(smoke.vendor, smoke.needs, {}).missing.length, smoke.needs.length);
  });

  test(`${smoke.vendor} live smoke: calls add, then answers in the schema`, { skip: gate.skip, timeout: 240_000 }, async () => {
    const hide = hider(smoke.hide ?? [], process.env, smoke.hideValues?.(process.env));
    const recorder = recordingFetch(globalThis.fetch, hide);
    const model = modelOf(smoke, process.env);
    const result = await runSmoke(createProviderFromModel(model, { fetch: recorder.fetch }), smoke.maxOutputTokens !== undefined ? { maxOutputTokens: smoke.maxOutputTokens } : {});
    const recording = { recordedAt: new Date().toISOString(), model: hide(model), exchanges: recorder.exchanges };
    console.log(describeRecording(recording, result).join("\n"));
    if (process.env.OMEGA_LIVE_RECORD === "1") saveRecording(new URL(`./fixtures/${smoke.file}.json`, import.meta.url), recording);
    assert.deepEqual(assertSmoke(result), []);
  });
}
