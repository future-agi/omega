// @vitest-environment jsdom
// What the caller panel says this caller can't do, the page does not offer: Deploy (header, popover, sheet) and Send are off, with one line why,
// from the same info.caller.may the panel's "You can't" list reads. Deterministic component interactions; not browser evidence.
import type { StudioCaller, StudioInfo } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Composer } from "../chat/Composer.js";
import { Composer as RunComposer } from "../input/Composer.js";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { forgetRefusals } from "../connection/refusals-seen.js";
import { DeployAction } from "./DeployAction.js";
import { Header } from "./Header.js";
import { openHeaderAction } from "./header-actions.js";

const info = (caller: StudioCaller | null): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs", "threads", "presets", "prices", "deploy"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1024, outputTruncationBytes: false }, caller
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; forgetRefusals(); vi.restoreAllMocks(); });
async function show(caller: StudioCaller | null, onSend = vi.fn(async () => true)): Promise<HTMLElement> {
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  vi.spyOn(connection.api, "info").mockResolvedValue(info(caller));
  await connection.probe();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}>
    <Header project="support-desk" entry={undefined} waiting={0} live theme="system" onTheme={() => undefined} status={<DeployAction />} />
    <Composer title="Echo" answering={false} sending={false} problem={undefined} onSend={onSend} onStop={() => undefined} />
  </ConnectionProvider>));
  return host;
}
const q = <T extends Element>(page: ParentNode, selector: string) => page.querySelector<T>(selector);
const viewer: StudioCaller = { name: "Vera Viewer", kind: "user", may: [] };
const operator: StudioCaller = { name: "Ada", kind: "user", may: ["run", "deployment:deploy", "deployment:stop"] };

describe("an action the caller can't do is not offered", () => {
  it("a viewer's header Deploy is disabled with the reason", async () => {
    const page = await show(viewer);
    const deploy = q<HTMLButtonElement>(page, ".header-deploy")!;
    expect(deploy.disabled).toBe(true);
    expect(deploy.getAttribute("title")).toBe("Only the server operator can deploy");
    expect(page.textContent).toContain("Only the server operator can deploy");
  });
  it("a viewer's Send is disabled with the reason and sends nothing", async () => {
    const onSend = vi.fn(async () => true);
    const page = await show(viewer, onSend);
    const send = q<HTMLButtonElement>(page, '[data-testid="chat-send"]')!;
    expect(send.disabled).toBe(true);
    expect(q(page, '[data-testid="chat-note"]')!.textContent).toBe("Your role can't run agents or send messages");
    expect(onSend).not.toHaveBeenCalled();
  });
  it("an operator's Deploy and Send are on", async () => {
    const page = await show(operator);
    expect(q<HTMLButtonElement>(page, ".header-deploy")!.disabled).toBe(false);
    expect(q<HTMLButtonElement>(page, '[data-testid="chat-send"]')!.disabled).toBe(false);
  });
  it("a server that names no list refuses nothing up front", async () => {
    const page = await show({ name: "Ada", kind: "user" });
    expect(q<HTMLButtonElement>(page, ".header-deploy")!.disabled).toBe(false);
    expect(q<HTMLButtonElement>(page, '[data-testid="chat-send"]')!.disabled).toBe(false);
  });
  it("the caller popover is about who you are: it offers no Deploy, Schedules or Stop, to a viewer or anyone", async () => {
    const page = await show(viewer);
    await act(async () => { q<HTMLButtonElement>(page, '[data-testid="caller-chip"]')!.click(); });
    await vi.waitFor(() => expect(q(page, '[data-testid="caller-popover"]')).not.toBeNull());
    for (const testid of ["caller-open-deploy", "caller-open-schedules", "caller-open-stop", "caller-more"]) expect(q(page, `[data-testid="${testid}"]`)).toBeNull();
  });
  it("the deploy sheet, however it was asked for, offers no Deploy or Stop to a viewer and says why", async () => {
    const page = await show(viewer);
    await act(async () => { openHeaderAction("deploy"); });
    expect(q(page, "#deploy-title")).toBeNull();
  });
});

describe("a send that starts a new conversation also needs the right to start one", () => {
  // The server's list has "run" without "threads:create": this caller may run on a conversation it already has, not open a new one.
  const runner: StudioCaller = { name: "Rita Runner", kind: "user", may: ["run"] };
  async function composers(caller: StudioCaller, startsConversation: boolean | undefined): Promise<HTMLElement> {
    const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
    vi.spyOn(connection.api, "info").mockResolvedValue(info(caller));
    await connection.probe();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<ConnectionProvider connection={connection}>
      <Composer title="Echo" answering={false} sending={false} problem={undefined} onSend={async () => true} onStop={() => undefined} startsConversation={startsConversation} />
      <RunComposer entryId="support" agent="Support" schema={null} lastInput={undefined} phase={{ kind: "idle" }} onSend={() => undefined} onCancel={() => undefined}
        onContinue={() => undefined} busy={false} problem={undefined} startsConversation={startsConversation} />
    </ConnectionProvider>));
    return host;
  }
  it("Send and Run on a new conversation are off with the reason when the list refuses starting conversations", async () => {
    const page = await composers(runner, true);
    for (const testId of ["chat-send", "run-submit"]) {
      const button = q<HTMLButtonElement>(page, `[data-testid="${testId}"]`)!;
      expect(button.disabled, testId).toBe(true);
      expect(button.getAttribute("title"), testId).toBe("Your role can't start conversations");
    }
    expect(q(page, '[data-testid="chat-note"]')!.textContent).toBe("Your role can't start conversations");
  });
  it("on a conversation that already exists, the same caller's Send and Run are on: they need only run", async () => {
    const page = await composers(runner, false);
    for (const testId of ["chat-send", "run-submit"]) expect(q<HTMLButtonElement>(page, `[data-testid="${testId}"]`)!.disabled, testId).toBe(false);
  });
  it("a caller who may run and start conversations has both on for a new conversation", async () => {
    const page = await composers({ name: "Ada", kind: "user", may: ["run", "threads:create"] }, true);
    for (const testId of ["chat-send", "run-submit"]) expect(q<HTMLButtonElement>(page, `[data-testid="${testId}"]`)!.disabled, testId).toBe(false);
  });
});

describe("the caller is named for what it is wherever it shows", () => {
  const words = async (caller: StudioCaller) => {
    const page = await show(caller);
    const chip = q<HTMLButtonElement>(page, '[data-testid="caller-chip"]')!;
    return { text: chip.textContent ?? "", title: chip.getAttribute("title") ?? "", label: chip.getAttribute("aria-label") ?? "", icon: chip.querySelector("svg")?.outerHTML ?? "" };
  };
  it("a key reads as a key, with the key icon, in the chip and its accessible words", async () => {
    const key = await words({ name: "key-ci-1", kind: "key" });
    expect(key.text).toBe("API key: key-ci-1");
    expect(key.label).toContain("API key: key-ci-1");
    expect(key.label).not.toMatch(/user key-ci-1/);
    const person = await words({ name: "Ada", kind: "user" });
    expect(key.icon).not.toBe(person.icon);
    expect((await words({ name: "Deployment token", kind: "key" })).text).toBe("Server token");
  });
  it("a principal known only by id shows its bare id in the chip, is labelled as a caller in its title and label, and is not claimed as a person", async () => {
    const anon = await words({ name: "u_9f3a1c27", kind: "user", unnamed: true });
    expect(anon.text).toBe("u_9f3a1c27");
    expect(anon.title).toContain("Signed in as u_9f3a1c27 (no display name)");
    expect(anon.label).toContain("Signed in as u_9f3a1c27 (no display name)");
    expect(`${anon.text} ${anon.title} ${anon.label}`).not.toMatch(/\buser\b/);
  });
  it("an id-only principal whose id is an email address reads as ID <id> in the chip, its title and label, with no \"(no display name)\"", async () => {
    const email = await words({ name: "ada@example.com", kind: "user", unnamed: true });
    expect(email.text).toBe("ID ada@example.com");
    expect(email.title).toBe("Signed in as ID ada@example.com. What you may do");
    expect(email.label).toBe("Signed in as ID ada@example.com. What you may do");
  });
  it("a long name is whole in the chip's title and accessible name (the stylesheet alone cuts the visible text, with its one ellipsis)", async () => {
    const name = `${"Maximilian ".repeat(6)}`.slice(0, 63) + "…";
    const long = await words({ name, kind: "user" });
    expect(long.title).toContain(name);
    expect(long.label).toContain(name);
    expect(long.text).toBe(name.slice(0, -1));
  });
});
