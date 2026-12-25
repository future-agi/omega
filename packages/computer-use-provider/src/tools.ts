/**
 * The generic computer tools: `computer_screenshot`, `computer_click`, `computer_move`,
 * `computer_drag`, `computer_type`, `computer_key`, `computer_scroll`, `computer_wait` and
 * `computer_open_app`, plus `computer_zoom`, `computer_hold_key`, `computer_cursor_position` and `computer_open_url` on a desktop that supports them (`extendedTools: false` leaves those four out). They work with any model that can read an image from a tool result.
 *
 * Each tool parses its arguments into a {@link ComputerAction}, runs it through the controller (policy,
 * record, take-over) and returns a small JSON result. The screenshot (the one asked for, or the one
 * taken after an action) goes to the model as an image part through `emitMedia`, never inside the JSON.
 * Every tool is annotated `approval: always`, so the runtime asks its `approveTool` about each call
 * and refuses the call when none is configured. The policy's approver is still asked about every call
 * at or above the threshold: by `createComputerUseApprovalHandler` when that is the
 * `approveTool`, and otherwise by the tool itself before the action runs.
 */
import { defineTool, type ContentPart, type ImageDetail, type JsonObject, type JsonValue, type ToolDefinition, type ToolExecutionContext } from "@omega/core";

import { COMPUTER_MAX_URL_CHARS, ComputerActionError, MAX_HOLD_KEY_SECONDS, parseComputerAction, type ComputerAction, type ComputerScreen } from "./actions.js";
import type { ComputerActionOutcome, ComputerUseController } from "./controller.js";
import { computerActionRisk } from "./policy.js";
import { describeComputerAction } from "./session-record.js";
import { ownOption } from "./own-options.js";
import { redactTypedAction } from "./typed-text.js";

/** The generic tool names, in the order {@link createComputerUseTools} returns them. */
export const OMEGA_COMPUTER_USE_TOOL_NAMES = [
  "computer_screenshot",
  "computer_click",
  "computer_move",
  "computer_drag",
  "computer_type",
  "computer_key",
  "computer_scroll",
  "computer_wait",
  "computer_open_app"
] as const;

/**
 * The tools offered on top of {@link OMEGA_COMPUTER_USE_TOOL_NAMES} when the desktop can do what each needs:
 * `computer_zoom` (a desktop with `zoom`), `computer_hold_key` (`supportsHoldKey`) and `computer_cursor_position`
 * (a desktop with `cursorPosition`) and `computer_open_url` (`supportsOpenUrl`, which a sandbox desktop has when its apps include the browser app). On by default; `extendedTools: false` leaves them out.
 */
export const OMEGA_COMPUTER_USE_EXTENDED_TOOL_NAMES = ["computer_zoom", "computer_hold_key", "computer_cursor_position", "computer_open_url"] as const;

/** One of {@link OMEGA_COMPUTER_USE_TOOL_NAMES} or {@link OMEGA_COMPUTER_USE_EXTENDED_TOOL_NAMES}. */
export type ComputerUseToolName = (typeof OMEGA_COMPUTER_USE_TOOL_NAMES)[number] | (typeof OMEGA_COMPUTER_USE_EXTENDED_TOOL_NAMES)[number];

/** Options for {@link createComputerUseTools}. */
export interface ComputerUseToolsOptions {
  /**
   * What the tools' x and y mean: `"pixels"` on the screenshot, or `"normalized"` 0 to 999 across
   * each axis (the convention some vision models, such as Gemini, are trained on).
   *
   * @default "pixels"
   */
  readonly coordinates?: "pixels" | "normalized";
  /** The `imageDetail` sent with each screenshot. When absent, none is sent. */
  readonly imageDetail?: ImageDetail;
  /**
   * Offer `computer_zoom`, `computer_hold_key`, `computer_cursor_position` and `computer_open_url` when the desktop supports each
   * ({@link OMEGA_COMPUTER_USE_EXTENDED_TOOL_NAMES}). Set `false` to offer only the nine base tools.
   *
   * @default true
   */
  readonly extendedTools?: boolean;
}

const APPROVAL = { mode: "always", reason: "computer-use actions are decided by the computer-use policy" } as const;

/** Builds the generic computer tools over a controller and registers them with it. */
export function createComputerUseTools(controller: ComputerUseController, options: ComputerUseToolsOptions = {}): ToolDefinition[] {
  const screen = controller.screen;
  const coordinates = options.coordinates ?? "pixels";
  const where = coordinates === "pixels"
    ? `x and y are pixels from the top-left corner of the ${screen.width}x${screen.height} screenshot`
    : "x and y run from 0 to 999 across the screenshot's width and height, from the top-left corner";
  const axis = (name: string) => ({
    type: "integer",
    minimum: 0,
    maximum: coordinates === "pixels" ? (name.endsWith("x") ? screen.width - 1 : screen.height - 1) : 999,
    description: `${name.endsWith("x") ? "Horizontal" : "Vertical"} position; ${where}.`
  });
  const px = (value: unknown, size: number): unknown => {
    if (coordinates !== "normalized") return value;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 999) {
      throw new ComputerActionError("normalized coordinates must be integers from 0 to 999");
    }
    return Math.min(size - 1, Math.round((value / 1000) * size));
  };
  const modifiers = { type: "array", maxItems: 4, items: { type: "string" }, description: "Modifiers to hold during the action, such as ctrl, alt, shift or super." };
  const x = (value: unknown) => px(value, screen.width);
  const y = (value: unknown) => px(value, screen.height);
  const parse = (raw: unknown): ComputerAction => parseComputerAction(raw, screen);
  const openApp = () => {
    const apps = controller.openableApps;
    const description = apps.length === 0
      ? "Start one of the desktop's apps by id. None can be opened here: no app's program is installed in this desktop."
      : `Start one of the desktop's allowed apps by id: ${apps.join(", ")}. Take a screenshot afterwards to find its window.`;
    // A missing program leaves the words, never the schema's choice: it may have been installed since the last look, and the desktop names one that is not there.
    const complete = apps.length > 0 && controller.desktop.apps.every((app) => apps.includes(app));
    return { description, properties: { app: { type: "string", ...(complete ? { enum: [...apps] } : {}) } } };
  };

  const baseSpecs: readonly ToolSpec[] = [
    {
      name: "computer_screenshot",
      title: "Take a screenshot",
      description: `Take a screenshot of the whole ${screen.width}x${screen.height} desktop. Look before you act, and again whenever you are unsure what changed.`,
      properties: {},
      required: [],
      readOnly: true,
      riskiest: { type: "screenshot" },
      toAction: () => ({ type: "screenshot" })
    },
    {
      name: "computer_click",
      title: "Click",
      description: `Click at a point on the desktop; ${where}. Set clicks to 1, 2 or 3 (double: true also means 2, double: false means 1). Set button for a right or middle click. Returns a screenshot taken after the click.`,
      properties: {
        x: axis("x"), y: axis("y"), button: { type: "string", enum: ["left", "right", "middle"] },
        clicks: { type: "integer", minimum: 1, maximum: 3 }, double: { type: "boolean" }, modifiers
      },
      required: ["x", "y"],
      riskiest: { type: "click", x: 0, y: 0, button: "left", clicks: 1, modifiers: ["super"] },
      toAction: (args) => {
        let clicks = own(args, "clicks");
        const double = own(args, "double");
        if (double !== undefined) {
          if (typeof double !== "boolean") throw new ComputerActionError("double must be a boolean");
          const legacyCount = double ? 2 : 1;
          if (clicks !== undefined && clicks !== legacyCount) throw new ComputerActionError("clicks conflicts with double");
          clicks = legacyCount;
        }
        return parse({ type: "click", x: x(own(args, "x")), y: y(own(args, "y")), button: own(args, "button"), clicks, modifiers: own(args, "modifiers") });
      }
    },
    {
      name: "computer_move",
      title: "Move the pointer",
      description: `Move the mouse pointer without clicking, for hover menus and tooltips; ${where}.`,
      properties: { x: axis("x"), y: axis("y") },
      required: ["x", "y"],
      riskiest: { type: "move", x: 0, y: 0 },
      toAction: (args) => parse({ type: "move", x: x(args.x), y: y(args.y) })
    },
    {
      name: "computer_drag",
      title: "Drag",
      description: `Press the left button at the start point, move to the end point and release; ${where}.`,
      properties: { start_x: axis("start_x"), start_y: axis("start_y"), end_x: axis("end_x"), end_y: axis("end_y") },
      required: ["start_x", "start_y", "end_x", "end_y"],
      riskiest: { type: "drag", from: { x: 0, y: 0 }, to: { x: 0, y: 0 }, button: "left" },
      toAction: (args) => parse({ type: "drag", from: { x: x(args.start_x), y: y(args.start_y) }, to: { x: x(args.end_x), y: y(args.end_y) } })
    },
    {
      name: "computer_type",
      title: "Type text",
      description: "Type text into the focused window, as if on a keyboard. Click the text field first. Use computer_key for Enter, Tab or shortcuts. Set sensitive to true when the field takes a password or other credential: the session record then stores only the length.",
      properties: { text: { type: "string", minLength: 1, maxLength: 2000 }, sensitive: { type: "boolean" } },
      required: ["text"],
      riskiest: { type: "type", text: "a" },
      toAction: (args) => parse({ type: "type", text: args.text, ...(args.sensitive === true ? { sensitive: true } : {}) })
    },
    {
      name: "computer_key",
      title: "Press keys",
      description: "Press a key or a shortcut in the focused window: 'Return', 'Tab', 'Escape', 'ctrl+a', 'ctrl+x ctrl+s' (chords separated by spaces are pressed in order).",
      properties: { keys: { type: "string", minLength: 1 } },
      required: ["keys"],
      riskiest: { type: "key", keys: "super" },
      toAction: (args) => parse({ type: "key", keys: args.keys })
    },
    {
      name: "computer_scroll",
      title: "Scroll",
      description: `Scroll the window under a point; ${where}. amount is the number of wheel steps (default 3).`,
      properties: { x: axis("x"), y: axis("y"), direction: { type: "string", enum: ["up", "down", "left", "right"] }, amount: { type: "integer", minimum: 1, maximum: 20 }, modifiers },
      required: ["x", "y", "direction"],
      riskiest: { type: "scroll", x: 0, y: 0, direction: "down", amount: 1, modifiers: ["super"] },
      toAction: (args) => parse({ type: "scroll", x: x(own(args, "x")), y: y(own(args, "y")), direction: own(args, "direction"), amount: own(args, "amount"), modifiers: own(args, "modifiers") })
    },
    {
      name: "computer_wait",
      title: "Wait",
      description: "Wait for the screen to settle (an app starting, a page loading), then take a screenshot. ms defaults to 1000, at most 10000.",
      properties: { ms: { type: "integer", minimum: 0, maximum: 10000 } },
      required: [],
      readOnly: true,
      riskiest: { type: "wait", ms: 0 },
      toAction: (args) => parse({ type: "wait", ms: args.ms })
    },
    {
      name: "computer_open_app",
      title: "Open an app",
      // Read each time the tool is shown: an agent's tools are built before its desktop starts and says which programs it has.
      get description() { return openApp().description; },
      get properties() { return openApp().properties; },
      required: ["app"],
      riskiest: { type: "open_app", app: "app" },
      toAction: (args) => parse({ type: "open_app", app: args.app })
    }
  ];

  // A region's far corner is exclusive, so a normalized end value covers the whole 1/1000 cell it names.
  const edge = (value: unknown, size: number): unknown => {
    if (coordinates !== "normalized") return value;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 999) {
      throw new ComputerActionError("normalized coordinates must be integers from 0 to 999");
    }
    return Math.min(size, Math.ceil(((value + 1) / 1000) * size));
  };
  const start = (value: unknown, size: number): unknown => {
    if (coordinates !== "normalized") return value;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 999) {
      throw new ComputerActionError("normalized coordinates must be integers from 0 to 999");
    }
    return Math.min(size - 1, Math.floor((value / 1000) * size));
  };
  // A zoom's far corner is not included, so it may sit on the screen's edge (width or height) in pixels.
  const far = (name: string) => {
    const spec = axis(name) as { maximum: number } & JsonObject;
    return { ...spec, maximum: coordinates === "pixels" ? spec.maximum + 1 : 999 };
  };
  const extendedSpecs: ToolSpec[] = [];
  if (!(Object.hasOwn(options, "extendedTools") && options.extendedTools === false)) {
    if (controller.supportsZoom) {
      extendedSpecs.push({
        name: "computer_zoom",
        title: "Zoom into a region",
        description: `Capture one region of the desktop at full resolution, to read small text or inspect detail. x0, y0 is the top-left corner and x1, y1 the far corner, which is not included; ${where}. Each side is 8 to 1568 pixels. Nothing on the screen changes.`,
        properties: { x0: axis("x"), y0: axis("y"), x1: far("x"), y1: far("y") },
        required: ["x0", "y0", "x1", "y1"],
        readOnly: true,
        riskiest: { type: "zoom", region: [0, 0, 8, 8] },
        toAction: (args) => parse({ type: "zoom", region: [start(own(args, "x0"), screen.width), start(own(args, "y0"), screen.height), edge(own(args, "x1"), screen.width), edge(own(args, "y1"), screen.height)] })
      });
    }
    if (controller.supportsHoldKey) {
      extendedSpecs.push({
        name: "computer_hold_key",
        title: "Hold a key",
        description: "Hold one key down for a number of seconds, then release it (for example Shift_L while a page loads, or an arrow key in a game). key is a single key name; duration is 0 to 10 seconds. Use computer_key for chords. Returns a screenshot taken afterwards.",
        properties: { key: { type: "string", minLength: 1, maxLength: 32 }, duration: { type: "number", minimum: 0, maximum: MAX_HOLD_KEY_SECONDS } },
        required: ["key", "duration"],
        riskiest: { type: "hold_key", key: "super", duration: MAX_HOLD_KEY_SECONDS },
        toAction: (args) => parse({ type: "hold_key", key: own(args, "key"), duration: own(args, "duration") })
      });
    }
    if (controller.supportsCursorPosition) {
      extendedSpecs.push({
        name: "computer_cursor_position",
        title: "Read the pointer position",
        description: `Report where the mouse pointer is now; ${where}. Nothing on the screen changes.`,
        properties: {},
        required: [],
        readOnly: true,
        riskiest: { type: "cursor_position" },
        toAction: (args) => {
          if (Object.keys(args).some((key) => key !== "callId")) throw new ComputerActionError("computer_cursor_position takes no arguments"); // the runtime adds the transport callId to every call
          return { type: "cursor_position" };
        }
      });
    }
    if (controller.supportsOpenUrl) {
      extendedSpecs.push({
        name: "computer_open_url",
        title: "Open a URL",
        get description() {
          return "Open an http or https address in the desktop's browser app. Other schemes (file, javascript, data) and addresses with a user name or password are refused. Take a screenshot afterwards to see the page." +
            (canOpenBrowser(controller) ? "" : " It cannot open one now: the browser's program is not installed in this desktop.");
        },
        properties: { url: { type: "string", minLength: 1, maxLength: COMPUTER_MAX_URL_CHARS } },
        required: ["url"],
        riskiest: { type: "open_url", url: "https://example.com/" },
        toAction: (args) => parse({ type: "open_url", url: own(args, "url") })
      });
    }
  }
  const specs: readonly ToolSpec[] = [...baseSpecs, ...extendedSpecs];

  // The runs whose screenshot budget is spent. A run keeps a bounded amount of tool media in the model's
  // view (the runtime's `toolMediaBudget`, 16 parts by default). These tools are `resultMediaRetention:
  // "recent"`, so an older screenshot normally leaves the model's context to make room for the new one and
  // a run can take any number of them. A screenshot is still omitted when no room can be made: one larger
  // than the whole byte budget, or a budget held by other tools' media. The model can then no longer see the
  // screen. Acting on a desktop it cannot see is what `createComputerUseAgent` refuses up front for a blind
  // provider, so from then on this run's actions are refused before they reach the desktop.
  const blindRuns = new Set<string>();
  return specs.map((spec) => {
    controller.registerTool(spec.name, (args) => [spec.toAction(args)]);
    return defineTool<JsonObject, JsonValue>({
      name: spec.name,
      get description() { return spec.description; },
      get inputSchema(): JsonObject { return { type: "object", properties: spec.properties, required: [...spec.required], additionalProperties: false }; },
      annotations: {
        title: spec.title,
        readOnly: spec.readOnly === true,
        // The runtime's approveTool sees only this declared risk, so it is the riskiest call the tool can make (a system chord is high).
        risk: computerActionRisk(spec.riskiest, controller.policy),
        approval: APPROVAL,
        timeoutMs: 60_000,
        // Each screenshot replaces the last as the screen's state; old ones leave the model's context first.
        resultMediaRetention: "recent",
        ...(spec.name === "computer_screenshot" || spec.name === "computer_zoom" ? { resultMedia: ["image"] as const } : {})
      },
      async execute(args, context) {
        const run = (context as { readonly runId?: string } | undefined)?.runId ?? "";
        if (blindRuns.has(run)) {
          throw new Error(
            "This run's screenshot budget has no room left (the last screenshot could not be shown to you, and no older one could make room), " +
              "so the screen can no longer be shown to you. No action was taken. " +
              "Stop here and report what you did and what you saw last; continue the task in a new run."
          );
        }
        // Skip the approver only for a call the policy's own approval handler approved.
        const approvalDecided = controller.takeApprovedCall(args.callId, spec.name, args);
        const outcome = await controller.perform(spec.toAction(args), {
          tool: spec.name, approvalDecided, ...(context?.signal !== undefined ? { signal: context.signal } : {})
        });
        const result = deliverComputerOutcome(outcome, controller.screen, context, options.imageDetail, controller.record.redactsTypedText);
        if (outcome.cursorPosition !== undefined) {
          const { x: px, y: py } = outcome.cursorPosition;
          result.cursorPosition = coordinates === "pixels"
            ? { x: px, y: py }
            : { x: Math.floor((px / screen.width) * 1000), y: Math.floor((py / screen.height) * 1000) };
        }
        if (result.screenshotMediaOmitted === "budget_exceeded") blindRuns.add(run);
        return result;
      }
    });
  });
}

/** Whether the browser app is one the desktop can open, as far as it says ({@link ComputerDesktop.openableApps}). */
function canOpenBrowser(controller: ComputerUseController): boolean {
  const browser = ownOption(controller.desktop, "browserApp");
  return browser === undefined || !controller.desktop.apps.includes(browser) || controller.openableApps.includes(browser);
}

/** An argument the call itself carries, read once; inherited properties do not count. */
function own(args: JsonObject, name: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(args, name);
  if (descriptor !== undefined && !("value" in descriptor)) throw new ComputerActionError(`${name} must be a plain value`);
  return descriptor?.value;
}

interface ToolSpec {
  readonly name: ComputerUseToolName;
  readonly title: string;
  readonly description: string;
  readonly properties: JsonObject;
  readonly required: readonly string[];
  readonly readOnly?: boolean;
  /** The riskiest action the tool can make, for its declared risk. */
  readonly riskiest: ComputerAction;
  readonly toAction: (args: JsonObject) => ComputerAction;
}

/**
 * The JSON result for an outcome, after sending its screenshot to the model as an image part. Shared
 * by the generic tools and the vendor-native tools.
 */
export function deliverComputerOutcome(
  outcome: ComputerActionOutcome,
  screen: ComputerScreen,
  context: ToolExecutionContext,
  imageDetail?: ImageDetail,
  redactTypedText = false
): JsonObject {
  const result: Record<string, JsonValue> = {
    ok: true,
    // Typed text is not echoed to the model when the action is marked sensitive or the record redacts it.
    action: redactTypedAction(outcome.action, redactTypedText)?.marker ?? describeComputerAction(outcome.action),
    seq: outcome.seq,
    screen: `${screen.width}x${screen.height}`
  };
  if (outcome.activeWindow !== undefined) result.activeWindow = outcome.activeWindow;
  if (outcome.note !== undefined) result.note = outcome.note;
  if (outcome.png === undefined || outcome.screenshot === undefined) return result;
  result.screenshot = {
    seq: outcome.screenshot.seq,
    width: outcome.screenshot.width ?? screen.width,
    height: outcome.screenshot.height ?? screen.height,
    bytes: outcome.screenshot.bytes
  };
  const part: ContentPart = {
    type: "image",
    mimeType: "image/png",
    data: Buffer.from(outcome.png).toString("base64"),
    ...(imageDetail !== undefined ? { imageDetail } : {}),
    metadata: { source: "computer-use", seq: outcome.screenshot.seq }
  };
  const delivery = context.emitMedia?.([part]);
  if (delivery?.accepted === true) {
    result.screenshotDeliveredAsMedia = true;
  } else {
    result.screenshotDeliveredAsMedia = false;
    result.screenshotMediaOmitted = delivery === undefined ? "no_media_channel" : delivery.reason;
  }
  return result;
}
