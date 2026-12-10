import { describe, expect, it } from "vitest";
import { resolveTuiSlash } from "./slash.js";
import { resolveTuiWorkflowSlash } from "./workflow-slash.js";

describe("resolveTuiWorkflowSlash", () => {
  it("resolves inspect and override forms", () => {
    expect(resolveTuiWorkflowSlash("/workflow")).toEqual({ kind: "workflowMode" });
    expect(resolveTuiWorkflowSlash("/workflow auto")).toEqual({ kind: "workflowMode", mode: "auto" });
    expect(resolveTuiWorkflowSlash("/workflow direct")).toEqual({ kind: "workflowMode", mode: "direct" });
    expect(resolveTuiWorkflowSlash("/workflow organism")).toEqual({ kind: "workflowMode", mode: "organism" });
    expect(resolveTuiWorkflowSlash("/workflow society")).toEqual({ kind: "workflowMode", mode: "society" });
    expect(resolveTuiWorkflowSlash("/workflow elastic")).toEqual({ kind: "workflowMode", mode: "elastic" });
  });

  it("accepts route aliases and ignores unrelated commands", () => {
    expect(resolveTuiWorkflowSlash("/route")).toEqual({ kind: "workflowMode" });
    expect(resolveTuiWorkflowSlash("/route auto")).toEqual({ kind: "workflowMode", mode: "auto" });
    expect(resolveTuiWorkflowSlash("/route run_task_tree")).toEqual({ kind: "workflowMode", mode: "organism" });
    expect(resolveTuiWorkflowSlash("/routing fork-join")).toEqual({ kind: "workflowMode", mode: "elastic" });
    expect(resolveTuiWorkflowSlash("/review")).toBeUndefined();
  });

  it("passes route receipt inspection through to the backend slash handler", () => {
    expect(resolveTuiWorkflowSlash("/route last --json")).toBeUndefined();
    expect(resolveTuiSlash("/route last --json")).toEqual({
      kind: "passthrough",
      text: "/route last --json",
    });
  });
});
