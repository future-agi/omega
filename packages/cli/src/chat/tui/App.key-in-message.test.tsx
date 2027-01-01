/** A key in a message of the full-screen chat: Enter asks once, and nothing of it is stored. The keys are made up. */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withHiddenKeys } from "../hidden-keys.js";
import { ChatApp } from "./App.js";
import { CONSENT_SHORTCUT_ARM_MS } from "./consent-gesture.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { noAnswerBefore } from "./prompt-ready.test-helper.js";
import { createScriptedController } from "./stories/story-helpers.js";
import type { TuiStatus } from "./types.js";

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));

// Each of them waits for several questions in turn, as a person does.
vi.setConfig({ testTimeout: 60_000 });

const { render, cleanup } = createTrackedInkRenderer();
let home: string;
beforeEach(noAnswerBefore);
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-typed-key-"));
});
afterEach(() => {
  cleanup();
  rmSync(home, { recursive: true, force: true });
});

const STATUS: TuiStatus = {
  model: "claude-opus-4-8",
  vendor: "anthropic",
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
const KEY = `sk-ant-${"api03-"}${"aB3dE5gH7jK9".repeat(7)}9f2c`;
const QUESTION = "This looks like a key for Anthropic. Send it to the model?";

async function chat(
  message: string,
  more: { readonly isStored?: true; readonly isRead?: false } = {},
) {
  const loginApiKey = vi.fn(async () => ({ ok: true as const, vendor: "anthropic" }));
  const controller = createScriptedController({ loginApiKey } as never);
  const submit = vi.spyOn(controller, "submit");
  const { lastFrame, stdin, frames } = render(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      columns={140}
      workspaceRoot={home}
      env={{ OMEGA_HOME: home }}
    />,
  );
  const frame = () => lastFrame() ?? "";
  const shows = (text: string) =>
    vi.waitFor(() => expect(frame()).toContain(text), { timeout: 5_000 });
  const press = async (keys: string) => {
    await new Promise((resolve) => setTimeout(resolve, CONSENT_SHORTCUT_ARM_MS + 100));
    stdin.write(keys);
  };
  const send = async (text: string) => {
    stdin.write(text);
    await vi.waitFor(() =>
      expect(frame().replace(/\s+/gu, "")).toContain(
        withHiddenKeys(text).slice(-12).replace(/\s+/gu, ""),
      ),
    );
    await press("\r");
  };
  await shows("Ask anything");
  const option = (vendor: string, isStored: boolean) => ({
    vendor,
    label: vendor,
    defaultModel: "x",
    configured: isStored,
    via: isStored ? ("connect" as const) : ("none" as const),
  });
  if (more.isRead !== false) {
    controller.fire((handlers) =>
      handlers.onModelOptions([option("groq", false), option("anthropic", more.isStored === true)]),
    );
  }
  await send(message);
  return { controller, submit, loginApiKey, frame, frames, shows, press, send };
}

/** Everything that was written under the home of this chat. */
const stored = (): string =>
  readdirSync(home, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(path.join(entry.parentPath, entry.name), "utf8"))
    .join("\n");

it("asks before anything is sent, with the way to sign in marked", async () => {
  const { submit, frame, shows } = await chat(`try ${KEY} please`);
  await shows(QUESTION);
  expect(frame()).toContain("❯ No, use it to sign in");
  expect(frame()).toContain("  Send it as it is");
  expect(frame()).toContain("  Back to my message");
  expect(frame()).not.toContain(KEY.slice(0, 30));
  expect(submit).not.toHaveBeenCalled();
  expect(stored()).not.toContain(KEY);
});

it("sends it as it is after a yes, shows the short form, and does not ask about it again", async () => {
  const { submit, frame, shows, press, send } = await chat(`try ${KEY} please`);
  await shows(QUESTION);
  await press("\u001b[B");
  await shows("❯ Send it as it is");
  await press("\r");
  await vi.waitFor(() => expect(submit).toHaveBeenCalledWith(`try ${KEY} please`));
  await shows("try sk-••••9f2c please");
  expect(frame()).not.toContain(KEY.slice(0, 30));
  await send(`${KEY} once more`);
  await vi.waitFor(() => expect(submit).toHaveBeenLastCalledWith(`${KEY} once more`));
  expect(stored()).not.toContain(KEY);
});

it("goes back to the message with Esc, and the next Enter asks again", async () => {
  const { submit, shows, press } = await chat(`try ${KEY} please`);
  await shows(QUESTION);
  await press("\u001b");
  await shows("please");
  expect(submit).not.toHaveBeenCalled();
  await press("\r");
  await shows(QUESTION);
  expect(stored()).not.toContain(KEY);
});

it("signs in with it, and leaves the rest of the message in the box", async () => {
  const { submit, loginApiKey, shows, press } = await chat(`try ${KEY} please`);
  await shows(QUESTION);
  await press("\r");
  await vi.waitFor(() =>
    expect(loginApiKey).toHaveBeenCalledWith("anthropic", KEY, expect.anything()),
  );
  await shows("try sk-••••9f2c please");
  expect(submit).not.toHaveBeenCalled();
  expect(stored()).not.toContain(KEY);
});

it("asks about a key straight behind a word, and leaves the word in the box", async () => {
  const { submit, loginApiKey, frame, shows, press } = await chat(`look at the shop${KEY}`);
  await shows(QUESTION);
  expect(frame()).not.toContain(KEY.slice(0, 30));
  await press("\r");
  await vi.waitFor(() =>
    expect(loginApiKey).toHaveBeenCalledWith("anthropic", KEY, expect.anything()),
  );
  // The key was only put there: it goes, and the words stay.
  await vi.waitFor(() => expect(frame()).not.toContain("sk-ant-"));
  await shows("look at the shop");
  expect(submit).not.toHaveBeenCalled();
  expect(stored()).not.toContain(KEY.slice(0, 30));
});

it("changes nothing with one Enter too many when a key is stored for that provider", async () => {
  const { submit, loginApiKey, shows, press } = await chat(KEY, { isStored: true });
  await shows("No, use it to sign in (replaces the stored key)");
  await shows("❯ Back to my message");
  await press("\r");
  await shows("sk-••••••");
  expect(loginApiKey).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
});

it("marks the way back while the settings are still being read", async () => {
  const { loginApiKey, shows, press } = await chat(KEY, { isRead: false });
  await shows("❯ Back to my message");
  await press("\r");
  await shows("sk-••••••");
  expect(loginApiKey).not.toHaveBeenCalled();
});

it("asks about the words typed on a card before they go out with the answer", async () => {
  const { controller, submit, shows, press, frame } = await chat("hello");
  await vi.waitFor(() => expect(submit).toHaveBeenCalled());
  const resolve = vi.spyOn(controller, "resolveApproval");
  controller.fire((handlers) =>
    handlers.onApproval({ id: "a1", command: "npm test", risk: "medium" }),
  );
  await shows("npm test");
  await press(`no, use ${KEY} for it`);
  await press("\r");
  await shows(QUESTION);
  expect(resolve).not.toHaveBeenCalled();
  await press("\u001b");
  await shows("npm test");
  await shows("no, use •••••• for it  · back in the box after this");
  expect(frame()).not.toContain(KEY.slice(-20));
  expect(frame().split("for it")).toHaveLength(2);
  expect(resolve).not.toHaveBeenCalled();
  expect(submit).toHaveBeenCalledOnce();
});

it("asks about the words behind a command that goes to a model", async () => {
  const { shows } = await chat(`/review the file with ${KEY}`);
  await shows(QUESTION);
});

it("keeps what is typed on while it asks", async () => {
  const { submit, shows, press, frame } = await chat(KEY);
  await shows(QUESTION);
  await press("and then ");
  await shows("and then");
  await press("\u001b[B");
  await shows("❯ Send it as it is");
  await press("\r");
  await vi.waitFor(() => expect(submit).toHaveBeenCalledWith(KEY));
  await vi.waitFor(() => expect(frame()).toMatch(/❯.*and then|and then/u));
});

it("does not ask about an ordinary message", async () => {
  const { submit, frame } = await chat("look at 85ddc353d73453d537231b160902adcfc311e1ae");
  await vi.waitFor(() => expect(submit).toHaveBeenCalled());
  expect(frame()).not.toContain("Send it to the model?");
  expect(stored()).toContain("85ddc353d73453d537231b160902adcfc311e1ae");
});

it("a key at a question of /provider add is offered to no company, is not shown and not stored, and the question comes again", async () => {
  const { submit, loginApiKey, frame, shows, send } = await chat("/provider add --project");
  await shows("Add another service. First its address:");
  await send("https://llm.example.com/v1");
  await shows("A short name for it?");
  await send(KEY);
  await shows("That looks like a key, so it was not used and not shown.");
  expect(frame().split("A short name for it?")).toHaveLength(3);
  expect(frame()).not.toContain("Send it to the model?");
  expect(frame()).not.toContain(KEY.slice(0, 30));
  expect(submit).not.toHaveBeenCalled();
  expect(loginApiKey).not.toHaveBeenCalled();
  expect(stored()).not.toContain(KEY);
  await send("cancel");
  await shows("Cancelled");
});
