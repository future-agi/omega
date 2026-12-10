// `omega dev --debug-port` is claimed only by a Python bridge: a JavaScript bridge (Node discovery, or an explicit bridge
// started by a JavaScript launcher) is never one, so it neither takes the one debugger listener nor receives the port.
import { describe, expect, it } from "vitest";
import type { BridgeSource } from "@omega/studio-adapter-bridge";
import { isJavaScriptBridge, isNodeDiscoveryBridge, isPythonDiscoveryBridge } from "./foreign-sources.js";

const source = (argv: readonly string[], module = "omega.studio.json#bridge"): BridgeSource => ({ id: "b", module, argv, cwd: "/p", env: [] });

describe("--debug-port goes only to a Python bridge", () => {
  it.each([["node", ["node", "bridge.mjs"]], ["a path to node", ["/usr/bin/node", "bridge.mjs"]], ["bun", ["bun", "run", "bridge.ts"]], ["deno", ["deno", "run", "bridge.ts"]],
    ["npx", ["npx", "tsx", "bridge.ts"]], ["pnpm", ["pnpm", "exec", "tsx", "bridge.ts"]], ["tsx.cmd", ["tsx.cmd", "bridge.ts"]], ["node.exe", ["C:\\Program Files\\nodejs\\node.exe", "b.js"]]])(
    "an explicit %s bridge is a JavaScript bridge", (_name, argv) => {
      expect(isJavaScriptBridge(source(argv))).toBe(true);
    });

  it.each([["python", ["python", "-m", "omega_bridge"]], ["python3.12", ["/venv/bin/python3.12", "bridge.py"]], ["uv", ["uv", "run", "python", "bridge.py"]], ["a custom runner", ["./run-bridge.sh"]]])(
    "an explicit %s bridge is not marked JavaScript", (_name, argv) => {
      expect(isJavaScriptBridge(source(argv))).toBe(false);
    });

  it("the Node discovery bridge is JavaScript and the Python discovery bridge is not, even though a Node launcher starts it", () => {
    const node = source(["node", "x"], "omega:node-discovery");
    const python = source(["node", "launcher.js", "python"], "omega:python-discovery");
    expect(isNodeDiscoveryBridge(node) && isJavaScriptBridge(node)).toBe(true);
    expect(isPythonDiscoveryBridge(python) && !isJavaScriptBridge(python)).toBe(true);
  });
});
