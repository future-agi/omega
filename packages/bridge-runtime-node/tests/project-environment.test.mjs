// What the Node bridge says of the keys and addresses that a project set itself: names and hosts, and nothing else of a value.
import assert from "node:assert/strict";
import test from "node:test";
import { ownEnvironment, setByProject } from "../src/project-environment.mjs";
import { put, requireRegistry, workspace } from "./helpers.mjs";

const values = {
  SYNTHETIC_API_KEY: "synthetic one",
  SYNTHETIC_BASE_URL: "https://me:synthetic@Gateway.example:8443/v1?key=synthetic",
  SYNTHETIC_ENDPOINT: "not an address",
  SYNTHETIC_PASSWORD: "synthetic two",
  OMEGA_SYNTHETIC_KEY: "synthetic",
  SYNTHETIC_TOKEN: "",
};

test("an entry names what its project set, and no value", async (t) => {
  assert.deepEqual(ownEnvironment(), {});
  const { discover } = await requireRegistry(),
    root = await workspace(t);
  await put(root, "package.json", '{"type":"module"}');
  await put(
    root,
    "node_modules/sdk/package.json",
    '{"name":"sdk","type":"module","exports":"./index.mjs"}',
  );
  await put(root, "node_modules/sdk/index.mjs", "export class NativeAgent {}\n");
  await put(
    root,
    "agent.mjs",
    `import { NativeAgent } from 'sdk';\nObject.assign(process.env, ${JSON.stringify(values)});\nexport const agent = new NativeAgent();\n`,
  );
  const adapter = {
    ADAPTER_ID: "sdk",
    IMPORT_ROOTS: ["sdk"],
    run: async function* () {},
    find: (module) => [
      {
        agent: module.agent,
        entry: {
          id: `${module.__name__}.agent`,
          label: "agent",
          framework: null,
          state: "replay",
          streams: [],
          interrupts: false,
          requiredEnv: [],
        },
      },
    ],
  };
  try {
    const own = [...(await discover(root, [adapter]))][0][1].entry.ownEnv;
    assert.deepEqual(own, {
      SYNTHETIC_API_KEY: null,
      SYNTHETIC_BASE_URL: "gateway.example",
      SYNTHETIC_ENDPOINT: null,
    });
    assert.doesNotMatch(JSON.stringify(own), /synthetic/);
    assert.equal(setByProject("SYNTHETIC_API_KEY"), true);
    assert.equal(setByProject("PATH"), false);
  } finally {
    for (const name of Object.keys(values)) delete process.env[name];
  }
});
