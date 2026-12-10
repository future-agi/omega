// Recorded OpenAI replies for the MCP page's agent examples: the model saves a note through the
// imported MCP tool, then answers. No key and no network: the replay serves these to the real
// OpenAI provider code.
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange } from "@omega/core/testing";

export const NOTE = "The release is on Friday.";

/** The two model calls of minimal.ts: a notes_add_note call, then the answer. */
export const SAVE_NOTE = [
  replyExchange(
    MODELS.openai,
    { id: "01", toolCalls: [{ id: "call_1", name: "notes_add_note", arguments: { text: NOTE } }] },
    { tools: ["notes_add_note", "notes_list_notes", "notes_server_env"] }
  ),
  replyExchange(
    MODELS.openai,
    { id: "02", text: "Saved: the release is on Friday." },
    { toolResultIncludes: ["saved note 1"] }
  )
];

/**
 * The two model calls of two-servers.ts: one call to each server's add_note (the model sees the
 * dotted names with `_`), then the answer.
 */
export const SAVE_TO_BOTH = [
  replyExchange(
    MODELS.openai,
    {
      id: "11",
      toolCalls: [
        { id: "call_1", name: "notes_add_note", arguments: { text: NOTE } },
        { id: "call_2", name: "team_add_note", arguments: { text: NOTE } }
      ]
    },
    { tools: ["notes_add_note", "notes_list_notes", "notes_server_env", "team_add_note", "team_list_notes"] }
  ),
  replyExchange(
    MODELS.openai,
    { id: "12", text: "Saved in your notes and the team's." },
    { toolResultIncludes: ["saved note 1"] }
  )
];
