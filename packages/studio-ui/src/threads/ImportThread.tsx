// Open a chat that was saved as a file (chat-file.ts) as a new chat here: one concern. The sheet says how the file is made in the
// other Studio, takes it, and shows the chat's name, its agent and how much it holds. The confirm button ("Open in this project"
// on omega dev, "Open in this deployment" on omega serve) sends it to this server's `POST /studio/v1/threads/import` and opens
// the new chat: in Chat when its last turn is one of a chat, else on its Graph, which shows what each turn had saved.
// Nothing is sent before that button. Every refusal is one plain line; this server's 403 reads in the role's voice
// (refusedOnAttempt).

import { useRef, useState, type ReactElement } from "react";
import { StudioClientError, type StudioThreadImportRequest } from "@omega/studio-protocol/client";
import { chatTurnMessage } from "../chat/chat-turn.js";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { refusedOnAttempt, refusedReason } from "../connection/caller-may.js";
import { plural } from "../util/shared-guards.js";
import { CHAT_FILE_NOT_ONE, ChatFileRefusal, readChatFile } from "./chat-file.js";
import {
  IMPORT_THREAD_ABILITIES,
  ImportThreadFrame,
  type ImportThreadSheetProps,
} from "./ImportThreadLauncher.js";

export { ImportThreadAction } from "./ImportThreadAction.js";

export const IMPORT_HOW =
  "In the other Studio, open the chat's ⋯ menu and choose “Save as a file”. Then choose that file here.";

/** This server's refusal of a file it was given, in words about the file. */
export function importRefusedWords(error: unknown, entryId: string): string {
  if (error instanceof StudioClientError && error.code === "entry_not_found")
    return `This project has no agent named “${entryId}”, which the chat belongs to. Open the file in a Studio on the same project.`;
  return error instanceof Error ? error.message : String(error);
}

/** Whether the saved chat ends with a turn of Chat (a run of Graph with fields is none). */
export function endsInChat(chat: StudioThreadImportRequest): boolean {
  const state = chat.runs.at(-1)?.checkpoints.at(-1)?.state;
  return chatTurnMessage(state?.input) !== undefined;
}

export function ImportThreadSheet({
  close,
  navigate,
  onServe,
  importThread,
}: ImportThreadSheetProps): ReactElement {
  const [chat, setChat] = useState<StudioThreadImportRequest | undefined>();
  const [opening, setOpening] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  // Each file and each import gets a ticket; another file or closing makes an older answer stale.
  const ticket = useRef(0);
  const connection = useOptionalConnection()?.connection;
  const shut = () => {
    ticket.current++;
    close();
  };
  const choose = async (file: File | undefined) => {
    const mine = ++ticket.current;
    setProblem(undefined);
    setChat(undefined);
    if (file === undefined) return;
    try {
      const read = await readChatFile(file);
      if (mine === ticket.current) setChat(read);
    } catch (error) {
      if (mine === ticket.current)
        setProblem(error instanceof ChatFileRefusal ? error.message : CHAT_FILE_NOT_ONE);
    }
  };
  const open = async (request: StudioThreadImportRequest) => {
    const mine = ++ticket.current;
    setProblem(undefined);
    setOpening(true);
    try {
      const created = await importThread(request);
      if (mine !== ticket.current) return;
      close();
      navigate({
        kind: "thread",
        threadId: created.id,
        runId: created.lastRunId ?? undefined,
        ...(endsInChat(request) ? {} : { view: "graph" as const }),
        xray: 0,
      });
    } catch (error) {
      if (mine !== ticket.current) return;
      setOpening(false);
      // A 403 in the role's voice (caller-may.ts), as the rail's link says it: the first ability the list refuses, else a new chat.
      const info = connection?.info;
      const ability =
        IMPORT_THREAD_ABILITIES.find((each) => refusedReason(info, each) !== null) ??
        "threads:create";
      setProblem(
        refusedOnAttempt(error, ability, info) ?? importRefusedWords(error, request.entryId),
      );
    }
  };

  return (
    <ImportThreadFrame close={shut}>
      <p className="sheet-text" id="import-thread-how">
        {IMPORT_HOW}
      </p>
      <label className="field-label" htmlFor="import-thread-file">
        Saved chat
      </label>
      <input
        id="import-thread-file"
        type="file"
        accept=".json,application/json"
        aria-describedby="import-thread-how"
        disabled={opening}
        onChange={(event) => void choose(event.target.files?.[0])}
        data-testid="import-thread-file"
      />
      {chat !== undefined && (
        <p className="sheet-text" data-testid="import-thread-preview">
          {chat.name ?? "A chat without a name"} · {chat.entryId} ·{" "}
          {plural(chat.runs.length, "turn")}
        </p>
      )}
      {opening && (
        <p className="sheet-text" role="status">
          {onServe ? "Opening it in this deployment…" : "Opening it in this project…"}
        </p>
      )}
      {problem !== undefined && (
        <p className="form-problem" role="alert" data-testid="import-thread-problem">
          {problem}
        </p>
      )}
      <div className="sheet-actions">
        {chat !== undefined && !opening && (
          <button
            type="button"
            className="button"
            data-variant="primary"
            onClick={() => void open(chat)}
            data-testid="import-thread-confirm"
          >
            {onServe ? "Open in this deployment" : "Open in this project"}
          </button>
        )}
        <button
          type="button"
          className="button"
          data-variant="secondary"
          onClick={shut}
          data-testid="import-thread-cancel"
        >
          Cancel
        </button>
      </div>
    </ImportThreadFrame>
  );
}
