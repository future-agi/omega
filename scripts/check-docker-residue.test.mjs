import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const checkerPath = fileURLToPath(new URL("./check-docker-residue.mjs", import.meta.url));

function temporaryDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), "omega-docker-residue-"));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  return directory;
}

function fakeDocker(t, fixture) {
  const binary = join(temporaryDirectory(t), "fake-docker.mjs");
  writeFileSync(binary, `#!/usr/bin/env node\nconst fixture = ${JSON.stringify(fixture)};\nconst args = process.argv.slice(2);\nconst key = args.join(" ");\nconst response = fixture[key] ?? fixture.default;\nif (response === undefined) process.exit(0);\nif (response.exitCode !== undefined) process.exit(response.exitCode);\nprocess.stdout.write(response.stdout ?? "");\n`);
  chmodSync(binary, 0o755);
  return binary;
}

function json(value) {
  return `${JSON.stringify(value)}\n`;
}

function commandFixtures(resources = {}) {
  const fixture = {
    "version --format {{json .Server}}": { stdout: json({ Version: "test" }) }
  };
  for (const [kind, listCommand, identifierKey] of [
    ["container", "container ls --all --filter label=omega.terminal-bench.role --format {{json .}}", "ID"],
    ["image", "image ls --all --filter label=omega.terminal-bench.role --format {{json .}}", "ID"],
    ["network", "network ls --filter label=omega.terminal-bench.role --format {{json .}}", "ID"],
    ["volume", "volume ls --filter label=omega.terminal-bench.role --format {{json .}}", "Name"]
  ]) {
    const entries = resources[kind] ?? [];
    fixture[listCommand] = { stdout: entries.map((entry) => json({ [identifierKey]: entry.listId })).join("") };
    for (const entry of entries) fixture[`${kind} inspect ${entry.listId}`] = { stdout: JSON.stringify([entry.inspect]) };
  }
  fixture["container ls --all --filter label=com.futureagi.omega.executed-verifier --format {{json .}}"] = {
    stdout: (resources.coreContainer ?? []).map((entry) => json({ ID: entry.listId })).join("")
  };
  for (const entry of resources.coreContainer ?? []) {
    fixture[`container inspect ${entry.listId}`] = { stdout: JSON.stringify([entry.inspect]) };
  }
  fixture["container ls --all --filter label=omega.sandbox --format {{json .}}"] = {
    stdout: (resources.managedContainer ?? []).map((entry) => json({ ID: entry.listId })).join("")
  };
  for (const entry of resources.managedContainer ?? []) {
    fixture[`container inspect ${entry.listId}`] = { stdout: JSON.stringify([entry.inspect]) };
  }
  return fixture;
}

function runChecker(binary, args = []) {
  return spawnSync(process.execPath, [checkerPath, ...args], {
    encoding: "utf8",
    env: { ...process.env, OMEGA_DOCKER_BIN: binary }
  });
}

test("passes when no labeled Docker resources exist", (t) => {
  const result = runChecker(fakeDocker(t, commandFixtures()));
  assert.equal(result.status, 0);
  assert.match(result.stdout, /no ephemeral Docker residue found/);
});

test("fails for labeled verifier residue across every Docker resource kind without label values", (t) => {
  const labelKey = "omega.terminal-bench.role";
  const result = runChecker(fakeDocker(t, commandFixtures({
    container: [{ listId: "container123", inspect: { Id: "container123", Name: "/verify-attempt", Config: { Labels: { [labelKey]: "executed-verifier", "private.token": "do-not-print" } } } }],
    image: [{ listId: "sha256:image123", inspect: { Id: "sha256:image123", Config: { Labels: { [labelKey]: "executed-verifier" } } } }],
    network: [{ listId: "network123", inspect: { Id: "network123", Name: "verify-staging", Labels: { [labelKey]: "executed-verifier" } } }],
    volume: [{ listId: "volume123", inspect: { Name: "volume123", Labels: { [labelKey]: "executed-verifier" } } }]
  })));
  assert.equal(result.status, 1);
  for (const kind of ["container", "image", "network", "volume"]) assert.match(result.stderr, new RegExp(`- ${kind} id=`));
  assert.match(result.stderr, /private\.token/);
  assert.doesNotMatch(result.stderr, /do-not-print|executed-verifier/);
});

test("fails for core executed-verifier containers and does not print ownership values", (t) => {
  const result = runChecker(fakeDocker(t, commandFixtures({
    coreContainer: [{
      listId: "coreverify123",
      inspect: {
        Id: "coreverify123",
        Name: "/omega-executed-verifier-private-value",
        Config: {
          Labels: {
            "com.futureagi.omega.executed-verifier": "true",
            "com.futureagi.omega.executed-verifier-attempt": "private-attempt-value"
          }
        }
      }
    }]
  })));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /container id=coreverify123/);
  assert.match(result.stderr, /com\.futureagi\.omega\.executed-verifier-attempt/);
  assert.doesNotMatch(result.stderr, /private-attempt-value/);
});

test("fails for managed omega.sandbox containers without printing ownership values", (t) => {
  const result = runChecker(fakeDocker(t, commandFixtures({
    managedContainer: [{
      listId: "managedsandbox123",
      inspect: {
        Id: "managedsandbox123",
        Name: "/omega-managed-private-name",
        Config: {
          Labels: {
            "omega.sandbox": "1",
            "omega.sandbox.workspace": "private-workspace",
            "omega.sandbox.ownership": "private-nonce"
          }
        }
      }
    }]
  })));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /container id=managedsandbox123/);
  assert.match(result.stderr, /omega\.sandbox\.ownership/);
  assert.doesNotMatch(result.stderr, /private-workspace|private-nonce/);
});

test("baseline/delta preserves pre-existing managed containers and fails only newly leaked resources", (t) => {
  const baselinePath = join(temporaryDirectory(t), "residue-baseline.json");
  const existing = {
    listId: "managed-existing",
    inspect: { Id: "managed-existing", Name: "/existing", Config: { Labels: { "omega.sandbox": "1" } } }
  };
  const leaked = {
    listId: "managed-leaked",
    inspect: { Id: "managed-leaked", Name: "/leaked", Config: { Labels: { "omega.sandbox": "1" } } }
  };
  const baseline = runChecker(
    fakeDocker(t, commandFixtures({ managedContainer: [existing] })),
    ["--baseline", baselinePath]
  );
  assert.equal(baseline.status, 0);
  assert.match(baseline.stdout, /baseline captured: 1/);

  const cleanDelta = runChecker(
    fakeDocker(t, commandFixtures({ managedContainer: [existing] })),
    ["--delta", baselinePath]
  );
  assert.equal(cleanDelta.status, 0);
  assert.match(cleanDelta.stdout, /no newly leaked managed Docker residue/);

  const leakedDelta = runChecker(
    fakeDocker(t, commandFixtures({ managedContainer: [existing, leaked] })),
    ["--delta", baselinePath]
  );
  assert.equal(leakedDelta.status, 1);
  assert.match(leakedDelta.stderr, /id=managed-leaked/);
  assert.doesNotMatch(leakedDelta.stderr, /id=managed-existing/);
});

test("CI zero-residue mode cannot be forged by mutating a writable local baseline", (t) => {
  const baselinePath = join(temporaryDirectory(t), "attacker-controlled-baseline.json");
  const leaked = {
    listId: "managed-ci-leak",
    inspect: {
      Id: "managed-ci-leak",
      Name: "/managed-ci-leak",
      Config: { Labels: { "omega.sandbox": "1", "omega.sandbox.launch": "private-launch" } }
    }
  };
  const captured = runChecker(fakeDocker(t, commandFixtures()), ["--baseline", baselinePath]);
  assert.equal(captured.status, 0);
  writeFileSync(baselinePath, JSON.stringify({
    protocol: "omega-docker-residue-baseline/v1",
    resources: [{ kind: "container", id: leaked.listId }]
  }));

  const result = runChecker(
    fakeDocker(t, commandFixtures({ managedContainer: [leaked] })),
    ["--ci"]
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /CI zero-residue check found managed Docker residue/);
  assert.match(result.stderr, /id=managed-ci-leak/);
});

test("CI zero-residue mode rejects a baseline path instead of consulting it", (t) => {
  const baselinePath = join(temporaryDirectory(t), "forged-baseline.json");
  writeFileSync(baselinePath, "{}\n");
  const result = runChecker(fakeDocker(t, commandFixtures()), ["--ci", baselinePath]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Usage: check-docker-residue/);
});

test("fails loudly when Docker is unavailable", (t) => {
  const result = runChecker(fakeDocker(t, {
    "version --format {{json .Server}}": { exitCode: 1 }
  }));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Docker is unavailable/);
});

test("fails closed on malformed structured Docker output", (t) => {
  const fixture = commandFixtures();
  fixture["container ls --all --filter label=omega.terminal-bench.role --format {{json .}}"] = { stdout: "not-json\n" };
  const result = runChecker(fakeDocker(t, fixture));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /container list returned malformed JSON/);
});

test("ignores foreign labels and non-ephemeral Omega workspaces", (t) => {
  const result = runChecker(fakeDocker(t, commandFixtures({
    container: [{ listId: "workspace123", inspect: { Id: "workspace123", Name: "/omega-workspace", Config: { Labels: { "omega.terminal-bench.role": "workspace", "foreign.role": "executed-verifier" } } } }],
    image: [{ listId: "sha256:foreign123", inspect: { Id: "sha256:foreign123", Config: { Labels: { "foreign.role": "executed-verifier" } } } }],
    coreContainer: [{ listId: "coreworkspace123", inspect: { Id: "coreworkspace123", Name: "/core-workspace", Config: { Labels: { "com.futureagi.omega.executed-verifier": "false" } } } }]
  })));
  assert.equal(result.status, 0);
  assert.match(result.stdout, /no ephemeral Docker residue found/);
});
