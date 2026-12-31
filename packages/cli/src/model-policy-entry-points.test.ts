import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * Every place in the CLI that turns a model choice into something that can call a model, read from the source.
 *
 * A place is a top-level function that uses a BUILDER: a provider factory from another Omega package, or a CLI
 * resolver that hands back an unchecked provider (`passes`, below). Each one is listed here as `checked`, `passes` or
 * exempt with a reason, and with how many times it uses a builder. A new place, or one more use in a listed place,
 * fails until somebody decides which it is: ask `model-policy.ts`, or say why nothing is sent.
 *
 * A server, an ACP backend or an agent from another package counts as a builder too: it builds its providers itself,
 * out of the CLI's sight. The places where those packages do so are listed in `ELSEWHERE`.
 */
const SRC = path.dirname(fileURLToPath(import.meta.url));
const PACKAGES = path.join(SRC, "../..");

/** The functions that apply the managed model policy, and the local ones that call them. */
const GATES =
  /\b(?:requirePermittedModel|modelRefusal|modelRuleRefusal|resolvedModelRefusal|namedBackendRefusal|permittedBackend|managedModelRefusal|checkCurrentModelPolicy|permittedWebModel|permittedClaudeCodeModel|swarmCodeWorkerModel|permittedFetch|servedModelRefusal|managedCredentialRebindRefusal|evaluateChatManagedLaunchPolicy)\(/gu;

/** Names from `@omega/*` that look like provider factories (`create…FromProvider` takes one instead). */
const FACTORY =
  /^(?!\w+FromProvider$)(?:create\w*(?:Provider|ProviderFromModel(?:Spec)?|MultimodalAdapters)|[A-Z]\w*Provider|gatewayModel|chatCompletionsModel|structuredResponsesModel|runClaudeCodeWorker|runOmegaAgentsCli|resolveModelProvider|createHarnessAgent|createOmegaAgent|createOmegaAcpBackend|startAgentServer|prepareManagedRevisionServer|StudioWorkerHost)$/u;

/** The CLI's own factory: its provider starts the Claude Code binary. */
const LOCAL_FACTORIES = ["createClaudeCodeChatProvider"];

/** Factories that call no chosen model: what each one is instead. */
const NOT_A_MODEL_CHOICE: Readonly<Record<string, string>> = {
  EchoModelProvider: "offline, sends nothing",
  createRetryingModelProvider: "wraps a provider",
  createSpendBudgetedModelProvider: "wraps a provider",
  createClthFusionProvider: "combines providers",
  createModelBidderProvider: "takes a provider",
  createCapabilityScorerProvider: "scores without a model",
  createOmegaBufferedStreamingSpeechProvider: "speech",
  createOmegaOpenAISpeechProvider: "speech",
  createInternalReviewModelProvider: "wraps a provider",
  createOmegaPlaywrightBrowserToolsProvider: "a browser",
  createBrowserToolsForProvider: "a browser",
  createEnvironmentOmegaSecretProvider: "secrets",
  createHttpOmegaSecretProvider: "secrets",
};

/** `asks` is how many times a `checked` place asks the policy, one unless given: with two routes, each has its own check. */
type Place = readonly [
  uses: number,
  verdict: "checked" | "passes" | `exempt: ${string}`,
  asks?: number,
];
const PLACES: Readonly<Record<string, Place>> = {
  // Commands.
  "backend-provider.ts > resolveBackendProvider": [1, "checked"], // run, contract, society, mcp serve, web --backend <vendor>
  "backend-provider.ts > resolveUncapped": [2, "passes"],
  "run-spec-file.ts > coreRouteProvider": [1, "passes"],
  "cli-main.ts > tryCreateProviderFromSpecModel": [1, "checked"], // run and contract without --backend
  "cli-main.ts > createUncappedProvider": [2, "checked", 2], // --provider: eval, worker, optimize, simulate and the rest
  "cli-main.ts > main": [1, "checked"], // agents
  "cli-main.ts > runSwarmCodeWorkerMember": [1, "checked"], // worker --swarm --code-worker
  "auth-command.ts > authStatus": [
    1,
    "exempt: reads which key is in use and sends no model request",
  ],
  "cli-model-providers.ts > vendorProvider": [2, "checked"],
  "cli-model-providers.ts > vertexProvider": [1, "checked"],
  "code-worker-provider-setup.ts > codeWorkerProviderFromArgs": [4, "checked", 2],
  "code-worker-claude-code-route.ts > runClaudeCodeCodeWorker": [1, "checked"],
  "gaia-command.ts > gaiaModelTiers": [1, "checked"],
  "gaia-command.ts > gaiaTiers": [2, "passes"],
  "model-resolver.ts > resolveModelTiers": [2, "passes"],
  "learn-loop-evaluation.ts > defaultLearnLoopProviderFactory": [1, "checked"], // the grader too
  "memory-multimodal.ts > resolveAdaptersFromEnv": [2, "checked", 2],
  "model-command.ts > modelSmokeProviderFromArgs": [2, "checked", 2], // model smoke, conformance and kit
  "os-serve-provider.ts > resolveOsServeProvider": [1, "checked", 2],
  "setup-command.ts > standaloneLiveModelSmokeCheck": [1, "checked"],
  "runs-search.ts > aiSearch": [1, "checked"],
  "web-command.ts > resolveWebProvider": [2, "checked", 2],
  // Servers: they are handed the check, and ask it for each run.
  "serve-command.ts > serveCommand": [2, "checked"],
  "serve-command.ts > serveManagedRevision": [1, "passes"], // serveCommand gives it the same options
  "society-run-command.ts > resolveSocietyModel": [1, "checked"], // every member, judge and summary runs on it
  "dev/dev-start.ts > startStudioDev": [1, "checked"], // dev and studio
  "dev/dev-start.ts > startObservedStudioDev": [1, "checked"],
  "ide-command.ts > acpCommand": [1, "checked"], // acp and ide acp
  "web-agent-spec.ts > resolveWebVertexProvider": [1, "passes"],
  // Chat: the launch and each switch are checked, by the functions that call these resolvers.
  "chat-command.ts > runChatCommand": [2, "checked", 4], // the launch: before its model is known (again without a guessed sign-in) and after, and the automatic pick
  "chat-command/startup.ts > resolveChatCommandStartup": [2, "passes"],
  "chat/startup-runtime.ts > resolveChatStartupRuntime": [1, "passes"],
  // The start, /model, setup, a summary on another model, and three rebinds after a key changed.
  "chat/tui/live-controller.ts > createLiveTuiController": [7, "checked", 7],
  "chat/tui/provider-rebind.ts > resolveTuiProviderRebind": [6, "passes"],
  "chat/tui/provider-rebind.ts > resolveTuiClaudeCodeProviderRebind": [1, "passes"],
  "chat/tui/provider-rebind.ts > resolveTuiConnectProviderRebind": [3, "passes"], // the default, the key's own route, or the gateway
  "chat/tui/provider-rebind.ts > resolveTuiVertexProviderRebind": [1, "passes"],
  "chat/line-model-target.ts > rebindLineProvider": [1, "passes"], // line mode's /model to another provider
  "chat/slash-command-composition.ts > createChatSlashComposition": [
    2,
    "exempt: /model asks the policy (chat/model-surface.ts) before it calls this switch",
  ],
  // What those resolvers are made of.
  "chat/backend-resolution.ts > resolveChatBackend": [1, "passes"],
  "chat/backend-resolution.ts > resolveChatBackendRoute": [14, "passes"],
  "chat/cd-profile.ts > startsThere": [
    1,
    "exempt: asks whether /cd finds a provider in the new folder; the chat that starts there asks the policy",
  ],
  // It checks the default before this one itself; its callers check the default.
  "chat/previous-default-model.ts > resolveDefaultConnectBackend": [4, "passes"],
  "chat/backend-resolution.ts > typedSignIn": [1, "passes"],
  "chat/typed-sign-in.ts > resolveTypedSignIn": [1, "passes"], // `openai/<model>` with a ChatGPT sign-in
  "chat/previous-default-model.ts > goOnFromShortName": [2, "passes"], // and for the short name of the default
  "chat/previous-default-model.ts > withNextChatGptModels": [1, "passes"], // and the models after a ChatGPT default
  "chat/bedrock-backend.ts > builtInBedrock": [1, "passes"],
  "chat/bedrock-model-switch.ts > resolveBedrockModel": [1, "checked"],
  "chat/backend-resolution.ts > resolveCanonicalModelSelection": [2, "passes"],
  "chat/backend-resolution.ts > tryCreateOneKeyGatewayProvider": [1, "passes"],
  "chat/claude-code-backend.ts > resolveClaudeCodeChatBackend": [1, "passes"],
  "chat/custom-providers/resolve.ts > resolveCustomProviderBackend": [3, "passes"],
  "chat/gateway-billed-cost.ts > createGatewayChatProvider": [3, "passes"],
  "chat/vertex-backend.ts > resolveVertexChatBackend": [2, "passes"],
  "connect/backend.ts > buildProvider": [8, "passes"],
  "connect/backend.ts > resolveConnectBackend": [3, "passes"],
  "connect/configured-endpoint.ts > azureApiKeyProvider": [1, "passes"],
  "providers/resolve-selection.ts > buildTransport": [3, "passes"],
  "providers/resolve-selection.ts > resolveModelSelection": [2, "passes"],
  // Sends the same, already checked model to another address of the same server.
  "connect/ollama-context.ts > withOllamaContextWindow": [
    1,
    "exempt: moves the caller's model to the server's own address; the caller asks the policy",
  ],
  // Built to read a name or a route, never called.
  "auth-command.ts > anthropicStillResolves": [
    1,
    "exempt: asks whether a key is left after a logout; sends nothing",
  ],
  "auth-command.ts > storeApiKey": [1, "exempt: names the model a new key will use; sends nothing"],
  "backend-name-refusal.ts > isCoreModelVendor": [
    1,
    "exempt: asks whether core knows a vendor name; sends nothing",
  ],
  "contract-provider-defaults.ts > keylessBackendProvider": [
    1,
    "exempt: stands in for a missing key in a contract check; sends nothing",
  ],
  "contract-provider-defaults.ts > providerForModel": [
    1,
    "exempt: reads the provider's declaration for a contract check; sends nothing",
  ],
  "contract-registries.ts > releaseContractProviders": [
    1,
    "exempt: reads the provider's declaration for a release contract; sends nothing",
  ],
  // --live asks before the key is read; without it nothing is sent.
  "providers/providers-command.ts > check": [1, "checked"],
  "providers/custom-provider-check.ts > openAsChat": [1, "passes"],
  "providers/custom-provider-check.ts > showCustomProviderHeaders": [1, "exempt: sends nothing"],
  "providers/custom-provider-check.ts > tryCustomProvider": [1, "checked"],
};

/**
 * Where a package the CLI depends on turns a model choice into a provider, with the file and the text that checks it for
 * a CLI command, or why none is needed.
 */
type Check = `exempt: ${string}` | readonly [file: string, text: string];
const ELSEWHERE: Readonly<Record<string, readonly [uses: number, check: Check]>> = {
  "agent-harness/src/agent/create-harness-agent.ts > createHarnessAgent": [
    1,
    "exempt: no command calls it",
  ],
  "agent-harness/src/agent/provider.ts > createVertexMaasProvider": [
    1,
    "exempt: only resolveModelProvider calls it",
  ],
  "agent-harness/src/agent/provider.ts > createVertexProvider": [
    1,
    "exempt: only resolveModelProvider calls it",
  ],
  "agent-harness/src/agent/provider.ts > resolveModelProvider": [
    1,
    "exempt: `cli-main.ts > main` asks first (agents)",
  ],
  "agent-server/src/acp-server.ts > resolveOmegaAcpProvider": [
    3,
    ["agent-server/src/acp-server.ts", "options.modelRefusal?.(provider)"],
  ],
  "agent-server/src/serve/agent-server.ts > startWithProjectAuth": [
    1,
    ["agent-server/src/serve/agent-server.ts", "modelRefusal: options.modelRefusal"],
  ],
  "bench/src/memory-eval-codex-model.ts > createCodexProvider": [1, "exempt: no command calls it"],
  "bench/src/memory-eval-provider.ts > resolveMemoryEvalProvider": [
    2,
    "exempt: no command calls it",
  ],
  // A project's models, in the worker that runs it: studio/src/worker/model-policy.ts asks the host.
  "studio/src/call-try/try-model.ts > providerOf": [
    1,
    ["studio/src/worker/worker-runtime.ts", "await applyModelPolicy("],
  ],
  "studio/src/keys/one-key.ts > oneKeyTryRoute": [
    1,
    ["studio/src/worker/worker-runtime.ts", "await applyModelPolicy("],
  ],
  "studio/src/keys/one-key.ts > studioModelProvider": [
    1,
    ["studio/src/worker/exec.ts", "await applyModelPolicy("],
  ],
};

function sources(folder: string): readonly string[] {
  return readdirSync(folder, { recursive: true })
    .map((file) => String(file).split(path.sep).join("/"))
    .filter((file) => /\.tsx?$/u.test(file) && !/\.(?:test|test-helper|d)\.tsx?$/u.test(file));
}

interface SourceFacts {
  readonly file: string;
  readonly source: ts.SourceFile;
  /** Local name → the name its module exports, for imports from `@omega/*`. */
  readonly imported: ReadonlyMap<string, string>;
  /** Local names of whole `@omega/*` modules: `import * as core`, `const core = await import("@omega/core")`. */
  readonly modules: ReadonlySet<string>;
}

const OMEGA_IMPORT = /\bimport\(\s*"@omega\//u;

function readSource(file: string, folder: string = SRC): SourceFacts {
  return factsOf(file, readFileSync(path.join(folder, file), "utf8"));
}

function factsOf(file: string, text: string): SourceFacts {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const imported = new Map<string, string>();
  const modules = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text.startsWith("@omega/")
    ) {
      const bindings = node.importClause?.namedBindings;
      if (bindings !== undefined && ts.isNamedImports(bindings)) {
        for (const item of bindings.elements)
          imported.set(item.name.text, (item.propertyName ?? item.name).text);
      }
      if (bindings !== undefined && ts.isNamespaceImport(bindings)) modules.add(bindings.name.text);
    }
    // const core = await import("@omega/…"), or an assignment of it
    const [name, value] = ts.isVariableDeclaration(node)
      ? [node.name, node.initializer]
      : ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
        ? [node.left, node.right]
        : [];
    if (
      name !== undefined &&
      ts.isIdentifier(name) &&
      value !== undefined &&
      OMEGA_IMPORT.test(value.getText(source))
    )
      modules.add(name.text);
    // import("@omega/…").then((core) => …)
    const then = ts.isParameter(node) ? node.parent.parent : undefined;
    const thenOfImport =
      then !== undefined &&
      ts.isCallExpression(then) &&
      OMEGA_IMPORT.test(then.expression.getText(source));
    if (thenOfImport && ts.isParameter(node) && ts.isIdentifier(node.name))
      modules.add(node.name.text);
    // const { a, b: c } = await import("@omega/…"), or the parameter of such a `then`
    if (
      ts.isObjectBindingPattern(node) &&
      OMEGA_IMPORT.test(
        (ts.isParameter(node.parent) ? node.parent.parent.parent : node.parent).getText(source),
      )
    ) {
      for (const item of node.elements)
        imported.set(item.name.getText(source), (item.propertyName ?? item.name).getText(source));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { file, source, imported, modules };
}

/** The top-level declaration `node` sits in: its name and its text. */
function placeOf(
  node: ts.Node,
  source: ts.SourceFile,
): { readonly name: string; readonly text: string } {
  let top: ts.Node = node;
  while (top.parent !== undefined && !ts.isSourceFile(top.parent)) top = top.parent;
  const named = ts.isVariableStatement(top)
    ? top.declarationList.declarations[0]?.name
    : (top as { readonly name?: ts.Node }).name;
  return { name: named?.getText(source) ?? "(module)", text: top.getText(source) };
}

/** An identifier used as a value: not a declaration, an import, an export, a key or a type. */
function isUse(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (
    ts.isImportSpecifier(parent) ||
    ts.isExportSpecifier(parent) ||
    ts.isBindingElement(parent) ||
    ts.isTypeQueryNode(parent) ||
    ts.isTypeReferenceNode(parent)
  )
    return false;
  if (ts.isExpressionWithTypeArguments(parent) || ts.isPropertySignature(parent)) return false;
  return !(
    (ts.isFunctionDeclaration(parent) ||
      ts.isVariableDeclaration(parent) ||
      ts.isPropertyAssignment(parent)) &&
    parent.name === node
  );
}

const FILES = sources(SRC).map((file) => readSource(file));

/** Every use of a builder, by place. `resolvers` are the CLI's own functions that return an unchecked provider. */
function builderUses(
  resolvers: ReadonlySet<string>,
  files: readonly SourceFacts[] = FILES,
): Map<string, { uses: number; readonly text: string }> {
  const found = new Map<string, { uses: number; readonly text: string }>();
  for (const { file, source, imported, modules } of files) {
    /** `core.X`, `(await import("@omega/core")).X` */
    const ofModule = (node: ts.Node): boolean =>
      ts.isPropertyAccessExpression(node.parent) &&
      node.parent.name === node &&
      (modules.has(node.parent.expression.getText(source)) ||
        OMEGA_IMPORT.test(node.parent.expression.getText(source)));
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && isUse(node)) {
        const original = imported.get(node.text) ?? node.text;
        const factory =
          FACTORY.test(original) &&
          !Object.hasOwn(NOT_A_MODEL_CHOICE, original) &&
          (imported.has(node.text) ||
            ofModule(node) ||
            (ts.isPropertyAccessExpression(node.parent) &&
              node.parent.name === node &&
              /^(?:createProviderFromModel|gatewayModel)$/u.test(original)));
        if (factory || resolvers.has(node.text)) {
          const place = placeOf(node, source);
          const key = `${file} > ${place.name}`;
          const entry = found.get(key) ?? { uses: 0, text: place.text };
          entry.uses += 1;
          found.set(key, entry);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found;
}

const passing = Object.entries(PLACES)
  .filter(([, [, verdict]]) => verdict === "passes")
  .map(([key]) => key.split(" > ")[1]!);
const FOUND = builderUses(new Set([...passing, ...LOCAL_FACTORIES]));

describe("every place that turns a model choice into a provider", () => {
  it("is listed, with the number of times it builds one", () => {
    const found = Object.fromEntries([...FOUND].map(([key, { uses }]) => [key, uses]).sort());
    const listed = Object.fromEntries(
      Object.entries(PLACES)
        .map(([key, [uses]]) => [key, uses])
        .sort(),
    );
    expect(found).toEqual(listed);
  });

  it.each(
    Object.entries(PLACES)
      .filter(([, [, verdict]]) => verdict === "checked")
      .map(([key, [, , asks = 1]]) => [key, asks] as const),
  )("%s asks the managed model policy (%i)", (key, asks) => {
    expect(FOUND.get(key)?.text.match(GATES)).toHaveLength(asks);
  });

  it("is listed when a package the CLI depends on builds it", () => {
    const manifest = readFileSync(path.join(PACKAGES, "cli/package.json"), "utf8");
    const { dependencies } = JSON.parse(manifest) as { dependencies: Record<string, string> };
    const files = Object.keys(dependencies)
      .filter((name) => name.startsWith("@omega/") && name !== "@omega/core")
      .map((name) => `${name.slice("@omega/".length)}/src`)
      .flatMap((folder) => sources(path.join(PACKAGES, folder)).map((file) => `${folder}/${file}`))
      .map((file) => readSource(file, PACKAGES));
    const found = [...builderUses(new Set(), files)].map(([key, { uses }]) => [key, uses]);
    expect(Object.fromEntries(found)).toEqual(
      Object.fromEntries(Object.entries(ELSEWHERE).map(([key, [uses]]) => [key, uses])),
    );
    for (const [key, [, check]] of Object.entries(ELSEWHERE))
      if (typeof check !== "string")
        expect(readFileSync(path.join(PACKAGES, check[0]), "utf8"), key).toContain(check[1]);
  }, 60_000);

  it.each([
    `import { createProviderFromModel as make } from "@omega/core"; const x = make("a:b");`,
    `import { chatCompletionsModel } from "@omega/core"; const x = chatCompletionsModel({});`,
    `import { structuredResponsesModel } from "@omega/core"; const x = structuredResponsesModel({});`,
    `import * as core from "@omega/core"; const x = new core.AnthropicMessagesProvider({});`,
    `async function x() { const core = await import("@omega/core"); return core.gatewayModel("b"); }`,
    `async function x() { return new (await import("@omega/core")).AnthropicMessagesProvider({}); }`,
    `const x = () => import("@omega/core").then((c) => new c.AnthropicMessagesProvider({}));`,
    `const x = () => import("@omega/core").then(({ gatewayModel: g }) => g("b"));`,
  ])("is found when it is written as %s", (text) => {
    expect([...builderUses(new Set(), [factsOf("new.ts", text)]).keys()]).toEqual(["new.ts > x"]);
  });

  it("lists as `passes` only a function whose callers are scanned in turn", () => {
    // A resolver nobody calls would leave its own provider unaccounted for.
    for (const name of passing) {
      const callers = [...FOUND].filter(
        ([key, { text }]) =>
          !key.endsWith(` > ${name}`) && new RegExp(`\\b${name}\\b`, "u").test(text),
      );
      expect(callers.length, name).toBeGreaterThan(0);
    }
  });

  it("starts no agent run whose provider core would build from the model id by itself", () => {
    // `runAgent` without `providers` builds one from `vendor:model`, out of this scan's sight.
    const bare: string[] = [];
    for (const { file, source, imported } of FILES) {
      const visit = (node: ts.Node): void => {
        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          imported.get(node.expression.text) === "runAgent" &&
          !/\bproviders\b/u.test(node.getText(source))
        ) {
          bare.push(`${file} > ${placeOf(node, source).name}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    expect(bare).toEqual([]);
  });

  it("covers the two hub commands that hand a model to a child process", () => {
    // They pass OMEGA_LIVE_MODEL to an entry's own code, so no factory shows here.
    const naming = FILES.filter(({ source }) => /\bOMEGA_LIVE_MODEL: /u.test(source.text));
    expect(naming.map(({ file }) => file).sort()).toEqual(["hub/hub-check.ts", "hub/hub-run.ts"]);
    for (const { file, source } of naming)
      expect(source.text, file).toMatch(/modelRefusal\(io\.env, model\)/u);
  });
});
