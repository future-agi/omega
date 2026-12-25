#!/usr/bin/env node

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { namedModules } from "./lib/module-specifiers.mjs";

const CLASSIFICATIONS = new Set(["framework", "managed", "mixed"]);
const DEPENDENCY_MAP_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies"
];
const DEPENDENCY_LIST_FIELDS = ["bundleDependencies", "bundledDependencies"];
const POLICY_FILENAME = "product-boundary.json";
const SOURCE_FILE_EXTENSIONS = new Set([".cjs", ".cts", ".js", ".jsx", ".mjs", ".mts", ".ts", ".tsx"]);
const IGNORED_SOURCE_DIRECTORIES = new Set([
  ".git",
  ".turbo",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "out",
  "playwright-report",
  "test-results"
]);
const WORKSPACE_SOURCE_DIRECTORIES = ["src", "e2e"];

class BoundaryConfigurationError extends Error {
  constructor(message) {
    super(message);
    this.name = "BoundaryConfigurationError";
  }
}

function readJson(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new BoundaryConfigurationError(`cannot read ${filePath}: ${detail}`);
  }
}

function normalizeRelativePath(value, label, { allowRoot = false } = {}) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new BoundaryConfigurationError(`${label} must be a non-empty relative path`);
  }

  const normalized = value.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, "") || ".";
  const segments = normalized.split("/");
  if (path.posix.isAbsolute(normalized) || segments.includes("..") || (!allowRoot && normalized === ".")) {
    throw new BoundaryConfigurationError(`${label} must stay inside the repository: ${JSON.stringify(value)}`);
  }
  return normalized;
}

function normalizePackageName(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new BoundaryConfigurationError(`${label} must be a non-empty package name`);
  }
  return value;
}

function normalizeGlobPattern(value, label) {
  const normalized = normalizeRelativePath(value, label);
  if (normalized.includes("[")) {
    throw new BoundaryConfigurationError(`${label} supports only *, **, and ? wildcards`);
  }
  return normalized;
}

function assertObject(value, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new BoundaryConfigurationError(`${label} must be an object`);
  }
}

function validatePolicy(rootDir, policy) {
  assertObject(policy, POLICY_FILENAME);
  if (policy.schemaVersion !== 1) {
    throw new BoundaryConfigurationError(`${POLICY_FILENAME} schemaVersion must be 1`);
  }
  if (policy.status !== "transitional" && policy.status !== "complete") {
    throw new BoundaryConfigurationError(`${POLICY_FILENAME} status must be "transitional" or "complete"`);
  }
  if (typeof policy.includeRootPackage !== "boolean") {
    throw new BoundaryConfigurationError(`${POLICY_FILENAME} includeRootPackage must be a boolean`);
  }

  const boundaryDocument = normalizeRelativePath(policy.boundaryDocument, "boundaryDocument");
  const boundaryDocumentPath = path.join(rootDir, boundaryDocument);
  if (!existsSync(boundaryDocumentPath) || !statSync(boundaryDocumentPath).isFile()) {
    throw new BoundaryConfigurationError(`boundaryDocument does not exist: ${boundaryDocument}`);
  }

  if (!Array.isArray(policy.workspacePackageRoots) || policy.workspacePackageRoots.length === 0) {
    throw new BoundaryConfigurationError(`${POLICY_FILENAME} workspacePackageRoots must be a non-empty array`);
  }
  const workspacePackageRoots = policy.workspacePackageRoots.map((entry, index) =>
    normalizeRelativePath(entry, `workspacePackageRoots[${index}]`)
  );
  if (new Set(workspacePackageRoots).size !== workspacePackageRoots.length) {
    throw new BoundaryConfigurationError(`${POLICY_FILENAME} workspacePackageRoots contains duplicates`);
  }

  const configuredPrivatePaths = policy.privatePaths ?? [];
  if (!Array.isArray(configuredPrivatePaths)) {
    throw new BoundaryConfigurationError(`${POLICY_FILENAME} privatePaths must be an array`);
  }
  const privatePaths = configuredPrivatePaths.map((entry, index) =>
    normalizeRelativePath(entry, `privatePaths[${index}]`)
  );
  if (new Set(privatePaths).size !== privatePaths.length) {
    throw new BoundaryConfigurationError(`${POLICY_FILENAME} privatePaths contains duplicates`);
  }

  const configuredPrivatePackageNames = policy.privatePackageNames ?? [];
  if (!Array.isArray(configuredPrivatePackageNames)) {
    throw new BoundaryConfigurationError(`${POLICY_FILENAME} privatePackageNames must be an array`);
  }
  const privatePackageNames = configuredPrivatePackageNames.map((entry, index) =>
    normalizePackageName(entry, `privatePackageNames[${index}]`)
  );
  if (new Set(privatePackageNames).size !== privatePackageNames.length) {
    throw new BoundaryConfigurationError(`${POLICY_FILENAME} privatePackageNames contains duplicates`);
  }

  const configuredSemanticPrivatePaths = policy.semanticPrivatePaths ?? [];
  if (!Array.isArray(configuredSemanticPrivatePaths)) {
    throw new BoundaryConfigurationError(`${POLICY_FILENAME} semanticPrivatePaths must be an array`);
  }
  const semanticPrivatePaths = configuredSemanticPrivatePaths.map((entry, index) => {
    assertObject(entry, `semanticPrivatePaths[${index}]`);
    if (typeof entry.name !== "string" || entry.name.trim() === "") {
      throw new BoundaryConfigurationError(`semanticPrivatePaths[${index}].name must be a non-empty string`);
    }
    if (!Array.isArray(entry.forbiddenPaths) || entry.forbiddenPaths.length === 0) {
      throw new BoundaryConfigurationError(`semanticPrivatePaths[${index}].forbiddenPaths must be a non-empty array`);
    }
    if (entry.allowedPaths !== undefined && !Array.isArray(entry.allowedPaths)) {
      throw new BoundaryConfigurationError(`semanticPrivatePaths[${index}].allowedPaths must be an array`);
    }
    return {
      name: entry.name,
      forbiddenPaths: entry.forbiddenPaths.map((pathPattern, pathIndex) =>
        normalizeGlobPattern(pathPattern, `semanticPrivatePaths[${index}].forbiddenPaths[${pathIndex}]`)
      ),
      allowedPaths: (entry.allowedPaths ?? []).map((pathPattern, pathIndex) =>
        normalizeGlobPattern(pathPattern, `semanticPrivatePaths[${index}].allowedPaths[${pathIndex}]`)
      )
    };
  });
  if (new Set(semanticPrivatePaths.map((entry) => entry.name)).size !== semanticPrivatePaths.length) {
    throw new BoundaryConfigurationError(`${POLICY_FILENAME} semanticPrivatePaths contains duplicate names`);
  }

  assertObject(policy.packSurface, "packSurface");
  if (!Array.isArray(policy.packSurface.forbiddenPaths) || policy.packSurface.forbiddenPaths.length === 0) {
    throw new BoundaryConfigurationError("packSurface.forbiddenPaths must be a non-empty array");
  }
  const forbiddenPaths = policy.packSurface.forbiddenPaths.map((entry, index) =>
    normalizeGlobPattern(entry, `packSurface.forbiddenPaths[${index}]`)
  );

  if (!Array.isArray(policy.packages) || policy.packages.length === 0) {
    throw new BoundaryConfigurationError(`${POLICY_FILENAME} packages must be a non-empty array`);
  }

  const packages = policy.packages.map((entry, index) => {
    assertObject(entry, `packages[${index}]`);
    const packagePath = normalizeRelativePath(entry.path, `packages[${index}].path`, { allowRoot: true });
    if (typeof entry.name !== "string" || entry.name.trim() === "") {
      throw new BoundaryConfigurationError(`packages[${index}].name must be a non-empty string`);
    }
    if (!CLASSIFICATIONS.has(entry.classification)) {
      throw new BoundaryConfigurationError(
        `packages[${index}].classification must be framework, managed, or mixed`
      );
    }
    if (entry.classification === "mixed" && (typeof entry.reason !== "string" || entry.reason.trim() === "")) {
      throw new BoundaryConfigurationError(`mixed package ${entry.name} must explain the remaining split in reason`);
    }
    return { ...entry, path: packagePath };
  });

  const paths = packages.map((entry) => entry.path);
  const names = packages.map((entry) => entry.name);
  if (new Set(paths).size !== paths.length) {
    throw new BoundaryConfigurationError(`${POLICY_FILENAME} contains duplicate package paths`);
  }
  if (new Set(names).size !== names.length) {
    throw new BoundaryConfigurationError(`${POLICY_FILENAME} contains duplicate package names`);
  }
  if (!packages.some((entry) => entry.classification === "framework")) {
    throw new BoundaryConfigurationError(`${POLICY_FILENAME} must classify at least one framework package`);
  }
  if (policy.status === "complete" && packages.some((entry) => entry.classification === "mixed")) {
    throw new BoundaryConfigurationError(`a complete boundary cannot contain mixed packages`);
  }

  return {
    ...policy,
    boundaryDocument,
    workspacePackageRoots,
    privatePaths,
    privatePackageNames,
    semanticPrivatePaths,
    packSurface: { forbiddenPaths },
    packages
  };
}

function readPackageManifest(rootDir, packagePath) {
  const manifestPath = path.join(rootDir, packagePath, "package.json");
  if (!existsSync(manifestPath)) return undefined;
  const manifest = readJson(manifestPath);
  assertObject(manifest, manifestPath);
  return { path: packagePath, manifestPath, manifest };
}

function discoverPackages(rootDir, policy) {
  const discovered = new Map();
  if (policy.includeRootPackage) {
    const rootPackage = readPackageManifest(rootDir, ".");
    if (!rootPackage) throw new BoundaryConfigurationError("includeRootPackage is true but package.json is missing");
    discovered.set(".", rootPackage);
  }

  for (const packageRoot of policy.workspacePackageRoots) {
    const absoluteRoot = path.join(rootDir, packageRoot);
    if (!existsSync(absoluteRoot) || !statSync(absoluteRoot).isDirectory()) {
      throw new BoundaryConfigurationError(`workspace package root does not exist: ${packageRoot}`);
    }
    for (const entry of readdirSync(absoluteRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const packagePath = path.posix.join(packageRoot, entry.name);
      const workspacePackage = readPackageManifest(rootDir, packagePath);
      if (workspacePackage) discovered.set(packagePath, workspacePackage);
    }
  }
  return discovered;
}

function validateClassificationCoverage(discovered, policy) {
  const violations = [];
  const policyByPath = new Map(policy.packages.map((entry) => [entry.path, entry]));

  for (const [packagePath, workspacePackage] of discovered) {
    if (isPrivatePath(packagePath, policy.privatePaths)) continue;
    const classification = policyByPath.get(packagePath);
    if (!classification) {
      violations.push({
        kind: "classification",
        message: `${packagePath}/package.json is an unclassified workspace package`
      });
      continue;
    }
    if (workspacePackage.manifest.name !== classification.name) {
      violations.push({
        kind: "classification",
        message: `${packagePath}/package.json is named ${JSON.stringify(workspacePackage.manifest.name)}, expected ${classification.name}`
      });
    }
  }

  for (const entry of policy.packages) {
    if (!discovered.has(entry.path)) {
      violations.push({
        kind: "classification",
        message: `${entry.path} (${entry.name}) is classified but is not a discovered workspace package`
      });
    }
  }
  return violations;
}

function isPrivatePath(candidatePath, privatePaths) {
  return privatePaths.some(
    (privatePath) => candidatePath === privatePath || candidatePath.startsWith(`${privatePath}/`)
  );
}

function checkPrivatePaths(rootDir, policy) {
  return policy.privatePaths
    .filter((privatePath) => existsSync(path.join(rootDir, privatePath)))
    .map((privatePath) => ({
      kind: "private-path",
      message: `public repository contains private path ${privatePath}; move it to the private product repository`
    }));
}

function checkSemanticPrivatePaths(rootDir, discovered, policy) {
  const violations = [];
  if (policy.semanticPrivatePaths.length === 0) return { violations, auditedFiles: 0 };

  const rules = policy.semanticPrivatePaths.map((rule) => ({
    ...rule,
    forbiddenPatterns: rule.forbiddenPaths.map((glob) => ({ glob, regex: globToRegExp(glob) })),
    allowedPatterns: rule.allowedPaths.map((glob) => ({ glob, regex: globToRegExp(glob) }))
  }));
  const files = [...discovered.keys()].flatMap((packagePath) =>
    collectWorkspaceSourceFiles(path.join(rootDir, packagePath))
  );
  for (const filePath of files) {
    const relativeFilePath = path.relative(rootDir, filePath).replaceAll(path.sep, "/");
    for (const rule of rules) {
      const forbiddenMatch = rule.forbiddenPatterns.find((pattern) => pattern.regex.test(relativeFilePath));
      if (!forbiddenMatch || rule.allowedPatterns.some((pattern) => pattern.regex.test(relativeFilePath))) continue;
      violations.push({
        kind: "semantic-private-path",
        message: `${relativeFilePath} is a private ${rule.name} path (matches ${JSON.stringify(forbiddenMatch.glob)}); move it to the private product repository`
      });
    }
  }
  return { violations, auditedFiles: files.length };
}

function declaredDependencies(workspacePackage) {
  const dependencies = [];
  for (const field of DEPENDENCY_MAP_FIELDS) {
    const value = workspacePackage.manifest[field];
    if (value === undefined) continue;
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new BoundaryConfigurationError(`${workspacePackage.manifestPath} ${field} must be an object`);
    }
    for (const name of Object.keys(value).sort()) dependencies.push({ field, name });
  }
  for (const field of DEPENDENCY_LIST_FIELDS) {
    const value = workspacePackage.manifest[field];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.some((name) => typeof name !== "string")) {
      throw new BoundaryConfigurationError(`${workspacePackage.manifestPath} ${field} must be an array of names`);
    }
    for (const name of [...value].sort()) dependencies.push({ field, name });
  }
  return dependencies;
}

function checkDependencyDirection(discovered, policy) {
  const violations = [];
  const transitionalEdges = [];
  const policyByPath = new Map(policy.packages.map((entry) => [entry.path, entry]));
  const policyByName = new Map(policy.packages.map((entry) => [entry.name, entry]));
  let checkedEdges = 0;

  for (const [packagePath, workspacePackage] of discovered) {
    const source = policyByPath.get(packagePath);
    if (!source) continue;
    for (const dependency of declaredDependencies(workspacePackage)) {
      const target = policyByName.get(dependency.name);
      if (!target) continue;
      checkedEdges += 1;
      if (source.classification === "framework" && target.classification === "managed") {
        violations.push({
          kind: "dependency-direction",
          message: `${source.name} (${packagePath}/package.json ${dependency.field}) depends on managed package ${target.name}`
        });
      } else if (source.classification === "framework" && target.classification === "mixed") {
        transitionalEdges.push({ source, target, field: dependency.field });
      }
    }
  }

  return { violations, transitionalEdges, checkedEdges };
}

function isForbiddenPrivatePackageSpecifier(specifier, privatePackageNames) {
  return privatePackageNames.some(
    (privatePackageName) => specifier === privatePackageName || specifier.startsWith(`${privatePackageName}/`)
  );
}

function checkPrivatePackageReferences(rootDir, discovered, policy, modulesOf) {
  const violations = [];
  if (policy.privatePackageNames.length === 0) return violations;

  const policyByPath = new Map(policy.packages.map((entry) => [entry.path, entry]));
  for (const [packagePath, workspacePackage] of discovered) {
    if (isPrivatePath(packagePath, policy.privatePaths)) continue;
    const source = policyByPath.get(packagePath);
    if (!source) continue;

    for (const dependency of declaredDependencies(workspacePackage)) {
      if (isForbiddenPrivatePackageSpecifier(dependency.name, policy.privatePackageNames)) {
        violations.push({
          kind: "private-dependency",
          message: `${source.name} (${packagePath}/package.json ${dependency.field}) depends on private package ${dependency.name}`
        });
      }
    }

    const workspacePackagePath = path.join(rootDir, packagePath);
    for (const sourceFile of collectWorkspaceSourceFiles(workspacePackagePath)) {
      const relativeSourceFile = path.relative(rootDir, sourceFile).replaceAll(path.sep, "/");
      for (const namedModule of modulesOf(sourceFile)) {
        const specifier = namedModule.specifier;
        if (isForbiddenPrivatePackageSpecifier(specifier, policy.privatePackageNames)) {
          violations.push({
            kind: "private-import",
            message: `${relativeSourceFile} imports private package ${specifier}`
          });
        }
      }
    }
  }
  return violations;
}

function isSourceFile(filePath) {
  return SOURCE_FILE_EXTENSIONS.has(path.extname(filePath));
}

function collectSourceFiles(directoryPath, sourceFiles = []) {
  for (const entry of readdirSync(directoryPath, { withFileTypes: true })) {
    const entryPath = path.join(directoryPath, entry.name);
    if (entry.isDirectory()) {
      if (!IGNORED_SOURCE_DIRECTORIES.has(entry.name)) collectSourceFiles(entryPath, sourceFiles);
    } else if (entry.isFile() && isSourceFile(entryPath)) {
      sourceFiles.push(entryPath);
    }
  }
  return sourceFiles;
}

function collectWorkspaceSourceFiles(workspacePackagePath) {
  const sourceFiles = [];
  for (const sourceDirectory of WORKSPACE_SOURCE_DIRECTORIES) {
    const sourceDirectoryPath = path.join(workspacePackagePath, sourceDirectory);
    if (existsSync(sourceDirectoryPath) && statSync(sourceDirectoryPath).isDirectory()) {
      collectSourceFiles(sourceDirectoryPath, sourceFiles);
    }
  }
  return sourceFiles;
}

/** The modules each source file names. Two checks ask for the same files, and each is parsed once. */
function moduleReader() {
  const read = new Map();
  return (filePath) => {
    if (!read.has(filePath)) read.set(filePath, namedModules(readFileSync(filePath, "utf8"), filePath));
    return read.get(filePath);
  };
}

function relativeSourceSpecifiers(modules) {
  return new Set(
    modules
      .map((namedModule) => namedModule.specifier)
      .filter((specifier) => specifier.startsWith("./") || specifier.startsWith("../"))
  );
}

function findWorkspacePackage(pathToCheck, workspacePackages) {
  return workspacePackages.find((workspacePackage) =>
    pathToCheck === workspacePackage.absolutePath || pathToCheck.startsWith(`${workspacePackage.absolutePath}${path.sep}`)
  );
}

function checkRelativeSourceImports(rootDir, discovered, modulesOf) {
  const violations = [];
  const workspacePackages = [...discovered.entries()]
    .filter(([packagePath]) => packagePath.startsWith("packages/") || packagePath.startsWith("apps/"))
    .map(([packagePath]) => ({ packagePath, absolutePath: path.join(rootDir, packagePath) }))
    .sort((left, right) => right.absolutePath.length - left.absolutePath.length);

  for (const sourcePackage of workspacePackages) {
    for (const sourceFile of collectWorkspaceSourceFiles(sourcePackage.absolutePath)) {
      const relativeSourceFile = path.relative(rootDir, sourceFile).replaceAll(path.sep, "/");
      for (const specifier of relativeSourceSpecifiers(modulesOf(sourceFile))) {
        const resolvedTarget = path.resolve(path.dirname(sourceFile), specifier.split(/[?#]/, 1)[0]);
        const targetPackage = findWorkspacePackage(resolvedTarget, workspacePackages);
        if (!targetPackage || targetPackage.packagePath === sourcePackage.packagePath) continue;

        violations.push({
          kind: "relative-source-import",
          message: `${relativeSourceFile} imports ${targetPackage.packagePath} through relative specifier ${JSON.stringify(specifier)}`
        });
      }
    }
  }
  return violations;
}

function globToRegExp(glob) {
  let expression = "^";
  for (let index = 0; index < glob.length; index += 1) {
    const character = glob[index];
    if (character === "*") {
      if (glob[index + 1] === "*") {
        index += 1;
        if (glob[index + 1] === "/") {
          index += 1;
          expression += "(?:.*/)?";
        } else {
          expression += ".*";
        }
      } else {
        expression += "[^/]*";
      }
    } else if (character === "?") {
      expression += "[^/]";
    } else {
      expression += character.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
    }
  }
  return new RegExp(`${expression}$`);
}

function npmPackSurfaces(rootDir, packages, npmCommand) {
  const packageArguments = packages.map((entry) => entry.path === "." ? "." : `./${entry.path}`);
  const result = spawnSync(
    npmCommand,
    ["pack", "--dry-run", "--json", "--ignore-scripts", ...packageArguments],
    {
      cwd: rootDir,
      encoding: "utf8",
      env: {
        ...process.env,
        NO_UPDATE_NOTIFIER: "1",
        npm_config_update_notifier: "false"
      },
      maxBuffer: 64 * 1024 * 1024
    }
  );

  if (result.error) throw new Error(result.error.message);
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || `npm exited ${result.status}`).trim();
    throw new Error(detail);
  }

  let output;
  try {
    output = JSON.parse(result.stdout);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`npm returned invalid JSON: ${detail}`);
  }
  if (!Array.isArray(output) || output.length !== packages.length) {
    throw new Error(`npm pack JSON returned ${Array.isArray(output) ? output.length : "no"} artifacts for ${packages.length} packages`);
  }

  const filesByPackage = new Map();
  for (const artifact of output) {
    if (artifact === null || typeof artifact !== "object" || typeof artifact.name !== "string" || !Array.isArray(artifact.files)) {
      throw new Error("npm pack JSON contained an invalid artifact");
    }
    if (filesByPackage.has(artifact.name)) throw new Error(`npm pack JSON returned ${artifact.name} more than once`);
    filesByPackage.set(artifact.name, artifact.files.map((entry) => {
      if (entry === null || typeof entry !== "object" || typeof entry.path !== "string") {
        throw new Error(`npm pack JSON for ${artifact.name} contained a file without a path`);
      }
      return entry.path.replaceAll("\\", "/").replace(/^package\//, "");
    }));
  }

  for (const entry of packages) {
    if (!filesByPackage.has(entry.name)) throw new Error(`npm pack JSON omitted ${entry.name}`);
  }
  return filesByPackage;
}

function checkPackSurfaces(rootDir, discovered, policy, npmCommand) {
  const violations = [];
  const patterns = policy.packSurface.forbiddenPaths.map((glob) => ({ glob, regex: globToRegExp(glob) }));
  const semanticRules = policy.semanticPrivatePaths.map((rule) => ({
    ...rule,
    forbiddenPatterns: rule.forbiddenPaths.map((glob) => ({ glob, regex: globToRegExp(glob) })),
    allowedPatterns: rule.allowedPaths.map((glob) => ({ glob, regex: globToRegExp(glob) }))
  }));
  const frameworkPackages = policy.packages.filter(
    (candidate) => candidate.classification === "framework" && discovered.has(candidate.path)
  );
  let auditedPackages = 0;
  let auditedFiles = 0;
  if (frameworkPackages.length === 0) return { violations, auditedPackages, auditedFiles };

  let filesByPackage;
  try {
    filesByPackage = npmPackSurfaces(rootDir, frameworkPackages, npmCommand);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    violations.push({
      kind: "pack-surface",
      message: `framework packages could not be audited with npm pack --dry-run: ${detail}`
    });
    return { violations, auditedPackages, auditedFiles };
  }

  for (const entry of frameworkPackages) {
    const packedFiles = filesByPackage.get(entry.name);
    auditedPackages += 1;
    auditedFiles += packedFiles.length;

    for (const packedPath of packedFiles) {
      const repositoryPath = entry.path === "." ? packedPath : `${entry.path}/${packedPath}`;
      const pathCandidates = [packedPath, repositoryPath];
      const sourcePathAlreadyAudited = WORKSPACE_SOURCE_DIRECTORIES.some(
        (sourceDirectory) => packedPath === sourceDirectory || packedPath.startsWith(`${sourceDirectory}/`)
      );
      const match = patterns.find((pattern) =>
        pathCandidates.some((candidate) => pattern.regex.test(candidate))
      );
      if (match) {
        violations.push({
          kind: "pack-surface",
          message: `${entry.name} packs forbidden managed path ${JSON.stringify(packedPath)} (matches ${JSON.stringify(match.glob)})`
        });
      }
      if (sourcePathAlreadyAudited) continue;
      for (const rule of semanticRules) {
        const forbiddenMatch = rule.forbiddenPatterns.find((pattern) =>
          pathCandidates.some((candidate) => pattern.regex.test(candidate))
        );
        const allowed = rule.allowedPatterns.some((pattern) =>
          pathCandidates.some((candidate) => pattern.regex.test(candidate))
        );
        if (!forbiddenMatch || allowed) continue;
        violations.push({
          kind: "pack-surface",
          message: `${entry.name} packs private ${rule.name} path ${JSON.stringify(packedPath)} (matches ${JSON.stringify(forbiddenMatch.glob)}); rebuild from clean output or move it to the private product repository`
        });
      }
    }
  }

  return { violations, auditedPackages, auditedFiles };
}

export function checkProductBoundary({ rootDir = process.cwd(), npmCommand = process.platform === "win32" ? "npm.cmd" : "npm" } = {}) {
  const absoluteRoot = path.resolve(rootDir);
  const policyPath = path.join(absoluteRoot, POLICY_FILENAME);
  if (!existsSync(policyPath)) {
    throw new BoundaryConfigurationError(`${POLICY_FILENAME} is missing from ${absoluteRoot}`);
  }

  const policy = validatePolicy(absoluteRoot, readJson(policyPath));
  const discovered = discoverPackages(absoluteRoot, policy);
  const coverageViolations = validateClassificationCoverage(discovered, policy);
  if (coverageViolations.length > 0) {
    return {
      ok: false,
      rootDir: absoluteRoot,
      policy,
      violations: coverageViolations,
      counts: undefined,
      dependencyEdges: 0,
      transitionalEdges: [],
      auditedPackages: 0,
      auditedFiles: 0
    };
  }

  const privatePathViolations = checkPrivatePaths(absoluteRoot, policy);
  const semanticPrivatePathResult = checkSemanticPrivatePaths(absoluteRoot, discovered, policy);
  const dependencyResult = checkDependencyDirection(discovered, policy);
  const modulesOf = moduleReader();
  const privatePackageReferenceViolations = checkPrivatePackageReferences(absoluteRoot, discovered, policy, modulesOf);
  const packResult = checkPackSurfaces(absoluteRoot, discovered, policy, npmCommand);
  const relativeSourceImportViolations = checkRelativeSourceImports(absoluteRoot, discovered, modulesOf);
  const violations = [
    ...privatePathViolations,
    ...semanticPrivatePathResult.violations,
    ...dependencyResult.violations,
    ...privatePackageReferenceViolations,
    ...packResult.violations,
    ...relativeSourceImportViolations
  ];
  const counts = Object.fromEntries(
    [...CLASSIFICATIONS].map((classification) => [
      classification,
      policy.packages.filter((entry) => entry.classification === classification).length
    ])
  );

  return {
    ok: violations.length === 0,
    rootDir: absoluteRoot,
    policy,
    violations,
    counts,
    dependencyEdges: dependencyResult.checkedEdges,
    transitionalEdges: dependencyResult.transitionalEdges,
    auditedPackages: packResult.auditedPackages,
    auditedFiles: packResult.auditedFiles,
    semanticAuditedFiles: semanticPrivatePathResult.auditedFiles
  };
}

export function formatReport(report) {
  if (!report.ok) {
    const noun = report.violations.length === 1 ? "violation" : "violations";
    return [
      `product-boundary: FAIL (${report.violations.length} ${noun})`,
      ...report.violations.map((violation) => `  - [${violation.kind}] ${violation.message}`)
    ].join("\n");
  }

  const mixedPackages = report.policy.packages.filter((entry) => entry.classification === "mixed");
  const lines = [
    `product-boundary: PASS (${report.policy.packages.length} classified packages)`,
    `  classifications: ${report.counts.framework} framework, ${report.counts.managed} managed, ${report.counts.mixed} mixed`,
    `  dependency edges checked: ${report.dependencyEdges}`,
    `  framework pack surfaces: ${report.auditedPackages} packages, ${report.auditedFiles} files`,
    `  semantic private paths: ${report.semanticAuditedFiles} files checked`,
    `  boundary status: ${report.policy.status}`
  ];

  if (mixedPackages.length > 0) {
    lines.push(`  structural split remaining: ${mixedPackages.length} mixed packages are not OSS-pack eligible`);
    for (const entry of mixedPackages) lines.push(`    - ${entry.name} (${entry.path}): ${entry.reason}`);
  }
  if (report.transitionalEdges.length > 0) {
    lines.push(`  transitional framework-to-mixed edges: ${report.transitionalEdges.length}`);
  }
  return lines.join("\n");
}

function parseArguments(argv) {
  let rootDir = process.cwd();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--root") {
      const value = argv[index + 1];
      if (!value) throw new BoundaryConfigurationError("--root requires a path");
      rootDir = value;
      index += 1;
    } else if (argument === "--help" || argument === "-h") {
      return { help: true, rootDir };
    } else {
      throw new BoundaryConfigurationError(`unknown argument: ${argument}`);
    }
  }
  return { help: false, rootDir };
}

function runCli() {
  try {
    const options = parseArguments(process.argv.slice(2));
    if (options.help) {
      console.log("Usage: node scripts/check-product-boundary.mjs [--root <repository>]");
      return;
    }
    const report = checkProductBoundary({ rootDir: options.rootDir });
    const output = formatReport(report);
    if (report.ok) console.log(output);
    else {
      console.error(output);
      process.exitCode = 1;
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`product-boundary: FAIL (configuration)\n  - ${detail}`);
    process.exitCode = 1;
  }
}

const entryPoint = process.argv[1] ? path.resolve(process.argv[1]) : undefined;
if (entryPoint === fileURLToPath(import.meta.url)) runCli();
