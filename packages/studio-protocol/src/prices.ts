// Model prices and what a model call cost: one concern. Studio prices a model call when it records it, from the
// price table in effect then: `costUsd` = input tokens at the input rate plus generated tokens at the output rate.
// Generated tokens are the call's total minus its input when the model reported both, else its output plus its
// thinking: a thinking model's reasoning tokens are inside the total, not inside its output count, and are billed as
// output. A call that names its thinking (`reasoningTokens`) so shows every part its cost is worked out from:
// input + output + reasoning = total. A call whose model has no price, or that
// reported no token counts, has `costUsd` null: Studio never guesses a cost. The table holds Studio's built-in
// prices (each with the date and page it was read from) and the rows you set, which Studio keeps in
// `.omega/studio/prices.json` beside its store; a row you set wins over a built-in one for the same model. Money is
// counted in whole picodollars (1e-12 USD), so the cost of a run is exactly the sum of its calls' costs.
// Nothing here imports Node or core.

import type { StudioModelUsage } from "./calls.js";
import type { StudioClient } from "./client/client.js";
import type { StudioJsonSchema } from "./conformance/json-schema.js";
import type { StudioOperation, StudioOperationResponse } from "./conformance/openapi.js";
import { StudioProtocolError } from "./errors.js";
import { isJsonObject } from "./json.js";

/** `info.capabilities` carries it when this server prices model calls and serves the price table. */
export const STUDIO_PRICES_CAPABILITY = "prices";

/** The most a price may be, in USD per million tokens (a sanity bound, far above any model's list price). */
export const STUDIO_MAX_PRICE_PER_MILLION_USD = 10_000;
/** Picodollars in one dollar. */
export const STUDIO_PICO_PER_USD = 1e12;

/** A model's price, in USD per million tokens. */
export interface StudioPriceRates {
  readonly inputPerMillionUsd: number;
  readonly outputPerMillionUsd: number;
}

/** One row of the price table. */
export interface StudioModelPrice extends StudioPriceRates {
  /** The model id as calls name it (`vertex:gemini-3.5-flash`). */
  readonly model: string;
  /** `built-in`: Studio ships it; `you`: you set it on this machine. */
  readonly source: "built-in" | "you";
  /** `built-in`: the day the vendor's price page was read (YYYY-MM-DD); `you`: when you set it (ISO time). */
  readonly asOf: string;
  /** `built-in`: the vendor page it was read from; null for a row you set. */
  readonly url: string | null;
}

/** `GET /studio/v1/prices`: every price Studio uses, built-in and yours, by model id. */
export interface StudioPriceTable {
  readonly prices: readonly StudioModelPrice[];
  /** Where your rows are kept, relative to the project folder when inside it; null when nothing is written (a store in memory). */
  readonly file: string | null;
  /** Why your rows could not be read (the file is not valid JSON, say); null when they were. Studio then uses its built-in rows only. */
  readonly problem: string | null;
}

/** A model id a price can be set for (from a path segment): 1-200 characters, no spaces or control characters. */
export function parseStudioPriceModel(value: string): string {
  // Test the characters directly: a replaced RegExp.prototype method must not admit an invalid id.
  if (value.length < 1 || value.length > 200 || [...value].some((char) => char.charCodeAt(0) < 32 || char.trim() === "")) {
    throw new StudioProtocolError("invalid_request", "a model id is 1 to 200 characters with no spaces, such as vertex:gemini-3.5-flash", 400,
      { field: "model" });
  }
  return value;
}

/** `PUT /studio/v1/prices/{model}`'s body: both rates, finite, at least 0 and at most STUDIO_MAX_PRICE_PER_MILLION_USD. */
export function parseStudioPriceRates(value: unknown): StudioPriceRates {
  if (!isJsonObject(value)) throw new StudioProtocolError("invalid_request", "a price is { inputPerMillionUsd, outputPerMillionUsd }", 400);
  const extra = Object.keys(value).filter((key) => key !== "inputPerMillionUsd" && key !== "outputPerMillionUsd");
  if (extra.length > 0) throw new StudioProtocolError("invalid_request", `a price has no field ${extra[0]}`, 400, { field: extra[0] });
  const rate = (field: "inputPerMillionUsd" | "outputPerMillionUsd"): number => {
    const given = value[field];
    if (typeof given !== "number" || !Number.isFinite(given) || given < 0 || given > STUDIO_MAX_PRICE_PER_MILLION_USD) {
      throw new StudioProtocolError("invalid_request",
        `${field} must be a number of US dollars per million tokens, from 0 to ${STUDIO_MAX_PRICE_PER_MILLION_USD}`, 400, { field });
    }
    return given;
  };
  return { inputPerMillionUsd: rate("inputPerMillionUsd"), outputPerMillionUsd: rate("outputPerMillionUsd") };
}

/** A rate in picodollars per token (USD per million tokens × 1e6), whole. */
function picoPerToken(perMillionUsd: number): number {
  return Math.round(perMillionUsd * 1e6);
}

/**
 * The tokens a call is billed at the output rate: its total minus its input when both are known (so tokens a model
 * counted but did not name are never left unbilled), else its output plus its thinking, else null.
 */
export function studioGeneratedTokens(usage: StudioModelUsage): number | null {
  if (usage.inputTokens !== null && usage.totalTokens !== null && usage.totalTokens >= usage.inputTokens) return usage.totalTokens - usage.inputTokens;
  return usage.outputTokens === null ? null : usage.outputTokens + (usage.reasoningTokens ?? 0);
}

/** What one call cost in whole picodollars; null when it reported no counts to price, or has no price. */
export function studioCallCostPico(usage: StudioModelUsage | null, price: StudioPriceRates | undefined): number | null {
  if (usage === null || price === undefined || usage.inputTokens === null) return null;
  const generated = studioGeneratedTokens(usage);
  if (generated === null) return null;
  return usage.inputTokens * picoPerToken(price.inputPerMillionUsd) + generated * picoPerToken(price.outputPerMillionUsd);
}

/** What one call cost in USD (see studioCallCostPico). */
export function studioCallCostUsd(usage: StudioModelUsage | null, price: StudioPriceRates | undefined): number | null {
  const pico = studioCallCostPico(usage, price);
  return pico === null ? null : pico / STUDIO_PICO_PER_USD;
}

/** A recorded `costUsd` back in whole picodollars, so costs add up exactly. */
export function studioCostPico(costUsd: number): number {
  return Math.round(costUsd * STUDIO_PICO_PER_USD);
}

const usd: StudioJsonSchema = { type: "number", minimum: 0 };
const text: StudioJsonSchema = { type: "string", minLength: 1 };

/** JSON Schemas of the price shapes, merged into the OpenAPI components. */
export const STUDIO_PRICE_COMPONENT_SCHEMAS: Readonly<Record<string, StudioJsonSchema>> = {
  StudioPriceRates: {
    type: "object", additionalProperties: false, required: ["inputPerMillionUsd", "outputPerMillionUsd"],
    properties: { inputPerMillionUsd: usd, outputPerMillionUsd: usd }
  },
  StudioModelPrice: {
    type: "object", additionalProperties: false, required: ["model", "inputPerMillionUsd", "outputPerMillionUsd", "source", "asOf", "url"],
    properties: {
      model: text, inputPerMillionUsd: usd, outputPerMillionUsd: usd, source: { enum: ["built-in", "you"] }, asOf: text, url: { type: ["string", "null"] }
    }
  },
  StudioPriceTable: {
    type: "object", additionalProperties: false, required: ["prices", "file", "problem"],
    properties: {
      prices: { type: "array", items: { $ref: "#/components/schemas/StudioModelPrice" } }, file: { type: ["string", "null"] },
      problem: { type: ["string", "null"] }
    }
  }
};

const failure = (description: string): StudioOperationResponse => ({ description, body: "StudioErrorBody" });
const guarded = {
  401: failure("No valid token: open Studio from the link omega dev printed."),
  403: failure("The Host or Origin is not this local server or an allowed origin.")
};
const modelPath = {
  name: "model", in: "path" as const, description: "The model id as calls name it, URL-encoded (vertex%3Agemini-3.5-flash).",
  schema: { type: "string", minLength: 1 }
};

/** The price table in the OpenAPI table. */
export const STUDIO_PRICE_OPERATIONS: readonly StudioOperation[] = [
  {
    operationId: "getPrices", method: "get", path: "/studio/v1/prices", tag: "Server", parameters: [],
    summary: "Every model price Studio uses to price calls: built in (with the day and page each was read from) and the ones you " +
      "set, in US dollars per million input and output tokens. A row you set wins over a built-in one for the same model.",
    responses: { 200: { description: "The price table.", body: "StudioPriceTable" }, ...guarded }
  },
  {
    operationId: "setPrice", method: "put", path: "/studio/v1/prices/{model}", tag: "Server", parameters: [modelPath],
    requestBody: "StudioPriceRates",
    summary: "Sets your price for a model (kept in .omega/studio/prices.json). Calls recorded from now on are priced with it; " +
      "calls already recorded keep the cost they were recorded with.",
    responses: {
      200: { description: "The table with your row.", body: "StudioPriceTable" },
      400: failure("The model id or a rate is not valid."),
      409: failure("Your prices file could not be read (code prices_file_invalid), so it is not overwritten; fix or remove it first."), ...guarded
    }
  },
  {
    operationId: "removePrice", method: "delete", path: "/studio/v1/prices/{model}", tag: "Server", parameters: [modelPath],
    summary: "Removes your price for a model; a built-in price for it, if any, applies again.",
    responses: {
      200: { description: "The table without your row.", body: "StudioPriceTable" },
      404: failure("You set no price for this model."), ...guarded
    }
  }
];

const priceUrl = (model: string) => `/studio/v1/prices/${encodeURIComponent(model)}`;

/** Read effective built-in and user-supplied model prices from the local server. */
export function getPrices(api: Pick<StudioClient, "send">): Promise<StudioPriceTable> {
  return api.send("GET", "/studio/v1/prices");
}

/** Set local input/output token rates for future calls; recorded call costs remain unchanged. */
export function setPrice(api: Pick<StudioClient, "send">, model: string, rates: StudioPriceRates): Promise<StudioPriceTable> {
  return api.send("PUT", priceUrl(model), rates);
}

/** Remove a user-supplied rate, allowing any built-in rate for that model to apply again. */
export function removePrice(api: Pick<StudioClient, "send">, model: string): Promise<StudioPriceTable> {
  return api.send("DELETE", priceUrl(model));
}
