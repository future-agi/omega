#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

const DOCKER_BINARY = process.env.OMEGA_DOCKER_BIN || "docker";
const BASELINE_PROTOCOL = "omega-docker-residue-baseline/v1";
const EPHEMERAL_LABELS = [
  {
    key: "omega.terminal-bench.role",
    value: "executed-verifier",
    kinds: new Set(["container", "image", "network", "volume"])
  },
  {
    key: "com.futureagi.omega.executed-verifier",
    value: "true",
    kinds: new Set(["container"])
  },
  // Every managed container exec, service, and browser takeover carries this label.
  // This catches leaked managed workspaces even when no terminal-bench verifier was involved.
  {
    key: "omega.sandbox",
    value: "1",
    kinds: new Set(["container"])
  }
];
const RESOURCE_KINDS = [
  { kind: "container", listArgs: ["container", "ls", "--all"], identifierKey: "ID" },
  { kind: "image", listArgs: ["image", "ls", "--all"], identifierKey: "ID" },
  { kind: "network", listArgs: ["network", "ls"], identifierKey: "ID" },
  { kind: "volume", listArgs: ["volume", "ls"], identifierKey: "Name" }
];
const RESOURCE_KIND_SET = new Set(RESOURCE_KINDS.map((definition) => definition.kind));

function fail(message) {
  process.stderr.write(`Docker residue gate failed: ${message}\n`);
  process.exitCode = 1;
}

function parseArguments(argv) {
  if (argv.length === 0) return { mode: "check" };
  if (argv.length === 1 && argv[0] === "--ci") return { mode: "ci" };
  if (argv.length !== 2 || (argv[0] !== "--baseline" && argv[0] !== "--delta")) {
    throw new Error("Usage: check-docker-residue.mjs [--ci | --baseline <path> | --delta <path>].");
  }
  const baselinePath = argv[1];
  if (typeof baselinePath !== "string" || baselinePath.trim().length === 0 || baselinePath.includes("\0")) {
    throw new Error("Docker residue baseline path must be a non-empty path.");
  }
  return argv[0] === "--baseline"
    ? { mode: "baseline", baselinePath: path.resolve(baselinePath) }
    : { mode: "delta", baselinePath: path.resolve(baselinePath) };
}

function runDocker(args, operation) {
  const result = spawnSync(DOCKER_BINARY, args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true
  });
  if (result.error !== undefined || result.status !== 0) {
    if (operation === "availability check") {
      throw new Error(`Docker is unavailable (${DOCKER_BINARY}).`);
    }
    throw new Error(`Docker ${operation} failed closed.`);
  }
  return result.stdout;
}

function parseJsonLines(raw, operation) {
  const lines = raw.split("\n").filter((line) => line.trim() !== "");
  return lines.map((line) => {
    try {
      const value = JSON.parse(line);
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("expected an object");
      }
      return value;
    } catch {
      throw new Error(`Docker ${operation} returned malformed JSON.`);
    }
  });
}

function parseInspect(raw, operation) {
  try {
    const value = JSON.parse(raw);
    if (!Array.isArray(value) || value.some((entry) => entry === null || typeof entry !== "object" || Array.isArray(entry))) {
      throw new Error("expected an array of objects");
    }
    return value;
  } catch {
    throw new Error(`Docker ${operation} returned malformed JSON.`);
  }
}

function inspectResource(kind, identifier) {
  return parseInspect(
    runDocker([kind, "inspect", identifier], `${kind} inspect`),
    `${kind} inspect`
  );
}

function labelsFromInspection(resource) {
  const labels = resource?.Config?.Labels ?? resource?.Labels;
  if (labels === null || labels === undefined) return {};
  if (typeof labels !== "object" || Array.isArray(labels)) {
    throw new Error("Docker inspect returned malformed labels.");
  }
  return labels;
}

function isSafeIdentifier(value) {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:@/+\-]*$/.test(value);
}

function requiredIdentifier(value, operation) {
  if (!isSafeIdentifier(value)) {
    throw new Error(`Docker ${operation} returned an unsafe resource identifier.`);
  }
  return value;
}

function safeName(kind, resource) {
  const value = resource.Name ?? resource?.Config?.Image;
  if (typeof value !== "string") return undefined;
  const normalized = kind === "container" ? value.replace(/^\//, "") : value;
  return isSafeIdentifier(normalized) ? normalized : "<unavailable>";
}

function residueIdentity(resource) {
  return `${resource.kind}:${resource.id}`;
}

function findResidue() {
  runDocker(["version", "--format", "{{json .Server}}"], "availability check");
  const residue = [];
  const seen = new Set();

  for (const definition of RESOURCE_KINDS) {
    for (const marker of EPHEMERAL_LABELS) {
      if (!marker.kinds.has(definition.kind)) continue;
      const listOutput = runDocker(
        [...definition.listArgs, "--filter", `label=${marker.key}`, "--format", "{{json .}}"],
        `${definition.kind} list`
      );
      const listed = parseJsonLines(listOutput, `${definition.kind} list`);
      for (const row of listed) {
        const identifier = row[definition.identifierKey];
        if (typeof identifier !== "string" || identifier.trim() === "") {
          throw new Error(`Docker ${definition.kind} list returned malformed JSON.`);
        }
        for (const inspected of inspectResource(definition.kind, identifier)) {
          const labels = labelsFromInspection(inspected);
          if (labels[marker.key] !== marker.value) continue;
          const id = requiredIdentifier(inspected.Id ?? inspected.ID ?? identifier, `${definition.kind} inspect`);
          const resource = {
            kind: definition.kind,
            id,
            name: safeName(definition.kind, inspected),
            labelKeys: Object.keys(labels).sort()
          };
          const identity = residueIdentity(resource);
          if (seen.has(identity)) continue;
          seen.add(identity);
          residue.push(resource);
        }
      }
    }
  }
  return residue.sort((left, right) => residueIdentity(left).localeCompare(residueIdentity(right)));
}

function baselinePayload(residue) {
  return {
    protocol: BASELINE_PROTOCOL,
    resources: residue.map((resource) => ({ kind: resource.kind, id: resource.id }))
  };
}

function writeBaseline(baselinePath, residue) {
  const destination = path.resolve(baselinePath);
  mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
  const temporary = `${destination}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(baselinePayload(residue))}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, destination);
  } finally {
    try {
      unlinkSync(temporary);
    } catch {
      // The successful rename already consumed the temporary pathname.
    }
  }
}

function readBaseline(baselinePath) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(baselinePath, "utf8"));
  } catch {
    throw new Error("Docker residue baseline is missing or malformed.");
  }
  if (
    parsed === null || typeof parsed !== "object" || Array.isArray(parsed) ||
    parsed.protocol !== BASELINE_PROTOCOL || !Array.isArray(parsed.resources)
  ) {
    throw new Error("Docker residue baseline is missing or malformed.");
  }
  const identities = new Set();
  for (const resource of parsed.resources) {
    if (
      resource === null || typeof resource !== "object" || Array.isArray(resource) ||
      !RESOURCE_KIND_SET.has(resource.kind) || !isSafeIdentifier(resource.id)
    ) {
      throw new Error("Docker residue baseline is missing or malformed.");
    }
    identities.add(`${resource.kind}:${resource.id}`);
  }
  return identities;
}

function reportResidue(residue, prefix) {
  process.stderr.write(`${prefix}:\n`);
  for (const resource of residue) {
    const name = resource.name === undefined ? "" : ` name=${resource.name}`;
    process.stderr.write(`- ${resource.kind} id=${resource.id}${name} labels=${resource.labelKeys.join(",")}\n`);
  }
}

try {
  const options = parseArguments(process.argv.slice(2));
  const residue = findResidue();
  if (options.mode === "baseline") {
    writeBaseline(options.baselinePath, residue);
    process.stdout.write(`Docker residue baseline captured: ${residue.length} managed resource(s).\n`);
  } else {
    const baseline = options.mode === "delta" ? readBaseline(options.baselinePath) : undefined;
    const unexpected = baseline === undefined
      ? residue
      : residue.filter((resource) => !baseline.has(residueIdentity(resource)));
    if (unexpected.length === 0) {
      process.stdout.write(
        options.mode === "delta"
          ? "Docker residue delta check passed: no newly leaked managed Docker residue found.\n"
          : options.mode === "ci"
            ? "Docker CI zero-residue check passed: no managed Docker residue found.\n"
            : "Docker residue check passed: no ephemeral Docker residue found.\n"
      );
    } else {
      reportResidue(
        unexpected,
        options.mode === "delta"
          ? "Docker residue delta check found newly leaked managed Docker residue"
          : options.mode === "ci"
            ? "Docker CI zero-residue check found managed Docker residue"
            : "Docker residue check found ephemeral Docker residue"
      );
      process.exitCode = 1;
    }
  }
} catch (error) {
  fail(error instanceof Error ? error.message : "unknown Docker inspection failure.");
}
