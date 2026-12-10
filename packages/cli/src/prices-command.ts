/**
 * `omega prices list|set|rm`: the model price table of a Studio server (GET, PUT and DELETE /studio/v1/prices, as
 * packages/studio-protocol/src/prices.ts defines them). Prices are US dollars per million input and output tokens,
 * from 0 to 10000. A row you set wins over Studio's built-in row for the same model; removing it lets the built-in
 * row apply again. Calls already recorded keep the cost they were recorded with.
 */
import { InvalidResponseError, RemoteError, RemoteStatusError, segment, studioReadCommand, UsageError, type StudioReadCommand, type StudioReadIo } from "./studio-read-remote.js";
import { regExpTest } from "./own-fields.js";

const CONNECTION = "[--server <url> --token-file <path>]";
export const PRICES_COMMAND_USAGE = [
  `omega prices list [--json] ${CONNECTION}`,
  `omega prices set <model> --input <usd> --output <usd> [--json] ${CONNECTION}`,
  `omega prices rm <model> --yes [--json] ${CONNECTION}`
];
/** STUDIO_MAX_PRICE_PER_MILLION_USD in packages/studio-protocol/src/prices.ts. */
const MAX_PRICE = 10_000;
const FIELDS = ["model", "inputPerMillionUsd", "outputPerMillionUsd", "source", "asOf", "url"];

function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function field(value: unknown, key: string): unknown { return object(value) && Object.hasOwn(value, key) ? value[key] : undefined; }
function text(value: unknown): value is string { return typeof value === "string" && value.length > 0; }
function nullableText(value: unknown): boolean { return value === null || typeof value === "string"; }
function rate(value: unknown): boolean { return typeof value === "number" && Number.isFinite(value) && value >= 0; }
function validPrice(value: unknown): boolean {
  return text(field(value, "model")) && rate(field(value, "inputPerMillionUsd")) && rate(field(value, "outputPerMillionUsd"))
    && (field(value, "source") === "built-in" || field(value, "source") === "you") && text(field(value, "asOf")) && nullableText(field(value, "url"));
}
function row(price: unknown): Record<string, unknown> {
  return Object.fromEntries(FIELDS.filter((key) => object(price) && Object.hasOwn(price, key)).map((key) => [key, field(price, key)]));
}
/** The table's rows, after checking the whole answer has the price table's shape. */
function table(answer: unknown, request: string): readonly unknown[] {
  const prices = field(answer, "prices");
  if (!Array.isArray(prices) || !prices.every(validPrice) || !nullableText(field(answer, "file")) || !nullableText(field(answer, "problem"))) {
    throw new InvalidResponseError(`${request} answered without a price table. Check that the URL is an Omega agent server.`);
  }
  return prices;
}

/**
 * Studio's model id rule (parseStudioPriceModel): 1 to 200 characters, none a control character or a space. `.` and
 * `..` are refused too: a URL keeps neither as a path segment.
 */
function model(value: string): string {
  const valid = value.length >= 1 && value.length <= 200 && ![...value].some((char) => char.charCodeAt(0) < 32 || char.trim() === "");
  const encoded = valid ? segment(value) : undefined;
  if (encoded === undefined) {
    throw new UsageError("A model id is 1 to 200 characters with no spaces or control characters, and not . or .., such as vertex:gemini-3.5-flash.");
  }
  return encoded;
}
/** A price in US dollars per million tokens: a plain decimal from 0 to 10000, such as 0.3 or 12. */
function usd(options: ReadonlyMap<string, string>, name: "--input" | "--output"): number {
  const raw = options.get(name);
  if (raw === undefined) throw new UsageError(`omega prices set needs ${name} <usd>: US dollars per million ${name === "--input" ? "input" : "output"} tokens.`);
  const value = Number(raw);
  if (!(raw.length <= 32 && regExpTest(/^\d+(?:\.\d+)?(?![\s\S])/, raw) && Number.isFinite(value) && value <= MAX_PRICE)) {
    throw new UsageError(`${name} must be a plain decimal number of US dollars per million tokens, from 0 to ${MAX_PRICE}, such as 0.3.`);
  }
  return value;
}
function rates(price: unknown): string {
  return `input ${String(field(price, "inputPerMillionUsd"))}  output ${String(field(price, "outputPerMillionUsd"))} USD per 1M tokens`;
}

const command: StudioReadCommand = {
  family: "prices",
  noun: "Price",
  env: { server: "OMEGA_PRICES_SERVER", tokenFile: "OMEGA_PRICES_TOKEN_FILE" },
  usage: PRICES_COMMAND_USAGE,
  actions: {
    list: { values: [], switches: [] },
    set: { values: ["--input", "--output"], switches: [], arguments: 1 },
    rm: { values: [], switches: ["--yes"], arguments: 1 }
  },
  check(action, options, args) {
    if (action === "list") return;
    model(args[0]!);
    if (action === "set") { usd(options, "--input"); usd(options, "--output"); return; }
    if (!options.has("--yes")) throw new UsageError("omega prices rm removes your price only with --yes; nothing was sent.");
  },
  async run(action, context) {
    const { options } = context, json = options.has("--json");
    if (action === "list") {
      const answer = await context.get("/prices"), prices = table(answer, "GET /studio/v1/prices");
      const file = field(answer, "file"), problem = field(answer, "problem");
      if (json) return context.json({ prices: prices.map(row), file, problem });
      const lines = prices.length === 0 ? ["(no prices)\n"] : ["MODEL  INPUT USD/1M TOKENS  OUTPUT USD/1M TOKENS  SOURCE  AS OF  URL\n",
        ...prices.map((price) => context.line([field(price, "model"), field(price, "inputPerMillionUsd"), field(price, "outputPerMillionUsd"),
          field(price, "source"), field(price, "asOf"), field(price, "url") ?? "-"].map(String).join("  ")))];
      if (typeof file === "string") lines.push(context.line(`your prices: ${file}`));
      if (typeof problem === "string") lines.push(context.line(`your prices could not be read: ${problem}`));
      return lines.join("");
    }
    const id = context.arguments[0]!, path = `/prices/${model(id)}`;
    if (action === "set") {
      let answer: unknown;
      try { answer = await context.put(path, { inputPerMillionUsd: usd(options, "--input"), outputPerMillionUsd: usd(options, "--output") }); }
      catch (error) {
        if (error instanceof RemoteStatusError && error.status === 409) {
          throw new RemoteError("Price not set: your prices file could not be read (prices_file_invalid), so Studio does not overwrite it; fix or remove it first.");
        }
        throw error;
      }
      const stored = table(answer, "PUT /studio/v1/prices").find((price) => field(price, "model") === id && field(price, "source") === "you");
      if (stored === undefined) throw new InvalidResponseError("PUT /studio/v1/prices answered without the price you set.");
      if (json) return context.json({ price: row(stored) });
      return context.line(`${id}  ${rates(stored)}  (you, ${String(field(stored, "asOf"))})`);
    }
    let answer: unknown;
    try { answer = await context.delete(path); }
    catch (error) {
      if (error instanceof RemoteStatusError && error.status === 404) throw new RemoteError("no price for that model: you set none for it on this server, or the server has no price table.");
      throw error;
    }
    const remaining = table(answer, "DELETE /studio/v1/prices").find((price) => field(price, "model") === id);
    if (json) return context.json({ removed: id, price: remaining === undefined ? null : row(remaining) });
    return context.line(`removed your price for ${id}${remaining === undefined ? "" : `; the ${String(field(remaining, "source"))} price applies again: ${rates(remaining)}`}`);
  }
};

export function pricesCommand(args: readonly string[], io: StudioReadIo = {}): Promise<number> {
  return studioReadCommand(command, args, io);
}
