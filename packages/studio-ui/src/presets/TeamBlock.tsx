// The entry's team, in the assistants sheet: each agent the entry carries is a row, "Reviewer · on the team" or a button that puts it
// there (StudioClient.addTeamMember). The entries are read when the block is opened, so opening the sheet reads nothing more. The server's receipt stays on the row; the line under the rows is the same add for a terminal in the project's folder: it names this server and the file with its key.

import { useEffect, useState, type ReactElement } from "react";
import type { StudioEntryAgent } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { refusedOnAttempt, useCallerRefusal } from "../connection/caller-may.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import { STUDIO_KEY_FILE } from "../connection/key-facts-copy.js";

export function TeamBlock({ entryId }: { readonly entryId: string }): ReactElement | null {
  const { connection, epoch } = useConnection();
  const refused = useCallerRefusal("team:add");
  const [agents, setAgents] = useState<readonly StudioEntryAgent[]>([]);
  const [receipts, setReceipts] = useState<ReadonlyMap<string, string>>(new Map());
  const [added, setAdded] = useState<readonly string[]>([]);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    let live = true;
    connection.call((api) => api.entries()).then((read) => { if (live) setAgents(read.entries.find((entry) => entry.id === entryId)?.agents ?? []); }, () => undefined);
    return () => { live = false; };
  }, [connection, epoch, entryId, open]);
  const add = (id: string) => connection.call((api) => api.addTeamMember(entryId, id)).then(
    (result) => { setAdded((ids) => [...ids, id]); setReceipts((held) => new Map(held).set(id, result.receipt)); },
    (error: unknown) => setReceipts((held) => new Map(held).set(id, refusedOnAttempt(error, "team:add", connection.info) ?? (error instanceof Error ? error.message : String(error))))
  );
  const on = (agent: StudioEntryAgent) => agent.team || added.includes(agent.id);
  const next = agents.find((agent) => !on(agent))?.id;
  // `omega dev` keeps its key in the project; where an `omega serve` token is kept only its operator knows.
  const keyFile = connection.info?.server?.name === "omega serve" ? "<file with the server token>" : STUDIO_KEY_FILE;
  return (
    <section className="preset-team" data-testid="preset-team">
      <h3 className="section-title"><button type="button" className="link-button" aria-expanded={open} onClick={() => setOpen(!open)}>Team</button></h3>
      {open && agents.length > 0 && <>
      <ul className="preset-list" aria-label="Team">
        {agents.map((agent) => (
          <li key={agent.id}>
            {on(agent)
              ? <span>{agent.name} · on the team</span>
              : <button type="button" className="button" data-variant="secondary" disabled={refused !== null} title={refused ?? undefined} onClick={() => void add(agent.id)}>Add {agent.name} to the team</button>}
            {receipts.has(agent.id) && <p className="quiet preset-note" role="status">{receipts.get(agent.id)}</p>}
          </li>
        ))}
      </ul>
      <RefusedNote reason={refused} className="refused-line" />
      {next !== undefined && <code>omega team add {next} --entry {entryId} --server {window.location.origin} --token-file {keyFile}</code>}
      </>}
    </section>
  );
}
