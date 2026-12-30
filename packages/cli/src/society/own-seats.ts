/**
 * Seats a team whose helpers were made from its roles: each role goes to its own helper, and no model is asked who fits
 * where. A role or a helper that is not in `seats`, as in a team that grew out of this one, is graded by core's local
 * scorer, never above a role's own helper.
 */
import {
  createCapabilityScorerProvider,
  type ModelProvider,
  type ModelRequest,
  scoreCapabilityFit,
} from "@omega/core";

/** The best grade; a helper that was not made for the role stays below it. */
const OWN_SEAT = 100;

/** The value of one line of core's question about a role and a helper. The goal before it is one line, so it cannot hold another. */
function lineOf(prompt: string, label: string): string {
  const mark = `\n${label}: `;
  const at = prompt.indexOf(mark);
  if (at < 0) return "";
  const from = at + mark.length;
  const end = prompt.indexOf("\n", from);
  return prompt.slice(from, end < 0 ? undefined : end).trim();
}

const oneLine = (text: string): string => text.replace(/\s+/gu, " ").trim();

function promptOf(request: ModelRequest): string {
  const content = request.messages[0]?.content;
  return typeof content === "string" ? content : "";
}

/** `seats`: the id of its own helper for each role name. */
export function createOwnSeatsProvider(seats: ReadonlyMap<string, string>): ModelProvider {
  const own = new Map([...seats].map(([role, id]) => [oneLine(role), oneLine(id)]));
  return {
    // It keeps the scorer's id: core then gives every role a helper of its own and counts no model call for the grades.
    ...createCapabilityScorerProvider(),
    async generate(request) {
      const prompt = promptOf(request);
      const role = lineOf(prompt, "ROLE");
      const id = lineOf(prompt, "CANDIDATE ID");
      if (own.get(role) === id)
        return {
          content: JSON.stringify({ fitScore: OWN_SEAT, rationale: "made for this role" }),
        };
      const { fitScore, rationale } = scoreCapabilityFit(
        { name: role, description: lineOf(prompt, "ROLE DESCRIPTION") },
        {
          id,
          name: lineOf(prompt, "CANDIDATE"),
          capabilities: lineOf(prompt, "CANDIDATE CAPABILITIES"),
        },
      );
      return {
        content: JSON.stringify({ fitScore: Math.min(fitScore, OWN_SEAT - 1), rationale }),
      };
    },
  };
}
