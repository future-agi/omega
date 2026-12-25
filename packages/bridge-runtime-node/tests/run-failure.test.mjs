// What a failed run says of its error, and what this process writes of it for the host's terminal or log.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { runFailure, tellFailure } from "../src/load-failure.mjs";
import { installTypeScriptResolution } from "../src/typescript-resolution.mjs";
import { api, put, request, run, startRuntime, workspace } from "./helpers.mjs";

const source = `export async function invoke({ input }, { signal }) {
  if (input === "odd") throw new Proxy(new Error("x"), { get() { throw new Error("no field can be read"); } });
  if (input === "wait") await new Promise((_, stop) => signal.addEventListener("abort", () => stop(signal.reason)));
  throw new RangeError("no policy for claim C-307", { cause: new Error("the table is empty") });
}
`;
const PLACE = "Agent execution failed: RangeError (src/agent.mjs:4)";

async function failed(t, errors, { input = "now", ...given } = {}) {
  const projectRoot = await workspace(t);
  await put(projectRoot, "src/agent.mjs", source);
  let written = "";
  const runtime = await startRuntime(t, {
    projectRoot,
    target: ["src/agent.mjs:invoke", ...(errors === undefined ? [] : [`--errors=${errors}`])],
    onError: (text) => {
      written += text;
    },
  });
  const frames = run(runtime, request({ input, ...given }));
  if (input === "wait") {
    let answer;
    do answer = await runtime.http(`${api}/runs/run-one/cancel`, { method: "POST" });
    while (answer.status !== 200 && answer.status !== 202);
  }
  const [frame] = await frames;
  await runtime.close();
  return { frame, written };
}

test("omega dev gets the whole error with its cause, and the run says where it is", async (t) => {
  const { frame, written } = await failed(t, "whole");
  assert.deepEqual(frame, {
    kind: "error",
    payload: {
      message: `${PLACE}. The whole error is in the terminal of omega dev.`,
      code: "callable_failed",
    },
  });
  assert.match(
    written,
    /^omega-bridge: run of agent failed: RangeError: no policy for claim C-307\n/,
  );
  assert.match(written, /agent\.mjs:4:\d+/);
  assert.match(written, /caused by Error: the table is empty\n/);
});

test("a server gets the kind and the place, and no word of the error", async (t) => {
  const { frame, written } = await failed(t, "short");
  assert.equal(frame.payload.message, `${PLACE}. To see the whole error, run it with omega dev.`);
  assert.equal(written, `omega-bridge: run of agent failed: ${PLACE}\n`);
});

test("nothing is written with the recording of contents off, or when the host says nothing", async (t) => {
  for (const [errors, contentLane] of [
    ["whole", false],
    ["short", false],
    [undefined, true],
  ]) {
    const { frame, written } = await failed(t, errors, { contentLane });
    assert.equal(frame.payload.message, PLACE);
    assert.equal(written, "");
  }
});

test("a run that somebody stops writes nothing", async (t) => {
  const { frame, written } = await failed(t, "whole", { input: "wait" });
  assert.deepEqual(frame, { kind: "cancelled", payload: {} });
  assert.equal(written, "");
});

test("a run whose error cannot be read at all still ends", async (t) => {
  const { frame } = await failed(t, "whole", { input: "odd" });
  assert.deepEqual(frame, {
    kind: "error",
    payload: { message: "Agent execution failed", code: "callable_failed" },
  });
});

test("an error's own fields stay out, and one that cannot be read keeps its line", () => {
  const given = { root: process.cwd(), entry: "agent", errors: "whole", contentLane: true };
  const refused = Object.assign(new Error("refused"), {
    config: { headers: { Authorization: "Bearer made-up-value" } },
  });
  const { log } = tellFailure(runFailure(refused), given);
  assert.match(log, /failed: Error: refused\n/);
  assert.doesNotMatch(log, /made-up-value/);
  const odd = Object.defineProperty(new Error("x"), "stack", {
    get() {
      throw new Error("no");
    },
  });
  assert.equal(
    tellFailure(runFailure(odd), given).log,
    "omega-bridge: run of agent failed: Agent execution failed: Error\n",
  );
  assert.deepEqual(tellFailure({ message: "Send an object." }, given), {
    message: "Send an object.",
  });
  assert.equal(tellFailure(runFailure(undefined), given).message, "Agent execution failed");
});

test("a TypeScript file is named with the line that stands in it", async (t) => {
  const root = await workspace(t);
  await put(
    root,
    "graph.ts",
    `import type { Server } from "node:http";

interface Claim {
  id: string;
}
enum Kind {
  Open,
}

export function fail(claim: Claim, server?: Server): never {
  throw new RangeError(claim.id + Kind.Open + String(server));
}
`,
  );
  installTypeScriptResolution(root);
  const { fail } = await import(pathToFileURL(join(root, "graph.ts")).href);
  const line =
    (await readFile(join(root, "graph.ts"), "utf8"))
      .split("\n")
      .findIndex((text) => text.includes("throw")) + 1;
  try {
    fail({ id: "C-307" });
  } catch (error) {
    const { message } = tellFailure(runFailure(error), { root, entry: "graph", contentLane: true });
    assert.equal(message, `Agent execution failed: RangeError (graph.ts:${line})`);
  }
});
