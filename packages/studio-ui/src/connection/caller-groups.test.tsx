// @vitest-environment jsdom
// The caller popover's "You can" and "You can't" lists are grouped by area (Run and chat, Assistants, Deploy, Data), each with its
// own small heading, and an area with nothing in it is left out. Deterministic component rendering; not browser evidence.
import type { StudioCaller } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { CallerPopover } from "./CallerPopover.js";
import { forgetRefusals, recordRefusal } from "./refusals-seen.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; forgetRefusals(); });
function show(caller: StudioCaller | null): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(<CallerPopover caller={caller} capabilities={["runs", "threads", "presets", "prices"]} close={() => undefined} signOut={() => undefined} />));
  return host;
}
/** Each area under a list: [heading, its rows]. */
const areas = (page: HTMLElement, testId: string) => [...page.querySelectorAll(`[data-testid="${testId}"] h3`)]
  .map((heading) => [heading.textContent ?? "", [...(heading.nextElementSibling?.querySelectorAll("li") ?? [])].map((item) => item.textContent ?? "")]);

describe("the can and can't lists are grouped by area", () => {
  it("lists You can't and then You can by Run and chat, Assistants, Deploy, Projects and review, Data, and Evaluators and tests, leaving out an empty area", () => {
    recordRefusal("assistants:default", "");
    const page = show({ name: "Ada Lovelace", kind: "user", may: ["run", "threads:create", "threads:update", "runs:create", "crons:create", "assistants:create", "assistants:edit", "assistants:delete", "deployment:stop", "prices:write", "projects:create", "queues:add"] });
    expect(areas(page, "caller-may")).toEqual([
      ["Run and chat", ["Run agents and send chat messages", "Start conversations", "Rename conversations and edit their metadata", "Run several inputs", "Make schedules"]],
      ["Agents", ["Create agents", "Edit agents and switch their versions", "Delete agents"]],
      ["Deploy", ["Stop the deployment"]],
      ["Projects and review", ["Create projects", "Add runs to review queues"]],
      ["Data", ["Read runs", "Open conversations", "Read the agents you are shown", "Read model prices", "Change prices"]]
    ]);
    expect(areas(page, "caller-refused")).toEqual([
      ["Run and chat", ["Pause, resume, edit or run schedules now", "Delete schedules"]],
      ["Agents", ["Add agents to an entry's team — Only the server operator can add an agent to the team", "Make an agent the default"]],
      // The operator's abilities say whose they are.
      ["Deploy", ["Open Deploy and deploy — Only the server operator can deploy", "Open an agent's code — Only the server operator can open an agent's code", "Try a call — Only the server operator can try a call"]],
      ["Projects and review", ["Rename projects", "Delete projects", "Create review queues", "Review runs in queues", "Delete review queues", "Share runs", "Rate runs"]],
      ["Data", ["Delete conversations", "Delete runs", "Add, change or delete keyed store items", "Add, edit or delete memories"]],
      ["Evaluators and tests", ["Create evaluators or new versions of them", "Delete evaluators", "Add, import, edit or remove tests", "Delete test sets", "Run tests"]]
    ]);
    const text = page.textContent ?? "";
    expect(text.indexOf("You can't")).toBeLessThan(text.indexOf("You canOpen Studio"));
  });
});

describe("a refusal met for an ability the list allows", () => {
  it("stays under You can only, out of You can't and out of the summary; a refusal the list did not decide is still listed", () => {
    // The list allows prices:write and runs:delete; a 403 for each was still met (one item, or a role changed since the list was read).
    recordRefusal("prices", "This price is locked");
    recordRefusal("runs:delete", "");
    recordRefusal("assistants:default", "");
    const may = ["run", "threads:create", "threads:update", "runs:create", "runs:delete", "crons:create", "crons:update", "crons:delete", "assistants:create", "assistants:edit", "assistants:delete",
      "deployment:stop", "deployment:deploy", "prices:write", "threads:delete", "source:read", "projects:create", "projects:update", "projects:delete", "queues:create", "queues:delete",
      "queues:add", "queues:review", "evaluators:create", "evaluators:delete", "datasets:update", "datasets:delete", "experiments:create",
      "shares:create", "feedback:create", "store:write", "memory:write", "calls:try", "team:add"] as const;
    const page = show({ name: "Ada Lovelace", kind: "user", may: [...may] });
    const refusedRows = areas(page, "caller-refused").flatMap(([, rows]) => rows as string[]);
    expect(refusedRows).toEqual(["Make an agent the default"]);
    expect(page.querySelector('[data-testid="caller-may"]')!.textContent).toContain("Change prices");
    expect(page.querySelector('[data-testid="caller-may"]')!.textContent).toContain("Delete runs");
    const summary = page.querySelector('[data-testid="caller-summary"]')!.textContent ?? "";
    expect(summary).not.toContain("prices");
    expect(summary).not.toMatch(/delete runs/i);
  });
});
