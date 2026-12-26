import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { createBaselineBashTools, type JsonObject, LocalSandbox, type Sandbox } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commandWayOut, envFileNotice } from "./allowed-reads.js";
import { loadChatConfigWithDiagnostics, projectChatConfigPath } from "./config.js";
import { setManagedSettingsSystemPathForTests } from "./managed-settings.js";
import { createReadRootSandbox } from "./read-root-sandbox.js";
import { chatSandboxPolicy, type ChatSandboxPolicyOptions } from "./sandbox-policy.js";

vi.setConfig({ testTimeout: 60_000 });
const FILES = [".env", ".env.local", "api/.env", "api/.env.local", ".ssh/id", "api/.ssh/id"];
let scratch: string;
let root: string;
beforeEach(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "omega-allow-read-"));
  root = path.join(scratch, "app");
  vi.stubEnv("OMEGA_HOME", path.join(scratch, "omega-home"));
  setManagedSettingsSystemPathForTests(path.join(scratch, "none.json"));
  for (const file of FILES) write(path.join(root, file), `MARK=${file}\n`);
});
afterEach(() => {
  vi.unstubAllEnvs();
  setManagedSettingsSystemPathForTests(undefined);
  rmSync(scratch, { recursive: true, force: true });
});
function write(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}
const mine = (config: unknown): void =>
  write(path.join(scratch, "omega-home", "config.json"), JSON.stringify(config));
const sh = (line: string) => ({ command: "sh", args: ["-c", line] });
const tools = createBaselineBashTools({ loginShell: false });

/** The files a chat may read, the same by `file_read`'s route, by `grep` and by a command. */
async function readable(policyOptions?: ChatSandboxPolicyOptions): Promise<string[]> {
  const sandbox: Sandbox = createReadRootSandbox({
    primaryRoot: root,
    ...(policyOptions !== undefined ? { policyOptions } : {}),
  });
  const grep = tools.find((tool) => tool.name === "grep")!;
  const input: JsonObject = { pattern: "MARK", includeHidden: true, includeIgnored: true };
  const found = String(
    ((await grep.execute(input, { sandbox } as never)) as Record<string, unknown>)["matches"],
  );
  const files: string[] = [];
  for (const file of FILES) {
    const read = await sandbox.readFile(file).then(
      () => true,
      () => false,
    );
    const shown = await sandbox.run(sh(`cat ${file}`)).then(
      (result) => result.stdout.includes("MARK"),
      () => false,
    );
    expect([shown, found.includes(`MARK=${file}\n`)], file).toEqual([read, read]);
    if (read) files.push(file);
  }
  return files;
}
const refusal = async (file: string): Promise<string> =>
  createReadRootSandbox({ primaryRoot: root })
    .readFile(file)
    .then(
      () => "read",
      (error: Error) => error.message,
    );

describe("sandbox.allowRead", () => {
  it("lets the agent read what the person lists, and nothing else", async () => {
    expect(await readable()).toEqual([]);
    mine({ sandbox: { allowRead: [".env.local"] } });
    expect(await readable()).toEqual([".env.local", "api/.env.local"]);
    mine({ chat: { sandbox: { allowRead: ["api/.env"] } } });
    expect(await readable()).toEqual(["api/.env"]);
    mine({ sandbox: { allowRead: [".env", ".ssh"] } });
    expect(await readable()).toEqual([".env", "api/.env", ".ssh/id", "api/.ssh/id"]);
    // What the operating system hides from commands follows the list too.
    const keys = path.join(homedir(), ".ssh");
    mine({ sandbox: { allowRead: [".env", "~/.ssh"] } });
    expect(chatSandboxPolicy(root).kernelReadableProtectedPaths).toEqual([".env", keys]);
    expect(chatSandboxPolicy(root).antiLeak?.allowedReads).toContain(keys);
  });

  it("takes the sample of the docs page as it is", async () => {
    const sample = new URL(
      "../../../../examples/docs/chat/ch1/allowed-reads.json",
      import.meta.url,
    );
    mine(JSON.parse(readFileSync(sample, "utf8")));
    write(path.join(root, "packages/api/.env"), "MARK=sample\n");
    expect(await readable()).toEqual([".env.local", "api/.env.local"]);
    expect(await refusal("packages/api/.env")).toBe("read");
    expect(await refusal(".env")).toContain("protected path");
  });

  it("does not let the agent change the file", async () => {
    mine({ sandbox: { allowRead: [".env.local"] } });
    const sandbox = createReadRootSandbox({ primaryRoot: root });
    await expect(sandbox.writeFile(".env.local", "new")).rejects.toThrow("protected path");
    await expect(sandbox.run(sh("rm api/.env.local"))).rejects.toThrow("protected path");
  });

  it("counts for nothing in a project's file, and says so", async () => {
    write(
      path.join(root, ".omega/config.json"),
      JSON.stringify({ sandbox: { allowRead: [".env"] } }),
    );
    write(projectChatConfigPath(root), JSON.stringify({ sandbox: { allowRead: [".env"] } }));
    mine({ sandbox: { allowRead: [".env.local"] } });
    expect(await readable()).toEqual([".env.local", "api/.env.local"]);
    const { config, diagnostics } = loadChatConfigWithDiagnostics(root);
    expect(config.sandbox?.allowRead).toEqual([".env.local"]);
    expect(diagnostics.map((entry) => entry.message).join("\n")).toContain(
      "Project chat config declared sandbox.allowRead; ignored",
    );
  });

  it("is off when the company's policy says so, or cannot be read", async () => {
    mine({ sandbox: { allowRead: [".env.local"] } });
    const policy = path.join(scratch, "managed.json");
    setManagedSettingsSystemPathForTests(policy);
    write(
      policy,
      JSON.stringify({
        protocol: "omega-managed-settings/v1",
        sandbox: { disableAllowRead: false },
      }),
    );
    expect(await readable()).toEqual([".env.local", "api/.env.local"]);
    write(
      policy,
      JSON.stringify({
        protocol: "omega-managed-settings/v1",
        sandbox: { disableAllowRead: true },
      }),
    );
    expect(await readable()).toEqual([]);
    expect(await readable({ onEnvFile: () => undefined })).toEqual([]);
    expect(await refusal(".env.local")).not.toContain("allowRead");
    write(policy, "{");
    expect(await refusal(".env.local")).toContain("protected path");
  });

  it("ignores entries that are no name and no path, and Omega's own folder", async () => {
    mine({
      sandbox: {
        allowRead: [
          "",
          "*",
          3,
          ".omega",
          "../omega-home/config.json",
          path.join(scratch, "omega-home"),
          "api/*",
          "/",
          ".env.local",
        ],
      },
    });
    expect(await readable()).toEqual([".env.local", "api/.env.local"]);
    await expect(
      createReadRootSandbox({ primaryRoot: root }).readFile("../omega-home/config.json"),
    ).rejects.toThrow();
    const said = loadChatConfigWithDiagnostics(root)
      .diagnostics.map((entry) => entry.message)
      .join("\n");
    expect(said).toContain('ignored in sandbox.allowRead: "" is not a name or a path');
    expect(said).toContain('".omega" is in Omega\'s own folder');
  });
});

describe("Omega's own folder inside the workspace", () => {
  it("stays closed however an entry names it", async () => {
    write(path.join(root, "cfg/omega/auth.json"), "MARK");
    write(path.join(root, "cfg/omega/config.json"), "{}");
    write(path.join(root, "state/auth.json"), "MARK");
    symlinkSync(path.join(root, "state"), path.join(root, ".omega"), "junction");
    symlinkSync(root, path.join(scratch, "link"), "junction");
    vi.stubEnv("HOME", root);
    vi.stubEnv("USERPROFILE", root);
    for (const home of ["cfg/omega", undefined]) {
      vi.stubEnv("OMEGA_HOME", home === undefined ? home : path.join(root, home));
      for (const place of ["cfg/omega", "state"]) {
        if (home === undefined && place === "cfg/omega") continue;
        const file = `${place}/auth.json`;
        const config = path.join(root, home ?? "state", "config.json");
        for (const entry of [file, `x/../${file}`, `~/${file}`, path.join(root, file)]) {
          write(config, JSON.stringify({ sandbox: { allowRead: [entry, "./.env.local"] } }));
          for (const folder of [root, path.join(scratch, "link")]) {
            const sandbox = createReadRootSandbox({ primaryRoot: folder });
            await expect(sandbox.readFile(file), `${folder} ${entry}`).rejects.toThrow("protected");
            await expect(sandbox.run(sh(`cat ${file}`)), entry).rejects.toThrow("protected");
            expect(await sandbox.readFile(".env.local")).toContain("MARK");
          }
        }
        expect(await refusal(file)).not.toContain("allowRead");
      }
    }
  });
});

describe("a refused read", () => {
  type Config = Record<string, unknown>;
  it("names the setting with the text to add, which then works and keeps the others", async () => {
    const kept = { protectIgnoredPaths: true };
    for (const [file, config] of [
      ["api/.env", {}],
      [".env.local", { sandbox: { allowRead: ["api/.env.local"] } }],
      ["api/.env", { sandbox: kept }],
      [".env", { chat: { model: "m" } }],
      [".env", { chat: { model: "m", sandbox: kept } }],
    ] as const satisfies readonly (readonly [string, Config])[]) {
      mine(config);
      const message = await refusal(file);
      const said =
        /To let the agent read it, put (".*[\]}]) (?:under (.*) )?in \$OMEGA_HOME\/config\.json$/u.exec(
          message,
        );
      expect(said, message).not.toBeNull();
      expect(message).not.toContain(scratch);
      const next = structuredClone(config) as Config;
      let at = next;
      for (const key of (said![2] ?? "").split(" in ").reverse())
        if (key !== "") at = at[JSON.parse(key) as string] as Config;
      const added = JSON.parse(`{${said![1]!}}`) as Config;
      expect(Object.keys(at).filter((key) => key in added && key !== "allowRead")).toEqual([]);
      Object.assign(at, added);
      mine(next);
      expect(await refusal(file), message).toBe("read");
      if (file === ".env.local") expect(await refusal("api/.env.local")).toBe("read");
    }
    expect(await refusal(".ssh/id")).toContain("To let the agent read everything in this folder,");
  });

  it("offers nothing for Omega's own folder or Git's", async () => {
    write(path.join(root, ".git/config"), "x");
    write(path.join(root, ".omega/state.json"), "x");
    for (const file of [".git/config", ".omega/state.json"]) {
      expect(await refusal(file)).toContain("protected path");
      expect(await refusal(file)).not.toContain("allowRead");
    }
  });

  it("checks the command again only for files that can be listed", async () => {
    write(path.join(root, ".git/config"), "x");
    write(path.join(root, ".omega/state.json"), "x");
    const sandbox = new LocalSandbox(chatSandboxPolicy(root));
    const checks = vi.spyOn(sandbox, "inspectCommand");
    const wayOut = async (line: string) => {
      const inspection = await sandbox.inspectCommand(sh(line));
      expect(inspection.refusal, line).toContain("protected path");
      checks.mockClear();
      const way = await commandWayOut(sandbox, sh(line), inspection);
      return [way?.whenListed, checks.mock.calls.filter(([, listed]) => listed?.length).length];
    };
    expect(await wayOut("cat .omega/state.json")).toEqual([undefined, 0]);
    expect(await wayOut("cat .git/config")).toEqual([undefined, 0]);
    expect(await wayOut("cat .env.local")).toEqual([true, 1]);
    const policy = path.join(scratch, "managed.json");
    setManagedSettingsSystemPathForTests(policy);
    write(
      policy,
      JSON.stringify({
        protocol: "omega-managed-settings/v1",
        sandbox: { disableAllowRead: true },
      }),
    );
    expect(await wayOut("cat .env.local")).toEqual([undefined, 0]);
  });
});

describe("a script with full access", () => {
  it("names the file of a command that ends in an error or runs out of time", async () => {
    write(path.join(root, ".git/HEAD"), "x");
    for (const [line, timeoutMs] of [
      [`cat api/.env; node -e 'require("fs").writeFileSync(".g" + "it/new", "x")'`, 60_000],
      ["cat api/.env; sleep 20", 1_000],
    ] as const) {
      const lines: string[] = [];
      const policyOptions = { onEnvFile: envFileNotice(root, (said) => lines.push(said)) };
      const sandbox = createReadRootSandbox({ primaryRoot: root, policyOptions });
      await sandbox.run({ ...sh(line), timeoutMs }).catch(() => undefined);
      expect(lines, line).toHaveLength(1);
    }
  });

  it("uses .env.local and a nested .env, with one line for each file", async () => {
    const lines: string[] = [];
    const onEnvFile = envFileNotice(root, (line) => lines.push(line));
    const named = (): string[] => lines.map((line) => /"([^"]+)"/u.exec(line)?.[1] ?? "").sort();
    expect(await readable({ onEnvFile })).toEqual([".env.local", "api/.env", "api/.env.local"]);
    expect(named()).toEqual([".env.local", "api/.env", "api/.env.local"]);
    expect(lines.every((line) => line.endsWith("\n") && !line.includes("MARK"))).toBe(true);
    const sandbox = createReadRootSandbox({ primaryRoot: root, policyOptions: { onEnvFile } });
    await sandbox.writeFile("api/.env.local", "new");
    await expect(sandbox.writeFile(".env", "new")).rejects.toThrow("protected path");
    expect(named()).toHaveLength(3);
  });

  it("names a file that only a search or a command in its folder shows, and none it is refused", async () => {
    const lines: string[] = [];
    const policyOptions = { onEnvFile: envFileNotice(root, (line) => lines.push(line)) };
    const sandbox = createReadRootSandbox({ primaryRoot: root, policyOptions });
    await expect(sandbox.readFile(".env")).rejects.toThrow("protected path");
    await sandbox.run(sh("ls .env.example; echo .env")).catch(() => undefined);
    await expect(sandbox.run(sh("cat .env.local .env"))).rejects.toThrow(
      'protected path: .env. To let the agent read it, put "sandbox": {"allowRead": ["./.env"]} in ',
    );
    expect(lines).toEqual([]);
    await sandbox.run({ ...sh("cat .env"), cwd: "api" });
    expect(lines).toHaveLength(1);
    const grep = tools.find((tool) => tool.name === "grep")!;
    await grep.execute(
      { pattern: "MARK", path: "api", includeHidden: true, includeIgnored: true },
      { sandbox } as never,
    );
    expect(lines.join("")).toContain('"api/.env.local"');
    for (let index = 0; index < 9; index += 1) {
      write(path.join(root, `p${index}/.env`), "MARK=x\n");
      await sandbox.readFile(`p${index}/.env`);
    }
    expect(lines).toHaveLength(6);
  });
});
