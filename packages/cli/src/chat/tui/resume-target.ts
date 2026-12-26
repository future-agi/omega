/**
 * Typed `/resume <n|session-id>` — which saved session the user meant, decided once.
 *
 * One concern: turn what followed `/resume` into a session id from the SAME list the session picker
 * shows — `orderResumableSessions` of `controller.listSessions()`: sessions with a turn or a `/title`,
 * most recently active first, the current one last (TUI-B04 X31) — so `/resume 2` names the second
 * picker row. An exact session id resolves even when the picker leaves that session out (an empty
 * launch). Line mode numbers its own printed `/sessions` list (`orderedChatSessionIds`). Resolving
 * here, instead of letting the backend switch the session, is what lets the App reload the visible
 * transcript through the picker's path: the backend switch alone replaced the model history while the
 * screen kept showing the old conversation.
 *
 * Pure: list + text in, id or a one-line reason out.
 */

import { chatNamed } from "../resume-line.js";
import { orderResumableSessions, type ResumableSessionRow } from "../session-switch.js";

/** A listed session: the fields the picker's order reads (`ChatSessionSummary` satisfies it). */
export type ResumeTargetSession = ResumableSessionRow;

export type ResumeTargetResolution =
  | { readonly ok: true; readonly id: string; readonly current: boolean }
  | { readonly ok: false; readonly message: string };

export function resolveResumeTarget(sessions: readonly ResumeTargetSession[], target: string): ResumeTargetResolution {
  const { name: wanted, isQuoted } = chatNamed(target);
  if (!isQuoted && /^\d+$/.test(wanted)) {
    const numbered = orderResumableSessions(sessions);
    const index = Number.parseInt(wanted, 10);
    const picked = index >= 1 && index <= numbered.length ? numbered[index - 1] : undefined;
    if (picked === undefined) {
      return {
        ok: false,
        message: numbered.length === 0
          ? `no saved sessions to resume yet — /resume ${wanted} needs one (they are numbered most recent first in /sessions).`
          : `no session #${wanted} — there ${numbered.length === 1 ? "is 1 saved session" : `are ${numbered.length} saved sessions`} (most recent first). /sessions opens the list.`
      };
    }
    return { ok: true, id: picked.id, current: picked.current === true };
  }
  const exact = sessions.find((session) => session.id === wanted);
  if (exact !== undefined) {
    return { ok: true, id: exact.id, current: exact.current === true };
  }
  const shown = wanted.length > 60 ? `${wanted.slice(0, 60)}…` : wanted;
  return { ok: false, message: `no saved session "${shown}" in this project. /sessions lists them; /resume <n> picks by number.` };
}
