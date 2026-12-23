// Where the host gives the shell no isolation, `omega chat` asks before every command. `omega web` cannot ask, so it refuses.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LocalSandbox,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import { WEB_UNCONFINED_SHELL_REFUSAL } from "./web-approval-gate.js";
import { createWebChatServer, type WebChatServerHandle } from "./web-command.js";

// vitest.setup.ts pins an isolated host for the rest of the suite; this file reads the real report.
vi.mock(
  "./chat/shell-confinement-posture.js",
  async () => await vi.importActual("./chat/shell-confinement-posture.js"),
);

type Report = ReturnType<LocalSandbox["describeConfinement"]>;
const ISOLATED = { writeConfinement: "enforced", mountNamespace: { enforced: true } };
const HOSTS = {
  "no isolation at all (Windows, an old kernel)": { writeConfinement: "unenforced" },
  "no mount namespace (Linux without user namespaces)": {
    writeConfinement: "enforced",
    mountNamespace: { enforced: false },
  },
};

const cleanup: (() => void)[] = [];
let handle: WebChatServerHandle | undefined;

afterEach(async () => {
  await handle?.close();
  handle = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const undo of cleanup.splice(0)) undo();
});

/** One `cat a.txt` through `POST /api/chat` on a host that reports `shell`; what the model read, and what the server printed. */
async function turn(
  shell: object,
  options: {
    readonly confineShell?: "auto" | "required" | "off";
    readonly trust?: "trusted" | "reduced";
  } = {},
) {
  const root = mkdtempSync(path.join(tmpdir(), "omega-web-unconfined-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "ws");
  const env = { ...process.env, OMEGA_HOME: path.join(root, "omega-home") };
  vi.stubEnv("OMEGA_HOME", env.OMEGA_HOME);
  mkdirSync(workspace);
  writeFileSync(path.join(workspace, "a.txt"), "MARKER-7f3\n");
  recordDirectoryTrustDecision({
    workspaceRoot: workspace,
    decision: options.trust ?? "trusted",
    sessionId: "test",
    env,
  });
  vi.spyOn(LocalSandbox.prototype, "describeConfinement").mockReturnValue({
    shell,
  } as unknown as Report);
  let printed = "";
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    printed += String(chunk);
    return true;
  });
  let told = "";
  const provider: ModelProvider = {
    id: "web-unconfined-fixture",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const user = [...request.messages].reverse().find((message) => message.role === "user");
      if (typeof user?.content === "string" && user.content.includes("VERDICT:"))
        return { content: "VERDICT: CORRECT" };
      const tool = request.messages.find((message) => message.role === "tool");
      if (tool === undefined)
        return {
          content: "",
          toolCalls: [
            { id: "c1", name: "terminal_exec", arguments: { command: "cat", args: ["a.txt"] } },
          ],
        };
      told = JSON.stringify(tool.content);
      return { content: "done" };
    },
  };
  handle = await createWebChatServer({
    provider,
    workspace,
    env,
    ...(options.confineShell === undefined ? {} : { confineShell: options.confineShell }),
  });
  const headers = { "content-type": "application/json", cookie: handle.cookie };
  const response = await fetch(`${handle.url}/api/chat`, {
    method: "POST",
    headers,
    body: JSON.stringify({ message: "do it", sessionId: "s" }),
  });
  expect(response.status).toBe(200);
  const { posture } = (await (await fetch(`${handle.url}/api/posture`, { headers })).json()) as {
    posture: { approval: { autoApprove: string[]; note: string } };
  };
  stderr.mockRestore();
  return { ran: told.includes("MARKER-7f3"), told, printed, approval: posture.approval };
}

describe("omega web where the shell has no isolation", () => {
  it.each(Object.entries(HOSTS))(
    "refuses a low-risk command with one sentence that says why and what to do: %s",
    async (_name, shell) => {
      const result = await turn(shell);
      expect(result.ran).toBe(false);
      expect(result.told).toContain(WEB_UNCONFINED_SHELL_REFUSAL);
      expect(WEB_UNCONFINED_SHELL_REFUSAL).toMatch(
        /no filesystem isolation.*`omega doctor sandbox`.*`omega chat`.*`--confine-shell off`/,
      );
      expect(
        result.printed.match(/omega web: this host gives the shell no filesystem isolation/g),
      ).toHaveLength(1);
      expect(result.approval).toMatchObject({
        autoApprove: [],
        note: WEB_UNCONFINED_SHELL_REFUSAL,
      });
    },
    60_000,
  );

  it("runs it as before where the shell is isolated", async () => {
    const result = await turn(ISOLATED);
    expect(result.ran).toBe(true);
    expect(result.printed).not.toContain("isolation");
    expect(result.approval.autoApprove).toEqual(["low"]);
  }, 60_000);

  it("runs it as before where the operator turned confinement off, by flag or environment", async () => {
    const unenforced = { writeConfinement: "unenforced" };
    expect(await turn(unenforced, { confineShell: "off" })).toMatchObject({
      ran: true,
      printed: expect.not.stringContaining("isolation"),
    });
    await handle?.close();
    vi.stubEnv("OMEGA_SHELL_CONFINEMENT", "off");
    expect((await turn(unenforced)).ran).toBe(true);
  }, 60_000);

  it("prints only the reduced-directory line in a reduced directory", async () => {
    const result = await turn({ writeConfinement: "unenforced" }, { trust: "reduced" });
    expect(result.ran).toBe(false);
    expect(result.printed).toContain("REDUCED");
    expect(result.printed).not.toContain("isolation");
  }, 60_000);
});
