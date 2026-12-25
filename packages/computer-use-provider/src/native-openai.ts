/**
 * OpenAI's own computer-use tool driving the same {@link ComputerUseController} as the generic
 * tools, over the Responses API. Two versions:
 *   - `computer`: each `computer_call` carries an ordered `actions` array.
 *   - `computer_use_preview`: one `action` per call, `pending_safety_checks` to acknowledge, and
 *     `truncation: "auto"`.
 * Each call is answered with a `computer_call_output` holding the screenshot after it. Coordinates are
 * pixels. Wire shape: OpenAI's "Computer use" guides as of 2026-10-08.
 */
import { ComputerActionError, COMPUTER_MAX_TYPE_CHARS, parseComputerAction, type ComputerAction, type ComputerScreen } from "./actions.js";
import type { ComputerUseController } from "./controller.js";
import { confirmFlaggedCall, performNativeCall, postJson, type NativeCallOutcome, type NativeComputerUseResult } from "./native.js";
import { DesktopBootOvertakenError } from "./boot-overtaken.js";
import { COMPUTER_IMAGE_LIMITS, ComputerImageScaleError, fitPngBase64, screenScalerFor, type ScreenScaler } from "./screen-scale.js";

/** The tool versions this adapter speaks. */
export type OpenAIComputerToolVersion = "computer" | "computer_use_preview";

/** The `tools` entry for a tool version on a screen. */
export function openaiComputerTool(version: OpenAIComputerToolVersion, screen: ComputerScreen): Record<string, unknown> {
  return version === "computer"
    ? { type: "computer" }
    : { type: "computer_use_preview", display_width: screen.width, display_height: screen.height, environment: "linux" };
}

const BUTTONS: Readonly<Record<string, "left" | "right" | "middle">> = { left: "left", right: "right", wheel: "middle" };
/** How many pixels one scroll step of the desktop moves, to turn `scroll_x`/`scroll_y` into steps. */
const PIXELS_PER_SCROLL_STEP = 100;

/**
 * Turns one OpenAI computer action into actions on a screen of `screen` pixels.
 *
 * @throws ComputerActionError for an action this desktop does not carry out, or bad arguments.
 */
export function parseOpenAIComputerAction(action: Record<string, unknown>, screen: ComputerScreen): ComputerAction[] {
  const fields = (...allowed: string[]): void => {
    for (const key of Object.keys(action)) {
      if (key !== "type" && !allowed.includes(key)) throw new ComputerActionError(`'${key}' is not supported on ${String(action.type)}`);
    }
  };
  const parse = (raw: unknown) => parseComputerAction(raw, screen);
  switch (action.type) {
    case "screenshot":
      return [{ type: "screenshot" }];
    case "click": {
      fields("x", "y", "button", "keys");
      const name = action.button === undefined ? "left" : action.button;
      if (typeof name !== "string" || !Object.hasOwn(BUTTONS, name)) throw new ComputerActionError(`the '${String(name)}' button is not supported; use left, right or wheel`);
      return [parse({ type: "click", x: action.x, y: action.y, button: BUTTONS[name], clicks: 1, modifiers: Object.hasOwn(action, "keys") ? action.keys : undefined })];
    }
    case "double_click":
      fields("x", "y", "keys");
      return [parse({ type: "click", x: action.x, y: action.y, button: "left", clicks: 2, modifiers: Object.hasOwn(action, "keys") ? action.keys : undefined })];
    case "move":
    case "drag": {
      if (action.keys !== undefined && !(Array.isArray(action.keys) && action.keys.length === 0)) {
        throw new ComputerActionError(`holding modifier keys during ${action.type} is not supported`);
      }
      if (action.type === "move") return [parse({ type: "move", x: action.x, y: action.y })];
      const path = action.path;
      if (!Array.isArray(path) || path.length !== 2) throw new ComputerActionError("drag needs a path of exactly two points; a longer path is not supported");
      return [parse({ type: "drag", from: path[0], to: path[1], button: "left" })];
    }
    case "scroll": {
      fields("x", "y", "scroll_x", "scroll_y", "keys");
      const out: ComputerAction[] = [];
      const addAxis = (field: "scroll_x" | "scroll_y", positive: string, negative: string): void => {
        const pixels = action[field];
        if (pixels === undefined || pixels === 0) return;
        if (typeof pixels !== "number" || !Number.isFinite(pixels)) throw new ComputerActionError(`${field} must be a finite number`);
        const amount = Math.min(20, Math.max(1, Math.round(Math.abs(pixels) / PIXELS_PER_SCROLL_STEP)));
        out.push(parse({ type: "scroll", x: action.x, y: action.y, direction: pixels > 0 ? positive : negative, amount, modifiers: Object.hasOwn(action, "keys") ? action.keys : undefined }));
      };
      addAxis("scroll_y", "down", "up");
      addAxis("scroll_x", "right", "left");
      if (out.length === 0) throw new ComputerActionError("scroll needs a non-zero scroll_x or scroll_y");
      return out;
    }
    case "keypress": {
      const keys = action.keys;
      if (!Array.isArray(keys) || keys.length === 0 || !keys.every((key) => typeof key === "string")) {
        throw new ComputerActionError("keys must be a list of key names such as ['CTRL', 'S']");
      }
      return [parse({ type: "key", keys: keys.map((key) => (key.length === 1 ? key.toLowerCase() : key)).join("+") })];
    }
    case "type": {
      const text = action.text;
      if (typeof text !== "string" || text.length <= COMPUTER_MAX_TYPE_CHARS) return [parse({ type: "type", text })];
      // Longer text becomes several type actions, each validated and approved on its own, split
      // between code points.
      const chunks: ComputerAction[] = [];
      for (let start = 0; start < text.length;) {
        let end = Math.min(text.length, start + COMPUTER_MAX_TYPE_CHARS);
        if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!) && /[\uDC00-\uDFFF]/.test(text[end]!)) end -= 1;
        chunks.push(parse({ type: "type", text: text.slice(start, end) }));
        start = end;
      }
      return chunks;
    }
    case "wait":
      return [{ type: "wait", ms: 2000 }];
    default:
      throw new ComputerActionError(`'${String(action.type)}' is not an action this desktop carries out`);
  }
}

/** Options for {@link runOpenAIComputerUse}. */
export interface OpenAIComputerUseOptions {
  readonly controller: ComputerUseController;
  /** A model that supports the tool version, such as `computer-use-preview` for the preview tool. */
  readonly model: string;
  readonly apiKey: string;
  readonly task: string;
  /** @default "computer" */
  readonly version?: OpenAIComputerToolVersion;
  /** @default "https://api.openai.com/v1/responses" */
  readonly url?: string;
  /** At most this many model calls. @default 15 */
  readonly maxTurns?: number;
  /**
   * Fits each screenshot to OpenAI's image limit (1440x900), tells the preview tool the scaled
   * display size, and scales every coordinate the model returns back to real screen pixels. A
   * screen that fits is sent as it is. `false` sends the full screen. @default true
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
 * Runs a task with OpenAI's computer-use tool: carries out each `computer_call`'s actions in order
 * through the controller and answers it with the screenshot after them, until a response has no
 * `computer_call`. A call's `pending_safety_checks` go to the policy's approver first, once for each
 * action of the call, at `high` risk; a refusal ends the run before any of them runs. A call that
 * leaves no screenshot gets a fresh one through the controller; when none may be taken the run ends
 * unfinished, with `stopReason`, rather than send an empty image. A Stop or a take-over at any point of the
 * run (a call, its acknowledgement, a vendor request) ends it unfinished, with `stopReason`
 * `desktop control changed during the run`, and takes no further screenshot.
 */
export async function runOpenAIComputerUse(options: OpenAIComputerUseOptions): Promise<NativeComputerUseResult> {
  const { controller } = options;
  const version = options.version ?? "computer";
  // The whole run, every call of every turn and every recovery screenshot, runs in the one controller
  // lifetime it started in: after a Stop or a take-over at any point, even while a vendor request is in
  // flight, nothing more runs, no one is asked to acknowledge, and the desktop is not started again.
  const lifetime = controller.lifetime;
  const controlChanged = () => controller.lifetime !== lifetime;
  await controller.start().catch((error: unknown) => { if (!(error instanceof DesktopBootOvertakenError)) throw error; }); // a Stop: ends below
  // The model is shown (and aims at) the scaled screen; the controller keeps working in real pixels.
  const scaler = screenScalerFor(controller.screen, COMPUTER_IMAGE_LIMITS.openai, Object.hasOwn(options, "downscaleScreenshots") ? options.downscaleScreenshots : undefined);
  const tools = [openaiComputerTool(version, scaler.model)];
  const extra = version === "computer_use_preview" ? { truncation: "auto" } : {};
  const calls: { name: string; outcome: NativeCallOutcome }[] = [];
  let input: unknown = options.task;
  let previous: string | undefined;
  let text = "";
  const maxTurns = options.maxTurns ?? 15;
  for (let turn = 1; turn <= maxTurns; turn += 1) {
    if (controlChanged()) return { text, calls, turns: turn - 1, finished: false, stopReason: "desktop control changed during the run" };
    const reply = await postJson(localOnlyFetch(options.fetch ?? globalThis.fetch), "OpenAI", options.url ?? "https://api.openai.com/v1/responses", {
      authorization: `Bearer ${options.apiKey}`
    }, { model: options.model, tools, input, ...(previous !== undefined ? { previous_response_id: previous } : {}), ...extra }, options.signal);
    // A Stop or a take-over while the request was in flight ends the run before any of its reply runs.
    if (controlChanged()) return { text, calls, turns: turn, finished: false, stopReason: "desktop control changed during the run" };
    previous = String(reply.id);
    const output = Array.isArray(reply.output) ? (reply.output as Record<string, unknown>[]) : [];
    text = outputText(output) || text;
    const computerCalls = output.filter((item) => item.type === "computer_call");
    if (computerCalls.length === 0) return { text, calls, turns: turn, finished: true };
    const answers: Record<string, unknown>[] = [];
    for (const call of computerCalls) {
      const actions = Array.isArray(call.actions) ? (call.actions as Record<string, unknown>[]) : [call.action as Record<string, unknown>];
      const checks = Array.isArray(call.pending_safety_checks) ? (call.pending_safety_checks as Record<string, unknown>[]) : [];
      // A Stop or a take-over during the acknowledgement reads as that, even when the person then declined.
      if (checks.length > 0 && !(await acknowledge(controller, actions, checks, scaler, options.sensitiveTyping === true))) {
        return { text, calls, turns: turn, finished: false, ...(controlChanged() ? { stopReason: "desktop control changed during the run" } : {}) };
      }
      const name = actions.map((action) => String(action?.type)).join("+");
      const outcome = await performNativeCall(controller, `openai.${name}`, () => actions.flatMap((action) => parseOpenAIComputerAction(action ?? {}, scaler.model).map((parsed) => scaler.actionToReal(parsed))), {
        approvalDecided: checks.length > 0, lifetime, ...(options.sensitiveTyping === true ? { sensitiveTyping: true } : {}), ...(options.signal !== undefined ? { signal: options.signal } : {})
      });
      calls.push({ name, outcome });
      // A Stop or a take-over during the call ends the run here: a recovery screenshot would start the desktop again.
      if (controlChanged() || controller.takeoverActive) {
        return { text, calls, turns: turn, finished: false, stopReason: "desktop control changed during the run" };
      }
      // Every answer must carry a real screenshot; a call refused before any capture gets a governed one.
      const taken = outcome.pngBase64 ?? (await recoveryScreenshot(controller, `openai.${name}`, lifetime, options.signal));
      let png: string | undefined;
      try {
        png = taken === undefined ? undefined : fitPngBase64(taken, scaler);
      } catch (error) {
        if (!(error instanceof ComputerImageScaleError)) throw error;
        // An image over the limit that cannot be scaled is never sent.
        return { text, calls, turns: turn, finished: false, stopReason: error.message };
      }
      if (png === undefined) {
        return { text, calls, turns: turn, finished: false, stopReason: `no screenshot to answer the computer call with${outcome.ok ? "" : ` after: ${outcome.error ?? "failed"}`}` };
      }
      answers.push({
        type: "computer_call_output",
        call_id: call.call_id,
        ...(checks.length > 0 ? { acknowledged_safety_checks: checks } : {}),
        output: { type: "computer_screenshot", image_url: `data:image/png;base64,${png}`, ...(version === "computer" ? { detail: "original" } : {}) }
      });
    }
    input = answers;
  }
  return { text, calls, turns: maxTurns, finished: false };
}

async function recoveryScreenshot(controller: ComputerUseController, tool: string, lifetime: number, signal: AbortSignal | undefined): Promise<string | undefined> {
  // Never in another lifetime than the call's: after a Stop, perform would start the desktop again.
  if (controller.takeoverActive || controller.lifetime !== lifetime) return undefined;
  try {
    const shot = await controller.perform({ type: "screenshot" }, { tool, ...(signal !== undefined ? { signal } : {}) });
    if (controller.lifetime !== lifetime) return undefined;
    return shot.png !== undefined ? Buffer.from(shot.png).toString("base64") : undefined;
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}

async function acknowledge(controller: ComputerUseController, actions: readonly Record<string, unknown>[], checks: readonly Record<string, unknown>[], scaler: ScreenScaler, sensitiveTyping: boolean): Promise<boolean> {
  let parsed: ComputerAction[] = [];
  try {
    parsed = actions.flatMap((action) => parseOpenAIComputerAction(action ?? {}, scaler.model).map((item) => scaler.actionToReal(item)));
  } catch {
    // The call fails on its arguments and never runs; the approver still sees the checks.
  }
  const reason = `OpenAI flags this call: ${checks.map((check) => String(check.message ?? check.code)).join("; ")}`;
  return confirmFlaggedCall(controller, "openai.computer_call", parsed, reason, { sensitiveTyping });
}

function outputText(output: readonly Record<string, unknown>[]): string {
  return output
    .filter((item) => item.type === "message" && Array.isArray(item.content))
    .flatMap((item) => (item.content as Record<string, unknown>[]).flatMap((part) => (typeof part.text === "string" ? [part.text] : [])))
    .join("")
    .trim();
}
import { localOnlyFetch } from "@omega/core";
