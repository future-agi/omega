// The board of a swarm whose members run on other machines, as its hub sees it. Shown only when this Studio is
// connected to a hub (`swarm-board` in its capabilities). It follows the hub's stream through Studio, goes on from the
// last event after a dropped connection, and takes the hub's snapshot when it fell behind.

import { useEffect, useMemo, useState, type ReactElement } from "react";
import {
  followSwarmBoard,
  SocietyBoardModel,
  type SwarmBoardConnection,
} from "@omega/studio-protocol/client";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { SocietyMemberTable } from "./SocietyMemberTable.js";
import { spendWords } from "./society-words.js";

const ROWS = 40;
/** Events that arrive together are drawn together. */
const DRAW_MS = 150;

export function SwarmHubBoard(): ReactElement | null {
  const session = useOptionalConnection();
  const api = session?.connection.api;
  const epoch = session?.epoch;
  const connected = session?.connection.info?.capabilities.includes("swarm-board") === true;
  const model = useMemo(() => new SocietyBoardModel(), [api]);
  const [, draw] = useState(0);
  const [state, setState] = useState<SwarmBoardConnection | "refused">("connecting");
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<string | undefined>();
  useEffect(() => {
    if (!connected || api === undefined) return;
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    followSwarmBoard({
      model,
      signal: stop.signal,
      connect: (lastEventId, signal) => api.openSwarmBoard(lastEventId, signal),
      onConnection: setState,
      onChange: () => {
        timer ??= setTimeout(() => {
          timer = undefined;
          draw((count) => count + 1);
        }, DRAW_MS);
      },
    }).catch(() => setState("refused"));
    return () => {
      stop.abort();
      clearTimeout(timer);
    };
  }, [api, epoch, connected, model]);
  if (!connected) return null;
  const board = model.view({ rows: ROWS, offset });
  const { members, done, failed } = board.totals;
  return (
    <section
      className="society-hub"
      data-testid="swarm-hub-board"
      data-connection={state}
      aria-label="Remote swarm"
    >
      <div className="society-review-heading">
        <h2>Remote swarm</h2>
        <span>{`${members} ${members === 1 ? "member" : "members"} · ${done} done · ${failed} failed · ${spendWords(board.totals)}`}</span>
      </div>
      {state !== "live" && (
        <p className="muted" role="status" data-testid="swarm-hub-state">
          {state === "refused"
            ? "The swarm hub refused its board. Check OMEGA_SWARM_HUB_URL and OMEGA_SWARM_TOKEN, then start omega dev again."
            : state === "connecting"
              ? "Connecting to the swarm hub…"
              : "The swarm hub does not answer. This is its last board; it is asked again by itself."}
        </p>
      )}
      {members > 0 && (
        <SocietyMemberTable
          board={board}
          selectedMemberId={selected}
          onSelect={setSelected}
          onPage={setOffset}
        />
      )}
    </section>
  );
}
