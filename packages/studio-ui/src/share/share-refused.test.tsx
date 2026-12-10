// Share for a caller whose list (info.caller.may) leaves out "shares:create": Create link is off up front with its one reason in the
// refused-note look, and a click sends nothing; for an editor it is live. A 403 still met on Create link is said as the role's refusal
// in the same look, never "Could not reach this server. Try again.". Deterministic component interactions; not browser evidence.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, StudioClientError, type StudioCallerAbility } from "@omega/studio-protocol/client";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { ShareSheet } from "./ShareSheet.js";
import { shareProblem } from "./share-words.js";

const h = vi.hoisted(() => ({ may: undefined as readonly string[] | undefined }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }),
  useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } })
}));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only" });
const connection = {
  call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api),
  get info() { return (h.may === undefined ? {} : { caller: { name: "Vera Viewer", kind: "user", may: h.may } }) as never; }
};
let host: ActionHost | undefined;
const decode = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, "\"").replace(/&amp;/g, "&");
const html = () => decode(renderToStaticMarkup(host!.tree));
async function open(may: readonly StudioCallerAbility[] | undefined) {
  h.may = may;
  host = new ActionHost(() => <ShareSheet runId="run-1" close={() => undefined} />);
  await host.settle();
  return host;
}
beforeEach(() => {
  vi.stubGlobal("window", { location: { origin: "https://studio.example.com" } });
  vi.spyOn(api.shares, "list").mockResolvedValue({ items: [] } as never);
  vi.spyOn(api.shares, "create").mockRejectedValue(new StudioClientError(403, "forbidden", "Sharing is for editors"));
});
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("Share follows the caller's list", () => {
  it("a viewer finds Create link off with its reason in the refused-note look, and a click sends nothing", async () => {
    const mounted = await open([]);
    expect(controls(mounted.tree, "share-create")[0]!.props.disabled).toBe(true);
    expect(html()).toMatch(/class="[^"]*refused-note[^"]*"[^>]*>Your role can't share runs</);
    expect(api.shares.create).not.toHaveBeenCalled();
  });
  it("an editor's Create link is live, with no reason", async () => {
    const mounted = await open(["shares:create"]);
    expect(controls(mounted.tree, "share-create")[0]!.props.disabled).not.toBe(true);
    expect(html()).not.toContain("Your role can't share runs");
  });
  it("a 403 still met on Create link is the role's refusal in the refused-note look, never Could not reach this server", async () => {
    const mounted = await open(["shares:create"]);
    click(mounted, "share-create"); await mounted.settle();
    expect(html()).not.toContain("Could not reach this server");
    expect(html()).toMatch(/class="[^"]*refused-note[^"]*"[^>]*>Your role can't share runs. Sharing is for editors.</);
  });
  it("a 403 is never worded as a server that could not be reached", () => {
    const found = shareProblem(new StudioClientError(403, "forbidden", "No"));
    expect(found.kind === "failed" ? found.words : "").not.toContain("Could not reach this server");
  });
  it("a viewer whose link list is refused with a 403 finds the dialog ready, Create link off with its reason, and no share problem", async () => {
    vi.mocked(api.shares.list).mockRejectedValue(new StudioClientError(403, "forbidden", "Sharing is for editors"));
    const mounted = await open([]);
    expect(controls(mounted.tree, "share-problem")).toHaveLength(0);
    expect(controls(mounted.tree, "share-create")[0]!.props.disabled).toBe(true);
    expect(html()).toMatch(/class="[^"]*refused-note[^"]*"[^>]*>Your role can't share runs</);
    expect(html()).not.toContain("Could not reach this server");
  });
  it("a 403 on the link list for a caller with no list is the server's refusal in the refused-note look, not a share problem", async () => {
    vi.mocked(api.shares.list).mockRejectedValue(new StudioClientError(403, "forbidden", "Sharing is for editors"));
    const mounted = await open(undefined);
    expect(controls(mounted.tree, "share-problem")).toHaveLength(0);
    expect(controls(mounted.tree, "share-refusal")).toHaveLength(1);
    expect(html()).toMatch(/class="[^"]*refused-note[^"]*"/);
  });
});
