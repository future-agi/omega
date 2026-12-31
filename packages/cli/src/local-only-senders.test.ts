/**
 * Every direct network call in the packages of this repository, so that a new sender cannot miss local-only mode.
 *
 * same-host-fetch.ts is the one sender for a request that can carry a prompt, chat text, a file or speech:
 * `sameHostFetch` for a request with a key, `localOnlyFetch` for the check alone. `assertLocalOnlyUrl` is the same check
 * for what is not sent with `fetch`. This test reads the source: each use of the global `fetch`, of a WebSocket, of a
 * core transport or of a connecting call of `node:http`, `https`, `net`, `tls`, `http2`, `dgram`, `undici` or `ws` is
 * either inside one of the two, or counted in local-only-senders.exceptions.json under the reason why it needs no check.
 * A `sameHostFetch` with `unchecked` counts as a direct call.
 *
 * A failure here means: send through `sameHostFetch(send, { what: "What it sends" })` or
 * `localOnlyFetch(send, "What it sends")`. Only when it can never carry anything a person typed, attached or said, add
 * it to the exceptions with that reason.
 *
 * It reads the text of one file at a time, so it does not see a name that is put together while the program runs.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "../../..");
/** Every package, not a list of names: a package that is added, or that the CLI starts to use, is read too. */
const SOURCES = readdirSync(path.join(ROOT, "packages"))
  .map((name) => `packages/${name}/src`)
  .filter((directory) => existsSync(path.join(ROOT, directory)));
const TEST_FILE =
  /\.(?:test|fixture|property|bench)\.tsx?$|\.d\.ts$|test-(?:helper|support|kit|server)s?\.tsx?$|-fixtures?\.tsx?$|\/(?:testing|pollution-red|__tests__)\//u;
const SEND_GLOBALS = new Set(["fetch", "WebSocket", "EventSource", "XMLHttpRequest"]);
const CORE_TRANSPORTS = new Set([
  "globalModelFetch",
  "defaultModelFetch",
  "createModelHttpFetch",
  "envProxyFetch",
]);
const NETWORK_MODULES = /^(?:node:)?(?:http|https|net|tls|http2|dgram)$|^(?:undici|ws)$/u;
/** Packages that only exist to send. None is used today. */
const HTTP_CLIENTS = /^(?:axios|got|ky|needle|node-fetch|cross-fetch|superagent|request)(?:\/|$)/u;
const GLOBAL_OBJECTS = new Set(["globalThis", "global", "window", "self"]);
/** The calls that check a request, with the argument that may switch the check off. */
const CHECKED_SENDERS = new Set(["localOnlyFetch", "sameHostFetch", "keepModelFetchOnHost"]);
const CONNECTING = new Set([
  "request",
  "get",
  "connect",
  "createConnection",
  "Socket",
  "createSocket",
  "fetch",
  "Agent",
  "Client",
  "Pool",
  "WebSocket",
  "default",
]);
const HINT =
  /\bfetch\b|WebSocket|EventSource|XMLHttpRequest|ModelFetch|createModelHttpFetch|envProxyFetch|sameHostFetch|sendBeacon|getBuiltinModule|["'`](?:node:)?(?:https?|net|tls|http2|dgram|undici|ws)["'`]|`node:\$|["'](?:axios|got|ky|needle|superagent|request)["'/]/u;

/** The lines of `text` with a direct network call that is not inside a checked sender. */
function directCalls(file: string, text: string): number[] {
  if (!HINT.test(text)) return [];
  const source = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const lines: number[] = [];
  const connecting = new Set<string>();
  const namespaces = new Set<string>();
  /** Names that stand for the global object: `const g = globalThis`. */
  const globals = new Set(GLOBAL_OBJECTS);
  const at = (node: ts.Node): number =>
    source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
  for (const statement of source.statements) {
    if (
      (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) &&
      statement.moduleSpecifier !== undefined &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      const from = statement.moduleSpecifier.text;
      const typeOnly = ts.isImportDeclaration(statement)
        ? statement.importClause?.isTypeOnly === true
        : statement.isTypeOnly;
      if (HTTP_CLIENTS.test(from) && !typeOnly) lines.push(at(statement));
      // `export { fetch } from "undici"` hands the sender to another file.
      if (ts.isExportDeclaration(statement) && NETWORK_MODULES.test(from) && !typeOnly) {
        const names = statement.exportClause;
        if (
          names === undefined ||
          !ts.isNamedExports(names) ||
          names.elements.some(
            (item) => !item.isTypeOnly && CONNECTING.has((item.propertyName ?? item.name).text),
          )
        )
          lines.push(at(statement));
      }
    }
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue;
    const clause = statement.importClause;
    if (
      clause === undefined ||
      clause.isTypeOnly ||
      !NETWORK_MODULES.test(statement.moduleSpecifier.text)
    )
      continue;
    if (clause.name !== undefined) namespaces.add(clause.name.text);
    const bindings = clause.namedBindings;
    if (bindings !== undefined && ts.isNamespaceImport(bindings))
      namespaces.add(bindings.name.text);
    if (bindings !== undefined && ts.isNamedImports(bindings)) {
      for (const item of bindings.elements)
        if (!item.isTypeOnly && CONNECTING.has((item.propertyName ?? item.name).text))
          connecting.add(item.name.text);
    }
  }

  /** `sameHostFetch(send, { unchecked: "why" })`: local-only mode does not check it. */
  const unchecked = (call: ts.CallExpression): boolean =>
    call.arguments.some(
      (argument) =>
        ts.isObjectLiteralExpression(argument) &&
        argument.properties.some((property) => property.name?.getText() === "unchecked"),
    );
  const checked = (node: ts.Node): boolean => {
    for (let at = node.parent; at !== undefined; at = at.parent) {
      if (
        ts.isCallExpression(at) &&
        ts.isIdentifier(at.expression) &&
        CHECKED_SENDERS.has(at.expression.text) &&
        !unchecked(at)
      )
        return true;
    }
    return false;
  };
  /** Whether `name` is a parameter or variable of a function or block around `node`, not the global. */
  const shadowed = (node: ts.Node, name: string): boolean => {
    for (let at: ts.Node | undefined = node.parent; at !== undefined; at = at.parent) {
      if (
        ts.isFunctionLike(at) &&
        at.parameters.some((parameter) => declares(parameter.name, name))
      )
        return true;
      if (
        (ts.isBlock(at) || ts.isSourceFile(at)) &&
        at.statements.some(
          (statement) =>
            (ts.isVariableStatement(statement) &&
              statement.declarationList.declarations.some((declared) =>
                declares(declared.name, name),
              )) ||
            (ts.isFunctionDeclaration(statement) && statement.name?.text === name),
        )
      )
        return true;
    }
    return false;
  };
  const found = (node: ts.Node): void => {
    if (!checked(node)) lines.push(at(node));
  };
  const visit = (node: ts.Node): void => {
    if (ts.isTypeNode(node) || ts.isImportDeclaration(node) || ts.isTypeOfExpression(node)) return;
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "sameHostFetch" &&
      unchecked(node)
    )
      return found(node);
    if (ts.isCallExpression(node) && loadsNetworkModule(node)) return found(node);
    if (
      ts.isCallExpression(node) &&
      node.expression.getText() === "Reflect.get" &&
      node.arguments[1] !== undefined &&
      ts.isStringLiteralLike(node.arguments[1]) &&
      SEND_GLOBALS.has(node.arguments[1].text)
    )
      return found(node);
    if (ts.isPropertyAccessExpression(node) && node.name.text === "sendBeacon") return found(node);
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined &&
      ts.isIdentifier(bare(node.initializer)) &&
      GLOBAL_OBJECTS.has(bare(node.initializer).getText())
    )
      globals.add(node.name.text);
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text !== "fetch" &&
      SEND_GLOBALS.has(node.name.text)
    )
      return found(node);
    // `globalThis["fetch"]` and `const { fetch: send } = globalThis`.
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
      if (SEND_GLOBALS.has(node.argumentExpression.text)) return found(node);
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer !== undefined &&
      /\b(?:globalThis|global|window|self)\b/u.test(node.initializer.getText())
    ) {
      for (const { name, propertyName } of node.name.elements)
        if (SEND_GLOBALS.has((propertyName ?? name).getText())) found(node);
    }
    // `(globalThis as { fetch?: Send }).fetch`.
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === "fetch" &&
      ts.isParenthesizedExpression(node.expression) &&
      /\b(?:globalThis|global|window|self)\b/u.test(node.expression.getText())
    )
      return found(node);
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
      const of = node.expression.text;
      if (
        globals.has(of) &&
        SEND_GLOBALS.has(node.name.text) &&
        (GLOBAL_OBJECTS.has(of) ? !shadowed(node, of) : true)
      )
        return found(node);
      if (namespaces.has(of) && CONNECTING.has(node.name.text)) return found(node);
    }
    if (ts.isIdentifier(node)) {
      const parent = node.parent;
      const isName =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        (ts.isBindingElement(parent) && parent.propertyName === node) ||
        ts.isExportSpecifier(parent) ||
        ((ts.isMethodDeclaration(parent) ||
          ts.isPropertyDeclaration(parent) ||
          ts.isPropertySignature(parent) ||
          ts.isImportSpecifier(parent) ||
          ts.isVariableDeclaration(parent) ||
          ts.isParameter(parent) ||
          ts.isFunctionDeclaration(parent) ||
          ts.isInterfaceDeclaration(parent) ||
          ts.isBindingElement(parent)) &&
          parent.name === node);
      if (isName) return;
      if (SEND_GLOBALS.has(node.text) && !shadowed(node, node.text)) return found(node);
      // A whole module kept as a value (`https ? https : http`) hides what is called on it.
      const asValue =
        namespaces.has(node.text) &&
        !(ts.isPropertyAccessExpression(parent) && parent.expression === node);
      if (connecting.has(node.text) || CORE_TRANSPORTS.has(node.text) || asValue)
        return found(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return lines;
}

/** `(globalThis as X)` without the brackets and the type. */
function bare(node: ts.Expression): ts.Expression {
  return ts.isParenthesizedExpression(node) || ts.isAsExpression(node)
    ? bare(node.expression)
    : node;
}

/**
 * `import("node:https")`, `require("https")`, `createRequire(here)("node:https")`, `load("node:https")` and
 * `process.getBuiltinModule("https")`; also `import(`node:${name}`)`, which may name any of them.
 */
function loadsNetworkModule(call: ts.CallExpression): boolean {
  const [module] = call.arguments;
  if (module === undefined) return false;
  const loads =
    call.expression.kind === ts.SyntaxKind.ImportKeyword ||
    call.expression.getText() === "require" ||
    (ts.isPropertyAccessExpression(call.expression) &&
      call.expression.name.text === "getBuiltinModule");
  if (ts.isTemplateExpression(module)) return loads && module.head.text.startsWith("node:");
  if (!ts.isStringLiteralLike(module)) return false;
  if (loads) return NETWORK_MODULES.test(module.text) || HTTP_CLIENTS.test(module.text);
  return (
    (ts.isIdentifier(call.expression) || ts.isCallExpression(call.expression)) &&
    module.text.startsWith("node:") &&
    NETWORK_MODULES.test(module.text)
  );
}

function declares(name: ts.BindingName, wanted: string): boolean {
  if (ts.isIdentifier(name)) return name.text === wanted;
  return name.elements.some(
    (element) => !ts.isOmittedExpression(element) && declares(element.name, wanted),
  );
}

function sourceFiles(directory: string): string[] {
  return readdirSync(path.join(ROOT, directory), { recursive: true, encoding: "utf8" })
    .map((name) => `${directory}/${name.split(path.sep).join("/")}`)
    .filter((name) => /\.tsx?$/u.test(name) && !TEST_FILE.test(name));
}

interface Exceptions {
  readonly reason: string;
  readonly files: Readonly<Record<string, number>>;
}

describe("local-only mode: the direct network calls of every package", () => {
  it("sends through the checked sender, or has a written reason", async () => {
    const exceptions = JSON.parse(
      readFileSync(path.join(import.meta.dirname, "local-only-senders.exceptions.json"), "utf8"),
    ) as readonly Exceptions[];
    const allowed = new Map(exceptions.flatMap(({ files }) => Object.entries(files)));
    expect(
      exceptions.filter(({ reason }) => reason.length < 40),
      "every group of exceptions needs a real reason",
    ).toEqual([]);
    expect(allowed.size, "a file belongs to one reason only").toBe(
      exceptions.reduce((sum, { files }) => sum + Object.keys(files).length, 0),
    );
    const problems: string[] = [];
    for (const file of SOURCES.flatMap(sourceFiles)) {
      // Parsed in one go, thousands of files keep the worker from answering; after 60 seconds Vitest fails the whole run.
      await setImmediate();
      const lines = directCalls(file, readFileSync(path.join(ROOT, file), "utf8"));
      const expected = allowed.get(file) ?? 0;
      allowed.delete(file);
      if (lines.length > expected)
        problems.push(
          `${file}: ${lines.length} direct network calls (lines ${lines.join(", ")}), ${expected} with a reason. Send through sameHostFetch or localOnlyFetch.`,
        );
      if (lines.length < expected)
        problems.push(
          `${file}: ${lines.length} direct network calls, but the exceptions count ${expected}. Lower the count.`,
        );
    }
    for (const file of allowed.keys())
      problems.push(
        `${file}: listed in the exceptions, but there is no such source file. Remove it.`,
      );
    expect(problems.join("\n")).toBe("");
  }, 120_000);

  /**
   * A program that talks to its vendor itself is out of the sender's sight. Each function that starts Claude Code is
   * listed with the call that asks for the setting, which has to come before the start.
   */
  it("asks for the setting wherever Claude Code is started with a task", () => {
    const STARTS: Readonly<Record<string, readonly [start: string, asks: string]>> = {
      "packages/cli/src/cli-main.ts > runSwarmCodeWorkerMember": [
        "runClaudeCodeWorker(",
        "swarmCodeWorkerModel(",
      ],
      "packages/cli/src/code-worker-claude-code-route.ts > runClaudeCodeCodeWorker": [
        "runClaudeCodeWorker(",
        "refuseInLocalOnlyMode(",
      ],
      "packages/cli/src/chat/claude-code-backend.ts > createClaudeCodeChatProvider": [
        "spawnFn(",
        "localOnlyEnabled(",
      ],
    };
    const found: string[] = [];
    for (const file of SOURCES.flatMap(sourceFiles)) {
      const text = readFileSync(path.join(ROOT, file), "utf8");
      if (!/\brunClaudeCodeWorker\(|\bClaudeCodeSpawnFn\b/u.test(text)) continue;
      const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      for (const statement of source.statements) {
        if (!ts.isFunctionDeclaration(statement)) continue;
        const body = statement.body?.getText() ?? "";
        const start = body.search(/\brunClaudeCodeWorker\(|\bspawnFn\(/u);
        if (start === -1) continue;
        const name = `${file} > ${statement.name?.text}`;
        found.push(name);
        const [call, asks] = STARTS[name] ?? ["", ""];
        expect(body.slice(start), `${name} is not in the list`).toMatch(
          call === "" ? /^$/u : new RegExp(`^${call.slice(0, -1)}\\(`, "u"),
        );
        expect(body.slice(0, start), `${name} starts it before it asks`).toContain(asks);
      }
    }
    expect(found.sort()).toEqual(Object.keys(STARTS).sort());
    const main = readFileSync(path.join(ROOT, "packages/cli/src/cli-main.ts"), "utf8");
    expect(
      main.slice(main.indexOf("async function swarmCodeWorkerModel(")).split("\n}")[0],
    ).toContain("refuseInLocalOnlyMode(process.env)");
  });

  it("finds each kind of direct call and no other", () => {
    const calls = (text: string): number => directCalls("sample.ts", text).length;
    expect(calls(`const send = options.fetch ?? fetch;`)).toBe(1);
    expect(calls(`const send = options.fetch ?? globalThis.fetch;`)).toBe(1);
    expect(calls(`await fetch(url);`)).toBe(1);
    expect(calls(`const socket = new WebSocket(url);`)).toBe(1);
    expect(calls(`import { request as send } from "node:https"; send(url);`)).toBe(1);
    expect(calls(`import * as http from "node:http"; http.request(url);`)).toBe(1);
    expect(
      calls(
        `import http from "node:http"; import https from "node:https"; (secure ? https : http).request(url);`,
      ),
    ).toBe(2);
    expect(calls(`const Socket = (globalThis as { WebSocket?: Ctor }).WebSocket;`)).toBe(1);
    expect(calls(`const { request } = await import("node:https");`)).toBe(1);
    expect(calls(`const send = (globalThis as { fetch?: typeof fetch }).fetch;`)).toBe(1);
    expect(calls(`await envProxyFetch(url);`)).toBe(1);
    expect(calls(`globalThis["fetch"](url);`)).toBe(1);
    expect(calls(`const { fetch: send } = globalThis; send(url);`)).toBe(1);
    expect(calls(`import { createServer, isIP } from "node:net"; createServer();`)).toBe(0);
    expect(calls(`const send = globalModelFetch();`)).toBe(1);
    expect(calls(`const send = localOnlyFetch(options.fetch ?? fetch, "Speech");`)).toBe(0);
    expect(calls(`const send = sameHostFetch(options.fetch ?? fetch, { what: "Speech" });`)).toBe(
      0,
    );
    expect(calls(`const send = keepModelFetchOnHost(options.fetch ?? globalModelFetch());`)).toBe(
      0,
    );
    expect(
      calls(`const send = sameHostFetch(given, { keyInBody: true, unchecked: "a sign-in" });`),
    ).toBe(1);
    expect(calls(`const g = globalThis; g.fetch(url);`)).toBe(1);
    expect(calls(`self.fetch(url);`)).toBe(1);
    expect(calls(`const self = client; self.fetch(url);`)).toBe(0);
    expect(calls(`Reflect.get(globalThis, "fetch")(url);`)).toBe(1);
    expect(calls(`createRequire(import.meta.url)("node:https").request(url);`)).toBe(1);
    expect(calls(`const load = createRequire(here); load("node:https").request(url);`)).toBe(1);
    expect(calls(`process.getBuiltinModule("https").request(url);`)).toBe(1);
    expect(calls(`export { fetch } from "undici";`)).toBe(1);
    expect(calls(`export { createServer } from "node:http";`)).toBe(0);
    expect(calls("await import(`node:${name}`);")).toBe(1);
    expect(calls(`navigator.sendBeacon(url, text);`)).toBe(1);
    expect(calls(`import axios from "axios"; await axios.post(url, text);`)).toBe(1);
    expect(calls(`function read(fetch: typeof globalThis.fetch) { return fetch(url); }`)).toBe(0);
    expect(
      calls(`type Send = typeof fetch; const options = { fetch: send }; options.fetch(url);`),
    ).toBe(0);
  });
});
