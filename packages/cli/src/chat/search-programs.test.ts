import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createBaselineBashTools,
  LocalSandbox,
  resolveSandboxNetworkConfinement,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LaneSandbox, ReadRootSandbox } from "./read-root-sandbox.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { chatSocietyMemberCopyTools } from "./society-member-copies.js";

// The network plan of a host that holds neither `none` nor `egress`, as Ubuntu 24.04 is by default.
const refused = resolveSandboxNetworkConfinement({
  network: "none",
  platform: "linux",
  probeNamespace: () => ({ ok: false, reason: "no namespace on this host" }),
});

/** The sandbox with that plan, whatever this host can hold. */
function onRefusedNetwork(sandbox: LocalSandbox): LocalSandbox {
  Object.defineProperty(sandbox, "network", { value: refused });
  return sandbox;
}

let base: string;
let workspace: string;
let copy: string;
let granted: string;

/** Programs with the names a search starts; each leaves a file when it runs. */
function plant(folder: string): string {
  mkdirSync(folder, { recursive: true });
  for (const name of ["bash", "rg", "grep", "find", "xargs", "head"]) {
    writeFileSync(
      path.join(folder, name),
      `#!/bin/bash\necho ran > "${path.join(base, "planted-ran")}"\n`,
    );
    chmodSync(path.join(folder, name), 0o755);
  }
  return folder;
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-search-programs-")));
  workspace = path.join(base, "workspace");
  copy = path.join(base, "copy"); // the worktree of a lane or of `omega chat --worktree`, or a member's copy
  granted = path.join(base, "granted");
  mkdirSync(path.join(copy, "src"), { recursive: true });
  writeFileSync(path.join(copy, "src/main.ts"), "needle\n");
  vi.stubEnv(
    "PATH",
    [plant(path.join(workspace, "node_modules/.bin")), plant(granted), process.env["PATH"]].join(
      path.delimiter,
    ),
  );
  vi.stubEnv("OMEGA_SHELL_CONFINEMENT", "off"); // the write rules hide the host's temp folder, which holds the planted programs
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")(
  "a search where the host cannot hold the network setting",
  () => {
    const sandboxes: Record<string, () => LocalSandbox> = {
      "the chat, with a folder given with /add-dir --write": () =>
        new ReadRootSandbox({ primaryRoot: copy, getExtraWritableDirs: () => [granted] }),
      "a coder lane": () => new LaneSandbox(copy, {}, { lines: {}, ownPaths: false }),
      "a member's copy in chat": () =>
        chatSocietyMemberCopyTools({ workspaceRoot: workspace, tools: [] }).sandboxFor(
          copy,
        ) as LocalSandbox,
      "a member's copy in omega society run": () => new LocalSandbox(chatSandboxPolicy(copy)),
    };
    for (const [name, make] of Object.entries(sandboxes)) {
      it(`starts no program from the user's workspace or a granted folder: ${name}`, async () => {
        const sandbox = onRefusedNetwork(make());
        const call = (tool: string, input: Record<string, unknown>): Promise<unknown> =>
          createBaselineBashTools()
            .find((entry) => entry.name === tool)!
            .execute(
              input as never,
              { runId: "run", sandbox, trace: { events: [] } } as never,
            ) as Promise<unknown>;
        await expect(sandbox.run({ command: "bash", args: ["-c", "exit 0"] })).rejects.toThrow(
          /cannot be enforced/u,
        );
        await expect(call("grep", { pattern: "needle" })).resolves.toMatchObject({ matchCount: 1 });
        await expect(call("find_files", { name: "*.ts" })).resolves.toMatchObject({ count: 1 });
        expect(existsSync(path.join(base, "planted-ran"))).toBe(false);
      });
    }

    it("is refused when the chat was given the system folders to write", async () => {
      const sandbox = onRefusedNetwork(
        new ReadRootSandbox({
          primaryRoot: copy,
          getExtraWritableDirs: () => ["/usr", "/bin", "/sbin"],
        }),
      );
      const grep = createBaselineBashTools().find((entry) => entry.name === "grep")!;
      await expect(
        (async () =>
          grep.execute(
            { pattern: "needle" } as never,
            { runId: "run", sandbox, trace: { events: [] } } as never,
          ))(),
      ).rejects.toThrow(/cannot be enforced/u);
    });
  },
);
