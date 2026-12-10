import { describe, expect, it } from "vitest";
import {
  resolveTerminalBenchBridgeTaskRoute,
  selectTerminalBenchBridgeTaskRoute
} from "./index.js";

describe("Terminal-Bench bridge task routing", () => {
  it("keeps a codegolf-like one-file official task off the verified-tree prepass", () => {
    const prompt = [
      "Implement the required program as a single C source file at /app/model.c.",
      "This is a code-golf task: keep that one deliverable within the required byte count.",
      "The official verifier compiles and executes the file."
    ].join(" ");
    const decision = selectTerminalBenchBridgeTaskRoute(prompt);

    expect(decision).toMatchObject({ route: "direct", reason: "atomic-task" });
    expect(resolveTerminalBenchBridgeTaskRoute({ decision })).toBe("direct");
  });

  it("keeps ordinary single-repository implementation and verification on the direct path", () => {
    const decision = selectTerminalBenchBridgeTaskRoute(
      "Fix the parser in the current repository and run its existing tests to verify the change."
    );

    expect(resolveTerminalBenchBridgeTaskRoute({ decision })).toBe("direct");
  });

  it("allows a genuinely decomposable multi-system task to invoke the verified-tree prepass", () => {
    const prompt = [
      "Across two repositories, implement multiple independent services.",
      "Add a web client and API server, then add the database migration and queue worker.",
      "Each deliverable must be independently deployable and integration-tested."
    ].join(" ");
    const decision = selectTerminalBenchBridgeTaskRoute(prompt);

    expect(decision).toMatchObject({
      route: "verified-tree",
      reason: "complex-decomposable-task"
    });
    expect(decision.signals.length).toBeGreaterThanOrEqual(2);
    expect(resolveTerminalBenchBridgeTaskRoute({ decision })).toBe("verified-tree");
  });

  it("preserves explicit prepass overrides", () => {
    const decision = selectTerminalBenchBridgeTaskRoute("Write one source file that prints the requested value.");

    expect(resolveTerminalBenchBridgeTaskRoute({ decision, verifiedTree: "1" })).toBe("verified-tree");
    expect(resolveTerminalBenchBridgeTaskRoute({ decision, society: "true" })).toBe("society");
    expect(resolveTerminalBenchBridgeTaskRoute({ decision, verifiedTree: "0" })).toBe("direct");
  });
});
