import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError } from "@omega/studio-protocol/client";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { EntryScreen } from "./EntryScreen.js";
import type { EntryViewProps } from "./EntryView.js";
import type { Loaded } from "./hooks.js";

const mocks = vi.hoisted(() => ({
  entryState: { state: "loading" } as Loaded<unknown>,
  entryViewMounted: 0
}));

vi.mock("./hooks.js", async (original) => ({
  ...(await original<typeof import("./hooks.js")>()),
  useLoad: () => mocks.entryState
}));

vi.mock("./EntryView.js", () => ({
  EntryView: () => {
    mocks.entryViewMounted += 1;
    return <div data-testid="entry-view-mock" />;
  }
}));

vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection: { api: {}, info: { capabilities: [] } }, epoch: 0, gate: { kind: "ready" } })
}));

vi.mock("../drift/DevEvents.js", () => ({
  useDevState: () => ({ generation: 1 })
}));

vi.mock("./boot-shell.js", () => ({
  useBootShellRelease: () => undefined
}));

const baseProps = (entryId: string): EntryViewProps => ({
  route: { kind: "entry", entryId, runId: undefined, xray: 0 },
  entryId,
  navigate: () => undefined,
  theme: "light",
  onThreadChange: () => undefined
});

describe("UI-P1-5: EntryScreen handles failed / 404 entries without mounting EntryView", () => {
  beforeEach(() => {
    mocks.entryViewMounted = 0;
  });

  it("renders a clean Agent not found panel on 404 without mounting EntryView", () => {
    mocks.entryState = {
      state: "failed",
      status: 404,
      code: "entry_not_found",
      message: 'No entry has the id "nonexistent-entity-999"'
    };
    const html = renderToStaticMarkup(<EntryScreen {...baseProps("nonexistent-entity-999")} />);
    expect(mocks.entryViewMounted).toBe(0);
    expect(html).toContain('data-testid="entry-error"');
    expect(html).toContain('data-status="not-found"');
    expect(html).toContain("Agent not found");
    expect(html).toContain("nonexistent-entity-999");
    expect(html).toContain('data-testid="entry-error-home"');
  });

  it("renders a generic error panel on non-404 load failure without mounting EntryView", () => {
    mocks.entryState = {
      state: "failed",
      status: 500,
      message: "Backend temporarily unavailable"
    };
    const html = renderToStaticMarkup(<EntryScreen {...baseProps("workflow")} />);
    expect(mocks.entryViewMounted).toBe(0);
    expect(html).toContain('data-testid="entry-error"');
    expect(html).toContain('data-status="failed"');
    expect(html).toContain("Backend temporarily unavailable");
  });

  it("mounts EntryView once entry loads cleanly", () => {
    mocks.entryState = {
      state: "ready",
      value: { id: "workflow", kind: "workflow", label: "Workflow", status: "ready", loadError: null, runnable: true, default: true, fingerprint: "sha256:x", source: { module: "./w.ts", export: null } }
    };
    const html = renderToStaticMarkup(<EntryScreen {...baseProps("workflow")} />);
    expect(mocks.entryViewMounted).toBe(1);
    expect(html).toContain('data-testid="entry-view-mock"');
  });

  it("StudioClientError 404 preserves status and code for useLoad error handling", () => {
    const err = new StudioClientError(404, "entry_not_found", 'No entry has the id "missing"');
    expect(err.status).toBe(404);
    expect(err.code).toBe("entry_not_found");
    expect(ActionHost).toBeDefined();
  });
});
