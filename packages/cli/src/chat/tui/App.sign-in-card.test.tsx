/** The sign-ins that need something from the person, in the chat: the gateway with a code or a key, and a code pasted over SSH. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { CONSENT_SHORTCUT_ARM_MS } from "./consent-gesture.js";
import type { GatewaySignIn } from "./gateway-sign-in.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import type {
  ChatTuiController,
  TuiModelOption,
  TuiOAuthLoginResult,
  TuiOAuthLoginWaitHooks,
  TuiStatus,
} from "./types.js";

const { render, cleanup } = createTrackedInkRenderer();
const homes: string[] = [];
afterEach(() => {
  cleanup();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const STATUS: TuiStatus = {
  model: "stub-model",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
};
const [DOWN, ENTER, ESC] = ["\u001b[B", "\r", "\u001b"];
const MODELS: readonly TuiModelOption[] = [
  {
    vendor: "gateway",
    label: "Future AGI",
    defaultModel: "omega-default",
    configured: true,
    via: "connect",
  },
];
const CODE = {
  userCode: "WDJB-MJHT",
  verificationUri: "https://gateway.example/device",
  expiresIn: 840,
};

/** A list that an Enter opened takes the next one after a moment. */
const settled = () => new Promise((resolve) => setTimeout(resolve, CONSENT_SHORTCUT_ARM_MS + 50));

/** The chat with the list to connect a model open. `asked` collects what the sign-ins were given. */
async function open(extra: Partial<ChatTuiController>) {
  const home = mkdtempSync(path.join(tmpdir(), "sign-in-card-"));
  homes.push(home);
  const switched: string[] = [];
  const base = createMockTuiController({ schedule: () => {} });
  let stop: (() => void) | undefined;
  const cancelOAuthLogin = vi.fn(() => {
    if (stop === undefined) return { cancelled: false };
    stop();
    return { cancelled: true };
  });
  const { lastFrame, stdin } = render(
    <ChatApp
      controller={{
        ...base,
        cancelOAuthLogin,
        switchModel: async (vendor) => {
          switched.push(vendor);
          return { ok: true, vendor, model: "m", providerId: vendor, liveRebound: true };
        },
        modelOptionsNow: () => MODELS,
        start: (given) => {
          const started = base.start(given);
          given.onModelOptions(MODELS);
          return started;
        },
        ...extra,
      }}
      initialStatus={STATUS}
      env={{ HOME: home, OMEGA_HOME: path.join(home, ".omega") }}
      columns={110}
      rows={44}
    />,
  );
  const screen = (): string => lastFrame() ?? "";
  const shows = (what: string | RegExp) =>
    vi.waitFor(() => expect(screen()).toMatch(what), { timeout: 3_000 });
  const press = async (key: string, what?: string | RegExp) => {
    stdin.write(key);
    if (what !== undefined) await shows(what);
  };
  await shows("Ask anything");
  await press("/login");
  await press(ENTER, /Accounts[^]*❯ Add an account or a key/u); // the gateway is connected already
  await settled();
  await press(ENTER, "Connect a model");
  await settled();
  const choose = async (words: RegExp) => {
    for (let at = 0; at < 24 && !new RegExp(`❯ ${words.source}`, "u").test(screen()); at += 1) {
      stdin.write(DOWN);
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    await press(ENTER);
  };
  /** A sign-in that waits until the person stops it, or until it is answered. */
  const waits = (): {
    readonly result: Promise<TuiOAuthLoginResult>;
    readonly answer: (result: TuiOAuthLoginResult) => void;
  } => {
    let answer: (result: TuiOAuthLoginResult) => void = () => undefined;
    const result = new Promise<TuiOAuthLoginResult>((resolve) => {
      answer = resolve;
    });
    stop = () => answer({ ok: false, cancelled: true, reason: "Stopped. Nothing was changed." });
    return { result, answer };
  };
  return { screen, shows, press, choose, switched, cancelOAuthLogin, waits };
}
type View = Awaited<ReturnType<typeof open>>;

/** A gateway whose sign-in shows its code and waits. */
function gateway(
  view: () => View,
  key: GatewaySignIn["key"] = async () => ({ ok: true, vendor: "gateway" }),
) {
  let answer: (result: TuiOAuthLoginResult) => void = () => undefined;
  const signIn: GatewaySignIn = {
    address: async () => "https://gateway.example",
    browser: async (hooks) => {
      const waiting = view().waits();
      answer = waiting.answer;
      hooks?.onWaiting?.({ vendor: "gateway", label: "Future AGI", flow: "device" });
      hooks?.card?.code(CODE);
      return await waiting.result;
    },
    key: vi.fn(key),
  };
  return { signIn, answer: (result: TuiOAuthLoginResult) => answer(result) };
}

describe("the Future AGI gateway in the list to connect a model", () => {
  it("shows the code in the chat, and the chat goes on with the gateway after the yes", async () => {
    let view: View | undefined;
    const { signIn, answer } = gateway(() => view!);
    view = await open({ gatewaySignIn: signIn });
    await view.choose(/Future AGI/u);
    await view.shows("WDJB-MJHT");
    expect(view.screen()).not.toContain("run this in a terminal");
    answer({ ok: true, vendor: "gateway", says: "Signed in to Future AGI as anna@example.com." });
    await view.shows("Signed in to Future AGI as anna@example.com.");
    expect(view.screen()).not.toContain("WDJB-MJHT");
    await view.shows("omega-default"); // another model is in use, so nothing changes before it is chosen
    expect(view.switched).toEqual([]);
    await settled();
    await view.press(ENTER);
    await vi.waitFor(() => expect(view!.switched).toEqual(["gateway"]));
  });

  it("Esc stops it and leads back to the list", async () => {
    let view: View | undefined;
    const { signIn } = gateway(() => view!);
    view = await open({ gatewaySignIn: signIn });
    await view.choose(/Future AGI/u);
    await view.shows("WDJB-MJHT");
    await view.press(ESC, "Connect a model");
    expect(view.cancelOAuthLogin).toHaveBeenCalled();
    expect(view.screen()).toContain("Stopped. Nothing was changed.");
    expect(view.switched).toEqual([]);
  });

  it("takes a key in its place: a refused one is asked for again, and none is ever shown", async () => {
    let view: View | undefined;
    const { signIn } = gateway(
      () => view!,
      async (key) =>
        key === "good-key-1"
          ? { ok: true, vendor: "gateway" }
          : { ok: false, keyRefused: true, reason: "Future AGI does not accept this key." },
    );
    view = await open({ gatewaySignIn: signIn });
    await view.choose(/Future AGI/u);
    await view.shows("WDJB-MJHT");
    await view.choose(/Paste a key/u);
    await view.shows("Paste an API key");
    await view.press("bad-key-1", "•••••••••");
    await view.press(ENTER, "Future AGI does not accept this key.");
    await view.press("good-key-1", "••••••••••");
    expect(view.screen()).not.toMatch(/good-key|bad-key/u);
    await view.press(ENTER, "Signed in to Future AGI.");
    await view.shows("omega-default");
    // exactly the gateway that the card named, also when another window signs in somewhere else meanwhile
    expect(vi.mocked(signIn.key).mock.calls).toEqual([
      ["bad-key-1", "https://gateway.example"],
      ["good-key-1", "https://gateway.example"],
    ]);
  });

  it("a gateway without a sign-in in the browser asks for a key at once and says why", async () => {
    const signIn: GatewaySignIn = {
      address: async () => "https://gateway.example",
      browser: async () => ({
        ok: false,
        asksKey: "gateway.example has no sign-in in the browser.",
      }),
      key: async () => ({ ok: true, vendor: "gateway" }),
    };
    const view = await open({ gatewaySignIn: signIn });
    await view.choose(/Future AGI/u);
    await view.shows("gateway.example has no sign-in in the browser.");
    await view.press(ESC, "Connect a model");
  });
});

it("a code from a browser on another computer is pasted into the chat, and never shown", async () => {
  const given: string[] = [];
  const loginOAuth = async (
    vendor: string,
    hooks?: TuiOAuthLoginWaitHooks,
  ): Promise<TuiOAuthLoginResult> => {
    hooks?.card?.page("https://claude.ai/oauth/authorize?state=abc");
    given.push(await hooks!.card!.askCode(undefined));
    hooks?.card?.again("refused");
    given.push(await hooks!.card!.askCode(undefined));
    return { ok: true, vendor };
  };
  const view = await open({ loginOAuth });
  await view.choose(/Claude/u);
  await view.shows("Open this page on any computer");
  await view.press("wrong-code", "••••••••••");
  await view.press(ENTER, "does not know this code");
  await view.press("right-code#abc", "••••••••••••••");
  expect(view.screen()).not.toMatch(/wrong-code|right-code/u);
  await view.press(ENTER);
  await vi.waitFor(() => expect(given).toEqual(["wrong-code", "right-code#abc"]));
  await vi.waitFor(() => expect(view.screen()).not.toContain("Open this page on any computer"));
});

it("Google without a client ID of one's own leads to the page where its key is made, with one it stays a sign-in", async () => {
  const loginOAuth = vi.fn(async () => ({ ok: false, reason: "no" }));
  const view = await open({ loginOAuth });
  await view.choose(/Something else/u);
  await view.shows("Another service with its own address");
  await view.choose(/Google Gemini/u);
  await view.shows("https://aistudio.google.com/apikey");
  expect(view.screen()).toContain("It stays hidden");
  expect(loginOAuth).not.toHaveBeenCalled();
});

it("while the page is open in the browser the box stays free, the link stands under Down, and a code can take its place", async () => {
  const PAGE = "https://auth.example/authorize?state=abc&code_challenge=def";
  const asked: (boolean | undefined)[] = [];
  let view: View | undefined;
  const loginOAuth = async (
    vendor: string,
    hooks?: TuiOAuthLoginWaitHooks,
  ): Promise<TuiOAuthLoginResult> => {
    asked.push(hooks?.isElsewhere);
    hooks?.onProceed?.();
    if (hooks?.isElsewhere === true) {
      hooks.onWaiting?.({ vendor, label: vendor, flow: "device" });
      hooks.card?.code(CODE);
    } else {
      hooks?.onWaiting?.({ vendor, label: vendor, flow: "browser" });
      hooks?.card?.browser?.(PAGE, true);
    }
    return await view!.waits().result;
  };
  view = await open({ loginOAuth });
  await view.choose(/ChatGPT/u);
  await view.shows(/Your turn: sign in to ChatGPT in the browser · \ds · Esc stops/u);
  expect(view.screen()).toContain("No page? Down: copy the link, or sign in with a code.");
  expect(view.screen()).toContain("waiting for you in the browser");
  expect(view.screen()).not.toMatch(/auth\.example|Signing in to/u);

  await view.press(DOWN, /❯ Open the page again/u);
  await view.press(DOWN);
  await view.press(DOWN, /❯ Show the whole link/u);
  await view.press(ENTER, PAGE);
  await view.press(ENTER, "Your turn: sign in to ChatGPT");
  await view.press(DOWN, /❯ Open the page again/u);
  await view.press(DOWN);
  await view.press(DOWN);
  await view.press(DOWN, /❯ Sign in with a code/u);
  await view.press(ENTER, CODE.userCode);
  expect(asked).toEqual([false, true]);
  expect(view.screen()).not.toContain("Stopped.");

  await view.press(ESC, "Stopped. Nothing was changed.");
  await view.shows(/❯ ChatGPT/u);
});

it("Esc stops the sign-in in the browser also with words in the box, and they stay", async () => {
  let view: View | undefined;
  const loginOAuth = async (
    vendor: string,
    hooks?: TuiOAuthLoginWaitHooks,
  ): Promise<TuiOAuthLoginResult> => {
    hooks?.onWaiting?.({ vendor, label: vendor, flow: "browser" });
    return await view!.waits().result;
  };
  view = await open({ loginOAuth });
  await view.choose(/ChatGPT/u);
  await view.shows("Your turn: sign in to ChatGPT");
  await view.press("half a message", "half a message");
  await view.press(ESC, "Stopped. Nothing was changed.");
  await view.shows("Connect a model");
  expect(view.screen()).toContain("half a message");
});

it("another account that is chosen meanwhile takes the place of the sign-in that waits", async () => {
  const begun: string[] = [];
  let running = 0;
  let view: View | undefined;
  const loginOAuth = async (
    vendor: string,
    hooks?: TuiOAuthLoginWaitHooks,
  ): Promise<TuiOAuthLoginResult> => {
    begun.push(`${vendor} beside ${running}`);
    running += 1;
    hooks?.onWaiting?.({ vendor, label: vendor, flow: "browser" });
    const result = await view!.waits().result;
    running -= 1;
    return result;
  };
  view = await open({ loginOAuth });
  await view.choose(/ChatGPT/u);
  await view.shows("Your turn: sign in to ChatGPT");
  await view.press("/login");
  await view.press(ENTER, "Accounts");
  await settled();
  await view.press(ENTER, "Connect a model");
  await settled();
  await view.choose(/Claude/u);
  await view.shows("Your turn: sign in to Claude");
  expect(begun).toEqual(["openai beside 0", "anthropic beside 0"]);
  expect(view.screen()).not.toMatch(/Stopped|already waiting|sign in to ChatGPT/u);
});

it("a No to the terms of another account says that the sign-in that waited has ended", async () => {
  let view: View | undefined;
  const loginOAuth = async (
    vendor: string,
    hooks?: TuiOAuthLoginWaitHooks,
  ): Promise<TuiOAuthLoginResult> => {
    if (vendor === "anthropic") {
      const isYes = await hooks?.confirmTerms?.({ vendor, notice: "The terms of Claude." });
      return isYes === true ? { ok: true, vendor } : { ok: false, declined: true };
    }
    hooks?.onWaiting?.({ vendor, label: vendor, flow: "browser" });
    return await view!.waits().result;
  };
  view = await open({ loginOAuth });
  await view.choose(/ChatGPT/u);
  await view.shows("Your turn: sign in to ChatGPT");
  await view.press("/login");
  await view.press(ENTER, "Accounts");
  await settled();
  await view.press(ENTER, "Connect a model");
  await settled();
  await view.choose(/Claude/u);
  await view.shows("The terms of Claude.");
  await settled();
  await view.press(ESC, "Not signed in. The sign-in to ChatGPT that waited has ended too.");
  expect(view.screen()).not.toContain("nothing changed");
});

it("Esc in the field of a key that was pasted in the accounts leads back to them", async () => {
  const view = await open({});
  await view.press(ESC, "Accounts"); // from the card
  await view.press(["sk", "ant", "api03", "MADEUP0123456789"].join("-"), /hidden|Paste/u);
  expect(view.screen()).not.toContain("❯ Add an account or a key");
  await settled();
  await view.press(ESC, "❯ Add an account or a key");
  expect(view.screen()).not.toContain("MADEUP");
});

it("words in the field for a key of the gateway are not sent, and never shown", async () => {
  let view: View | undefined;
  const { signIn } = gateway(() => view!);
  view = await open({ gatewaySignIn: signIn });
  await view.choose(/Future AGI/u);
  await view.shows("WDJB-MJHT");
  await view.press(DOWN);
  await view.press(DOWN, /❯ Paste a key instead/u);
  await view.press(ENTER, "Paste an API key");
  for (const sign of "q1 hello there") await view.press(sign);
  await view.shows("•");
  await settled();
  await view.press(ENTER, /A key has no spaces, so this was not saved/u);
  expect(signIn.key).not.toHaveBeenCalled();
  expect(view.screen()).not.toMatch(/hello|q1/u);
  await view.press("gw-made-up-key", "•");
  await settled();
  await view.press(ENTER);
  await vi.waitFor(() =>
    expect(signIn.key).toHaveBeenCalledWith("gw-made-up-key", "https://gateway.example"),
  );
});
