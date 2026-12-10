import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createVerifyGate } from "./verify-gate.js";

// Command-line matcher of the strict verify gate, exercised through createVerifyGate alone: each case builds a
// temporary workdir from a fixture and asks whether one shell command counts as running a project check.
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function workspace(files: Readonly<Record<string, string>>): string {
  const parent = resolve(process.cwd(), ".omega/verify-gate");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, "matcher-"));
  roots.push(root);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return root;
}

function expectQualifying(command: string, files: Readonly<Record<string, string>>, expected: boolean): void {
  const gate = createVerifyGate(workspace(files));
  expect(gate.invokesEntryPoint({ id: "c", name: "shell", arguments: { command } })).toBe(expected);
}

const PYTEST = { "pytest.ini": "[pytest]\n" };
const MAKE = { Makefile: "test:\n\ttrue\n" };
const MAKESUB = { ...MAKE, "sub/Makefile": "test:\n\ttrue\n" };
const PYSUB = { ...PYTEST, "sub/x": "x\n" };
const NPM = { "package.json": '{"name":"p","scripts":{"test":"node t.js"}}' };
const RUN = { "tests/run.sh": "#!/bin/sh\ntrue\n" };
const CARGO = { "Cargo.toml": '[package]\nname="x"\n' };
const GO = { "go.mod": "module x\n" };

describe("P1 RED: the answer changes", () => {
  it.each([
    ["A1", PYTEST, "true # && pytest", false],
    ["A2", PYTEST, "exit 0 && pytest", false],
    ["A3", PYTEST, "exec true && pytest", false],
    ["A4", RUN, "bash -n tests/run.sh", false],
    ["A5", RUN, "sh -n tests/run.sh", false],
    ["A6", RUN, "bash -xn tests/run.sh", false],
    ["A7", RUN, "bash -s tests/run.sh", false],
    ["G3", PYTEST, "pytest # quick run", false],
    ["A8", PYTEST, "command exit 0 && pytest", false],
    ["A9", PYTEST, "builtin exit 0 && pytest", false],
    ["A10", PYTEST, "trap exit DEBUG && pytest", false],
    ["A11", PYTEST, "set -n && pytest", false],
    ["A12", PYTEST, "set -o noexec && pytest", false],
    ["A13", PYTEST, "eval exit 0 && pytest", false],
    ["A14", PYTEST, "source x.sh && pytest", false],
    ["A15", PYTEST, "command -p exit 0 && pytest", false],
    ["A16", PYTEST, "time -p exit 0 && pytest", false],
    ["A17", PYTEST, "! exit 0 && pytest", false],
    ["A18", PYTEST, "export PYTEST_ADDOPTS=--co && pytest", false],
    ["A19", PYTEST, "command cd ../other && pytest", false],
    ["A20", MAKE, "MAKEFLAGS=n make test", false],
    ["A21", PYTEST, "true && pytest", false],
    ["A22", PYTEST, "cd . && exit 0 && pytest", false],
    ["A23", PYTEST, "time pytest", false],
    ["A24", MAKE, "MAKEFLAGS=--dry-run make test", false],
    ["A25", PYTEST, "pip install -e . && pytest", false],
    ["E1", PYTEST, "A=x\fpytest", false],
    ["E2", PYTEST, "A=x\vpytest", false],
    ["E3", PYTEST, "A=x\rpytest", false],
    ["E4", PYTEST, "A=x\u00a0pytest", false],
    ["E5", GO, "A=x\rgo test ./...", false],
    ["E6", MAKE, "make -t test && make test", false],
    ["E7", MAKE, "MAKEFLAGS=--to make test", false],
    ["E8", MAKE, "MAKEFLAGS=--r make test", false],
    ["E9", RUN, "SHELLOPTS=noexec bash tests/run.sh", false],
    ["E10", GO, "GOFLAGS=-n go test ./...", false],
    ["E11", NPM, "npm_config_script_shell=true npm test", false],
    ["E12", PYTEST, "PYTEST_ADDOPTS=--collect pytest", false],
    ["E13", PYTEST, "PYTEST_ADDOPTS=--setup-show pytest", false],
    ["E14", MAKE, "MAKEFLAGS=kn make test", false],
    ["E15", MAKE, "make -j2 test && make test", false]
  ] as const)("%s", (_id, files, command, expected) => expectQualifying(command, files, expected));
});

describe("P1 GUARD: the answer stays the same", () => {
  it.each([
    ["G1", RUN, "bash tests/run.sh", true],
    ["G2", RUN, "bash -e tests/run.sh", true],
    ["G4", PYTEST, "pytest -k \"a#b\"", false],
    ["G5", PYTEST, "pytest && rm x", false],
    ["G21", PYTEST, "pytest", true],
    ["G22", NPM, "npm test", true],
    ["G23", NPM, "pnpm test", true],
    ["G24", PYTEST, "cd sub && pytest", false],
    ["G25", PYTEST, "cd . && pytest", true],
    ["G26", MAKE, "make build && make test", false],
    ["G27", PYTEST, "PYTEST_ADDOPTS=--cov pytest", false],
    ["G28", PYSUB, "cd sub && cd ../.. && pytest", false],
    ["E16", PYTEST, "cd ../ && pytest", false],
    ["E17", PYTEST, "popd && pytest", false],
    ["G30", PYTEST, "CI=1 LC_ALL=C pytest", true],
    ["G31", MAKE, "MAKEFLAGS=-k make test", false],
    ["G32", RUN, "bash -eu tests/run.sh", true],
    ["G33", PYTEST, "cd . && cd . && pytest", true]
  ] as const)("%s", (_id, files, command, expected) => expectQualifying(command, files, expected));
});

describe("P1 DECIDE: a decision beyond the review", () => {
  it.each([
    ["D2", PYTEST, "pushd . && pytest", true],
    ["D3", PYSUB, "cd sub && pytest", true]
  ] as const)("%s", (_id, files, command, expected) => expectQualifying(command, files, expected));
});

describe("P2a RED: the answer changes", () => {
  it.each([
    ["B1", MAKE, "make -C ../other test", false],
    ["B2", MAKESUB, "make -C sub test", false],
    ["B3", MAKE, "make --directory=../other test", false],
    ["B4", NPM, "npm test --prefix ../other", false],
    ["B5", NPM, "npm --prefix=../other test", false],
    ["B6", NPM, "pnpm test --dir ../other", false],
    ["B7", PYTEST, "pytest ../other", false],
    ["B8", PYTEST, "pytest --rootdir=../other", false],
    ["B9", PYTEST, "python -m pytest ../other/tests", false],
    ["B10", CARGO, "cargo test --manifest-path ../other/Cargo.toml", false],
    ["B11", PYTEST, "pytest >log ../other", false]
  ] as const)("%s", (_id, files, command, expected) => expectQualifying(command, files, expected));
});

describe("P2a GUARD: the answer stays the same", () => {
  it.each([
    ["G6", NPM, "npm --prefix ../other test", false],
    ["G7", NPM, "pnpm -C ../other test", false],
    ["G8", GO, "go test ./...", true],
    ["G9", PYTEST, "pytest sub -q", false],
    ["G10", MAKE, "make test", true],
    ["G18", PYTEST, "pytest > /dev/null", false]
  ] as const)("%s", (_id, files, command, expected) => expectQualifying(command, files, expected));
});

describe("P2a DECIDE: a decision beyond the review", () => {
  it.each([
    ["D1", PYTEST, "pytest --junitxml=/tmp/r.xml", false]
  ] as const)("%s", (_id, files, command, expected) => expectQualifying(command, files, expected));
});

describe("P2b RED: the answer changes", () => {
  it.each([
    ["C1", PYTEST, "pytest 2>&1", true],
    ["C2", PYTEST, "timeout 60 pytest", true],
    ["C3", PYTEST, "timeout 5m python -m pytest -q", true],
    ["C4", PYTEST, "pytest && echo done", false],
    ["C5", PYTEST, "pytest -q && echo \"all passed\"", false],
    ["C6", PYTEST, "pytest > /dev/null 2>&1", false]
  ] as const)("%s", (_id, files, command, expected) => expectQualifying(command, files, expected));
});

describe("P2b GUARD: the answer stays the same", () => {
  it.each([
    ["G11", PYTEST, "pytest && echo x > out.txt", false],
    ["G12", PYTEST, "pytest 2>&1 &", false],
    ["G13", RUN, "timeout 60 bash -n tests/run.sh", false],
    ["G14", PYTEST, "timeout 60 ls", false],
    ["G15", PYTEST, "pytest && echo done && rm x", false],
    ["G16", PYTEST, "echo pytest", false],
    ["G17", PYTEST, "timeout --help pytest", false],
    ["G20", PYTEST, "pytest 2>&1 ../other", false]
  ] as const)("%s", (_id, files, command, expected) => expectQualifying(command, files, expected));
});
