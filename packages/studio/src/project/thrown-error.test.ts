// What a person reads when the project's own code stopped while Studio loaded it: the kind, the place and one step. The error's own
// text is never there, whatever the code threw.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAgentSpec } from "@omega/core";
import { StudioProtocolError } from "@omega/studio-protocol";
import { agentEntryKind } from "./kinds/agent.js";
import { StudioEntryLoadFailure } from "./kinds/kind.js";
import { parseDeclaredGraph, selectApp } from "./kinds/workflow.js";
import { entryLoadError, importLoadError } from "./module-errors.js";
import { sourceLine, syntaxWords } from "./thrown-error.js";

const VALUE = "made-up-value-7f3a";
let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-thrown-")));
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "src/db.ts"), "one\ntwo\n");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
/** The error as code of the project throws it: with its place on the stack. */
const thrown = <E extends Error>(error: E, line = 2): E => {
  error.stack = `${error.name}: ${error.message}\n    at connect (file://${root}/node_modules/pg/index.js:9:1)\n    at file://${root}/src/db.ts:${line}:7`;
  return error;
};
const entry = () => ({ id: "desk", module: "./desk.ts", root });
const said = (error: unknown) => importLoadError(error, entry());
const RUN = "To see the whole error, run `node ./desk.ts`. Repair the cause and save the file.";

describe("an error that the project's code threw while it was loaded", () => {
  it("is told by its kind, its place and one step", () => {
    expect(said(thrown(new TypeError(`no such account ${VALUE}`)))).toEqual({
      code: "module_failed",
      message: 'Entry "desk": importing ./desk.ts failed: TypeError (./src/db.ts:2)',
      hint: `Line 2 of ./src/db.ts stopped it. ${RUN}`,
    });
  });

  it("is told by what the system, Node or a provider calls the fault", () => {
    const words = (error: Error) => said(thrown(error)).message.split("failed: ")[1];
    const refused = Object.assign(new Error(VALUE), { code: "ECONNREFUSED" });
    expect(words(refused)).toBe("Error: ECONNREFUSED (./src/db.ts:2)");
    expect(words(new Error(VALUE, { cause: refused }))).toBe("Error: ECONNREFUSED (./src/db.ts:2)");
    expect(words(Object.assign(new TypeError(VALUE), { code: "ERR_INVALID_URL" }))).toBe(
      "TypeError: ERR_INVALID_URL (./src/db.ts:2)",
    );
    expect(words(Object.assign(new Error(VALUE), { status: 401 }))).toBe(
      "Error: status 401 (./src/db.ts:2)",
    );
    expect(words(Object.assign(new Error(VALUE), { code: VALUE, status: VALUE }))).toBe(
      "Error (./src/db.ts:2)",
    );
  });

  it("says where a text that the code read is no JSON, without a piece of it", () => {
    let error: unknown;
    try {
      JSON.parse(`{ "password": ${VALUE} }`);
    } catch (caught) {
      error = caught;
    }
    const { message } = said(thrown(error as Error));
    expect(message).toMatch(
      /failed: SyntaxError: JSON Unexpected character.* \(\.\/src\/db\.ts:2\)$/,
    );
    expect(message).not.toContain("made");
  });

  it("names the key that is missing, and where to give it", () => {
    vi.stubEnv("OMEGA_DEPLOY_NAME", "");
    const error = thrown(new Error(`DESK_API_KEY is missing for ${VALUE}`));
    expect(said(error).hint).toBe(
      "./src/db.ts line 2 needs DESK_API_KEY. Set it in the shell where you start omega, and start omega again.",
    );
    vi.stubEnv("OMEGA_DEPLOY_NAME", "desk");
    expect(said(error).hint).toBe(
      "./src/db.ts line 2 needs DESK_API_KEY. Give it to the deployment with omega deploy --secret DESK_API_KEY.",
    );
    vi.stubEnv("DESK_API_KEY", "set");
    expect(said(error).hint).toBe(`Line 2 of ./src/db.ts stopped it. ${RUN}`);
  });

  it("holds for anything that can be thrown", () => {
    const getter = new Error("x");
    for (const name of ["message", "name", "stack", "code", "cause"]) {
      Object.defineProperty(getter, name, {
        get() {
          throw new Error(VALUE);
        },
      });
    }
    const plain = { code: "module_failed", hint: RUN };
    const without = 'Entry "desk": importing ./desk.ts failed: Error';
    for (const error of [
      VALUE,
      undefined,
      null,
      { message: VALUE, name: VALUE, stack: VALUE, toString: () => VALUE },
      Object.assign(new Error(VALUE), { name: VALUE, stack: VALUE }),
      Object.assign(new Error(VALUE), { stack: `x\n${root}/${VALUE}.ts:1` }),
      getter,
    ]) {
      expect(said(error)).toEqual({ ...plain, message: without });
    }
  });

  it("puts a file name with a space in quotes in the command", () => {
    const error = importLoadError(new Error(VALUE), { ...entry(), module: "./my desk.mjs" });
    expect(error.hint).toContain("run `node './my desk.mjs'`.");
    const odd = importLoadError(new Error(VALUE), { ...entry(), module: "./it's $(id).mjs" });
    expect(odd.hint).toContain(String.raw`run ${"`"}node './it'\''s $(id).mjs'${"`"}.`);
  });

  it("takes no path out of the error's text for the place", () => {
    const place = (stack: string, at = root) =>
      sourceLine(Object.assign(new Error("x"), { stack }), at);
    for (const line of [
      `C:\\Users\\${VALUE}\\a.js:12:3`,
      `/srv/${VALUE}/a.js:1:1`,
      `${root}/gone.js:2:2`,
    ]) {
      expect(place(`Error: refused:\n    at ${line}\n    at file://${root}/src/db.ts:2:7`)).toBe(
        "./src/db.ts:2",
      );
      expect(place(`Error: refused:\n    at ${line}`)).toBeUndefined();
    }
    // A project on Windows: another drive is not in it.
    const windows = "C:\\work\\desk";
    expect(place(`Error: x\n    at D:\\${VALUE}\\a.js:7:1`, windows)).toBeUndefined();
    expect(place(`Error: x\n    at C:\\work\\${VALUE}\\a.js:7:1`, windows)).toBeUndefined();
    expect(place(`Error: x\n    at ${windows}\\src\\a.js:7:1`, windows)).toBe("./src/a.js:7");
  });

  it("does not take an error of the protocol's class for one of ours", () => {
    const error = new StudioProtocolError("invalid_run", VALUE, 400);
    expect(said(error).message).toBe(
      'Entry "desk": importing ./desk.ts failed: StudioProtocolError: status 400',
    );
    expect(() =>
      selectApp(() => {
        throw error;
      }, "./desk.ts#desk"),
    ).toThrow(/it threw \(\.\/desk\.ts#desk\): StudioProtocolError: status 400$/);
    expect(() =>
      parseDeclaredGraph(
        { id: "w", name: "W", nodes: [], edges: [], color: "red" },
        "./desk.ts#desk",
      ),
    ).toThrow(/^\.\/desk\.ts#desk is not a valid workflow graph: \S/);
  });

  it("gives a step for a fault that Node names by a code alone", () => {
    const folder = Object.assign(new Error(`Directory import '${root}/src' is not supported`), {
      code: "ERR_UNSUPPORTED_DIR_IMPORT",
    });
    expect(said(folder)).toMatchObject({
      message: 'Entry "desk": importing ./desk.ts failed: Error: ERR_UNSUPPORTED_DIR_IMPORT',
      hint: expect.stringMatching(/^An import names a folder\./),
    });
  });
});

describe("a syntax error", () => {
  it("keeps the parser's sentence, without a word of the source", () => {
    const words = (message: string) => syntaxWords(new SyntaxError(message));
    expect(words("Unexpected identifier 'hunter2'")).toBe("Unexpected identifier");
    expect(words("Unexpected token '}'")).toBe("Unexpected token '}'");
    expect(words("Unexpected token 'export'")).toBe("Unexpected token 'export'");
    expect(words("Expected ',', got 'hunter2'")).toBe("Expected ','");
    expect(words("missing ) after argument list")).toBe("missing ) after argument list");
    expect(words("Invalid regular expression: /(hunter2/: Unterminated group")).toBe(
      "Invalid regular expression",
    );
    expect(words("Identifier 'hunter2' has already been declared")).toBe(
      "Identifier has already been declared",
    );
    expect(words("TypeScript enum is not supported in strip-only mode")).toBe(
      "TypeScript enum is not supported in strip-only mode",
    );
    const linked = "The requested module './tools.ts' does not provide an export named 'desk'";
    expect(words(linked)).toBe(linked);
  });

  it("gives nothing for a sentence that no parser says", () => {
    for (const message of [
      `Unexpected ${VALUE}`,
      "Unexpected hunter2",
      "Bad password: opensesame",
    ]) {
      expect(syntaxWords(new SyntaxError(message))).toBe("");
    }
    expect(said(thrown(new SyntaxError(`Unexpected ${VALUE}`))).message).toBe(
      'Entry "desk": importing ./desk.ts failed: SyntaxError (./src/db.ts:2)',
    );
  });
});

describe("a definition that Omega's own check refuses", () => {
  const wrong = (): Error => {
    try {
      parseAgentSpec({ id: "desk", name: "Desk", model: "", instructions: "x" });
    } catch (error) {
      return error as Error;
    }
    throw new Error("the check took it");
  };

  it("keeps the words of the check, while the module loads and afterwards", () => {
    const words = /Invalid AgentSpec: \$\.model: \S/;
    expect(said(wrong()).message).toMatch(words);
    expect(entryLoadError(wrong(), entry()).message).toMatch(words);
    expect(() =>
      agentEntryKind.load(
        { id: "desk", name: "Desk", model: "", instructions: "x" },
        { module: {}, where: "./desk.ts#desk", baseDir: root },
      ),
    ).toThrow(/^\.\/desk\.ts#desk is not a valid agent: Invalid AgentSpec: \$\.model: \S/);
  });

  it("is known by its whole first line, and only its reasons are kept", () => {
    const text = (message: string) => said(thrown(new Error(message))).message.split("failed: ")[1];
    expect(text(`Invalid AgentSpec:\n$.id: missing\n${VALUE}`)).toBe(
      "Error: Invalid AgentSpec: $.id: missing",
    );
    expect(text(`Invalid AgentSpec: ${VALUE}\n$.id: ${VALUE}`)).toBe("Error (./src/db.ts:2)");
  });

  it("names the agent of a wrong askPolicy only by what can be an id", () => {
    const policy = (agentId: unknown) =>
      said(Object.assign(new Error(VALUE), { name: "InvalidAskPolicyError", agentId })).message;
    expect(policy("desk")).toContain(
      'failed: InvalidAskPolicyError: Agent "desk": askPolicy must be an object or left out.',
    );
    for (const id of [`${VALUE} and more`, undefined, { toString: () => VALUE }]) {
      expect(policy(id)).toContain(
        "failed: InvalidAskPolicyError: An agent's askPolicy must be an object or left out.",
      );
    }
  });
});

describe("code of the project that runs after its module was imported", () => {
  const stops = () => {
    throw thrown(new Error(VALUE));
  };

  it("an app function, and a field of an agent that is read, are told in the same way", () => {
    const app = () => selectApp(stops, "./desk.ts#desk", root);
    expect(app).toThrow(/it threw \(\.\/desk\.ts#desk\): Error \(\.\/src\/db\.ts:2\)$/);
    const agent = {
      id: "desk",
      name: "Desk",
      model: "echo",
      instructions: "x",
      get tools() {
        return stops();
      },
    };
    let failure: unknown;
    try {
      agentEntryKind.load(agent, { module: {}, where: "./desk.ts#desk", baseDir: root });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(StudioEntryLoadFailure);
    expect((failure as StudioEntryLoadFailure).loadError).toEqual({
      code: "invalid_entry",
      message: "./desk.ts#desk is not a valid agent: Error (./src/db.ts:2)",
      hint: "Line 2 of ./src/db.ts stopped it. Repair the cause and save the file.",
    });
  });
});
