/**
 * Thin CLI wrapper over `@omega/core/society-coordination`'s headless {@link SocietyBoard}.
 *
 * Supplies CLI-specific display masking (`maskForDisplay`) and host-line attribution (`omegaWrote`)
 * while preserving 100% backward compatibility for all CLI callers and re-exporting all board
 * symbols and types from `@omega/core/society-coordination`.
 */
import {
  createSocietyBoard as createCoreSocietyBoard,
  POST_FINDING_TOOL,
  READ_FINDINGS_TOOL,
  READ_MESSAGES_TOOL,
  SEND_MESSAGE_TOOL,
  SOCIETY_BOARD_DIGEST_MAX_CHARS,
  TO_ALL,
  type SocietyBoard,
  type SocietyBoardFinding,
  type SocietyBoardFindingInput,
  type SocietyBoardInput,
  type SocietyBoardMessage,
  type SocietyBoardReadFindingsOptions,
  type SocietyBoardStreamNotification,
} from "@omega/core/society-coordination";
import { omegaWrote } from "../chat/request-lines.js";
import { maskForDisplay } from "../display-cut.js";
import { ownField } from "../own-fields.js";

export {
  POST_FINDING_TOOL,
  READ_FINDINGS_TOOL,
  READ_MESSAGES_TOOL,
  SEND_MESSAGE_TOOL,
  SOCIETY_BOARD_DIGEST_MAX_CHARS,
  TO_ALL,
  type SocietyBoard,
  type SocietyBoardFinding,
  type SocietyBoardFindingInput,
  type SocietyBoardInput,
  type SocietyBoardMessage,
  type SocietyBoardReadFindingsOptions,
  type SocietyBoardStreamNotification,
};

export function createSocietyBoard(input: SocietyBoardInput): SocietyBoard {
  const maskText = ownField(input, "maskText") ?? maskForDisplay;
  const markHostLine = ownField(input, "markHostLine") ?? omegaWrote;
  return createCoreSocietyBoard({
    ...input,
    maskText,
    markHostLine,
  });
}
