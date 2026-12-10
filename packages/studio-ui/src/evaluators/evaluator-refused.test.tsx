// The Evaluators sheet for a caller whose list (info.caller.may) refuses evaluators: New evaluator, New version and Delete evaluator are
// off up front, each with its one reason "Your role can't …" on its own line under it, so a viewer never fills the form to be refused.
// For an editor they are live. A 403 that still comes back on Save is said in the same voice, the server's reason after it.
// Deterministic component interactions; not browser evidence.
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, StudioClientError, type StudioCallerAbility, type StudioEntry, type StudioEvaluatorVersion } from "@omega/studio-protocol/client";
import { EvaluatorsSheet } from "./EvaluatorsSheet.js";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";

const h = vi.hoisted(() => ({ may: [] as readonly string[] }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }),
  useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } })
}));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 1 }) }));
vi.mock("../fork/JsonEditor.js", () => ({ JsonEditor: ({ initial, label, onChange }: import("../fork/JsonEditor.js").JsonEditorProps) =>
  <textarea data-testid="evaluator-json" aria-label={label} defaultValue={initial} onChange={(event) => onChange(event.target.value)} /> }));

const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only" });
const connection = {
  call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api),
  get info() { return { caller: { name: "Vera Viewer", kind: "user", may: h.may } } as never; }
};
const check: StudioEvaluatorVersion = { name: "answer-check", version: 1, createdAt: "2026-11-15T00:00:00Z", judge: { kind: "workflow.status", params: { status: "succeeded" } } };
const entry: StudioEntry = { id: "entry", label: "Entry", kind: "workflow", source: { module: "./entry.ts", export: "default" }, status: "ready",
  loadError: null, runnable: true, default: true, fingerprint: "sha256:fixture" };
const VIEWERS = "Viewers can look but not change anything. Ask a project editor.";
let host: ActionHost | undefined;
const decode = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, "\"").replace(/&amp;/g, "&");
const html = () => decode(renderToStaticMarkup(host!.tree));
async function open(may: readonly StudioCallerAbility[], rows: readonly StudioEvaluatorVersion[] = []) {
  h.may = may;
  vi.spyOn(api.evaluators, "list").mockResolvedValue({ evaluators: [...rows], total: rows.length });
  host = new ActionHost(() => <EvaluatorsSheet close={() => undefined} entryId="entry" />);
  await host.settle();
  return host;
}
/** The control's own markup, then what follows it: the note must be the next element, on its own line. */
function followedBy(testId: string): { disabled: boolean; next: string } {
  const page = html();
  const at = page.indexOf(`data-testid="${testId}"`);
  expect(at, testId).toBeGreaterThan(-1);
  const end = page.indexOf("</button>", at) + "</button>".length;
  const open = page.lastIndexOf("<button", at);
  return { disabled: /\sdisabled=""/.test(page.slice(open, page.indexOf(">", at))), next: page.slice(end, end + 200) };
}

beforeEach(() => {
  vi.spyOn(api, "entry").mockResolvedValue(entry);
  vi.spyOn(api.evaluators, "get").mockResolvedValue(check);
  vi.spyOn(api.evaluators, "getVersion").mockResolvedValue(check);
  vi.spyOn(api, "experiments").mockResolvedValue({ protocol: "studio-experiments/1", experiments: [] });
});
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); });

describe("the Evaluators sheet follows the caller's list", () => {
  it("a viewer finds New evaluator off, its reason on its own line under it", async () => {
    await open([]);
    const control = followedBy("evaluator-new");
    expect(control.disabled).toBe(true);
    expect(control.next).toMatch(/^<span class="[^"]*refused-note[^"]*refused-line[^"]*" data-testid="refused-note">Your role can't create evaluators<\/span>/);
    expect((controls(host!.tree, "evaluator-new")[0]!.props as { readonly title?: string }).title).toBe("Your role can't create evaluators");
  });

  it("a viewer finds New version and Delete evaluator off too, each with its reason", async () => {
    await open([], [check]);
    expect(followedBy("evaluator-next")).toEqual({ disabled: true, next: expect.stringMatching(/^<span[^>]*refused-line[^>]*>Your role can't create evaluators</) });
    expect(followedBy("evaluator-delete")).toEqual({ disabled: true, next: expect.stringMatching(/^<span[^>]*refused-line[^>]*>Your role can't delete evaluators</) });
  });

  it("an editor's New evaluator, New version and Delete evaluator are live, with no reason", async () => {
    await open(["evaluators:create", "evaluators:delete"], [check]);
    for (const testId of ["evaluator-new", "evaluator-next", "evaluator-delete"]) expect(followedBy(testId).disabled, testId).toBe(false);
    expect(html()).not.toContain("Your role can't");
  });

  it("a 403 that still comes back on Save reads in the role's voice, with the server's reason after it", async () => {
    vi.spyOn(api.evaluators, "create").mockRejectedValue(new StudioClientError(403, "forbidden", VIEWERS));
    await open(["evaluators:create"]);
    click(host!, "evaluator-new");
    controls(host!.tree, "evaluator-name")[0]!.props.onChange!({ target: { value: "answer-check", checked: false } }); host!.render();
    click(host!, "evaluator-save");
    await host!.settle();
    expect(html()).toContain(`Your role can't create evaluators. ${VIEWERS}`);
  });

  it("the refused line sits under the control in the sheet's own style: greyed, not-allowed, never a live-looking link", () => {
    const css = readFileSync(new URL("./evaluators.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.refused-line\s*\{[^}]*display:\s*block/);
    expect(css).toMatch(/\[data-refused\]:disabled\s*\{[^}]*cursor:\s*not-allowed[^}]*text-decoration:\s*none/);
  });
});
