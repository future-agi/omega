/**
 * Lead ruling 289 Q8 (PPOLL-SANDBOX-c): `inheritEnv`, `secretEnv` and `root` apply only to the local and docker
 * sandboxes. A hosted machine never gets the host's environment, its variables or a host folder, so an agent spec whose
 * `sandbox` is `mode: "remote"` and sets one fails validation at that field. At PPOLL-SANDBOX-b's final (c7ad4a32a) such
 * a spec was valid and its remote sandbox ran without the field, silently. The controls: local and docker specs keep
 * each field, and `createSandbox` still builds those sandboxes with them (a local one honours `secretEnv` and
 * `inheritEnv`). The remote providers' own refusal is tested in @omega/sandbox-hosted-provider
 * (register-host-only-fields.test.ts), and every registered provider's in sandbox-remote-provider-host-only-fields.test.ts.
 * SandboxPolicy's own TSDoc for the three fields says a remote policy that sets one is refused, whatever
 * its provider, which the options tables and the API reference render. No model call, no network, no Docker daemon.
 */
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSandbox, type DockerSandboxPolicy } from "./sandbox.js";
import { validateAgentSpec } from "./schema.js";

const SPEC = { id: "remote", name: "Remote", instructions: "Answer.", model: "echo" };
/** A host variable a local sandbox's `secretEnv` or `inheritEnv` passes on (not secret-shaped). */
const HOST_NAME = ["PPOLL", "SANDBOX", "C", "Q8"].join("_");
const HOST_VALUE = ["q8", "host", "value"].join("-");
const FIELDS: { readonly inheritEnv: boolean; readonly secretEnv: string[]; readonly root: string } = { inheritEnv: true, secretEnv: [HOST_NAME], root: "/workspace" };

let root: string;
beforeAll(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "ppoll-sandbox-c-q8-")));
  process.env[HOST_NAME] = HOST_VALUE;
});
afterAll(() => {
  delete process.env[HOST_NAME];
  rmSync(root, { recursive: true, force: true });
});

describe("lead ruling 289 Q8: a remote spec that sets inheritEnv, secretEnv or root fails validation, naming the field", () => {
  for (const [field, value] of Object.entries(FIELDS)) {
    it(`sandbox.${field} on mode 'remote' is an issue at $.sandbox.${field}`, () => {
      const validation = validateAgentSpec({ ...SPEC, sandbox: { mode: "remote", provider: "e2b", [field]: value } });
      expect(validation.ok).toBe(false);
      expect(validation.issues).toEqual([
        { path: `$.sandbox.${field}`, message: `sandbox ${field} applies only to mode 'local' or 'docker'; a remote machine never gets it.` }
      ]);
    });
  }

  it("all three at once are three issues, one per field", () => {
    const validation = validateAgentSpec({ ...SPEC, sandbox: { mode: "remote", provider: "daytona", ...FIELDS, inheritEnv: false } });
    expect(validation.issues.map((issue) => issue.path)).toEqual(["$.sandbox.inheritEnv", "$.sandbox.secretEnv", "$.sandbox.root"]);
  });

  it("controls: a remote spec without them is valid, and local and docker specs keep each field", () => {
    expect(validateAgentSpec({ ...SPEC, sandbox: { mode: "remote", provider: "e2b", env: { A: "1" }, timeoutMs: 5_000 } }).ok).toBe(true);
    for (const mode of ["local", "docker"]) {
      expect(validateAgentSpec({ ...SPEC, sandbox: { mode, image: "omega-agent-sandbox:latest", ...FIELDS } })).toEqual({
        ok: true,
        issues: [],
        warnings: [{ path: "$.tools", message: 'is absent: a run of this agent alone offers it every registered tool, but an app or workflow run with more than one agent offers it none. List the tools it may call, or set "tools": "all".' }]
      });
      expect(validateAgentSpec({ ...SPEC, tools: [], sandbox: { mode, image: "omega-agent-sandbox:latest", ...FIELDS } }))
        .toEqual({ ok: true, issues: [] });
    }
  });
});

describe("lead ruling 289 Q8 controls: the local and docker sandboxes keep accepting inheritEnv, secretEnv and root", () => {
  it("a local sandbox with root and secretEnv passes the host variable on; with inheritEnv it passes the host environment", async () => {
    const named = createSandbox({ mode: "local", root, secretEnv: [HOST_NAME] });
    const inherited = createSandbox({ mode: "local", root, inheritEnv: true });
    try {
      const probe = { command: "/bin/sh", args: ["-c", `printf '%s' "$${HOST_NAME}"`] };
      expect((await named.run(probe)).stdout).toBe(HOST_VALUE);
      expect((await inherited.run(probe)).stdout).toBe(HOST_VALUE);
    } finally {
      await named.dispose?.();
      await inherited.dispose?.();
    }
  });

  it("a docker sandbox is built with root, inheritEnv and secretEnv (no daemon is asked)", () => {
    // Construction validates executable trust and this control sends no request to a daemon.
    const runtimePolicy: DockerSandboxPolicy = { mode: "docker", image: "omega-agent-sandbox:latest", ...FIELDS, root, dockerExecutable: process.execPath };
    const sandbox = createSandbox(runtimePolicy);
    expect(sandbox.mode).toBe("docker");
  });
});

describe("lead ruling 342: SandboxPolicy's TSDoc for root, inheritEnv and secretEnv says a remote policy that sets one is refused", () => {
  /** The comment right above `readonly <field>?:` in SandboxPolicy (packages/core/src/types.ts), as one line of text. */
  function fieldDoc(field: string): string {
    const source = readFileSync(new URL("./types.ts", import.meta.url), "utf8");
    const start = source.indexOf("export interface SandboxPolicy {");
    const body = source.slice(start, source.indexOf("\n}\n", start));
    const at = body.indexOf(`\n  readonly ${field}?:`);
    const open = body.lastIndexOf("/**", at);
    const close = body.indexOf("*/", open);
    expect(start >= 0 && at > 0 && open > 0, `SandboxPolicy.${field} has a comment`).toBe(true);
    expect(body.slice(close + 2, at).trim(), `the comment sits right above SandboxPolicy.${field}`).toBe("");
    return body.slice(open + 3, close).replace(/^\s*\*\s?/gmu, "").replace(/\s+/gu, " ").trim();
  }

  for (const field of ["root", "secretEnv"]) {
    it(`SandboxPolicy.${field}: "A \`remote\` policy that sets it is refused"`, () => {
      expect(fieldDoc(field)).toContain("A `remote` policy that sets it is refused");
    });
  }

  it("SandboxPolicy.inheritEnv: refused when set, false included", () => {
    expect(fieldDoc("inheritEnv")).toContain("A `remote` policy that sets it, even to `false`, is refused");
  });

  it("lead ruling 393: each says the refusal holds whatever the provider, at validation and at the first operation that would reach the machine", () => {
    for (const field of ["root", "inheritEnv", "secretEnv"]) {
      expect(fieldDoc(field), `SandboxPolicy.${field}`).toContain(
        "is refused, whatever its provider: an agent spec with it fails validation, and the first operation that would reach the machine rejects, naming the field, before the provider is asked for a machine"
      );
    }
  });
});
