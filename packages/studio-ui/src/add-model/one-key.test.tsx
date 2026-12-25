// Node-only controls: fake authenticated Studio client, in-memory hooks, static markup and a minimal focus host; no browser or network.
import { Children, isValidElement, type DependencyList, type EffectCallback, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioClient } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { AddModelSheet } from "./AddModelSheet.js";
import { afterFailure, afterKeyCheck, initialSheet, needLine, phaseLine, type SheetState } from "./add-model-state.js";
import * as access from "./model-access.js";
import type { StudioModelNeed } from "./model-access.js";

const KEY = ["sk", "agentcc", "ui-unit-not-real"].join("-");
const NEED: StudioModelNeed = {
  entryId: "gateway-agent", model: "futureagi:acme/unlisted", ready: false,
  provider: { id: "futureagi", name: "Future AGI", keyLabel: "Future AGI key (sk-agentcc-...)" },
  alternatives: [], setupCommand: "export AGENTCC_API_KEY=<your Future AGI key (sk-agentcc-...)>", setupNeedsRestart: true
};
const UNLISTED = "This model is not in the gateway catalogue for this key. Use futureagi:<catalogue-id> with an id listed by GET /v1/models.";
const SCOPE = "This is an EE agent key; use a Gateway API key. Create one in the Future AGI console under Gateway > API Keys.";
const CREDIT = "Out of Future AGI credits. Top up credits in the Future AGI console.";
function client(answer: (method: string, path: string, body: unknown) => unknown) {
  const sent: Array<{ method: string; path: string; body: unknown }> = [];
  const api = { send: async (method: string, path: string, body?: unknown) => { sent.push({ method, path, body }); return answer(method, path, body); } };
  return { api: api as unknown as StudioClient, sent };
}
// RED compiles on the old surface too, and exercises its actual "200 means ready" behaviour.
const giveEntryKey = (api: StudioClient, need: StudioModelNeed, key: string): Promise<unknown> => {
  const entry = Reflect.get(access, "giveEntryKey") as ((api: StudioClient, need: StudioModelNeed, key: string) => Promise<unknown>) | undefined;
  return entry === undefined ? access.giveSessionKey(api, need.provider!.id, key) : entry(api, need, key);
};

describe("one-key refusals reach the person unchanged (PR3-2)", () => {
  it("shows typed 422 and 503 messages instead of inventing a network failure or a Continue hint", async () => {
    const rows = [
      [422, "key_refused", SCOPE],
      [422, "key_refused", "The gateway did not accept this key. Check it on Gateway > API Keys."],
      [503, "provider_unreachable", CREDIT],
      [503, "provider_unreachable", "Budget reached (this key): your key's budget is used up. Raise this key's budget in the Future AGI console."],
      [503, "provider_unreachable", "Budget reached (your organization): your organization's budget is used up. Ask an organization admin to raise its budget in the Future AGI console."],
      [503, "provider_unreachable", "This agent's budget is used up. Raise this agent's budget in the Future AGI console."],
      [503, "provider_unreachable", "Future AGI billing is unavailable right now; calls are paused. Try again later."],
      [503, "provider_unreachable", "Future AGI credits are briefly held by calls in flight; try again in a moment."],
      [503, "provider_unreachable", "Not enough Future AGI credits for this request. Top up credits in the Future AGI console or try a smaller request."],
      [503, "provider_unreachable", "The gateway refused this request."],
      [422, "key_refused", "The gateway refused this request."],
      [503, "provider_unreachable", "The Future AGI gateway is limiting calls on this key; try again shortly."]
    ] as const;
    for (const [status, code, message] of rows) {
      const { api, sent } = client(() => { throw new StudioClientError(status, code, message); });
      const check = await access.giveSessionKey(api, "futureagi", KEY);
      const state = afterKeyCheck(initialSheet(NEED), check);
      expect(phaseLine(state.phase, NEED, state.problem)).toBe(message);
      expect(JSON.stringify(check)).not.toContain(KEY);
      expect(sent.map((item) => item.path)).toEqual([access.KEYS_PATH]);
    }
  });

  it("leaves vendor outcomes and 401 page authentication unchanged", async () => {
    const { api } = client(() => { throw new StudioClientError(503, "provider_unreachable", CREDIT); });
    const vendor = { ...NEED, provider: { id: "openai", name: "OpenAI", keyLabel: "OpenAI API key" } };
    const check = await access.giveSessionKey(api, "openai", KEY);
    expect(check).toBe("unreachable");
    expect(phaseLine(afterKeyCheck(initialSheet(vendor), check).phase, vendor))
      .toBe("Couldn't check this key with OpenAI just now. It is kept for this session: press Send anyway to use it, or Continue to check it again.");
    const unauthorized = client(() => { throw new StudioClientError(401, "unauthorized", "no valid page token"); });
    await expect(access.giveSessionKey(unauthorized.api, "futureagi", KEY)).rejects.toMatchObject({ status: 401 });
  });
});

describe("a kept gateway key is not proof the entry can run (PR3-3)", () => {
  it("keeps the sheet open for an unlisted entry, and closes only on a fresh ready need", async () => {
    for (const ready of [false, true]) {
      const next = { ...NEED, ready, setupCommand: ready ? null : UNLISTED, setupNeedsRestart: false };
      const { api, sent } = client((method) => method === "GET" ? next : { kept: true });
      expect(await giveEntryKey(api, NEED, KEY)).toEqual(ready ? "kept" : { outcome: "not-ready", need: next });
      expect(sent.map((item) => [item.method, item.path])).toEqual([["POST", access.KEYS_PATH], ["GET", access.needPath(NEED.entryId)]]);
      expect(sent.filter((item) => JSON.stringify(item).includes(KEY)).map((item) => item.method)).toEqual(["POST"]);
    }
  });

  it("does not turn a failed readiness read into ready, and preserves the one-POST vendor flow", async () => {
    const broken = client((method) => { if (method === "GET") throw new TypeError("readiness unavailable"); return { kept: true }; });
    await expect(giveEntryKey(broken.api, NEED, KEY)).rejects.toThrow("readiness unavailable");
    const vendor = { ...NEED, provider: { id: "openai", name: "OpenAI", keyLabel: "OpenAI API key" } };
    const byok = client(() => ({ kept: true }));
    expect(await giveEntryKey(byok.api, vendor, KEY)).toBe("kept");
    expect(byok.sent.map((item) => item.method)).toEqual(["POST"]);
  });
});

describe("one-key not-ready explanations (PR3-4, PR3-5)", () => {
  it("shows each server reason both initially and after checking again, never a missing-credentials or restart claim", () => {
    const reasons = [UNLISTED, "The gateway model catalogue could not be read. Paste the key again to re-check its model catalogue.",
      "AGENTCC_BASE_URL is not a gateway URL Studio sends a key to: it must be https (or http on this machine's loopback), with no user, query or fragment.", SCOPE, CREDIT];
    for (const why of reasons) {
      const need = { ...NEED, setupCommand: why, setupNeedsRestart: false };
      expect(needLine("Agent", need)).toBe(`Agent is written for ${NEED.model}. ${why}`);
      expect(phaseLine("still-missing", need)).toBe(why);
      expect(needLine("Agent", need)).not.toContain("no Future AGI credentials");
    }
    expect(needLine("Agent", NEED)).toContain("Studio found no Future AGI credentials");
  });
});

/** Persist the sheet's useState cells between static renders. Focus controls additionally retain refs and flush
 * the real effects after binding host refs; request routing and recovery decisions remain in AddModelSheet.
 * This Node host checks focus targets and live-region updates, not browser events or screen-reader speech.
 */
interface FocusEffects {
  refs: Array<{ current: unknown }>;
  refCursor: number;
  effects: Array<{ deps: DependencyList | undefined; cleanup?: ReturnType<EffectCallback> }>;
  effectCursor: number;
  pending: Array<() => void>;
}
const sheetHooks = vi.hoisted(() => ({ current: undefined as {
  values: unknown[]; cursor: number; focus?: FocusEffects | undefined;
} | undefined }));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      const frame = sheetHooks.current;
      if (frame === undefined) return actual.useState(initial);
      const slot = frame.cursor++;
      if (!(slot in frame.values)) frame.values[slot] = typeof initial === "function" ? (initial as () => T)() : initial;
      const set = (update: T | ((previous: T) => T)) => {
        frame.values[slot] = typeof update === "function" ? (update as (previous: T) => T)(frame.values[slot] as T) : update;
      };
      return [frame.values[slot] as T, set] as const;
    },
    useRef: <T,>(initial: T) => {
      const focus = sheetHooks.current?.focus;
      if (focus === undefined) return actual.useRef(initial);
      const slot = focus.refCursor++;
      return focus.refs[slot] ?? (focus.refs[slot] = { current: initial });
    },
    useEffect: (effect: EffectCallback, deps?: DependencyList) => {
      const focus = sheetHooks.current?.focus;
      if (focus === undefined) return actual.useEffect(effect, deps);
      const slot = focus.effectCursor++;
      const previous = focus.effects[slot];
      if (deps !== undefined && previous?.deps !== undefined && deps.length === previous.deps.length
        && deps.every((value, index) => Object.is(value, previous.deps![index]))) return;
      focus.pending.push(() => {
        if (typeof previous?.cleanup === "function") previous.cleanup();
        focus.effects[slot] = { deps, cleanup: effect() };
      });
    }
  };
});
const focusCleanups: Array<() => void> = [];
afterEach(() => {
  sheetHooks.current = undefined;
  for (const cleanup of focusCleanups.splice(0)) cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type ElementProps = Record<string, unknown> & { readonly children?: ReactNode };
function elements(node: ReactNode): Array<ReactElement<ElementProps>> {
  const found: Array<ReactElement<ElementProps>> = [];
  Children.forEach(node, (child) => {
    if (!isValidElement<ElementProps>(child)) return;
    found.push(child, ...elements(child.props.children));
  });
  return found;
}

/** Just the DOM operations used by the real focus effects. Disabling a fieldset is observed at commit; a test
 * chooses whether a browser drops focus to body or retains the disabled control. No recovery rule lives here.
 */
class FocusNode {
  disabled = false;
  isConnected = true;
  readonly focus = vi.fn(() => { if (!this.disabled) (document as unknown as { activeElement: FocusNode }).activeElement = this; });
  readonly children = new Set<unknown>();
  contains(node: unknown) { return this.children.has(node); }
}
function focusHost() {
  const body = new FocusNode();
  const field = new FocusNode();
  const primary = new FocusNode();
  const cancel = new FocusNode();
  const form = new FocusNode();
  for (const node of [field, primary, cancel]) form.children.add(node);
  // A writable document stand-in: focus() changes the same activeElement that production effects read.
  const doc = { body, activeElement: body, addEventListener: vi.fn(), removeEventListener: vi.fn() };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("HTMLElement", FocusNode);
  const alerts: string[] = [];
  let lastLive: string | undefined;
  return {
    body, field, primary, cancel, alerts,
    focusAt(node: FocusNode) { doc.activeElement = node; },
    commit(nodes: Array<ReactElement<ElementProps>>) {
      field.disabled = nodes.some((node) => node.type === "fieldset" && node.props.disabled === true);
      primary.disabled = nodes.find((node) => node.props["data-testid"] === "add-model-continue")?.props.disabled === true;
      for (const node of nodes) {
        const target = node.type === "form" ? form : node.props["data-testid"] === "add-model-key" ? field
          : node.props["data-testid"] === "add-model-continue" ? primary : undefined;
        const ref = Reflect.get(node, "ref") as { current: unknown } | null | undefined;
        if (target !== undefined && ref != null) ref.current = target;
      }
      const live = nodes.filter((node) => node.props.role === "alert" || node.props.role === "status");
      const snapshot = JSON.stringify(live.map((node) => [node.props.role, node.props.children]));
      if (snapshot !== lastLive) {
        for (const node of live) if (node.props.role === "alert" && typeof node.props.children === "string") alerts.push(node.props.children);
        lastLive = snapshot;
      }
    }
  };
}

function sheetHarness(api: StudioClient, need = NEED, host?: ReturnType<typeof focusHost>) {
  const focus: FocusEffects | undefined = host === undefined ? undefined
    : { refs: [], refCursor: 0, effects: [], effectCursor: 0, pending: [] };
  const frame = { values: [] as unknown[], cursor: 0, focus };
  if (focus !== undefined) focusCleanups.push(() => {
    for (const effect of focus.effects) if (typeof effect?.cleanup === "function") effect.cleanup();
  });
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  vi.spyOn(connection, "call").mockImplementation(<T,>(send: (api: StudioClient) => Promise<T>) => send(api));
  const done = vi.fn<(go: boolean) => void>();
  let tree: ReactElement | undefined;
  function SheetFrame() {
    frame.cursor = 0;
    if (focus !== undefined) { focus.refCursor = 0; focus.effectCursor = 0; }
    sheetHooks.current = frame;
    try { tree = AddModelSheet({ agent: "Gateway agent", need, done }); return tree; }
    finally { sheetHooks.current = undefined; }
  }
  function view() {
    const html = renderToStaticMarkup(<ConnectionProvider connection={connection}><SheetFrame /></ConnectionProvider>);
    if (tree === undefined) throw new Error("The real sheet did not render");
    const nodes = elements(tree);
    host?.commit(nodes);
    for (const effect of focus?.pending.splice(0) ?? []) effect();
    return { html, nodes };
  }
  function element(testId: string) {
    const found = view().nodes.find((node) => node.props["data-testid"] === testId);
    if (found === undefined) throw new Error(`Missing sheet element: ${testId}`);
    return found;
  }
  view();
  return {
    done, view,
    // AddModelSheet's first two state cells are the current need and the pure SheetState, at both pins.
    state: () => frame.values[1] as SheetState,
    need: () => frame.values[0] as StudioModelNeed,
    key: () => element("add-model-key").props.value,
    primary: () => element("add-model-continue"),
    paste(value: string) {
      (element("add-model-key").props.onChange as (event: { target: { value: string } }) => void)({ target: { value } });
    },
    submit() {
      const form = view().nodes.find((node) => node.type === "form");
      if (form === undefined) throw new Error("Missing sheet form");
      const preventDefault = vi.fn();
      (form.props.onSubmit as (event: { preventDefault: () => void }) => void)({ preventDefault });
      expect(preventDefault).toHaveBeenCalledOnce();
    },
    cancel() {
      const button = view().nodes.find((node) => node.type === "button" && node.props.children === "Cancel");
      if (button === undefined) throw new Error("Missing Cancel button");
      (button.props.onClick as () => void)();
    }
  };
}

const SAVED_CHECK_FAILED = "Your key is saved, but Studio could not check it just now.";
const READY: StudioModelNeed = { ...NEED, ready: true, setupCommand: null, setupNeedsRestart: false };
const calls = (sent: ReturnType<typeof client>["sent"]) => sent.map(({ method, path }) => [method, path]);
async function expectSavedCheckFailure(sheet: ReturnType<typeof sheetHarness>) {
  await vi.waitFor(() => expect(sheet.state().phase).toBe("readiness-failed"));
  expect(phaseLine(sheet.state().phase, sheet.need(), sheet.state().problem)).toBe(SAVED_CHECK_FAILED);
  expect(sheet.key()).toBe("");
  expect(sheet.primary().props.children).toBe("Check again");
  expect(sheet.primary().props.disabled).toBe(false);
  expect(sheet.done).not.toHaveBeenCalled();
}

describe("a saved key's failed readiness check has a working recovery action (CONT, Node)", () => {
  it("offers readiness-only recovery after a saved key's failed read, with one safe primary action in static markup", async () => {
    const { api, sent } = client((method) => {
      if (method === "GET") throw new TypeError("readiness unavailable");
      return { kept: true };
    });
    const sheet = sheetHarness(api);
    sheet.paste(KEY);
    sheet.submit();
    await expectSavedCheckFailure(sheet);
    expect(calls(sent)).toEqual([["POST", access.KEYS_PATH], ["GET", access.needPath(NEED.entryId)]]);
    const { html, nodes } = sheet.view();
    expect(nodes.filter((node) => node.props["data-variant"] === "primary")).toHaveLength(1);
    expect(nodes.find((node) => node.props.role === "alert")?.props.children).toBe(SAVED_CHECK_FAILED);
    expect(html).toMatch(/data-variant="primary"[^>]*>Check again<\/button>/);
    expect(html).not.toMatch(/>Continue<\/button>/);
    expect(html).toContain(SAVED_CHECK_FAILED);
    expect(html).toContain('value=""');
    expect(html).not.toContain(KEY);
    expect(JSON.stringify(sheet.state())).not.toContain(KEY);
  });

  it("recovery performs exactly one readiness GET, no second key POST, and completes only after the fresh ready answer", async () => {
    let reads = 0;
    let finishRead!: (need: StudioModelNeed) => void;
    const pending = new Promise<StudioModelNeed>((resolve) => { finishRead = resolve; });
    const { api, sent } = client((method) => {
      if (method === "POST") return { kept: true };
      if (++reads === 1) throw new TypeError("readiness unavailable");
      return pending;
    });
    const sheet = sheetHarness(api);
    sheet.paste(KEY);
    sheet.submit();
    await expectSavedCheckFailure(sheet);
    const before = sent.length;
    sheet.submit();
    await vi.waitFor(() => expect(sent).toHaveLength(before + 1));
    expect(sheet.state().phase).toBe("checking");
    const checking = sheet.view().nodes.find((node) => node.props["data-testid"] === "add-model-line");
    expect(checking?.props.role).toBe("status");
    expect(checking?.props.children).toBe("Checking…");
    expect(sheet.primary().props.disabled).toBe(true);
    expect(sheet.key()).toBe("");
    expect(sheet.done).not.toHaveBeenCalled();
    // Fresh render observes the actual busy guard; no reimplementation of the submit branch.
    sheet.submit();
    expect(sent).toHaveLength(before + 1);
    finishRead(READY);
    await vi.waitFor(() => expect(sheet.done).toHaveBeenCalledExactlyOnceWith(true));
    expect(sheet.need()).toEqual(READY);
    expect(sent.slice(before)).toEqual([{ method: "GET", path: access.needPath(NEED.entryId), body: undefined }]);
    expect(calls(sent)).toEqual([
      ["POST", access.KEYS_PATH], ["GET", access.needPath(NEED.entryId)], ["GET", access.needPath(NEED.entryId)]
    ]);
    expect(sent.filter(({ method }) => method === "POST")).toHaveLength(1);
    expect(sent.filter(({ method }) => method === "GET").every(({ body }) => body === undefined)).toBe(true);
  });

  it("a second failed readiness read keeps recovery available, and a not-ready answer never completes the sheet", async () => {
    let reads = 0;
    const notReady = { ...NEED, setupCommand: UNLISTED, setupNeedsRestart: false };
    const { api, sent } = client((method) => {
      if (method === "POST") return { kept: true };
      if (++reads === 1) throw new TypeError("readiness unavailable");
      if (reads === 2) throw new StudioClientError(500, "internal_error", "still unavailable");
      return notReady;
    });
    const sheet = sheetHarness(api);
    sheet.paste(KEY);
    sheet.submit();
    await expectSavedCheckFailure(sheet);
    sheet.submit();
    await expectSavedCheckFailure(sheet);
    expect(sent).toHaveLength(3);
    expect(sheet.view().html).not.toContain(KEY);
    sheet.submit();
    await vi.waitFor(() => expect(sheet.state().phase).toBe("still-missing"));
    expect(sheet.need()).toEqual(notReady);
    expect(phaseLine(sheet.state().phase, sheet.need())).toBe(UNLISTED);
    expect(sheet.done).not.toHaveBeenCalled();
    expect(calls(sent)).toEqual([
      ["POST", access.KEYS_PATH], ["GET", access.needPath(NEED.entryId)],
      ["GET", access.needPath(NEED.entryId)], ["GET", access.needPath(NEED.entryId)]
    ]);
    expect(sent.slice(1).every(({ body }) => body === undefined)).toBe(true);
  });

  it.each(["futureagi", "openai"] as const)("keeps the original pasted key and Continue after a failed %s key save", async (provider) => {
    const need = provider === "futureagi" ? NEED : {
      ...NEED, provider: { id: "openai", name: "OpenAI", keyLabel: "OpenAI API key" }
    };
    const failure = new StudioClientError(500, "internal_error", "save unavailable");
    let saves = 0;
    const { api, sent } = client((method) => {
      if (method === "GET") return { ...need, ready: true };
      if (++saves === 1) throw failure;
      return { kept: true };
    });
    const sheet = sheetHarness(api, need);
    const pasted = `  ${KEY}  `;
    sheet.paste(pasted);
    sheet.submit();
    await vi.waitFor(() => expect(sheet.state().phase).toBe("failed"));
    const expected = afterFailure({ ...initialSheet(need), phase: "checking" }, failure);
    expect(sheet.state()).toEqual(expected);
    expect(phaseLine(expected.phase, need, expected.problem)).toBe("That did not go through (save unavailable). Press Continue to try again.");
    expect(sheet.key()).toBe(pasted);
    expect(sheet.primary().props.children).toBe("Continue");
    expect(sheet.primary().props.disabled).toBe(false);
    expect(sheet.view().html).not.toContain("Check again");
    expect(sheet.done).not.toHaveBeenCalled();
    expect(calls(sent)).toEqual([["POST", access.KEYS_PATH]]);
    sheet.submit();
    await vi.waitFor(() => expect(sheet.done).toHaveBeenCalledExactlyOnceWith(true));
    expect(sent.map(({ method }) => method)).toEqual(provider === "futureagi" ? ["POST", "POST", "GET"] : ["POST", "POST"]);
    expect(sent.filter(({ method }) => method === "POST").map(({ body }) => body))
      .toEqual([{ provider, key: KEY }, { provider, key: KEY }]);
  });

  it("a failed gateway key POST keeps the paste-again path, never saved-key readiness recovery", async () => {
    let saves = 0;
    const { api, sent } = client((method) => {
      if (method === "GET") return READY;
      if (++saves === 1) throw new TypeError("save unavailable");
      return { kept: true };
    });
    const sheet = sheetHarness(api);
    sheet.paste(KEY);
    sheet.submit();
    await vi.waitFor(() => expect(sheet.state().phase).toBe("unreachable"));
    const message = "Studio could not confirm the gateway key check. Paste the key again to check it.";
    expect(sheet.view().nodes.find((node) => node.props.role === "alert")?.props.children).toBe(message);
    expect(sheet.primary().props.children).toBe("Continue");
    expect(sheet.primary().props.disabled).toBe(false);
    expect(sheet.key()).toBe("");
    expect(sheet.view().html).not.toContain(SAVED_CHECK_FAILED);
    expect(sheet.view().html).not.toContain("Check again");
    expect(sheet.view().html).not.toContain(KEY);
    expect(sheet.done).not.toHaveBeenCalled();
    expect(calls(sent)).toEqual([["POST", access.KEYS_PATH]]);
    sheet.submit();
    expect(calls(sent)).toEqual([["POST", access.KEYS_PATH]]);
    sheet.paste(KEY);
    sheet.submit();
    await vi.waitFor(() => expect(sheet.done).toHaveBeenCalledExactlyOnceWith(true));
    expect(calls(sent)).toEqual([
      ["POST", access.KEYS_PATH], ["POST", access.KEYS_PATH], ["GET", access.needPath(NEED.entryId)]
    ]);
    expect(sent.filter(({ method }) => method === "POST").map(({ body }) => body))
      .toEqual([{ provider: "futureagi", key: KEY }, { provider: "futureagi", key: KEY }]);
    expect(sent[2]?.body).toBeUndefined();
    expect(sheet.key()).toBe("");
  });

  it("editing the key after readiness failure returns to Continue and submits the replacement key", async () => {
    let reads = 0;
    const { api, sent } = client((method) => {
      if (method === "POST") return { kept: true };
      if (++reads === 1) throw new TypeError("readiness unavailable");
      return READY;
    });
    const sheet = sheetHarness(api);
    sheet.paste(KEY);
    sheet.submit();
    await expectSavedCheckFailure(sheet);
    const replacement = ["sk", "agentcc", "replacement-test"].join("-");
    sheet.paste(replacement);
    expect(sheet.state().phase).toBe("idle");
    expect(sheet.primary().props.children).toBe("Continue");
    sheet.submit();
    await vi.waitFor(() => expect(sheet.done).toHaveBeenCalledExactlyOnceWith(true));
    expect(calls(sent)).toEqual([
      ["POST", access.KEYS_PATH], ["GET", access.needPath(NEED.entryId)],
      ["POST", access.KEYS_PATH], ["GET", access.needPath(NEED.entryId)]
    ]);
    expect(sent[2]?.body).toEqual({ provider: "futureagi", key: replacement });
    expect(sheet.key()).toBe("");
  });

  it("Cancel from readiness recovery stops without another request", async () => {
    const { api, sent } = client((method) => {
      if (method === "GET") throw new TypeError("readiness unavailable");
      return { kept: true };
    });
    const sheet = sheetHarness(api);
    sheet.paste(KEY);
    sheet.submit();
    await expectSavedCheckFailure(sheet);
    sheet.cancel();
    expect(sheet.done).toHaveBeenCalledExactlyOnceWith(false);
    expect(calls(sent)).toEqual([["POST", access.KEYS_PATH], ["GET", access.needPath(NEED.entryId)]]);
  });

  it.each([[422, "key_refused", SCOPE], [503, "provider_unreachable", CREDIT]] as const)(
    "keeps typed gateway save-failure words and Continue for HTTP %s", async (status, code, message) => {
      const { api, sent } = client(() => { throw new StudioClientError(status, code, message); });
      const sheet = sheetHarness(api);
      sheet.paste(KEY);
      sheet.submit();
      await vi.waitFor(() => expect(sheet.state().phase).toBe(status === 422 ? "refused" : "unreachable"));
      expect(phaseLine(sheet.state().phase, sheet.need(), sheet.state().problem)).toBe(message);
      expect(sheet.view().nodes.find((node) => node.props.role === "alert")?.props.children).toBe(message);
      expect(sheet.primary().props.children).toBe("Continue");
      expect(sheet.key()).toBe("");
      expect(sheet.view().html).not.toContain(KEY);
      expect(sheet.done).not.toHaveBeenCalled();
      expect(calls(sent)).toEqual([["POST", access.KEYS_PATH]]);
    }
  );
});


describe("saved-key recovery focus and its existing live region (ONEKEY-UX-P2-01, Node)", () => {
  it.each(["body", "primary", "field"] as const)(
    "focuses Check again after readiness fails with focus retained at %s, and publishes the notice once", async (where) => {
      let rejectRead!: (error: Error) => void;
      const pending = new Promise<StudioModelNeed>((_resolve, reject) => { rejectRead = reject; });
      const { api, sent } = client((method) => method === "POST" ? { kept: true } : pending);
      const host = focusHost();
      const sheet = sheetHarness(api, NEED, host);
      expect(document.activeElement).toBe(host.field);
      sheet.paste(KEY);
      sheet.submit();
      await vi.waitFor(() => expect(sent).toHaveLength(2));
      sheet.view();
      expect(host.field.disabled).toBe(true);
      expect(host.primary.disabled).toBe(true);
      host.focusAt(host[where]);
      rejectRead(new TypeError("readiness unavailable"));
      await expectSavedCheckFailure(sheet);
      expect(document.activeElement).toBe(host.primary);
      expect(host.primary.focus).toHaveBeenCalledOnce();
      const { nodes, html } = sheet.view();
      const alerts = nodes.filter((node) => node.props.role === "alert");
      expect(alerts).toHaveLength(1);
      expect(alerts[0]?.props["data-testid"]).toBe("add-model-line");
      expect(alerts[0]?.props.children).toBe(SAVED_CHECK_FAILED);
      expect(nodes.filter((node) => node.props.role === "status" || node.props["aria-live"] !== undefined)).toHaveLength(0);
      expect(html.split(SAVED_CHECK_FAILED)).toHaveLength(2);
      expect(host.alerts).toEqual([SAVED_CHECK_FAILED]);
      sheet.view();
      expect(host.alerts).toEqual([SAVED_CHECK_FAILED]);
      expect(host.primary.focus).toHaveBeenCalledOnce();
      expect(calls(sent)).toEqual([["POST", access.KEYS_PATH], ["GET", access.needPath(NEED.entryId)]]);
    }
  );

  it.each(["network", "HTTP 500"] as const)("returns focus to the field after a %s key POST failure", async (kind) => {
    let rejectSave!: (error: Error) => void;
    const pending = new Promise<never>((_resolve, reject) => { rejectSave = reject; });
    const { api, sent } = client(() => pending);
    const host = focusHost();
    const sheet = sheetHarness(api, NEED, host);
    sheet.paste(KEY);
    sheet.submit();
    sheet.view();
    host.focusAt(host.body);
    rejectSave(kind === "network" ? new TypeError("save unavailable")
      : new StudioClientError(500, "internal_error", "save unavailable"));
    await vi.waitFor(() => expect(sheet.state().phase).toBe(kind === "network" ? "unreachable" : "failed"));
    sheet.view();
    expect(document.activeElement).toBe(host.field);
    expect(host.primary.focus).not.toHaveBeenCalled();
    expect(sheet.primary().props.children).toBe("Continue");
    expect(sheet.key()).toBe(kind === "network" ? "" : KEY);
    expect(host.alerts).toEqual([kind === "network"
      ? "Studio could not confirm the gateway key check. Paste the key again to check it."
      : "That did not go through (save unavailable). Press Continue to try again."]);
    expect(calls(sent)).toEqual([["POST", access.KEYS_PATH]]);
    expect(sheet.done).not.toHaveBeenCalled();
  });

  it("does not steal focus deliberately moved to Cancel while readiness is pending", async () => {
    let rejectRead!: (error: Error) => void;
    const pending = new Promise<StudioModelNeed>((_resolve, reject) => { rejectRead = reject; });
    const { api, sent } = client((method) => method === "POST" ? { kept: true } : pending);
    const host = focusHost();
    const sheet = sheetHarness(api, NEED, host);
    sheet.paste(KEY);
    sheet.submit();
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    sheet.view();
    host.cancel.focus();
    rejectRead(new TypeError("readiness unavailable"));
    await expectSavedCheckFailure(sheet);
    expect(document.activeElement).toBe(host.cancel);
    expect(host.primary.focus).not.toHaveBeenCalled();
    expect(host.alerts).toEqual([SAVED_CHECK_FAILED]);
  });
});
