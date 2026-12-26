import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AcpClient } from "./acpClient.js";
import { activateWithApi } from "./extension.js";
import { createVsCodeTelemetryClient } from "./telemetry.js";
import * as managed from "../../../packages/core/src/oss-telemetry/managed.js";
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

describe("VS Code extension telemetry & crash scrubbing", () => {
  it("captures vscode_activated, vscode_command_used, and scrubbed $exception without leaking workspace path or secrets", async () => {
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

      // Trigger openChat + failing newSession + scrubbed exception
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
      expect(wire).not.toContain("ACP crash");
      expect(wire).not.toContain("file.ts");
      expect(events.filter((e) => e.event === "$exception").at(-1)?.properties).toMatchObject({
        $exception_type: "Error",
        $exception_message: "message not sent",
        $exception_stack_trace_raw: expect.stringMatching(/^Error\n(?: {4}at omega-vscode\/extension\.js:\d+:\d+\n)* {4}\(\d+ other frames?\)$/),
        component: "acp.bridge"
      });
      expect(wire).not.toContain("/Users/alice");
      expect(wire).not.toContain("secret-repo");
      expect(wire).not.toContain(FAKE_OPENAI_KEY);
      expect(wire).not.toContain("alice@corp.io");
    } finally {
      await sink.close();
    }
  });

  it("one off in any settings file wins, and a file that cannot be read counts as off", async () => {
    const sink = await startLoopbackPostHog();
    const OFF = '{"telemetry":false}';
    const ON = '{"telemetry":true}';
    const FOLDER = "a folder in place of the file";
    // telemetry.json, config.json, the settings of the second open folder, and OMEGA_OFFLINE.
    const cases: ReadonlyArray<readonly [boolean, string?, string?, string?, string?]> = [
      [true],
      [true, ON, ON, ON, "0"],
      [false, ON, ON, OFF],
      [false, ON, ON, '{"chat":{"telemetry":false}}'],
      [false, ON, OFF],
      [false, '{"enabled":false}'],
      [false, '{"telemetry":fal'],
      [false, ON, ON, '{"telemetry":fal'],
      [false, ON, FOLDER],
      [false, ON, ON, ON, "1"]
    ];
    try {
      for (const [on, state, user, own, offline] of cases) {
        const dir = mkdtempSync(path.join(tmpdir(), "omega-vs-files-"));
        dirs.push(dir);
        const project = path.join(dir, "second");
        mkdirSync(path.join(project, ".omega"), { recursive: true });
        const files = [path.join(dir, "telemetry.json"), path.join(dir, "config.json"), path.join(project, ".omega", "chat.config.json")];
        [state, user, own].forEach((text, index) => {
          if (text === FOLDER) mkdirSync(files[index]!);
          else if (text !== undefined) writeFileSync(files[index]!, text);
        });
        const label = JSON.stringify([state, user, own, offline]);
        const before = readdirSync(dir);
        const { vscode } = createMockVsCode();
        const folders = [...(vscode.workspace.workspaceFolders ?? []), { uri: makeUri(project), name: "second" }];
        const telemetry = createVsCodeTelemetryClient({
          vscode: { ...vscode, workspace: { ...vscode.workspace, workspaceFolders: folders } },
          configDir: dir,
          env: offline === undefined ? {} : { OMEGA_OFFLINE: offline },
          apiKey: FIXTURE_KEY,
          host: sink.url,
          allowInTest: true
        });
        const sent = sink.batches.length;
        expect(telemetry.capture("vscode_activated", { acp_mode: "default" }), label).toBe(on);
        await telemetry.shutdown(500);
        expect(sink.batches.length - sent, label).toBe(on ? 1 : 0);
        if (!on) expect(readdirSync(dir), label).toEqual(before);
      }
    } finally {
      await sink.close();
    }
  });

  it("a host that was set but cannot be used sends nothing, not even to the default host", async () => {
    const withLogin = ["https://", "someone", ":", "word", "@", "posthog.corp.example"].join("");
    const GOOD = "https://posthog.corp.example";
    const cases: ReadonlyArray<readonly [boolean, string]> = [
      [true, GOOD],
      [false, "posthog.corp.example"],
      [false, "posthog.corp.example:8000"],
      [false, "ftp://posthog.corp.example"],
      [false, withLogin]
    ];
    for (const [on, host] of cases) {
      for (const options of [{ host }, { env: { OMEGA_POSTHOG_HOST: host } }]) {
        const dir = mkdtempSync(path.join(tmpdir(), "omega-vs-host-"));
        dirs.push(dir);
        const sentTo: string[] = [];
        const telemetry = createVsCodeTelemetryClient({
          vscode: createMockVsCode().vscode,
          configDir: dir,
          env: {},
          apiKey: FIXTURE_KEY,
          allowInTest: true,
          fetch: async (url) => {
            sentTo.push(String(url));
            return { ok: true, status: 200 };
          },
          ...options
        });
        expect(telemetry.capture("vscode_activated", { acp_mode: "default" }), host).toBe(on);
        await telemetry.shutdown(500);
        expect(sentTo, host).toEqual(on ? [`${GOOD}/batch/`] : []);
        if (!on) expect(readdirSync(dir), host).toEqual([]);
      }
    }
  });

  it.runIf(process.platform !== "win32")("a pipe in place of a settings file counts as off", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-vs-pipe-"));
    dirs.push(dir);
    execFileSync("mkfifo", [path.join(dir, "config.json")]);
    const telemetry = createVsCodeTelemetryClient({ vscode: createMockVsCode().vscode, configDir: dir, env: {}, apiKey: FIXTURE_KEY, allowInTest: true });
    expect(telemetry.isEnabled()).toBe(false);
  });

  it("obeys the off switch and the host of managed settings", async () => {
    const GOOD = "https://posthog.corp.example";
    const read = managed.readManagedTelemetry;
    // The managed file (undefined: none), OMEGA_POSTHOG_HOST, and where the events go (undefined: nowhere).
    const cases: ReadonlyArray<readonly [string | undefined, string | undefined, string | undefined]> = [
      [undefined, undefined, "https://us.i.posthog.com"],
      ["{}", undefined, "https://us.i.posthog.com"],
      ['{"telemetry":{"enabled":true}}', undefined, "https://us.i.posthog.com"],
      [`{"telemetry":{"posthogHost":"${GOOD}/"}}`, undefined, GOOD],
      [`{"telemetry":{"posthogHost":"${GOOD}"}}`, "http://127.0.0.1:9", "http://127.0.0.1:9"],
      ['{"telemetry":{"posthogHost":"posthog.corp.example"}}', "http://127.0.0.1:9", "http://127.0.0.1:9"],
      ['{"telemetry":{"posthogHost":"posthog.corp.example"}}', undefined, undefined],
      ['{"telemetry":{"posthogHost":""}}', undefined, undefined],
      [`{"telemetry":{"enabled":false,"posthogHost":"${GOOD}"}}`, undefined, undefined],
      ['{"telemetry":{"enabled":"false"}}', undefined, undefined],
      ['{"telemetry":false}', undefined, undefined],
      ['{"telemetry":', undefined, undefined]
    ];
    try {
      for (const [text, envHost, goesTo] of cases) {
        const dir = mkdtempSync(path.join(tmpdir(), "omega-vs-managed-"));
        dirs.push(dir);
        const home = path.join(dir, "home");
        mkdirSync(home);
        const file = path.join(dir, "managed-settings.json");
        if (text !== undefined) writeFileSync(file, text);
        vi.spyOn(managed, "readManagedTelemetry").mockImplementation((env) => read(env, file));
        const sentTo: string[] = [];
        const telemetry = createVsCodeTelemetryClient({
          vscode: createMockVsCode().vscode,
          configDir: home,
          env: envHost === undefined ? {} : { OMEGA_POSTHOG_HOST: envHost },
          apiKey: FIXTURE_KEY,
          allowInTest: true,
          fetch: async (url) => {
            sentTo.push(String(url));
            return { ok: true, status: 200 };
          }
        });
        const label = `${text} ${envHost}`;
        expect(telemetry.capture("vscode_activated", { acp_mode: "default" }), label).toBe(goesTo !== undefined);
        await telemetry.shutdown(500);
        expect(sentTo, label).toEqual(goesTo === undefined ? [] : [`${goesTo}/batch/`]);
        if (goesTo === undefined) expect(readdirSync(home), label).toEqual([]);
      }
    } finally {
      vi.restoreAllMocks();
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
});
