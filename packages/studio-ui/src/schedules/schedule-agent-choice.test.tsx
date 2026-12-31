// @vitest-environment jsdom
// A new schedule: its agent is chosen from the project's list by name, so none is mistyped; where the list cannot be read its id is
// typed, and a wrong one is said as that, never as a schedule that is gone. A time in another zone says both.
import type { StudioInfo } from "@omega/studio-protocol/client";
import { StudioClientError } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { agentChoices, SchedulesPanel, scheduleRefusal, thereWords } from "./SchedulesPanel.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
const agent = (id: string, label: string, first = false, runnable = true) => ({
  id,
  label,
  default: first,
  runnable,
});
let entries: Response;
let sent: unknown[] = [];
let answer: () => Response;
let root: Root | undefined;
let host: HTMLElement;
beforeEach(() => {
  sent = [];
  entries = json({
    entries: [
      agent("support", "Support", true),
      agent("review-gate", "Review gate"),
      agent("broken", "Broken", false, false),
    ],
  });
  answer = () => json({ id: "cron_1" }, 201);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(String(input));
      if (pathname === "/studio/v1/entries") return entries;
      if (init?.method === "POST") {
        sent.push(JSON.parse(String(init.body)));
        return answer();
      }
      if (pathname === "/studio/v1/crons") return json({ crons: [], limit: 50 });
      return json({
        protocol: "studio-protocol/1.0",
        supported: ["1.0"],
        project: { name: "Shop" },
      } as unknown as StudioInfo);
    }),
  );
});
afterEach(() => {
  act(() => root?.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
async function open(): Promise<void> {
  const connection = new StudioConnection("http://127.0.0.1:4190", "x".repeat(43));
  await connection.probe();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root!.render(
      <ConnectionProvider connection={connection}>
        <SchedulesPanel close={() => undefined} />
      </ConnectionProvider>,
    ),
  );
  await vi.waitFor(() => expect(host.querySelector('[data-testid="schedule-new"]')).not.toBeNull());
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[data-testid="schedule-new"]')!.click(),
  );
}
async function put(name: string, value: string): Promise<void> {
  const field = host.querySelector<HTMLInputElement | HTMLSelectElement>(`[name="${name}"]`)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    field.dispatchEvent(
      new Event(field.tagName === "SELECT" ? "change" : "input", { bubbles: true }),
    );
  });
}
const add = () =>
  act(async () =>
    [...host.querySelectorAll("button")]
      .find((button) => button.textContent === "Add schedule")!
      .click(),
  );

it("offers the project's agents by name and sends the id of the chosen one", async () => {
  await open();
  await vi.waitFor(() => expect(host.querySelector('select[name="entry"]')).not.toBeNull());
  expect([...host.querySelectorAll("option")].map((option) => option.textContent)).toEqual([
    "The default agent (Support)",
    "Support",
    "Review gate",
  ]);
  await put("entry", "review-gate");
  await put("schedule", "0 8 * * *");
  await add();
  expect(sent).toMatchObject([{ schedule: "0 8 * * *", entry: "review-gate" }]);
});

it("says that the project has no such agent where its id is typed", async () => {
  entries = json({ error: { code: "forbidden", message: "no" } }, 403);
  answer = () =>
    json({ error: { code: "entry_not_found", message: 'No entry has the id "Support"' } }, 404);
  await open();
  await put("entry", "Support");
  await put("schedule", "0 8 * * *");
  await add();
  await vi.waitFor(() =>
    expect(host.textContent).toContain(
      "This project has no agent with that id. Nothing was added.",
    ),
  );
  expect(host.textContent).not.toContain("no longer exists");
  // What was typed stays.
  expect(host.querySelector<HTMLInputElement>('[name="schedule"]')!.value).toBe("0 8 * * *");
});

it("gives the server's reason for a new schedule it cannot read, and still says when an old one is gone", () => {
  const unread = new StudioClientError(400, "invalid_request", "entry must be an entry id");
  expect(scheduleRefusal(unread, undefined, "create").text).toBe(
    "Nothing was added: entry must be an entry id",
  );
  const gone = new StudioClientError(404, "cron_not_found", "No cron");
  expect(scheduleRefusal(gone, undefined, "crons:update")).toEqual({
    text: "This schedule no longer exists.",
    missing: true,
  });
});

it("tells two agents of one name apart by their ids", () => {
  const twins = [agent("a", "Desk"), agent("b", "Desk")];
  expect(agentChoices(twins).map(({ words }) => words)).toEqual([
    "The project's default agent",
    "Desk (a)",
    "Desk (b)",
  ]);
});

it("says a time in the schedule's own zone too, where that is another hour", () => {
  const at = "2026-12-27T07:00:00.000Z";
  const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
  expect(thereWords(at, here)).toBe("");
  expect(thereWords(at, "Pacific/Kiritimati")).toBe(
    " your time, Sun 9:00 PM in Pacific/Kiritimati",
  );
  expect(thereWords(null, "Europe/Berlin")).toBe("");
  expect(thereWords(at, "Not/AZone")).toBe("");
});
