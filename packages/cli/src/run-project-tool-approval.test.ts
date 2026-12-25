import { describe, expect, it } from "vitest";
import { projectCapabilityToolDefinition, ToolRegistry, type TraceEvent } from "@omega/core";
import { runMcpRefusalTap, TOOL_NEEDS_APPROVAL } from "./run-mcp.js";

const finished = (name: string, data: Record<string, unknown>): TraceEvent =>
  ({ kind: "tool.finished", data: { name, ...data } }) as unknown as TraceEvent;
const refused = {
  ok: false,
  approval: {
    approved: false,
    reason: "Tool approval is required, but no approval handler is configured.",
  },
};

/** The run's tools: these names declared in the project's capabilities file `file`. */
const declared = (file: string, ...names: string[]): ToolRegistry =>
  names.reduce(
    (tools, name) => tools.register(projectCapabilityToolDefinition({ name }, file)),
    new ToolRegistry(),
  );
const project = declared(
  `${process.cwd()}/omega.capabilities.json`,
  "create_ticket",
  "terminal_write",
);

describe("omega run names the way out when a project tool asks for approval", () => {
  it("writes one line per refused tool, with both ways to run it", () => {
    const lines: string[] = [];
    const tap = runMcpRefusalTap(false, (text) => lines.push(text), project).tap;
    tap(finished("create_ticket", refused));
    tap(finished("create_ticket", refused));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      /^omega run: \[TOOL_NEEDS_APPROVAL\] omega run did not run create_ticket: .* Next: .*--review.*approval\.mode to "never" in omega\.capabilities\.json\.\n$/u,
    );
    tap(finished("terminal_write", refused));
    expect(lines).toHaveLength(2);
  });

  it("names the capabilities file that the run read", () => {
    const lines: string[] = [];
    const tools = declared(`${process.cwd()}/shop/other.json`, "create_ticket");
    runMcpRefusalTap(false, (text) => lines.push(text), tools).tap(
      finished("create_ticket", refused),
    );
    expect(lines.join("")).toMatch(/ to "never" in shop[/\\]other\.json\.\n$/u);
  });

  it("names only --review for a tool that no capabilities file declares", () => {
    const lines: string[] = [];
    runMcpRefusalTap(false, (text) => lines.push(text), project).tap(
      finished("shop_order", refused),
    );
    expect(lines).toEqual([
      "omega run: [TOOL_NEEDS_APPROVAL] omega run did not run shop_order: it needs approval, and omega run has no approval prompt. Next: Run it again with --review and approve the call.\n",
    ]);
  });

  it("names only --review after a flagged tool result, where the mode never still asks", () => {
    const lines: string[] = [];
    const approval = { approved: false, metadata: { code: "injection_content_refused" } };
    runMcpRefusalTap(false, (text) => lines.push(text), project).tap(
      finished("create_ticket", { ok: false, approval }),
    );
    expect(lines.join("")).toMatch(/ Next: Run it again with --review and approve the call\.\n$/u);
  });

  it("with --json the line is one JSON object", () => {
    const lines: string[] = [];
    runMcpRefusalTap(true, (text) => lines.push(text), project).tap(
      finished("create_ticket", refused),
    );
    expect(JSON.parse(lines[0]!)).toMatchObject({
      code: TOOL_NEEDS_APPROVAL,
      cause: expect.stringContaining("create_ticket"),
      next: expect.stringContaining("--review"),
    });
  });

  it("says nothing for a call that ran, one that failed by itself, or one queued for review", () => {
    const lines: string[] = [];
    const tap = runMcpRefusalTap(false, (text) => lines.push(text)).tap;
    tap(finished("create_ticket", { ok: true }));
    tap(finished("create_ticket", { ok: false, error: "boom" }));
    tap(
      finished("create_ticket", {
        ok: false,
        approval: {
          approved: false,
          metadata: { permissionRequestId: "permission_1", permissionStatus: "pending" },
        },
      }),
    );
    expect(lines).toEqual([]);
  });

  it("leaves a call to a gated MCP server's tool to that server's own line", () => {
    const lines: string[] = [];
    const tap = runMcpRefusalTap(false, (text) => lines.push(text));
    tap.use({ reason: () => "MCP_SERVER_GATED", first: () => undefined });
    tap.tap(finished("shop_order", refused));
    expect(lines).toEqual([]);
  });
});
