import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  benchHarborRepairProofCommand,
  benchOfficialGateCommand,
  officialManifestFromArgs,
} from "./bench-official-command.js";
import { benchDashboardCommand } from "./bench-readiness-command.js";
import { benchSiaGateCommand } from "./bench-sia-command.js";
import {
  benchSubmissionPackageCommand,
  benchSubmissionRemoteExecuteCommand,
  benchSubmissionTransportExecuteCommand,
} from "./bench-submission-command.js";
import { benchTauGateCommand } from "./bench-tau-command.js";
import { hubCommand } from "./hub/hub-command.js";
import { captureIo, tempHub } from "./hub/hub-test-support.js";
import { outdatedCommand } from "./hub/registry/outdated.js";
import { livingAgentsCommand } from "./living-agents-command.js";
import { receiptCommand } from "./receipt-command.js";
import { schemaCommand } from "./schema-command.js";

/** Made up, and of no shape that a masker knows, so only an error that quotes nothing leaves it out. */
const VALUE = ["zqv", "wkx", "jyp"].join("");

const NAMED = /\.json is not valid JSON: invalid JSON syntax at position 12 \(line 2 column 11\)/u;
function quotesNothing(text: string): void {
  for (let at = 0; at + 4 <= VALUE.length; at += 1)
    expect(text).not.toContain(VALUE.slice(at, at + 4));
}

describe("a command that is given a file that is not valid JSON", () => {
  let root = "";
  const file = (name = "a.json"): string => {
    const at = path.join(root, name);
    mkdirSync(path.dirname(at), { recursive: true });
    writeFileSync(at, `{\n  "note": ${VALUE}\n}`, { mode: 0o600 });
    return at;
  };
  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "omega-broken-json-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const stdout = { write: () => true };

  it.each<readonly [string, () => Promise<unknown>]>([
    ["bench official-gate", () => benchOfficialGateCommand(["--evidence", file()])],
    ["bench harbor-repair-proof", () => benchHarborRepairProofCommand(["--evidence", file()])],
    ["bench official-run", () => officialManifestFromArgs(["--manifest", file()])],
    ["bench dashboard", () => benchDashboardCommand(["--official-evidence", file()])],
    ["bench submission-package", () => benchSubmissionPackageCommand(["--evidence", file()])],
    [
      "bench submission-transport-execute",
      () => benchSubmissionTransportExecuteCommand(["--plan", file()]),
    ],
    [
      "bench submission-remote-execute",
      () => benchSubmissionRemoteExecuteCommand(["--plan", file()]),
    ],
    ["bench sia-gate", () => benchSiaGateCommand(["--evidence", file()])],
    ["bench tau-gate", () => benchTauGateCommand(["--evidence", file()])],
    ["receipt verify", () => receiptCommand(["verify", file()], { cwd: root })],
    [
      "living-agents rollback",
      () => livingAgentsCommand(["rollback", "--applied", file()], { stdout }),
    ],
    [
      "living-agents history",
      () => {
        file("t__a.json");
        const args = ["history", "--tenant", "t", "--agent", "a"];
        return livingAgentsCommand(args, { stdout, stateDir: root });
      },
    ],
    [
      "hub outdated",
      () => {
        file(".omega/hub.lock.json");
        const io = { cwd: root, env: {}, out: () => undefined, fetch, registry: "" };
        return outdatedCommand({ fix: false }, io);
      },
    ],
  ])("omega %s names the file and the place and quotes nothing", async (_name, run) => {
    const error = await run().then(
      () => new Error("nothing was thrown"),
      (thrown: Error) => thrown,
    );
    expect(error.message).toMatch(NAMED);
    quotesNothing(`${String(error)}\n${String(error.cause)}`);
  });

  it("omega schema sdk-conformance-report: the fixtures and both kinds of result", async () => {
    const openapi = path.join(root, "openapi.json");
    const get = { operationId: "listAgents", responses: { 200: { description: "ok" } } };
    const api = { openapi: "3.1.0", info: { title: "T", version: "0.0.1" } };
    writeFileSync(openapi, JSON.stringify({ ...api, paths: { "/agents": { get } } }));
    const generated = path.join(root, "generated");
    const from = ["--language", "typescript", "--openapi", openapi, "--out-dir", generated];
    await schemaCommand(["sdk-codegen", ...from], { stdout });
    const report = (...args: string[]): Promise<string> =>
      schemaCommand(["sdk-conformance-report", "--generated-dir", generated, ...args], {
        stdout,
      }).then(
        () => "nothing was thrown",
        (error: Error) => `${error.message}\n${String(error.cause)}`,
      );
    const said = [
      await report("--results", file("results.json")),
      await report("--quickstart-results", file("quickstart.json")),
    ];
    file("generated/omega-sdk-client-conformance.json");
    said.push(await report());
    for (const text of said) {
      expect(text).toMatch(NAMED);
      quotesNothing(text);
    }
  });

  it("omega hub add: the lock file", async () => {
    const hub = tempHub([]);
    try {
      mkdirSync(path.join(hub.work, ".omega"), { recursive: true });
      writeFileSync(path.join(hub.work, ".omega/hub.lock.json"), `{\n  "note": ${VALUE}\n}`);
      const { io, text } = captureIo({ cwd: hub.work });
      const thrown = await hubCommand(["add", "cafe-chat-page"], io).then(
        () => "",
        (error: Error) => error.message,
      );
      expect(text() + thrown).toMatch(NAMED);
      quotesNothing(text() + thrown);
    } finally {
      hub.cleanup();
    }
  });
});
