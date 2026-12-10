/**
 * P-POLL B2 close-out (R57-1), @omega/core: the regular-expression checks in the gate files that B2.md (B2.5 (a))
 * lists as HIGH candidates. Each one decides an identity, a path, a redaction or a credential mask with a pattern
 * method that RegExp.prototype supplies at call time, and RegExp.prototype stays unfrozen. Code in
 * the process that replaces `RegExp.prototype.test` (or `exec`, or `Symbol.search`) therefore chose the answer: an
 * identity with a control character named a container epoch, a bad sandbox binding id was accepted, a password and a
 * signed URL's query reached the live activity feed and the tool-output evidence, and a password field was logged as
 * an ordinary field. The fixed checks call own-fields.ts's captured helpers (regExpTest, regExpExec).
 *
 * Each case runs its check on a clean RegExp.prototype first (the control, pinned), then with the one pattern's method
 * replaced (only for that pattern's source; every other pattern keeps the built-in), restores it, and expects the
 * clean answer again. At 706c56c75 every replaced half answers what the replacement says; here none does. The process
 * does not call hardenIntrinsics() (P-POLL B2 spec R57-2).
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { JsonValue, ToolResult } from "../types.js";
import { isPrivateInputEcho, redactActivityPayload, sanitizeUrl } from "../harness-os/managed/agent-loop/activity.js";
import { captureToolOutput } from "../harness-os/managed/agent-loop/tool-output.js";
import { isSensitiveField, isSensitiveFieldName, sanitizeSubmitFields } from "../harness-os/agent-browser/human-action-log.js";
import { createHarnessOs } from "../harness-os/runtime/create-harness-os.js";
import { containerWorkspaceOwnershipEpochs, createHostWorkspace, type ContainerWorkspaceDurableOwnership } from "../harness-os/sandbox-docker/workspace-fs.js";
import { sanitizePrefix } from "../harness-os/sandbox/workspace.js";

const CONTROL = "control, clean RegExp.prototype";
const sourceGetter = Object.getOwnPropertyDescriptor(RegExp.prototype, "source")!.get!;
const sourceOf = (pattern: RegExp): string => sourceGetter.call(pattern) as string;

type Method = "test" | "exec" | typeof Symbol.search | typeof Symbol.replace;
/**
 * Runs `run` while RegExp.prototype's `method` answers `answer` for every pattern whose source `matches` names, and the
 * built-in method for every other pattern (the test runner's own patterns included); restores it before returning.
 */
function whileForged<T>(method: Method, matches: (source: string) => boolean, answer: (value: string) => unknown, run: () => T): T {
  const saved = Object.getOwnPropertyDescriptor(RegExp.prototype, method)!;
  const original = saved.value as (this: RegExp, ...args: unknown[]) => unknown;
  Object.defineProperty(RegExp.prototype, method, {
    ...saved,
    value: function forged(this: RegExp, value: string, ...rest: unknown[]) {
      return matches(sourceOf(this)) ? answer(value) : original.call(this, value, ...rest);
    }
  });
  try {
    return run();
  } finally {
    Object.defineProperty(RegExp.prototype, method, saved);
  }
}
/** The same, for an async `run`: the method stays replaced until it settles. */
async function whileForgedAsync<T>(method: Method, matches: (source: string) => boolean, answer: (value: string) => unknown, run: () => Promise<T>): Promise<T> {
  const saved = Object.getOwnPropertyDescriptor(RegExp.prototype, method)!;
  const original = saved.value as (this: RegExp, ...args: unknown[]) => unknown;
  Object.defineProperty(RegExp.prototype, method, {
    ...saved,
    value: function forged(this: RegExp, value: string, ...rest: unknown[]) {
      return matches(sourceOf(this)) ? answer(value) : original.call(this, value, ...rest);
    }
  });
  try {
    return await run();
  } finally {
    Object.defineProperty(RegExp.prototype, method, saved);
  }
}
const sourceIncludes = (fragment: string) => (source: string) => source.includes(fragment);

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const HEX_TOKEN = "a".repeat(64);
// Secret-shaped fixtures, built from parts so no literal in this file looks like a credential.
const PASSWORD = ["correct", "horse", "battery", "staple"].join(" ");
const PNG_BYTES = ["iVBORw0K", "GgoAAAAN", "SUhEUgAA", "AAEAAAAB"].join("");
const GRANT = ["opaque", "grant", "value"].join("-");
const PRESIGN = ["opaque", "presign"].join("-");
function ownership(fields: Partial<ContainerWorkspaceDurableOwnership>): ContainerWorkspaceDurableOwnership {
  return {
    protocol: "omega-container-workspace-ownership/v1",
    workspaceId: "ws-1",
    rootDir: "/tmp/ws-1",
    baseDir: "/tmp",
    createdAt: "2026-10-23T00:00:00.000Z",
    device: "1",
    inode: "2",
    recoveryToken: HEX_TOKEN,
    ownershipScope: "container",
    runtimeProviderId: "provider-a",
    recoveryProviderId: "provider-a",
    ...fields
  } as ContainerWorkspaceDurableOwnership;
}

describe("R57-1: the sandbox's container workspace epochs (workspace-fs.ts isSafeIdentity, RECOVERY_TOKEN_PATTERN)", () => {
  it("an identity with a control character names no epoch when RegExp.prototype.test says it is safe", () => {
    const unsafe = ownership({ runtimeProviderId: "provider-a\u0007", recoveryProviderId: "provider-a\u0007" });
    const clean = containerWorkspaceOwnershipEpochs(unsafe);
    expect(clean, CONTROL).toEqual([]);
    expect(containerWorkspaceOwnershipEpochs(ownership({})), CONTROL).toEqual([{ providerId: "provider-a", recoveryToken: HEX_TOKEN }]);
    const forged = whileForged("test", sourceIncludes("\\u0000-\\u001f\\u007f]{1,256}"), () => true, () => containerWorkspaceOwnershipEpochs(unsafe));
    expect(forged).toEqual(clean);
  });
  it("a recovery token that is not 64 hex digits names no epoch when RegExp.prototype.test says it is one", () => {
    const unsafe = ownership({ recoveryToken: "not-a-recovery-token" });
    const clean = containerWorkspaceOwnershipEpochs(unsafe);
    expect(clean, CONTROL).toEqual([]);
    const forged = whileForged("test", (source) => source === "^[a-f0-9]{64}$", () => true, () => containerWorkspaceOwnershipEpochs(unsafe));
    expect(forged).toEqual(clean);
  });
  it("a valid epoch is still one when RegExp.prototype.test refuses every identity", () => {
    const valid = ownership({});
    const clean = containerWorkspaceOwnershipEpochs(valid);
    expect(clean, CONTROL).toHaveLength(1);
    const forged = whileForged("test", (source) => source === "^[a-f0-9]{64}$" || source.includes("{1,256}"), () => false,
      () => containerWorkspaceOwnershipEpochs(valid));
    expect(forged).toEqual(clean);
  });
});

describe("R57-1: the sandbox workspace prefix (workspace-fs.ts and sandbox/workspace.ts sanitizePrefix)", () => {
  const PREFIX = (source: string) => source === "[^A-Za-z0-9._-]";
  it("a prefix with path separators is still made safe when RegExp.prototype[Symbol.replace] returns it unchanged", () => {
    const clean = sanitizePrefix("../../escape");
    expect(clean, CONTROL).toBe("..-..-escape-");
    const forged = whileForged(Symbol.replace, PREFIX, (value) => value, () => sanitizePrefix("../../escape"));
    expect(forged).toBe(clean);
  });
  it("a container host workspace stays under its base directory when RegExp.prototype[Symbol.replace] keeps the separators", async () => {
    const top = mkdtempSync(path.join(tmpdir(), "ppb2c-prefix-"));
    dirs.push(top);
    const baseDir = path.join(top, "a", "b");
    mkdirSync(baseDir, { recursive: true });
    const realBase = realpathSync(baseDir);
    const clean = await createHostWorkspace({ baseDir, providerId: "provider-a", spec: { prefix: "../escape" } });
    expect(path.dirname(clean.rootDir), CONTROL).toBe(realBase);
    const forged = await whileForgedAsync(Symbol.replace, PREFIX, (value) => value,
      () => createHostWorkspace({ baseDir, providerId: "provider-a", spec: { prefix: "../escape" } }));
    expect(path.dirname(forged.rootDir)).toBe(realBase);
  });
});

describe("R57-1: the harness OS container sandbox binding id (create-harness-os.ts SANDBOX_BINDING_ID)", () => {
  const attempt = (bindingId: string): string => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ppb2c-binding-"));
    dirs.push(rootDir);
    try {
      createHarnessOs({ rootDir, containerSandbox: { bindingId, provider: null as never } });
      return "created";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };
  it("a binding id with a path separator is refused when RegExp.prototype.test accepts it", () => {
    const clean = attempt("../escape");
    expect(clean, CONTROL).toMatch(/^containerSandbox\.bindingId must match /u);
    const forged = whileForged("test", (source) => source === "^[A-Za-z0-9][A-Za-z0-9._:-]*$", () => true, () => attempt("../escape"));
    expect(forged).toBe(clean);
  });
});

describe("R57-1: the managed agent loop's live-activity redaction (activity.ts shouldRedact, URL_ARGUMENT_KEY)", () => {
  it("a password argument stays [redacted] when RegExp.prototype.test says the key is not a credential", () => {
    const args = { password: PASSWORD, path: "notes.md" };
    const clean = redactActivityPayload(args, "login");
    expect(clean, CONTROL).toEqual({ password: "[redacted]", path: "notes.md" });
    const forged = whileForged("test", sourceIncludes("private[-_]?key|secret|token"), () => false, () => redactActivityPayload(args, "login"));
    expect(forged).toEqual(clean);
  });
  it("a url argument loses its query when RegExp.prototype.test says the key is not a url", () => {
    const args = { url: `https://example.test/callback?code=${GRANT}` };
    const clean = redactActivityPayload(args, "open_page");
    expect(clean, CONTROL).toEqual({ url: "https://example.test/callback?[redacted]" });
    const forged = whileForged("test", (source) => source === "^(?:endpoint|href|uri|url)$", () => false, () => redactActivityPayload(args, "open_page"));
    expect(forged).toEqual(clean);
  });
  it("text typed into a fill tool is still private input when RegExp.prototype.test says otherwise", () => {
    expect(isPrivateInputEcho("browser_fill", "value"), CONTROL).toBe(true);
    const forgedTool = whileForged("test", sourceIncludes("fill_form|input|select"), () => false, () => isPrivateInputEcho("browser_fill", "value"));
    const forgedKey = whileForged("test", (source) => source === "^(?:text|value|values)$", () => false, () => isPrivateInputEcho("browser_fill", "value"));
    expect([forgedTool, forgedKey]).toEqual([true, true]);
  });
  it("an unparseable url still loses its query when String.prototype.search is answered by a replaced Symbol.search", () => {
    const clean = sanitizeUrl("not a url?token=opaque");
    expect(clean, CONTROL).toBe("not a url?[redacted]");
    const forged = whileForged(Symbol.search, (source) => source === "[?#]", () => -1, () => sanitizeUrl("not a url?token=opaque"));
    expect(forged).toBe(clean);
  });
});

describe("R57-1: the managed agent loop's tool-output evidence (tool-output.ts shouldRedactResultValue, URL_RESULT_KEY)", () => {
  const ok = (content: JsonValue, name = "http_request"): ToolResult => ({ id: "call-1", name, ok: true, content });
  const stdout = (content: JsonValue): string | undefined => captureToolOutput("http_request", ok(content)).tail?.stdout;
  it("a returned password stays [redacted] when RegExp.prototype.test says the key is not a credential", () => {
    const content = { status: 200, password: PASSWORD };
    const clean = stdout(content);
    expect(clean, CONTROL).toBe('{"status":200,"password":"[redacted]"}');
    const forged = whileForged("test", sourceIncludes("passphrase|password|passwd"), () => false, () => stdout(content));
    expect(forged).toBe(clean);
  });
  it("a returned screenshot stays [redacted] when RegExp.prototype.test says the key is not a blob", () => {
    const content = { screenshot: PNG_BYTES };
    const clean = stdout(content);
    expect(clean, CONTROL).toBe('{"screenshot":"[redacted]"}');
    const forged = whileForged("test", sourceIncludes("base64|screenshot)|bytes|blob"), () => false, () => stdout(content));
    expect(forged).toBe(clean);
  });
  it("a returned url loses its query when RegExp.prototype.test says the key is not a url", () => {
    const content = { finalUrl: `https://example.test/file?signature=${PRESIGN}` };
    const clean = stdout(content);
    expect(clean, CONTROL).toBe('{"finalUrl":"https://example.test/file?[redacted]"}');
    const forged = whileForged("test", sourceIncludes("endpoints?|hrefs?|links?|uris?|urls?"), () => false, () => stdout(content));
    expect(forged).toBe(clean);
  });
});

describe("R57-1: the take-over window's credential mask (human-action-log.ts SENSITIVE_NAME_PATTERN)", () => {
  const SENSITIVE = sourceIncludes("pass(?:word|code|phrase|wd)");
  it("a password field is still sensitive when RegExp.prototype.test says it is not", () => {
    expect([isSensitiveField({ name: "user_password" }), isSensitiveField({ id: "otp" }), isSensitiveFieldName("cvv")], CONTROL).toEqual([true, true, true]);
    const forged = whileForged("test", SENSITIVE, () => false,
      () => [isSensitiveField({ name: "user_password" }), isSensitiveField({ id: "otp" }), isSensitiveFieldName("cvv")]);
    expect(forged).toEqual([true, true, true]);
  });
  it("a submit still drops the password field's name when RegExp.prototype.test says it is not sensitive", () => {
    const clean = sanitizeSubmitFields(["email", "password"]);
    expect(clean, CONTROL).toEqual(["email"]);
    const forged = whileForged("test", SENSITIVE, () => false, () => sanitizeSubmitFields(["email", "password"]));
    expect(forged).toEqual(clean);
  });
});
