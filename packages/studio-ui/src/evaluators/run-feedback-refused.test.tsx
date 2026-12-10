// Rate this run for a caller whose list (info.caller.may) leaves out "feedback:create": off up front with its one reason in the
// refused-note look, and a click sends nothing. For an editor it is live. A 403 still met on a thumbs is said as the role's
// refusal in the same look, never "Something went wrong". Deterministic component interactions; not browser evidence.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, StudioClientError, type StudioCallerAbility } from "@omega/studio-protocol/client";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { RunFeedback } from "./RunFeedback.js";

const h = vi.hoisted(() => ({ may: undefined as readonly string[] | undefined }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }),
  useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } })
}));
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only" });
const connection = {
  call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api),
  get info() { return (h.may === undefined ? {} : { caller: { name: "Vera Viewer", kind: "user", may: h.may } }) as never; }
};
const RATE_REFUSED = "Your role can't rate runs";
let host: ActionHost | undefined;
const decode = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, "\"").replace(/&amp;/g, "&");
const html = () => decode(renderToStaticMarkup(host!.tree));
async function mount(may: readonly StudioCallerAbility[] | undefined) {
  h.may = may;
  host = new ActionHost(() => <RunFeedback runId="A" />);
  await host.settle();
  return host;
}
beforeEach(() => {
  vi.spyOn(api, "listRunFeedback").mockResolvedValue({ protocol: "studio-run-feedback/1", feedback: [], nextCursor: null });
  vi.spyOn(api, "addRunFeedback").mockRejectedValue(new StudioClientError(403, "forbidden", "Feedback is read-only for you"));
});
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); });

describe("Rate this run follows the caller's list", () => {
  it("a viewer finds Rate this run off with its reason in the refused-note look, and a click sends nothing", async () => {
    const mounted = await mount([]);
    const open = controls(mounted.tree, "run-feedback-open")[0]!;
    expect(open.props.disabled).toBe(true);
    expect(html()).toMatch(/class="[^"]*refused-note[^"]*"[^>]*>Your role can't rate runs</);
    expect(controls(mounted.tree, "run-feedback-up")).toHaveLength(0);
    expect(api.addRunFeedback).not.toHaveBeenCalled();
  });
  it("an editor's Rate this run is live, with no reason", async () => {
    const mounted = await mount(["feedback:create"]);
    expect(controls(mounted.tree, "run-feedback-open")[0]!.props.disabled).not.toBe(true);
    expect(html()).not.toContain(RATE_REFUSED);
  });
  it("a 403 still met on a thumbs says the role's refusal in the refused-note look, never Something went wrong", async () => {
    const mounted = await mount(["feedback:create"]);
    click(mounted, "run-feedback-open");
    click(mounted, "run-feedback-up"); await mounted.settle();
    expect(html()).not.toContain("Something went wrong");
    expect(html()).toMatch(/class="[^"]*refused-note[^"]*"[^>]*>Your role can't rate runs. Feedback is read-only for you.</);
  });
  it("a viewer's own feedback keeps Remove off with the reason as its title, and a click sends nothing", async () => {
    vi.mocked(api.listRunFeedback).mockResolvedValue({ protocol: "studio-run-feedback/1", nextCursor: null,
      feedback: [{ id: "f1", key: "thumbs", value: true, score: 1, actor: "user:vera", createdAt: "2026-11-26T00:00:00.000Z", mine: true }] } as never);
    const remove = vi.spyOn(api, "deleteRunFeedback").mockResolvedValue(undefined as never);
    const mounted = await mount([]);
    const control = controls(mounted.tree, "run-feedback-remove")[0]!;
    expect(control.props.disabled).toBe(true);
    expect((control.props as { readonly title?: string }).title).toBe(RATE_REFUSED);
    click(mounted, "run-feedback-remove"); await mounted.settle();
    expect(remove).not.toHaveBeenCalled();
  });
  it("an editor's own feedback keeps Remove live", async () => {
    vi.mocked(api.listRunFeedback).mockResolvedValue({ protocol: "studio-run-feedback/1", nextCursor: null,
      feedback: [{ id: "f1", key: "thumbs", value: true, score: 1, actor: "user:vera", createdAt: "2026-11-26T00:00:00.000Z", mine: true }] } as never);
    const remove = vi.spyOn(api, "deleteRunFeedback").mockResolvedValue(undefined as never);
    const mounted = await mount(["feedback:create"]);
    expect(controls(mounted.tree, "run-feedback-remove")[0]!.props.disabled).not.toBe(true);
    click(mounted, "run-feedback-remove"); await mounted.settle();
    expect(remove).toHaveBeenCalledWith("A", "f1");
  });
});
