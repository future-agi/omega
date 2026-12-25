import { usesOwnAddress } from "../connect/own-address.js";

/**
 * OpenAI's models that end on 14 January 2027, with the one OpenAI names in their place
 * (developers.openai.com/api/docs/deprecations, read 2026-12-24). Studio wrote the third into agents of earlier versions.
 */
const ENDING = ["gpt-4.1", "gpt-4.1-mini", "gpt-4o-mini", "gpt-4o"];
const LAST_DAY = "2027-01-14";

/**
 * One line for each model of the project that OpenAI ends: the agent keeps it, and its file is the person's to change. A server at
 * an address of the person's own has its own models.
 */
export function endingModelLines(
  specs: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
): string[] {
  const ended = now.toISOString().slice(0, 10) >= LAST_DAY;
  return specs.flatMap((spec) => {
    const route = ["openai:", "openrouter:openai/"].find((prefix) => spec.startsWith(prefix));
    if (route === undefined || !ENDING.includes(spec.slice(route.length))) return [];
    if (route === "openai:" && usesOwnAddress("openai", env)) return [];
    return [
      `${ended ? `OpenAI ended ${spec} on 14 January 2027.` : `OpenAI ends ${spec} on 14 January 2027.`} Write another model in the agents that use it, for example ${route}gpt-6-luna.`,
    ];
  });
}
