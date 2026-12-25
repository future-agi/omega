/**
 * Gemini's own computer-use tool (`computer_use` with `ENVIRONMENT_DESKTOP`, `generateContent`) driving
 * the same {@link ComputerUseController} as the generic tools. Gemini names its actions (`click`,
 * `type`, `hotkey`, `scroll`, ...) and speaks coordinates on a 0-999 grid; each call becomes
 * {@link ComputerAction}s that pass the controller's policy and land in its record.
 *
 * Wire shape: Gemini on Vertex AI, "Computer use" (generateContent), as documented on 2026-10-08.
 */
import { createServiceAccountTokenSource, type ServiceAccount } from "@omega/core";

import { ComputerActionError, type ComputerAction, type ComputerScreen } from "./actions.js";
import type { ComputerUseController } from "./controller.js";
import { checkScreenshotWindow, windowGeminiContents, confirmFlaggedCall, fromNormalized, performNativeCall, postJson, type NativeCallOutcome, type NativeComputerUseResult } from "./native.js";
import { DesktopBootOvertakenError } from "./boot-overtaken.js";
import { COMPUTER_IMAGE_LIMITS, ComputerImageScaleError, fitPngBase64, outcomeForModel, screenScalerFor } from "./screen-scale.js";

/** Gemini's desktop actions this package cannot carry out, so the tool declaration excludes them. */
export const GEMINI_EXCLUDED_FUNCTIONS = Object.freeze(["mouse_down", "mouse_up", "key_down", "key_up"]);

/**
 * The `tools` entry that turns on Gemini's computer use for a desktop. It stands alone: Vertex AI
 * rejects a conversation that pairs it with function declarations once a computer-use call is in it.
 * Gemini's desktop actions cannot start a program, so open the apps a task needs before the run.
 */
export function geminiComputerUseTool(): Record<string, unknown> {
  return { computer_use: { environment: "ENVIRONMENT_DESKTOP", excluded_predefined_functions: [...GEMINI_EXCLUDED_FUNCTIONS] } };
}

/** How many pixels one scroll step of the desktop moves, to turn Gemini's `magnitude_in_pixels` into steps. */
const PIXELS_PER_SCROLL_STEP = 100;

/**
 * Turns one Gemini computer-use function call into actions on a screen of `screen` pixels.
 *
 * @throws ComputerActionError for a function this package does not carry out, or bad arguments.
 */
export function parseGeminiComputerCall(name: string, args: Record<string, unknown>, screen: ComputerScreen): ComputerAction[] {
  const at = (xName = "x", yName = "y") => ({
    x: fromNormalized(args[xName], screen.width, xName),
    y: fromNormalized(args[yName], screen.height, yName)
  });
  const click = (button: "left" | "right" | "middle", clicks: 1 | 2 | 3): ComputerAction[] => [{ type: "click", ...at(), button, clicks }];
  switch (name) {
    case "take_screenshot":
      return [{ type: "screenshot" }];
    case "click":
      return click("left", 1);
    case "double_click":
      return click("left", 2);
    case "triple_click":
      return click("left", 3);
    case "middle_click":
      return click("middle", 1);
    case "right_click":
      return click("right", 1);
    case "move":
      return [{ type: "move", ...at() }];
    case "type": {
      if (typeof args.text !== "string" || args.text.length === 0) throw new ComputerActionError("text must be a non-empty string");
      const actions: ComputerAction[] = [{ type: "type", text: args.text }];
      if (args.press_enter === true) actions.push({ type: "key", keys: "Return" });
      return actions;
    }
    case "drag_and_drop":
      return [{ type: "drag", from: at("start_x", "start_y"), to: at("end_x", "end_y"), button: "left" }];
    case "wait": {
      const seconds = args.seconds ?? 1;
      if (typeof seconds !== "number" || seconds < 0 || seconds > 10) throw new ComputerActionError("seconds must be a number from 0 to 10");
      return [{ type: "wait", ms: Math.round(seconds * 1000) }];
    }
    case "press_key":
      if (typeof args.key !== "string") throw new ComputerActionError("key must be a key name such as 'Enter'");
      return [{ type: "key", keys: args.key }];
    case "hotkey": {
      const keys = args.keys;
      if (!Array.isArray(keys) || keys.length === 0 || !keys.every((key) => typeof key === "string")) {
        throw new ComputerActionError("keys must be a list of key names such as ['Control', 'S']");
      }
      return [{ type: "key", keys: (keys as string[]).map(xKeyName).join("+") }];
    }
    case "scroll": {
      const direction = args.direction;
      if (direction !== "up" && direction !== "down" && direction !== "left" && direction !== "right") {
        throw new ComputerActionError("direction must be up, down, left or right");
      }
      const pixels = args.magnitude_in_pixels ?? 300;
      if (typeof pixels !== "number" || pixels < 0) throw new ComputerActionError("magnitude_in_pixels must be a positive number");
      const amount = Math.min(20, Math.max(1, Math.round(pixels / PIXELS_PER_SCROLL_STEP)));
      return [{ type: "scroll", ...at(), direction, amount }];
    }
    default:
      throw new ComputerActionError(`'${name}' is not an action this desktop carries out`);
  }
}

/** A single letter in upper case (`'S'`) names the shifted key in X; Gemini means the letter key. */
function xKeyName(key: string): string {
  return key.length === 1 ? key.toLowerCase() : key;
}

/** Options for {@link runGeminiComputerUse}. */
export interface GeminiComputerUseOptions {
  readonly controller: ComputerUseController;
  /** The `generateContent` URL, such as {@link vertexGeminiGenerateContentUrl}'s. */
  readonly url: string;
  /** Headers for each request, such as an `Authorization` bearer token. Called before every request. */
  readonly headers: () => Promise<Record<string, string>>;
  /** The task. */
  readonly task: string;
  /** At most this many model calls. @default 15 */
  readonly maxTurns?: number;
  /**
   * How many of the latest screenshots each request carries, the one sent with the task included; an older one is dropped
   * and its response says so, and every call keeps its response. A whole number of 1 or more, or `Infinity` to keep every screenshot.
   *
   * @default 3
   */
  readonly screenshotWindow?: number;
  /**
   * Fits each screenshot to Gemini's image limit (1440x900) before it is sent. Coordinates are on the
   * 0-999 grid, so none change. A screen that fits is sent as it is; `false` sends the full screen. @default true
   */
  readonly downscaleScreenshots?: boolean;
  /** @default globalThis.fetch */
  readonly fetch?: typeof fetch;
  readonly signal?: AbortSignal;
  /**
   * Record every typed action redacted (only its length is stored). A vendor's tool input has no flag that
   * marks a password field, so this loop cannot classify a field: set this for any run that types a
   * credential. The text is still typed on the desktop. @default false
   */
  readonly sensitiveTyping?: boolean;
}

/**
 * Runs a task with Gemini's computer-use tool: sends the task and a first screenshot, carries out each
 * function call through the controller, and answers it with the screenshot taken after it, until
 * Gemini answers with text only. A call Gemini marks `require_confirmation` is put to the policy's
 * approver first, once for each action it becomes, at `high` risk; a refusal ends the run, as
 * Gemini's guidance asks. A Stop or a take-over at any point of the run (a call, its confirmation, a vendor request) ends it
 * unfinished, with `stopReason` `desktop control changed during the run`.
 */
export async function runGeminiComputerUse(options: GeminiComputerUseOptions): Promise<NativeComputerUseResult> {
  const { controller } = options;
  const screenshotWindow = checkScreenshotWindow(Object.hasOwn(options, "screenshotWindow") ? options.screenshotWindow : undefined);
  const fetchImpl = localOnlyFetch(options.fetch ?? globalThis.fetch);
  // The whole run, every call of every turn, runs in the one controller lifetime it started in: after a
  // Stop or a take-over at any point, even while a vendor request is in flight, nothing more runs, no
  // one is asked to confirm, and the desktop is not started again.
  const lifetime = controller.lifetime;
  const controlChanged = () => controller.lifetime !== lifetime;
  const signal = options.signal !== undefined ? { signal: options.signal } : {};
  await controller.start().catch((error: unknown) => { if (!(error instanceof DesktopBootOvertakenError)) throw error; }); // a Stop: ends below
  // A Stop or a take-over while the desktop was starting ends the run before the opening screenshot,
  // whose perform would otherwise start the desktop again.
  if (controlChanged()) return { text: "", calls: [], turns: 0, finished: false, stopReason: "desktop control changed during the run" };
  const first = await controller.perform({ type: "screenshot" }, { tool: "gemini.computer_use", ...signal });
  const scaler = screenScalerFor(controller.screen, COMPUTER_IMAGE_LIMITS.gemini, Object.hasOwn(options, "downscaleScreenshots") ? options.downscaleScreenshots : undefined);
  let opening: string;
  try {
    opening = fitPngBase64(Buffer.from(first.png!).toString("base64"), scaler);
  } catch (error) {
    if (!(error instanceof ComputerImageScaleError)) throw error;
    // An image over the limit that cannot be scaled is never sent.
    return { text: "", calls: [], turns: 0, finished: false, stopReason: error.message };
  }
  const contents: Record<string, unknown>[] = [
    { role: "user", parts: [{ text: options.task }, inlinePng(opening)] }
  ];
  const calls: { name: string; outcome: NativeCallOutcome }[] = [];
  const maxTurns = options.maxTurns ?? 15;
  let text = "";
  for (let turn = 1; turn <= maxTurns; turn += 1) {
    if (controlChanged()) return { text, calls, turns: turn - 1, finished: false, stopReason: "desktop control changed during the run" };
    const reply = await postJson(fetchImpl, "Gemini", options.url, await options.headers(), {
      contents: windowGeminiContents(contents, screenshotWindow),
      tools: [geminiComputerUseTool()]
    }, options.signal);
    // A Stop or a take-over while the request was in flight ends the run before any of its reply runs.
    if (controlChanged()) return { text, calls, turns: turn, finished: false, stopReason: "desktop control changed during the run" };
    const content = firstCandidateContent(reply);
    contents.push(content);
    const parts = (content.parts as Record<string, unknown>[] | undefined) ?? [];
    text = parts.flatMap((part) => (typeof part.text === "string" ? [part.text] : [])).join("").trim() || text;
    const functionCalls = parts.flatMap((part) => (isObject(part.functionCall) ? [part.functionCall] : []));
    if (functionCalls.length === 0) return { text, calls, turns: turn, finished: true };
    const responses: Record<string, unknown>[] = [];
    for (const call of functionCalls) {
      const name = String(call.name);
      const args = isObject(call.args) ? call.args : {};
      const confirmation = await confirm(controller, name, args, options.sensitiveTyping === true);
      // A Stop or a take-over during the confirmation reads as that, even when the person then declined.
      if (confirmation === "declined") return { text, calls, turns: turn, finished: false, ...(controlChanged() ? { stopReason: "desktop control changed during the run" } : {}) };
      const outcome = await performNativeCall(controller, `gemini.${name}`, () => parseGeminiComputerCall(name, args, controller.screen), {
        approvalDecided: confirmation === "confirmed", lifetime, ...(options.sensitiveTyping === true ? { sensitiveTyping: true } : {}), ...signal
      });
      // What the model is told: an image over the limit that cannot be scaled becomes an error, never an oversize image.
      const seen = outcomeForModel(outcome, scaler);
      // A screenshot has no effect, so it fails as a call; any other call has already run.
      const unscalable = outcome.ok && !seen.ok && name !== "take_screenshot";
      calls.push({ name, outcome: unscalable ? withoutImage(outcome) : seen.ok === outcome.ok ? outcome : seen });
      // A Stop or a take-over during the call ends the run here, before another request to the vendor.
      if (controlChanged() || controller.takeoverActive) {
        return { text, calls, turns: turn, finished: false, stopReason: "desktop control changed during the run" };
      }
      // The call ran but its screenshot cannot be sent: ending the run, as for the opening screenshot, keeps the model from retrying it.
      if (unscalable) return { text, calls, turns: turn, finished: false, stopReason: seen.error ?? "the screenshot could not be scaled" };
      responses.push(functionResponse(call, seen, confirmation === "confirmed"));
    }
    contents.push({ role: "user", parts: responses });
  }
  return { text, calls, turns: maxTurns, finished: false };
}

async function confirm(controller: ComputerUseController, name: string, args: Record<string, unknown>, sensitiveTyping: boolean): Promise<"none" | "confirmed" | "declined"> {
  const safety = args.safety_decision;
  if (!isObject(safety) || safety.decision !== "require_confirmation") return "none";
  let actions: readonly ComputerAction[];
  try {
    actions = parseGeminiComputerCall(name, args, controller.screen);
  } catch {
    return "none"; // the call fails on its arguments and never runs
  }
  const reason = `Gemini asks for confirmation: ${String(safety.explanation ?? "no reason given")}`;
  return (await confirmFlaggedCall(controller, `gemini.${name}`, actions, reason, { sensitiveTyping })) ? "confirmed" : "declined";
}

/** The outcome of a call that ran, without the screenshot that could not be sent. */
function withoutImage(outcome: NativeCallOutcome): NativeCallOutcome {
  const { pngBase64: _image, ...rest } = outcome;
  return rest;
}

function functionResponse(call: Record<string, unknown>, outcome: NativeCallOutcome, acknowledged: boolean): Record<string, unknown> {
  const response: Record<string, unknown> = outcome.ok ? { status: "ok" } : { error: outcome.error };
  if (acknowledged) response.safety_acknowledgement = "true";
  return {
    functionResponse: {
      // Gemini 3 numbers its calls; each answer names the call it answers.
      ...(typeof call.id === "string" ? { id: call.id } : {}),
      name: String(call.name),
      response,
      ...(outcome.pngBase64 !== undefined ? { parts: [inlinePng(outcome.pngBase64)] } : {})
    }
  };
}

function inlinePng(data: string): Record<string, unknown> {
  return { inlineData: { mimeType: "image/png", data } };
}

function firstCandidateContent(reply: Record<string, unknown>): Record<string, unknown> {
  const candidates = reply.candidates;
  const content = Array.isArray(candidates) && isObject(candidates[0]) ? candidates[0].content : undefined;
  if (!isObject(content)) throw new Error(`Gemini returned no candidate: ${JSON.stringify(reply).slice(0, 300)}`);
  return { role: "model", parts: Array.isArray(content.parts) ? content.parts : [] };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The Vertex AI `generateContent` URL for a model, on the `global` endpoint unless you name a region. */
export function vertexGeminiGenerateContentUrl(options: { readonly project: string; readonly model: string; readonly location?: string }): string {
  const location = options.location ?? "global";
  const host = location === "global" ? "aiplatform.googleapis.com" : `${location}-aiplatform.googleapis.com`;
  return `https://${host}/v1/projects/${options.project}/locations/${location}/publishers/google/models/${options.model}:generateContent`;
}

/** Bearer-token headers for Vertex AI from a service-account key. */
export function vertexHeaders(serviceAccount: ServiceAccount): () => Promise<Record<string, string>> {
  const token = createServiceAccountTokenSource(serviceAccount);
  return async () => ({ authorization: `Bearer ${await token()}` });
}
import { localOnlyFetch } from "@omega/core";
