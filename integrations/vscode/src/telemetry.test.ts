import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AcpClient } from "./acpClient.js";
import { activateWithApi } from "./extension.js";
import { createVsCodeTelemetryClient, extensionVersionAt } from "./telemetry.js";
import type { VsCodeApi, VsCodeUri } from "./vscode-types.js";

const FIXTURE_KEY = ["phc", "vscodetestkey0123456789abcdef012"].join("_");
const FAKE_OPENAI_KEY = ["sk", "proj", "vscodecrash0123456789abcdef012"].join("-");

async function startLoopbackPostHog() {
  const batches: Array<{ api_key: string; batch: Array<{ event: string; distinct_id: string; properties: Record<string, unknown> }> }> = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      try {
        batches.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        /* ignore */
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"status":1}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    batches,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

function makeUri(p: string): VsCodeUri {
  return { scheme: "file", path: p, fsPath: p, toString: () => `file://${p}` };
}

function createMockVsCode(options: { isTelemetryEnabled?: boolean; settingEnabled?: boolean } = {}) {
  const commands = new Map<string, (...args: unknown[]) => unknown>();
  let telemetryListener: ((enabled: boolean) => void) | undefined;

  class MockEmitter<T> {
    event = () => ({ dispose: () => undefined });
    fire(_data: T): void { /* noop */ }
    dispose(): void { /* noop */ }
  }

  const vscode: VsCodeApi = {
    Uri: { file: makeUri, parse: makeUri },
    EventEmitter: MockEmitter,
    env: {
      isTelemetryEnabled: options.isTelemetryEnabled ?? true,
      onDidChangeTelemetryEnabled: (listener) => {
        telemetryListener = listener;
        return { dispose: () => undefined };
      }
    },
    workspace: {
      workspaceFolders: [{ uri: makeUri("/Users/alice/secret-repo"), name: "secret-repo" }],
      fs: {
        writeFile: async () => undefined,
        readFile: async () => new Uint8Array()
      },
      getConfiguration: () => ({
        get: <T,>(key: string, defaultValue?: T): T | undefined => {
          if (key === "telemetry.enabled") return (options.settingEnabled ?? true) as unknown as T;
          return defaultValue;
        },
        inspect: () => undefined
      }),
      registerTextDocumentContentProvider: () => ({ dispose: () => undefined })
    },
    window: {
      registerWebviewViewProvider: () => ({ dispose: () => undefined }),
      showInformationMessage: vi.fn(async () => undefined),
      showWarningMessage: vi.fn(async () => undefined),
      showErrorMessage: vi.fn(async () => undefined)
    },
    commands: {
      registerCommand: (cmd, cb) => {
        commands.set(cmd, cb);
        return { dispose: () => undefined };
      },
      executeCommand: vi.fn(async () => undefined)
    }
  };
  return { vscode, commands, triggerTelemetryChange: (v: boolean) => telemetryListener?.(v) };
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("VS Code extension telemetry and crash reports", () => {
  it("captures vscode_activated, vscode_command_used and $exception without a workspace path or a secret", async () => {
    const sink = await startLoopbackPostHog();
    const configDir = mkdtempSync(path.join(tmpdir(), "omega-vs-tel-"));
    dirs.push(configDir);

    try {
      const mock = createMockVsCode({ isTelemetryEnabled: true, settingEnabled: true });
      const telemetry = createVsCodeTelemetryClient({
        vscode: mock.vscode,
        configDir,
        env: {},
        apiKey: FIXTURE_KEY,
        host: sink.url,
        allowInTest: true
      });
      const badAcp = new AcpClient({ command: "nonexistent-omega-bin-xyz", args: [], cwd: tmpdir() });
      activateWithApi(mock.vscode, { extensionPath: "/ext", subscriptions: [] }, { acpClient: badAcp, telemetry });

      // openChat, a newSession that fails, and an exception with words of the person
      await mock.commands.get("omega.openChat")?.();
      await mock.commands.get("omega.newSession")?.();
      telemetry.captureException(
        new Error(`ACP crash in /Users/alice/secret-repo/file.ts with ${FAKE_OPENAI_KEY} alice@corp.io`),
        "acp.bridge",
        true
      );
      await telemetry.shutdown(400);

      const events = sink.batches.flatMap((b) => b.batch);
      const names = events.map((e) => e.event);
      expect(names).toContain("vscode_activated");
      expect(names).toContain("vscode_command_used");
      expect(names).toContain("$exception");

      const wire = JSON.stringify(events);
      expect(wire).not.toContain("/Users/alice");
      expect(wire).not.toContain("secret-repo");
      expect(wire).not.toContain(FAKE_OPENAI_KEY);
      expect(wire).not.toContain("alice@corp.io");
      expect(wire).not.toContain("nonexistent-omega-bin");
    } finally {
      await sink.close();
    }
  });

  it("reports the class, a known code and its own frames of an error, and nothing that a person wrote", async () => {
    const sink = await startLoopbackPostHog();
    const configDir = mkdtempSync(path.join(tmpdir(), "omega-vs-crash-"));
    dirs.push(configDir);
    const extensionPath = "/home/alice/.vscode/extensions/future-agi.omega-vscode-1.14.2";
    const crash = (name: string, message: string, more: object = {}): Error =>
      Object.assign(new Error(message), {
        name,
        stack: [
          `${name}: ${message}`,
          `    at askAboutTheMerger (${extensionPath}/dist/extension.js:12:3456)`,
          "    at Object.merger (/Users/alice/secret-repo/merger.ts:1:2)",
          "    at async C:\\Users\\alice\\merger\\plan.js:7:8"
        ].join("\n"),
        ...more
      });
    const typed = "the merger of Zebra\n    at /home/alice/.vscode/extensions/future-agi.omega-vscode-1.14.2/dist/zebra.js:1:1";
    try {
      const telemetry = createVsCodeTelemetryClient({
        vscode: createMockVsCode().vscode, configDir, env: {}, apiKey: FIXTURE_KEY, host: sink.url, allowInTest: true, extensionPath
      });
      const thrown: readonly unknown[] = [
        crash("TypeError", typed, { cause: new Error(typed) }),
        crash("Error", `spawn /Users/alice/bin/zebra ENOENT ${FAKE_OPENAI_KEY}`, { code: "ENOENT" }),
        crash("ZebraMergerError", typed, { code: "ZEBRA_MERGER" }),
        typed
      ];
      for (const error of thrown) expect(telemetry.captureException(error, typed)).toBe(true);
      expect(telemetry.captureException(new Error(), "command.newSession")).toBe(true);
      expect(telemetry.capture("vscode_activated", { acp_mode: typed, has_workspace: typed, has_custom_command: true })).toBe(true);
      expect(telemetry.capture("$exception", { $exception_type: typed, $exception_message: typed, $exception_stack_trace_raw: `Error\n${typed}`, component: typed })).toBe(true);
      await telemetry.shutdown(400);

      const sent = sink.batches.flatMap((b) => b.batch).map((e) => e.properties);
      const own = "\n    at omega-vscode/dist/extension.js:12:3456\n    (2 other frames)";
      expect(sent.slice(0, 4).map((p) => [p["$exception_type"], p["$exception_message"], p["$exception_stack_trace_raw"], p["component"]])).toEqual([
        ["TypeError", "message not sent", `TypeError${own}`, "extension"],
        ["Error", "message not sent (ENOENT)", `Error [ENOENT]${own}`, "extension"],
        ["Error", "message not sent", `Error${own}`, "extension"],
        ["Error", "message not sent", "Error", "extension"]
      ]);
      expect(sent[4]!["component"]).toBe("command.newSession");
      expect([sent[5]!["acp_mode"], sent[5]!["has_workspace"], sent[5]!["has_custom_command"]]).toEqual([undefined, undefined, true]);
      expect(Object.keys(sent[6]!).filter((key) => key.startsWith("$") || key === "component")).toEqual([]);
      expect(JSON.stringify(sent)).not.toMatch(/zebra|merger|alice|secret-repo|vscode\/extensions/iu);
      expect(JSON.stringify(sent)).not.toContain(FAKE_OPENAI_KEY);
    } finally {
      await sink.close();
    }
  });

  it("ZERO-NETWORK-REQUEST PROOF: sends 0 HTTP requests when vscode.env.isTelemetryEnabled=false, omega.telemetry.enabled=false, OMEGA_TELEMETRY=0, DO_NOT_TRACK=1, or telemetry.json=false", async () => {
    const sink = await startLoopbackPostHog();
    try {
      const scenarios = [
        { name: "vscode.env.isTelemetryEnabled=false", isTelemetryEnabled: false, settingEnabled: true, env: {}, fileOff: false },
        { name: "omega.telemetry.enabled=false", isTelemetryEnabled: true, settingEnabled: false, env: {}, fileOff: false },
        { name: "OMEGA_TELEMETRY=0", isTelemetryEnabled: true, settingEnabled: true, env: { OMEGA_TELEMETRY: "0" }, fileOff: false },
        { name: "DO_NOT_TRACK=1", isTelemetryEnabled: true, settingEnabled: true, env: { DO_NOT_TRACK: "1" }, fileOff: false },
        { name: "telemetry.json false", isTelemetryEnabled: true, settingEnabled: true, env: {}, fileOff: true }
      ];
      for (const s of scenarios) {
        const dir = mkdtempSync(path.join(tmpdir(), "omega-vs-optout-"));
        dirs.push(dir);
        if (s.fileOff) writeFileSync(path.join(dir, "telemetry.json"), JSON.stringify({ telemetry: false }), "utf8");
        const mock = createMockVsCode({ isTelemetryEnabled: s.isTelemetryEnabled, settingEnabled: s.settingEnabled });
        const telemetry = createVsCodeTelemetryClient({
          vscode: mock.vscode,
          configDir: dir,
          env: s.env,
          apiKey: FIXTURE_KEY,
          host: sink.url,
          allowInTest: true
        });
        expect(telemetry.capture("vscode_activated", { acp_mode: "default" }), s.name).toBe(false);
        expect(telemetry.captureException(new Error("boom")), s.name).toBe(false);
        await telemetry.shutdown(200);
      }
      expect(sink.batches).toHaveLength(0);
    } finally {
      await sink.close();
    }
  });

  it("names the version in the installed extension's manifest, which a release writes when it packs", async () => {
    const sink = await startLoopbackPostHog();
    try {
      const dir = mkdtempSync(path.join(tmpdir(), "omega-vs-version-"));
      dirs.push(dir);
      writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "omega-vscode", version: "9.8.7" }), "utf8");
      const extensionVersion = extensionVersionAt(dir);
      expect(extensionVersion).toBe("9.8.7");
      const telemetry = createVsCodeTelemetryClient({
        vscode: createMockVsCode().vscode,
        configDir: dir,
        env: {},
        apiKey: FIXTURE_KEY,
        host: sink.url,
        allowInTest: true,
        extensionVersion
      });
      expect(telemetry.capture("vscode_activated", { acp_mode: "default" })).toBe(true);
      await telemetry.shutdown(500);
      expect(sink.batches[0]?.batch[0]?.properties["omega_version"]).toBe("9.8.7");
      expect(extensionVersionAt(path.join(dir, "missing"))).toBeUndefined();
    } finally {
      await sink.close();
    }
  });
});
