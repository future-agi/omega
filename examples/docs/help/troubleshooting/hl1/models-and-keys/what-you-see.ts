// The command behind the "What you see" blocks of the SDK entries on the models-and-keys page: it
// runs the page's agent with one model string and prints the error the run rejects with.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> <case>
import { VERTEX_CREDENTIAL_ENV_KEYS } from "@omega/core";
import { withReplay, type ReplayFixture } from "@omega/core/testing";
import { main as runWith } from "./agent.ts";

/** OpenAI's 401 body for a request with no Authorization header (the vendor's wording can change). */
export const NO_KEY_REFUSAL = {
  error: {
    message:
      "You didn't provide an API key. You need to provide your API key in an Authorization header using Bearer auth " +
      "(i.e. Authorization: Bearer YOUR_KEY), or as the password field (with blank username) if you're accessing the " +
      "API from your browser and are prompted for a username. You can obtain an API key from " +
      "https://platform.openai.com/account/api-keys.",
    type: "invalid_request_error",
    param: null,
    code: null
  }
};

export const noKeyFixture: ReplayFixture = {
  exchanges: [
    {
      request: { method: "POST", url: "https://api.openai.com/v1/responses" },
      response: { status: 401, json: NO_KEY_REFUSAL }
    }
  ]
};

/** OpenAI's 401 body for a key it does not know (the vendor's wording can change). */
export const REFUSED_KEY_REFUSAL = {
  error: {
    message: "Incorrect API key provided. You can find your API key at https://platform.openai.com/account/api-keys.",
    type: "invalid_request_error",
    param: null,
    code: "invalid_api_key"
  }
};

export const refusedKeyFixture: ReplayFixture = {
  exchanges: [
    {
      request: { method: "POST", url: "https://api.openai.com/v1/responses" },
      response: { status: 401, json: REFUSED_KEY_REFUSAL }
    }
  ]
};

/** The model string each case runs the agent with. */
export const CASES = {
  typo: "olama:llama3.2",
  vertex: "vertex:gemini-3.5-flash",
  "bare-model": "gpt-4o-mini",
  "empty-model": "openai:",
  "missing-key": "openai:gpt-4o-mini",
  "refused-key": "openai:gpt-4o-mini"
} as const;

/** The message the run rejects with, exactly. */
export async function rejectionOf(name: string): Promise<string> {
  const model = CASES[name as keyof typeof CASES];
  if (model === undefined) throw new RangeError(`Unknown case ${name}. Cases: ${Object.keys(CASES).join(", ")}.`);
  // The vertex case needs the page to show the no-credentials error, whatever this machine exports.
  const saved = new Map(VERTEX_CREDENTIAL_ENV_KEYS.map((key) => [key, process.env[key]] as const));
  if (name === "vertex") for (const key of VERTEX_CREDENTIAL_ENV_KEYS) delete process.env[key];
  try {
    if (name === "missing-key") await withReplay(noKeyFixture, () => runWith(model));
    else if (name === "refused-key") {
      // A key is set, and the vendor does not know it: the message names the vendor and the vendor's reason.
      const savedKey = process.env.OPENAI_API_KEY;
      process.env.OPENAI_API_KEY = "sk-example-key-the-vendor-does-not-know";
      try {
        await withReplay(refusedKeyFixture, () => runWith(model));
      } finally {
        if (savedKey === undefined) delete process.env.OPENAI_API_KEY;
        else process.env.OPENAI_API_KEY = savedKey;
      }
    } else await runWith(model);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    for (const [key, value] of saved) if (value !== undefined) process.env[key] = value;
  }
  throw new Error(`The ${name} run did not fail.`);
}

/**
 * The message as the page shows it. The `typo` case shows the model as `<model>`, since the docs
 * show no model id that examples/docs/_shared/models.ts does not list.
 */
export async function main(name = "vertex"): Promise<string> {
  const message = await rejectionOf(name);
  return name === "typo" ? message.split(CASES.typo).join("olama:<model>") : message;
}

if (process.argv[1] === import.meta.filename) console.log(await main(process.argv[2]));
