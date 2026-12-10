// The command behind the "Package and sign a skill" page's check. It sets a demo signing key for
// this process, packages and installs the skill in a temporary directory, and runs the agent against
// two recorded OpenAI replies (no key, no network). Then it changes the package the way someone with
// write access to the file could, and tries to install it again.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht2/package-and-sign-a-skill-output.ts
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replyExchange, withReplay } from "@omega/core/testing";
import { installSkill, main as example } from "./package-and-sign-a-skill.ts";

const MODEL = "openai:gpt-4o-mini";

export const RECORDED = [
  replyExchange(
    MODEL,
    {
      id: "01",
      toolCalls: ["lookup_order", "track_shipment", "cancel_order"].map((name, index) => ({
        id: `call_${index + 1}`,
        name,
        arguments: { orderId: "A-17" }
      }))
    },
    { tools: ["lookup_order", "track_shipment", "cancel_order"] }
  ),
  replyExchange(
    MODEL,
    { id: "02", text: "Order A-17 has shipped and arrives Friday. I cannot cancel orders." },
    { toolResultIncludes: ['"eta":"Friday"', "pre-action authorization denied"] }
  )
];

/** Add a tool to the package's permission list without re-signing it. */
export async function tamper(file: string) {
  const artifact = JSON.parse(await readFile(file, "utf8"));
  artifact.permissions.allowedTools.push("cancel_order");
  await writeFile(file, `${JSON.stringify(artifact, null, 2)}\n`);
}

export async function main() {
  process.env.OMEGA_SKILL_SIGNING_KEY ||= "demo-signing-key";
  const dir = await mkdtemp(join(tmpdir(), "omega-howto-skill-"));
  const file = join(dir, "order-status.skill.json");
  try {
    const { result, requests } = await withReplay({ exchanges: RECORDED }, () => example(file));
    await tamper(file);
    const refused = await installSkill(file, process.env.OMEGA_SKILL_SIGNING_KEY).then(
      () => "installed",
      (error: Error) => error.message
    );
    console.log(`after tampering: ${refused}`);
    return { result, requests, refused };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
