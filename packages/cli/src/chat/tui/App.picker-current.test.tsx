/**
 * F31 / F30 / F26 — the pickers open on what is CURRENT, a confirm-on-open changes nothing, every choice
 * leaves a one-line receipt, and `/status` reports the display settings this screen actually uses.
 *
 * F31 (persona power-model-switch): `/model` → OpenAI → Enter opened the model list on row 1 while the
 * active model sat further down, so the Enter meant as "keep it" switched to row 1 AND saved it for the
 * project. The vendor list had the same flaw one level up: it looked for the active vendor by
 * `providerId`, which on the live route is the provider INSTANCE id (the model id on OpenAI), so it
 * opened on row 1 too.
 *
 * F30 (persona power-slash-tour): the theme picker said `✓ theme → color (saved)` and `/status` still
 * said `theme=auto` — the App kept theme/vim/verbose/raw in React state and never told the controller's
 * operator state, which is what `/status` reads.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import type { ChatTuiController, TuiDisplayPreferences, TuiModelOption, TuiStatus } from "./types.js";

const { render, cleanup: cleanupInkRenders } = createTrackedInkRenderer();
afterEach(cleanupInkRenders);

const STATUS: TuiStatus = {
  model: "claude-opus-4-8",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready"
};

const settleInkInput = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function submitSlashLine(stdin: { write: (s: string) => void }, lastFrame: () => string | undefined, line: string): Promise<void> {
  stdin.write(line);
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain(line));
  await settleInkInput();
  // Esc closes the slash panel the line opened (every panel's footer ends "· esc" / "· esc dismiss").
  // With no panel on screen nothing owns the key, and an idle Esc clears the draft like any other
  // (flow-slash-discovery), so it is pressed only over a panel. The panel paints a frame after the text.
  await new Promise((resolve) => setTimeout(resolve, 60));
  if (/(?:· esc(?: dismiss)?\s*$|Esc back)/mu.test(lastFrame() ?? "")) {
    stdin.write(String.fromCharCode(27)); // Esc dismisses the slash menu
    // A person's Enter comes later than this. One that comes within some 60 ms of that Esc can be lost (App.esc-ownership.test.tsx).
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  await vi.waitFor(() => {
    const frame = lastFrame() ?? "";
    expect(frame).not.toMatch(/esc dismiss|Enter (?:chooses|sends)/iu);
  });
  await settleInkInput();
  stdin.write("\r");
}

/** The picker row carrying the pointer (the LAST one: the welcome banner's cwd line starts with ▸). */
const highlighted = (frame: string): string => frame.split("\n").filter((line) => /[❯▸]/u.test(line)).at(-1) ?? "";

/** The demo controller, with its switch spied and (optionally) a model catalog of the test's choosing. */
function pickerController(models?: readonly TuiModelOption[]): ChatTuiController & { readonly switchModel: ReturnType<typeof vi.fn> } {
  const base = createMockTuiController({ schedule: (fn) => { fn(); } });
  const switchModel = vi.fn(base.switchModel!.bind(base));
  return {
    ...base,
    start(h) {
      base.start(h);
      if (models !== undefined) { h.onModelOptions(models); }
    },
    switchModel,
  };
}

function withTempDirs<T>(run: (dirs: { readonly workspaceRoot: string; readonly env: NodeJS.ProcessEnv }) => Promise<T>): Promise<T> {
  const root = mkdtempSync(path.join(tmpdir(), "omega-picker-current-"));
  const workspaceRoot = path.join(root, "ws");
  const env = { OMEGA_HOME: path.join(root, "omega-home") } as NodeJS.ProcessEnv;
  return run({ workspaceRoot, env }).finally(() => rmSync(root, { recursive: true, force: true }));
}

describe("/model opens on the model in use; Enter keeps it (F31)", () => {
  it("Enter on the list as it opened keeps the model: no switch, saved for the project like every choice, a one-line receipt", async () => {
    await withTempDirs(async ({ workspaceRoot, env }) => {
      const controller = pickerController();
      const { lastFrame, stdin } = render(
        <ChatApp controller={controller} columns={110} workspaceRoot={workspaceRoot} env={env}
          initialStatus={{ ...STATUS, model: "claude-sonnet-4-6", providerId: "claude-sonnet-4-6", vendor: "anthropic" }} />
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
      await submitSlashLine(stdin, lastFrame, "/model");
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Choose a model"));
      expect(highlighted(lastFrame() ?? "")).toMatch(/Sonnet 4\.6 .*now/u);
      stdin.write("\r"); // Enter meaning "keep it"
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Sonnet 4.6 goes on answering. (saved for this project)"));
      expect(controller.switchModel).not.toHaveBeenCalled();
      expect(lastFrame() ?? "").not.toContain("✓ model →");
      expect(JSON.parse(readFileSync(path.join(workspaceRoot, ".omega", "chat.config.json"), "utf8")))
        .toMatchObject({ backend: "anthropic", model: "claude-sonnet-4-6" });
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?")); // picker closed
    });
  });

  it("has one line for a model that was asked for with its company in front", async () => {
    await withTempDirs(async ({ workspaceRoot, env }) => {
      const catalog: readonly TuiModelOption[] = [
        { vendor: "anthropic", label: "Anthropic (Claude)", defaultModel: "claude-opus-5-6", configured: true, via: "env" },
      ];
      const controller = pickerController(catalog);
      const { lastFrame, stdin } = render(
        <ChatApp controller={controller} columns={110} rows={50} workspaceRoot={workspaceRoot} env={env}
          initialStatus={{ ...STATUS, model: "anthropic/claude-opus-5-6", providerId: "anthropic", vendor: "anthropic", effort: "high", effortLevels: ["low", "high"] }} />
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
      await submitSlashLine(stdin, lastFrame, "/model");
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Choose a model"));
      const list = (lastFrame() ?? "").split("Choose a model").at(-1)!;
      expect(highlighted(list)).toMatch(/Opus 5\.6 .*now/u);
      // Its price stands in the list only, not in the row at the bottom.
      expect(list.split("\n").filter((line) => /Opus 5\.6 .*\$|claude-opus-5-6/u.test(line))).toHaveLength(1);
      stdin.write("\r"); // it is the same model: nothing changes
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Opus 5.6 goes on answering."));
      expect(controller.switchModel).not.toHaveBeenCalled();
    });
  });

  it("/effort names such a model as the row at the bottom does", async () => {
    const controller = pickerController();
    const { lastFrame, stdin } = render(
      <ChatApp controller={{ ...controller, dispatchSlash: vi.fn() }} columns={110} rows={50}
        initialStatus={{ ...STATUS, model: "anthropic/claude-opus-5-6", vendor: "anthropic", effort: "high", effortLevels: ["low", "high"] }} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/effort");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("How much Opus 5.6 thinks before it answers."));
  });

  it("knows the model in use also when providerId is a model id (the live OpenAI route)", async () => {
    const catalog: readonly TuiModelOption[] = [
      { vendor: "vertex", label: "Google Vertex AI", defaultModel: "gemini-3.5-flash", configured: false, via: "none", credential: "service-account" },
      { vendor: "anthropic", label: "Anthropic (Claude)", defaultModel: "claude-opus-4-8", configured: false, via: "none" },
      { vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.5", configured: true, via: "env" },
    ];
    const controller = pickerController(catalog);
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} columns={110}
        initialStatus={{ ...STATUS, model: "gpt-4.1", providerId: "gpt-4.1", vendor: "openai" }} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/model");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Choose a model"));
    expect(highlighted(lastFrame() ?? "")).toContain("GPT 4.1");
    expect(lastFrame() ?? "").not.toContain("Anthropic"); // no key, so it is no line of its own
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("GPT 4.1 goes on answering."));
    expect(controller.switchModel).not.toHaveBeenCalled();
  });

  it("Esc closes, changes nothing, saves nothing and leaves no line behind", async () => {
    await withTempDirs(async ({ workspaceRoot, env }) => {
      const controller = pickerController();
      const { lastFrame, stdin } = render(
        <ChatApp controller={controller} columns={110} workspaceRoot={workspaceRoot} env={env}
          initialStatus={{ ...STATUS, model: "claude-sonnet-4-6", vendor: "anthropic" }} />
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
      await submitSlashLine(stdin, lastFrame, "/model");
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Choose a model"));
      await new Promise((r) => setTimeout(r, 60));
      stdin.write(String.fromCharCode(27));
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
      expect(lastFrame() ?? "").not.toMatch(/unchanged|saved for|Choose a model/u);
      expect(controller.switchModel).not.toHaveBeenCalled();
      expect(existsSync(path.join(workspaceRoot, ".omega", "chat.config.json"))).toBe(false);
    });
  });

  it("Connect another account or service opens the ways to connect, and Esc there leads back to the list", async () => {
    const controller = pickerController();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} columns={110} initialStatus={{ ...STATUS, model: "claude-sonnet-4-6", vendor: "anthropic" }} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/model");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Connect another account or service"));
    stdin.write("\x1b[A"); // from the first line to the last one
    await vi.waitFor(() => expect(highlighted(lastFrame() ?? "")).toContain("Connect another account or service"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("more accounts, your own server"));
    await new Promise((r) => setTimeout(r, 60));
    stdin.write(String.fromCharCode(27));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Choose a model"));
  });

  it("with no model connected, closing the picker never claims to keep the internal fallback", async () => {
    const controller = pickerController();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} columns={110}
        initialStatus={{ ...STATUS, model: "echo", providerId: "echo", keylessFallback: true }} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("First connect a model"));
    await submitSlashLine(stdin, lastFrame, "/model");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Choose a model"));
    await new Promise((r) => setTimeout(r, 60));
    stdin.write(String.fromCharCode(27)); // close
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("No model yet"));
    expect(lastFrame() ?? "").not.toMatch(/kept echo|offline echo/u);
    expect(controller.switchModel).not.toHaveBeenCalled();
  });

  it("choosing a DIFFERENT model still switches and says so", async () => {
    const controller = pickerController();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} columns={110}
        initialStatus={{ ...STATUS, model: "claude-sonnet-4-6", vendor: "anthropic" }} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/model");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Choose a model"));
    stdin.write("claude-opus-4-8");
    await vi.waitFor(() => expect(highlighted(lastFrame() ?? "")).toContain("Opus 4.8"));
    stdin.write("\r");
    await vi.waitFor(() => expect(controller.switchModel).toHaveBeenCalledWith("anthropic", "claude-opus-4-8"));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("✓ Opus 4.8 answers"));
  });
});

describe("/model <id> on the gateway looks in the gateway's list first", () => {
  /** A gateway whose list is `answer`, and a chat on it. `hold`: the list comes only once it is let go. */
  async function onGateway(answer: { readonly status?: number; readonly ids: readonly string[]; readonly hold?: Promise<void> }) {
    const asked: string[] = [];
    const server = createServer((request, response) => {
      asked.push(`${request.url} ${request.headers.authorization}`);
      void (answer.hold ?? Promise.resolve()).then(() => {
        response.writeHead(answer.status ?? 200, { "content-type": "application/json" });
        response.end(JSON.stringify({ data: answer.ids.map((id) => ({ id })) }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const root = mkdtempSync(path.join(tmpdir(), "omega-gateway-list-"));
    closers.push(() => { server.closeAllConnections(); server.close(); rmSync(root, { recursive: true, force: true }); });
    const controller = pickerController([{ vendor: "gateway", label: "gateway", defaultModel: "model-in-use", configured: true, via: "env" }]);
    const env = { OMEGA_HOME: root, OMEGA_MODEL_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, OMEGA_MODEL_API_KEY: "k-1" } as NodeJS.ProcessEnv;
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} columns={160} rows={40} env={env} initialStatus={{ ...STATUS, model: "model-in-use", providerId: "gateway", vendor: "gateway" }} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    return { controller, asked, stdin, lastFrame, type: (line: string) => submitSlashLine(stdin, lastFrame, line) };
  }
  const closers: (() => void)[] = [];
  afterEach(() => { for (const close of closers.splice(0)) close(); });

  it("an id that is not in it changes nothing, and the chat says how to use it all the same", async () => {
    const chat = await onGateway({ ids: ["model-in-use", "other-model"] });
    await chat.type("/model no-such-model");
    await vi.waitFor(() => expect(chat.lastFrame() ?? "").toContain("/model gateway no-such-model"));
    expect(chat.lastFrame() ?? "").toContain("has no no-such-model");
    expect(chat.asked).toEqual(["/v1/models Bearer k-1"]);
    expect(chat.controller.switchModel).not.toHaveBeenCalled();
    await chat.type("/model gateway no-such-model");
    await vi.waitFor(() => expect(chat.controller.switchModel).toHaveBeenCalledExactlyOnceWith("gateway", "no-such-model"));
    expect(chat.asked).toHaveLength(1);
  });

  it("an id that is in it switches", async () => {
    const chat = await onGateway({ ids: ["model-in-use", "other-model"] });
    await chat.type("/model other-model");
    await vi.waitFor(() => expect(chat.controller.switchModel).toHaveBeenCalledExactlyOnceWith("gateway", "other-model"));
  });

  it("a list that cannot be read switches as before", async () => {
    const chat = await onGateway({ status: 404, ids: [] });
    await chat.type("/model no-such-model");
    await vi.waitFor(() => expect(chat.controller.switchModel).toHaveBeenCalledExactlyOnceWith("gateway", "no-such-model"));
  });

  it("an answer that comes late does not take the place of a newer choice", async () => {
    let letGo = (): void => {};
    const chat = await onGateway({ ids: ["first-model"], hold: new Promise((resolve) => { letGo = resolve; }) });
    await chat.type("/model first-model");
    await vi.waitFor(() => expect(chat.asked).toHaveLength(1));
    await chat.type("/model gateway second-model");
    await vi.waitFor(() => expect(chat.controller.switchModel).toHaveBeenCalledExactlyOnceWith("gateway", "second-model"));
    letGo();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(chat.controller.switchModel).toHaveBeenCalledTimes(1);
  });
});

describe("the App tells the controller which display settings it uses, so /status agrees (F30)", () => {
  function syncingController(): ChatTuiController & { readonly synced: TuiDisplayPreferences[] } {
    const base = createMockTuiController({ schedule: (fn) => { fn(); } });
    const synced: TuiDisplayPreferences[] = [];
    return { ...base, synced, syncDisplayPreferences: (prefs) => { synced.push(prefs); } };
  }

  it("seeds the controller at mount, then follows a /theme picker commit", async () => {
    await withTempDirs(async ({ workspaceRoot, env }) => {
      const controller = syncingController();
      const { lastFrame, stdin } = render(
        <ChatApp controller={controller} initialStatus={STATUS} columns={110} workspaceRoot={workspaceRoot} env={env} />
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
      // A fresh install opens on `auto` (X02), so the picker opens on it.
      await vi.waitFor(() => expect(controller.synced.at(-1)).toEqual({ theme: "auto", vim: false, verbose: false, raw: false }));
      await submitSlashLine(stdin, lastFrame, "/theme");
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("The screen shows each one while you look."));
      await new Promise((r) => setTimeout(r, 60));
      stdin.write("\x1b[B"); // the look on the terminal's own background comes first
      await vi.waitFor(() => expect(highlighted(lastFrame() ?? "")).toMatch(/\bterminal\b/u));
      stdin.write("\x1b[B"); // preview the next theme ("light")
      await vi.waitFor(() => expect(highlighted(lastFrame() ?? "")).toMatch(/^\W*light\b/u));
      stdin.write("\r"); // keep it
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("✓ theme → light"));
      await vi.waitFor(() => expect(controller.synced.at(-1)?.theme).toBe("light"));
    });
  });

  it("follows /verbose, /raw and /vim", async () => {
    await withTempDirs(async ({ workspaceRoot, env }) => {
      const controller = syncingController();
      const { lastFrame, stdin } = render(
        <ChatApp controller={controller} initialStatus={STATUS} columns={110} workspaceRoot={workspaceRoot} env={env} />
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
      await submitSlashLine(stdin, lastFrame, "/verbose verbose");
      await vi.waitFor(() => expect(controller.synced.at(-1)?.verbose).toBe(true));
      await submitSlashLine(stdin, lastFrame, "/raw on");
      await vi.waitFor(() => expect(controller.synced.at(-1)?.raw).toBe(true));
      // Last: vim mode changes what the composer's Esc means, and the helper uses Esc.
      await submitSlashLine(stdin, lastFrame, "/vim on");
      await vi.waitFor(() => expect(controller.synced.at(-1)).toEqual({ theme: "auto", vim: true, verbose: true, raw: true }));
    });
  });
});
