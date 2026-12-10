import { agent, createOmega, createProviderFromModel, jsonObjectOutput } from "@omega/core";

export function atlasApp() {
  return createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [
      agent({
        name: "Atlas",
        instructions: "Name the capital of the country the user asks about.",
        model: "openai:gpt-4o-mini",
        output: jsonObjectOutput({ country: "string", capital: "string" }) // (1)
      })
    ]
  });
}

export async function main(question = "What is the capital of Portugal?") {
  const app = atlasApp();
  return (await app.runJson(question, { maxRepairs: 2 })).value; // (2)
}

if (process.argv[1] === import.meta.filename) console.log(await main());
