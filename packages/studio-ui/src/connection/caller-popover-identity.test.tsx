// @vitest-environment jsdom
// The caller popover is about who you are: name, role, id, server, a short line on what you can and can't do with the full grouped lists
// behind a disclosure, Use a different key and one Sign out. Deploy, Schedules and Stop are not in it. Tab stays inside it while it is
// open, on a phone browser Back closes it without moving the page, and Use a different key keeps this sign-in until the server accepts
// the new key; Cancel during the check switches nothing, and an accepted key or Sign out reloads only once the popover's history entry is
// off. A capped name keeps its "…" in the heading, and a caller with no display name gets initials from its id and its id once.
// Deterministic component interactions with a mocked fetch; not browser evidence.
import { STUDIO_CALLER_ABILITIES, type StudioCaller, type StudioInfo } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { forgetRefusals } from "./refusals-seen.js";
import { initials } from "./caller-initials.js";
import { keepWords, summaryWords } from "./CallerPopover.js";
import { Header } from "../app/Header.js";

const info = (caller: StudioCaller | null): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs", "threads", "presets", "prices"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1024, outputTruncationBytes: false }, caller
});
const ADA: StudioCaller = { name: "Ada Lovelace", kind: "user", id: "u_ada", may: ["run", "threads:create", "threads:update", "runs:create", "crons:create", "assistants:create", "assistants:edit", "prices:write"] };
const VERA: StudioCaller = { name: "Vera Viewer", kind: "user", id: "u_vera", may: [] };

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(async () => {
  act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; forgetRefusals(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  window.sessionStorage.clear();
  // A popover closed by the unmount takes its history entry back off; that traversal settles before the next test.
  await new Promise((resolve) => setTimeout(resolve, 30));
});
async function show(caller: StudioCaller | null, connection = new StudioConnection(window.location.origin, "sk-ada-0001")): Promise<HTMLElement> {
  vi.spyOn(connection.api, "info").mockResolvedValue(info(caller));
  await connection.probe();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}>
    <Header project="support-desk" entry={undefined} waiting={0} live theme="system" onTheme={() => undefined} /></ConnectionProvider>));
  return host;
}
const chip = (page: HTMLElement) => page.querySelector<HTMLButtonElement>('[data-testid="caller-chip"]')!;
async function open(page: HTMLElement): Promise<HTMLElement> {
  await act(async () => { chip(page).click(); });
  await vi.waitFor(() => expect(page.querySelector('[data-testid="caller-popover"]')).not.toBeNull());
  return page.querySelector<HTMLElement>('[data-testid="caller-popover"]')!;
}
const find = (root: ParentNode, testid: string) => root.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
/** The window's width as the popover reads it: phone-wide (below 600 px) or not. jsdom has no matchMedia of its own. */
const phone = (matches = true) => vi.stubGlobal("matchMedia", (media: string) =>
  ({ matches, media, onchange: null, addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined, dispatchEvent: () => false }));
/** Whether the current history entry is one the popover added. */
const popoverEntry = () => Object.hasOwn((window.history.state ?? {}) as object, "omegaPanel");
async function typeKey(popover: HTMLElement, key: string): Promise<HTMLInputElement> {
  await act(async () => { find(popover, "caller-switch-key")!.click(); });
  const field = find(popover, "caller-key-field") as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, key);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return field;
}

describe("the caller popover is about who you are", () => {
  it("offers no Deploy, Schedules or Stop, even to a caller refused Deploy", async () => {
    const popover = await open(await show(VERA));
    for (const testid of ["caller-open-stop", "caller-more", "caller-open-deploy", "caller-open-schedules"]) expect(find(popover, testid)).toBeNull();
    expect(popover.textContent).not.toContain("Stop or resume this server");
    expect(popover.textContent).not.toContain("Stop or resume the deployment");
  });

  it("says in one short line what the role may do and keeps the grouped lists behind a closed disclosure", async () => {
    const popover = await open(await show(ADA));
    const summary = find(popover, "caller-summary");
    expect(summary?.textContent ?? "").toMatch(/You can/);
    const lists = popover.querySelector<HTMLDetailsElement>("details[data-testid='caller-abilities']");
    expect(lists).not.toBeNull();
    expect(lists!.open).toBe(false);
    expect(lists!.querySelector("summary")?.textContent).toBe("Everything you can and can't do");
    // The grouped lists keep their test ids inside the disclosure.
    expect(find(lists!, "caller-may")).not.toBeNull();
    expect(find(lists!, "caller-refused")).not.toBeNull();
    // The first "You can" line is a list item with its bullet, like every line under it.
    expect(find(lists!, "caller-open")?.tagName).toBe("LI");
  });

  it("names the refused things in the summary when they are few, the deletes said once, and says a viewer may change nothing", async () => {
    // The graded editor: refused every delete, plus Deploy, Stop and an agent's code (the operator's).
    const may = STUDIO_CALLER_ABILITIES.filter((ability) => !ability.endsWith(":delete") && !["deployment:deploy", "deployment:stop", "source:read"].includes(ability));
    const few = await open(await show({ ...ADA, may }));
    expect(find(few, "caller-summary")?.textContent).toBe("You can do everything this page offers except: delete anything; open Deploy and deploy; stop this server; open an agent's code.");
    act(() => root?.unmount()); host?.remove();
    const viewer = await open(await show(VERA));
    expect(find(viewer, "caller-summary")?.textContent).toBe("You can look at everything here but not change anything.");
  });

  it("names one or two changes, never opening an agent's code, and says where to see which when many are refused", async () => {
    const popover = await open(await show({ ...ADA, may: [...ADA.may!, "source:read"] }));
    expect(find(popover, "caller-summary")?.textContent)
      .toBe(`You can make some changes here but not others. Open "Everything you can and can't do" to see which.`);
    // One or two changes are named in plain words, not counted out of every kind there is.
    expect(summaryWords(["prices:write"], ["Run agents or send chat messages", "Create assistants", "Delete runs", "Make schedules", "Run tests"]))
      .toBe("You can look at everything here and change prices, but not change anything else.");
    // Some deletes, not all, are named one by one after the verb; a row that says two things stays whole.
    expect(summaryWords(["run"], ["Delete runs", "Delete test sets", "Open Deploy and deploy"])).toBe("You can do everything this page offers except: delete runs or test sets; open Deploy and deploy.");
    expect(summaryWords(["run"], ["Open an agent's code"])).toBe("You can do everything this page offers except: open an agent's code.");
    // Allowed only to open an agent's code: that is no change.
    expect(summaryWords(["source:read"], ["Run agents or send chat messages"])).toBe("You can look at everything here but not change anything.");
  });

  it("keeps Tab and Shift+Tab inside the open popover", async () => {
    // jsdom lays nothing out: every element reads as shown so the popover can count its stops.
    vi.spyOn(Element.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
    const popover = await open(await show(ADA));
    const stops = [...popover.querySelectorAll<HTMLElement>("button, summary, input, a[href]")];
    const first = stops[0]!;
    const last = stops.at(-1)!;
    act(() => last.focus());
    act(() => { last.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })); });
    expect(document.activeElement).toBe(first);
    act(() => { first.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true })); });
    expect(document.activeElement).toBe(last);
  });

  it("says what a reload and a new tab keep in plain sentences", () => {
    const words = keepWords(false);
    expect(words).not.toContain("one opened from a link copied here too");
    expect(words).toBe("Reloading this tab keeps you signed in. A new tab asks for your key again, even one opened from a link you copied here.");
  });
});

describe("one Sign out, and Use a different key keeps this sign-in until a new key is accepted", () => {
  const server = (accepted: string, caller: StudioCaller) => vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get("authorization");
    return auth === `Bearer ${accepted}` ? new Response(JSON.stringify(info(caller)), { status: 200, headers: { "content-type": "application/json" } })
      : new Response(JSON.stringify({ error: { code: "unauthorized", message: "Unknown key" } }), { status: 401, headers: { "content-type": "application/json" } });
  });

  it("has exactly one Sign out, and Use a different key opens a masked key field instead of signing out", async () => {
    const connection = new StudioConnection(window.location.origin, "sk-ada-0001");
    const signOut = vi.spyOn(connection, "signOut");
    const popover = await open(await show(ADA, connection));
    expect([...popover.querySelectorAll("button")].filter((button) => /sign out/i.test(button.textContent ?? ""))).toHaveLength(1);
    await act(async () => { find(popover, "caller-switch-key")!.click(); });
    expect(signOut).not.toHaveBeenCalled();
    const field = find(popover, "caller-key-field") as HTMLInputElement | null;
    expect(field).not.toBeNull();
    expect(field!.type).toBe("password");
    expect(document.activeElement).toBe(field);
    expect(find(popover, "caller-key-cancel")).not.toBeNull();
  });

  it("a key the server refuses says so, and this tab stays signed in with its own key", async () => {
    vi.stubGlobal("fetch", server("sk-bob-0002", { name: "Bob", kind: "user", id: "u_bob", may: [] }));
    const connection = new StudioConnection(window.location.origin, "sk-ada-0001");
    const signOut = vi.spyOn(connection, "signOut");
    const useKey = vi.spyOn(connection, "useKey");
    const popover = await open(await show(ADA, connection));
    await act(async () => { find(popover, "caller-switch-key")!.click(); });
    const field = find(popover, "caller-key-field") as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "sk-wrong-9999");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { field.form!.requestSubmit(); });
    await vi.waitFor(() => expect(find(popover, "caller-key-problem")?.textContent).toBe("That key was not accepted. Check it and paste it again."));
    expect(signOut).not.toHaveBeenCalled();
    expect(useKey).not.toHaveBeenCalled();
    expect(connection.holdsKey("sk-ada-0001")).toBe(true);
    expect(chip(host!).textContent).toContain("Ada Lovelace");
    // Cancel puts the footer back, still signed in as Ada.
    await act(async () => { find(popover, "caller-key-cancel")!.click(); });
    expect(find(popover, "caller-key-field")).toBeNull();
    expect(find(popover, "caller-switch-key")).not.toBeNull();
  });

  it("a key the server accepts becomes this tab's key, and the tab reloads once, after the popover's history entry is off", async () => {
    phone();
    vi.stubGlobal("fetch", server("sk-bob-0002", { name: "Bob", kind: "user", id: "u_bob", may: [] }));
    const onEntry: boolean[] = [];
    const reload = vi.fn(() => { onEntry.push(popoverEntry()); });
    vi.stubGlobal("location", { ...window.location, reload });
    const connection = new StudioConnection(window.location.origin, "sk-ada-0001");
    const useKey = vi.spyOn(connection, "useKey").mockResolvedValue({ kind: "checking" });
    const popover = await open(await show(ADA, connection));
    await vi.waitFor(() => expect(popoverEntry()).toBe(true));
    const field = await typeKey(popover, "sk-bob-0002");
    await act(async () => { field.form!.requestSubmit(); });
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(useKey).toHaveBeenCalledWith("sk-bob-0002");
    // The reloaded page's first Back is the user's own, not a step to the popover's same-address entry.
    expect(onEntry).toEqual([false]);
  });

  it("Cancel while the key is being checked switches nothing, even when the server then accepts the key", async () => {
    const answers: Array<(response: Response) => void> = [];
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { answers.push(resolve); })));
    const reload = vi.fn();
    vi.stubGlobal("location", { ...window.location, reload });
    const connection = new StudioConnection(window.location.origin, "sk-ada-0001");
    const useKey = vi.spyOn(connection, "useKey").mockResolvedValue({ kind: "checking" });
    const popover = await open(await show(ADA, connection));
    const field = await typeKey(popover, "sk-bob-0002");
    await act(async () => { field.form!.requestSubmit(); });
    await vi.waitFor(() => expect(find(popover, "caller-key-use")?.textContent).toBe("Checking the key…"));
    await act(async () => { find(popover, "caller-key-cancel")!.click(); });
    expect(find(popover, "caller-key-field")).toBeNull();
    await act(async () => {
      for (const answer of answers) answer(new Response(JSON.stringify(info({ name: "Bob", kind: "user", id: "u_bob", may: [] })), { status: 200, headers: { "content-type": "application/json" } }));
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(answers.length).toBeGreaterThan(0);
    expect(useKey).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    expect(connection.holdsKey("sk-ada-0001")).toBe(true);
  });

  it("on a phone, Sign out signs out and reloads only once the popover's history entry is off", async () => {
    phone();
    vi.stubGlobal("location", { ...window.location, reload: vi.fn() });
    const connection = new StudioConnection(window.location.origin, "sk-ada-0001");
    const onEntry: boolean[] = [];
    vi.spyOn(connection, "signOut").mockImplementation(() => { onEntry.push(popoverEntry()); });
    const popover = await open(await show(ADA, connection));
    await vi.waitFor(() => expect(popoverEntry()).toBe(true));
    await act(async () => { find(popover, "caller-sign-out")!.click(); });
    await vi.waitFor(() => expect(onEntry).toHaveLength(1));
    expect(onEntry).toEqual([false]);
    expect(window.location.reload).toHaveBeenCalledTimes(1);
  });
});

describe("names in the chip and the popover", () => {
  it("keeps the server's … in the heading of a capped name, then says it was shortened by the server", async () => {
    const kept = [..."Maximiliana Theodora Bartholomew-Featherstonehaugh of the Northern Marches and Isles"].slice(0, 63).join("");
    const popover = await open(await show({ name: `${kept}…`, kind: "user", id: "u-long", may: ["run"] }));
    expect(popover.querySelector("#caller-popover-title")?.textContent).toBe(`Signed in as ${kept}… (shortened by the server)`);
  });

  it("gives initials from an id: the first character of its first and last parts, or its first character alone", () => {
    expect(initials("u_8f2c41", true)).toBe("U8");
    expect(initials("key_ci_pipeline", true)).toBe("KP");
    expect(initials("u-7f3a9c", true)).toBe("U7");
    expect(initials("abc123", true)).toBe("A");
    expect(initials("Ada Lovelace")).toBe("AL");
  });

  it("never splits a person's one-word name at its punctuation", () => {
    expect(initials("D'Angelo")).toBe("D");
    expect(initials("ada.lovelace")).toBe("A");
    expect(initials("Jean-Luc")).toBe("J");
  });

  it("a caller with no display name gets an avatar from its id in the chip and the popover, no 'caller' jargon, and the ID row every caller gets", async () => {
    const page = await show({ name: "u_8f2c41", kind: "user", unnamed: true, may: ["run"] });
    expect(find(page, "caller-initials")?.dataset["initials"]).toBe("U8");
    expect(chip(page).getAttribute("aria-label")).toBe("Signed in as u_8f2c41 (no display name). What you may do");
    const popover = await open(page);
    expect(find(popover, "caller-avatar")?.dataset["initials"]).toBe("U8");
    const heading = popover.querySelector("#caller-popover-title")?.textContent ?? "";
    expect(heading).toBe("Signed in as u_8f2c41 (no display name)");
    expect(popover.textContent).not.toMatch(/\bcaller u_8f2c41/);
    expect([...popover.querySelectorAll("dt")].map((term) => term.textContent)).toEqual(["Role", "ID", "Server"]);
  });
});

describe("browser Back with the popover open", () => {
  it("closes the popover and leaves the route where it was", async () => {
    phone();
    window.history.replaceState(null, "", "#/runs");
    const page = await show(ADA);
    await open(page);
    await vi.waitFor(() => expect(Object.keys((window.history.state ?? {}) as object)).toEqual(["omegaPanel"]));
    await act(async () => { window.history.back(); await new Promise((resolve) => setTimeout(resolve, 50)); });
    await vi.waitFor(() => expect(find(page, "caller-popover")).toBeNull());
    expect(window.location.hash).toBe("#/runs");
    expect(document.activeElement).toBe(chip(page));
  });

  it("closing it another way takes its own history entry back out", async () => {
    phone();
    window.history.replaceState(null, "", "#/runs");
    const page = await show(ADA);
    const popover = await open(page);
    // The popover added an entry of its own for the same address.
    await vi.waitFor(() => expect(Object.keys((window.history.state ?? {}) as object)).toEqual(["omegaPanel"]));
    expect(window.location.hash).toBe("#/runs");
    const close = [...popover.querySelectorAll("button")].find((button) => button.textContent === "Close")!;
    await act(async () => { close.click(); await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(find(page, "caller-popover")).toBeNull();
    await vi.waitFor(() => expect(window.history.state).toBeNull());
    expect(window.location.hash).toBe("#/runs");
  });

  it("a tap outside on a link closes it without stepping back, so the link's navigation stands", async () => {
    phone();
    window.history.replaceState(null, "", "#/runs");
    const page = await show(ADA);
    await open(page);
    await vi.waitFor(() => expect(popoverEntry()).toBe(true));
    const back = vi.spyOn(window.history, "back");
    const link = document.createElement("a");
    link.href = "#/projects";
    document.body.append(link);
    await act(async () => { link.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
    expect(find(page, "caller-popover")).toBeNull();
    expect(back).not.toHaveBeenCalled();
    // The entry is emptied in place: a later Back never closes a popover or moves off the link's route by a stale mark.
    expect(popoverEntry()).toBe(false);
    link.remove();
  });

  it("on a wide screen too, Back closes the popover and stays on the page, and opening and closing it adds no history", async () => {
    phone(false);
    window.history.replaceState(null, "", "#/runs");
    const length = window.history.length;
    const page = await show(ADA);
    await open(page);
    await vi.waitFor(() => expect(popoverEntry()).toBe(true));
    expect(window.history.length).toBe(length + 1);
    await act(async () => { window.history.back(); await new Promise((resolve) => setTimeout(resolve, 50)); });
    await vi.waitFor(() => expect(find(page, "caller-popover")).toBeNull());
    expect(window.location.hash).toBe("#/runs");
    expect(popoverEntry()).toBe(false);
    for (let time = 0; time < 3; time += 1) {
      const popover = await open(page);
      await vi.waitFor(() => expect(popoverEntry()).toBe(true));
      await act(async () => { popover.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); await new Promise((resolve) => setTimeout(resolve, 50)); });
      expect(find(page, "caller-popover")).toBeNull();
      await vi.waitFor(() => expect(popoverEntry()).toBe(false));
    }
    expect(window.location.hash).toBe("#/runs");
    expect(window.history.length).toBe(length + 1);
  });
});
