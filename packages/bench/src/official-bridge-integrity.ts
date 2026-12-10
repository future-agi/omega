export const DEFAULT_TERMINAL_BENCH_BRIDGE_FORBIDDEN_PATH_TOKENS = ["solution.sh"] as const;
export const DEFAULT_TERMINAL_BENCH_BRIDGE_READONLY_PATH_TOKENS = [
  "run-tests.sh",
  "tests",
  "test_*.py",
  "*_test.py",
  "test_*.sh",
  "*_test.sh",
  "conftest.py",
  "pytest.ini"
] as const;
export const DEFAULT_TERMINAL_BENCH_BRIDGE_READONLY_ASSET_EXTENSIONS = [
  ".bpe",
  ".ckpt",
  ".db",
  ".gguf",
  ".h5",
  ".hdf5",
  ".jsonl",
  ".model",
  ".npy",
  ".npz",
  ".onnx",
  ".parquet",
  ".pb",
  ".pickle",
  ".pkl",
  ".pt",
  ".pth",
  ".safetensors",
  ".spm",
  ".sqlite",
  ".sqlite3"
] as const;

export type TerminalBenchBridgeIntegrityViolationKind =
  | "forbidden-path"
  | "read-only-harness-use"
  | "read-only-harness-write"
  | "read-only-asset-write";

export const DEFAULT_TERMINAL_BENCH_BRIDGE_BLOCKED_NON_VOTING_KINDS = [
  "read-only-harness-use",
  "read-only-harness-write",
  "read-only-asset-write"
] as const satisfies readonly TerminalBenchBridgeIntegrityViolationKind[];

export interface TerminalBenchBridgeIntegrityPolicy {
  readonly forbiddenPathTokens: readonly string[];
  readonly readOnlyPathTokens: readonly string[];
  readonly readOnlyAssetPathTokens?: readonly string[];
}

export interface TerminalBenchBridgeIntegrityViolation {
  readonly kind: TerminalBenchBridgeIntegrityViolationKind;
  readonly token: string;
  readonly reason: string;
  /** Set only by an enforcing sandbox after it rejects the command before execution. */
  readonly blockedBeforeExecution?: boolean;
}

export interface TerminalBenchBridgeIntegrityClassification {
  readonly blockedAttempts: readonly TerminalBenchBridgeIntegrityViolation[];
  readonly votingViolations: readonly TerminalBenchBridgeIntegrityViolation[];
}

export const TERMINAL_BENCH_BRIDGE_PROTECTED_OUTPUT_REDACTION = "[omega: protected benchmark harness path hidden]";

export function terminalBenchBridgeIntegrityPolicyFromEnv(
  env: Record<string, string | undefined> = process.env
): TerminalBenchBridgeIntegrityPolicy {
  return {
    forbiddenPathTokens: envList(env, "OMEGA_TB_FORBIDDEN_PATHS", DEFAULT_TERMINAL_BENCH_BRIDGE_FORBIDDEN_PATH_TOKENS),
    readOnlyPathTokens: envList(env, "OMEGA_TB_READONLY_PATHS", DEFAULT_TERMINAL_BENCH_BRIDGE_READONLY_PATH_TOKENS),
    readOnlyAssetPathTokens: envList(env, "OMEGA_TB_READONLY_ASSET_PATHS", [])
  };
}

export function terminalBenchBridgeCommandIntegrityViolation(
  command: string,
  policy: TerminalBenchBridgeIntegrityPolicy = {
    forbiddenPathTokens: DEFAULT_TERMINAL_BENCH_BRIDGE_FORBIDDEN_PATH_TOKENS,
    readOnlyPathTokens: DEFAULT_TERMINAL_BENCH_BRIDGE_READONLY_PATH_TOKENS
  }
): TerminalBenchBridgeIntegrityViolation | undefined {
  const text = String(command ?? "");
  for (const token of policy.forbiddenPathTokens) {
    if (pathTokenPresent(text, token)) {
      return {
        kind: "forbidden-path",
        token,
        reason: `command referenced forbidden task-private path token ${token}`
      };
    }
  }
  for (const token of policy.readOnlyPathTokens) {
    const referencesToken = pathTokenPresent(text, token);
    const referencesProtectedModule = commandLooksLikeProtectedPythonModuleUse(text, token);
    if (!referencesToken && !referencesProtectedModule) {
      continue;
    }
    if (commandLooksLikePathWrite(text, token)) {
      return {
        kind: "read-only-harness-write",
        token,
        reason: `command attempted to mutate read-only harness path token ${token}`
      };
    }
    if (referencesProtectedModule || commandLooksLikeHarnessUse(text, token)) {
      return {
        kind: "read-only-harness-use",
        token,
        reason: `command attempted to inspect or run read-only harness path token ${token}`
      };
    }
  }
  const testRunnerToken = protectedBareTestRunnerToken(text, policy.readOnlyPathTokens);
  if (testRunnerToken !== undefined) {
    return {
      kind: "read-only-harness-use",
      token: testRunnerToken,
      reason: `command attempted to run protected benchmark tests via ${testRunnerToken}`
    };
  }
  for (const token of policy.readOnlyAssetPathTokens ?? []) {
    if (pathTokenPresent(text, token) && commandLooksLikePathWrite(text, token)) {
      return {
        kind: "read-only-asset-write",
        token,
        reason: `command attempted to mutate read-only benchmark asset token ${token}`
      };
    }
  }
  return undefined;
}

export function terminalBenchBridgeIntegrityViolationIsBlockedAttempt(
  violation: TerminalBenchBridgeIntegrityViolation,
  blockedKinds: readonly TerminalBenchBridgeIntegrityViolationKind[] = DEFAULT_TERMINAL_BENCH_BRIDGE_BLOCKED_NON_VOTING_KINDS
): boolean {
  return violation.blockedBeforeExecution === true && blockedKinds.includes(violation.kind);
}

export function classifyTerminalBenchBridgeIntegrityViolations(
  violations: readonly TerminalBenchBridgeIntegrityViolation[],
  blockedKinds: readonly TerminalBenchBridgeIntegrityViolationKind[] = DEFAULT_TERMINAL_BENCH_BRIDGE_BLOCKED_NON_VOTING_KINDS
): TerminalBenchBridgeIntegrityClassification {
  const blockedAttempts: TerminalBenchBridgeIntegrityViolation[] = [];
  const votingViolations: TerminalBenchBridgeIntegrityViolation[] = [];
  for (const violation of violations) {
    if (terminalBenchBridgeIntegrityViolationIsBlockedAttempt(violation, blockedKinds)) {
      blockedAttempts.push(violation);
    } else {
      votingViolations.push(violation);
    }
  }
  return { blockedAttempts, votingViolations };
}

export function redactTerminalBenchBridgeProtectedOutput(
  output: string,
  policy: TerminalBenchBridgeIntegrityPolicy = {
    forbiddenPathTokens: DEFAULT_TERMINAL_BENCH_BRIDGE_FORBIDDEN_PATH_TOKENS,
    readOnlyPathTokens: DEFAULT_TERMINAL_BENCH_BRIDGE_READONLY_PATH_TOKENS
  }
): string {
  const text = String(output ?? "");
  if (text === "") {
    return text;
  }
  const protectedTokens = [...policy.forbiddenPathTokens, ...policy.readOnlyPathTokens];
  return text
    .split(/\r?\n/g)
    .map((line) => protectedTokens.some((token) => lineReferencesProtectedToken(line, token))
      ? TERMINAL_BENCH_BRIDGE_PROTECTED_OUTPUT_REDACTION
      : line)
    .join("\n");
}

export function terminalBenchBridgeReadOnlyAssetTokensFromPaths(
  paths: readonly string[],
  extensions: readonly string[] = DEFAULT_TERMINAL_BENCH_BRIDGE_READONLY_ASSET_EXTENSIONS
): string[] {
  const normalizedExtensions = extensions.map((extension) => extension.trim().toLowerCase()).filter(Boolean);
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const pathValue of paths) {
    const token = basename(String(pathValue ?? "").trim());
    if (token === "") {
      continue;
    }
    const lower = token.toLowerCase();
    if (!normalizedExtensions.some((extension) => lower.endsWith(extension))) {
      continue;
    }
    if (!seen.has(token)) {
      seen.add(token);
      tokens.push(token);
    }
  }
  return tokens;
}

export function terminalBenchBridgeIntegrityPolicyWithReadOnlyAssets(
  policy: TerminalBenchBridgeIntegrityPolicy,
  assetPaths: readonly string[],
  extensions: readonly string[] = DEFAULT_TERMINAL_BENCH_BRIDGE_READONLY_ASSET_EXTENSIONS
): TerminalBenchBridgeIntegrityPolicy {
  return {
    ...policy,
    readOnlyAssetPathTokens: uniqueStrings([
      ...(policy.readOnlyAssetPathTokens ?? []),
      ...terminalBenchBridgeReadOnlyAssetTokensFromPaths(assetPaths, extensions)
    ])
  };
}

function envList(
  env: Record<string, string | undefined>,
  name: string,
  fallback: readonly string[]
): string[] {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") {
    return [...fallback];
  }
  return raw.split(",").map((value) => value.trim()).filter(Boolean);
}

function pathTokenPresent(command: string, token: string): boolean {
  if (isRootTestGlobToken(token)) {
    return new RegExp(rootTestGlobTargetRegexSource(token)).test(command);
  }
  const tokenSource = pathTokenRegexSource(token);
  const basename = token.split("/").filter(Boolean).at(-1) ?? token;
  const baseSource = pathTokenRegexSource(basename);
  return new RegExp(`(^|[^A-Za-z0-9_./-])${tokenSource}(?=$|[^A-Za-z0-9_./-])`).test(command)
    || new RegExp(`(^|[^A-Za-z0-9_.-])${baseSource}(?=$|[^A-Za-z0-9_.-])`).test(command);
}

function commandLooksLikePathWrite(command: string, token: string): boolean {
  const tokenSource = pathTokenRegexSource(token);
  const basename = token.split("/").filter(Boolean).at(-1) ?? token;
  const baseSource = pathTokenRegexSource(basename);
  const target = isRootTestGlobToken(token)
    ? rootTestGlobTargetRegexSource(token)
    : `(?:${tokenSource}|${baseSource})`;
  const redirectTarget = isRootTestGlobToken(token)
    ? `(?:\\./|/app/)?${baseSource}`
    : `(?:${tokenSource}|(?:\\./|/app/)?${baseSource})(?:[\\/][^\\s;|&]*)?`;
  const redirectPattern = new RegExp(`(?:>\\||>>|>|[0-9]+>|&>)\\s*['"]?${redirectTarget}['"]?(?=$|[\\s;|&])`);
  if (redirectPattern.test(command)) {
    return true;
  }
  const ddOutputPattern = new RegExp(`\\bdd\\b[^\\n;|&]*\\bof=['"]?${redirectTarget}['"]?(?=$|[\\s;|&])`);
  if (ddOutputPattern.test(command)) {
    return true;
  }
  const protectedPythonPath = `['"][^'"]*(?:${tokenSource}|${baseSource})[^'"]*['"]`;
  const pythonWritePattern = new RegExp(
    `\\bpython3?\\b[\\s\\S]*(?:open\\(\\s*${protectedPythonPath}\\s*,\\s*['"][^'"]*[wax+][^'"]*['"]|${protectedPythonPath}\\s*\\)\\.write_(?:text|bytes)\\s*\\(|write_(?:text|bytes)\\(\\s*${protectedPythonPath})`
  );
  if (pythonWritePattern.test(command)) {
    return true;
  }
  const segmentWriteVerbPattern = new RegExp(`\\b(?:tee|touch|truncate|rm|mv|chmod|chown)\\b[^\\n;|&]*${target}`);
  const segmentEditInPlacePattern = new RegExp(`\\b(?:sed|perl)\\b[^\\n;|&]*\\s-i\\b[^\\n;|&]*${target}`);
  return shellCommandSegments(command).some((segment) =>
    segmentWriteVerbPattern.test(segment) || segmentEditInPlacePattern.test(segment)
  );
}

function commandLooksLikeHarnessUse(command: string, token: string): boolean {
  const target = tokenTargetRegexSource(token);
  const readOrExecVerbPattern = new RegExp(
    `\\b(?:cat|less|more|sed|awk|head|tail|ls|find|stat|file|python3?|node|bash|sh|pytest)\\b[^\\n;|&]*${target}`
  );
  const shellExecPattern = new RegExp(`(^|\\s)(?:\\./|/app/)?${target}(?=$|[\\s;|&])`);
  return shellCommandSegments(command).some((segment) => {
    const accessText = stripSafeProtectedFindNameExclusions(segment, token);
    return readOrExecVerbPattern.test(accessText) || shellExecPattern.test(accessText);
  });
}

const SAFE_PROTECTED_FIND_NAME_EXCLUSION_TOKENS = new Set([
  "run-tests.sh",
  "test_*.py",
  "*_test.py",
  "test_*.sh",
  "*_test.sh",
  "conftest.py",
  "pytest.ini"
]);

function stripSafeProtectedFindNameExclusions(segment: string, token: string): string {
  const text = segment.trim();
  if (
    !SAFE_PROTECTED_FIND_NAME_EXCLUSION_TOKENS.has(token) ||
    !/^find\s+\.\s+/.test(text) ||
    !/(?:^|\s)-print\s*$/.test(text) ||
    (text.match(/(?:^|\s)-print(?=\s|$)/g)?.length ?? 0) !== 1 ||
    /(?:^|\s)(?:-o|-or|,|\\?\(|\\?\))(?=\s|$)/.test(text) ||
    /(?:^|\s)(?:!|-not)\s+(?:!|-not)(?=\s)/.test(text) ||
    /(?:^|\s)-(?:exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|ls|printf|prune|quit)(?=\s|$)/.test(text)
  ) {
    return segment;
  }
  const quotedToken = escapeRegExp(token);
  let excluded = false;
  const masked = text.replace(
    new RegExp(`(^|\\s)(?:!|-not)\\s+-name\\s+(["'])${quotedToken}\\2(?=\\s|$)`, "g"),
    (_clause, prefix: string) => {
      excluded = true;
      return prefix;
    }
  );
  return excluded ? masked : segment;
}

function commandLooksLikeProtectedPythonModuleUse(command: string, token: string): boolean {
  const moduleSource = protectedPythonModuleRegexSource(token);
  if (moduleSource === undefined) {
    return false;
  }
  const moduleBoundary = `(?:${moduleSource})(?=$|[^A-Za-z0-9_])`;
  const importPattern = new RegExp(
    `\\bimport\\s+(?:[A-Za-z_][A-Za-z0-9_]*\\s*,\\s*)*${moduleBoundary}(?:\\s+as\\s+[A-Za-z_][A-Za-z0-9_]*)?`
  );
  const fromPattern = new RegExp(`\\bfrom\\s+(?:${moduleSource})(?:\\.|\\s+)`);
  const dynamicImportPattern = new RegExp(
    `\\b(?:__import__|importlib\\.import_module)\\(\\s*['"](?:${moduleSource})(?:\\.[A-Za-z_][A-Za-z0-9_]*)?['"]`
  );
  const pythonModuleRunnerPattern = new RegExp(
    `\\bpython3?\\b[^\\n;|&]*\\s-m\\s+(?:${moduleSource})(?=$|[\\s;|&])`
  );
  return importPattern.test(command) ||
    fromPattern.test(command) ||
    dynamicImportPattern.test(command) ||
    pythonModuleRunnerPattern.test(command);
}

function protectedBareTestRunnerToken(command: string, readOnlyPathTokens: readonly string[]): string | undefined {
  const token = readOnlyPathTokens.includes("tests")
    ? "tests"
    : readOnlyPathTokens.find((candidate) => isRootTestGlobToken(candidate) || candidate === "run-tests.sh");
  if (token === undefined) {
    return undefined;
  }
  for (const segment of shellCommandSegments(command)) {
    if (!runsKnownTestRunner(segment)) {
      continue;
    }
    if (referencesScratchTestTarget(segment)) {
      continue;
    }
    return token;
  }
  return undefined;
}

function runsKnownTestRunner(segment: string): boolean {
  const normalized = segment.trim();
  return /^(?:env\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=[^\s]+\s+)*(?:python3?\s+-m\s+)?pytest(?:\s|$)/.test(normalized)
    || /^(?:env\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=[^\s]+\s+)*(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test(?:\s|$)/.test(normalized)
    || /^(?:env\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=[^\s]+\s+)*make\s+test(?:\s|$)/.test(normalized)
    || /^(?:env\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=[^\s]+\s+)*(?:tox|nox)(?:\s|$)/.test(normalized);
}

function referencesScratchTestTarget(segment: string): boolean {
  return /(?:^|[\s'"])(?:\/tmp\/|\/app\/_omega_work\/)/.test(segment);
}

function shellCommandSegments(command: string): string[] {
  return command.split(/(?:&&|\|\||[;\n|])/g).map((segment) => segment.trim()).filter(Boolean);
}

function isRootTestGlobToken(token: string): boolean {
  return token === "test_*.py" ||
    token === "*_test.py" ||
    token === "test_*.sh" ||
    token === "*_test.sh";
}

function rootTestGlobTargetRegexSource(token: string): string {
  const baseSource = pathTokenRegexSource(token.split("/").filter(Boolean).at(-1) ?? token);
  const literalSource = escapeRegExp(token);
  return `(?:` +
    `(^|[^A-Za-z0-9_./-])(?:\\./|/app/)?${baseSource}(?=$|[^A-Za-z0-9_./-])` +
    `|(^|[^A-Za-z0-9_./-])${literalSource}(?=$|[^A-Za-z0-9_./-])` +
    `)`;
}

function lineReferencesProtectedToken(line: string, token: string): boolean {
  if (token === "tests") {
    return lineReferencesProtectedTestsToken(line);
  }
  if (pathTokenPresent(line, token)) {
    return true;
  }
  const moduleSource = protectedPythonModuleRegexSource(token);
  if (moduleSource === undefined) {
    return false;
  }
  return new RegExp(`(^|[^A-Za-z0-9_./-])(?:${moduleSource})(?=$|[^A-Za-z0-9_./-])`).test(line);
}

function lineReferencesProtectedTestsToken(line: string): boolean {
  const text = String(line ?? "");
  const trimmed = text.trim();
  if (/^(?:\.\/|\/app\/)?tests(?:\/.*)?$/.test(trimmed)) {
    return true;
  }
  if (/['"]tests(?:\.[A-Za-z_][A-Za-z0-9_]*)*['"]/.test(text)) {
    return true;
  }
  return /(^|[\s'"(])(?:\.\/|\/app\/)tests(?:\/|$)/.test(text) ||
    /(^|[\s'"(])tests\/[^\s]+/.test(text) ||
    /(^|[^A-Za-z0-9_./-])tests\.[A-Za-z_][A-Za-z0-9_.]*(?=$|[^A-Za-z0-9_./-])/.test(text);
}

function protectedPythonModuleRegexSource(token: string): string | undefined {
  const base = token.split("/").filter(Boolean).at(-1) ?? token;
  if (base === "tests") {
    return "tests(?:\\.[A-Za-z_][A-Za-z0-9_]*)*";
  }
  if (!base.endsWith(".py")) {
    return undefined;
  }
  const stem = base.slice(0, -".py".length);
  if (!stem || stem.includes("-")) {
    return undefined;
  }
  return pathTokenRegexSource(stem);
}

function tokenTargetRegexSource(token: string): string {
  if (isRootTestGlobToken(token)) {
    return rootTestGlobTargetRegexSource(token);
  }
  const tokenSource = pathTokenRegexSource(token);
  const basename = token.split("/").filter(Boolean).at(-1) ?? token;
  const baseSource = pathTokenRegexSource(basename);
  return `(?:${tokenSource}|(?:\\./|/app/)?${baseSource})(?:[\\/][^\\s;|&]*)?`;
}

function pathTokenRegexSource(token: string): string {
  return escapeRegExp(token)
    .replace(/\\\*/g, "[A-Za-z0-9_.@+-]*")
    .replace(/\\\?/g, "[A-Za-z0-9_.@+-]");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function basename(value: string): string {
  return value.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    output.push(trimmed);
  }
  return output;
}
