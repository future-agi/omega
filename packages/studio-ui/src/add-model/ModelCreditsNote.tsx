// "Uses Future AGI credits." beside an agent's model wherever Studio shows one: one concern. Which leg a model takes is
// in omega dev's model need (`GET /entries/{id}/model-need`, served with `model-keys`), read once per entry and loaded
// code. Nothing is said until it is read, when it is not served, or when the model is not on the gateway leg.

import { useEffect, useState, type ReactElement } from "react";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { useDevState } from "../drift/DevEvents.js";
import { usesCredits, USES_CREDITS_NOTE } from "./add-model-state.js";
import { MODEL_KEYS_CAPABILITY, readModelNeed, type StudioModelNeed } from "./model-access.js";

const known = new Map<string, Promise<StudioModelNeed | undefined>>();

/** The note for `model`, or nothing: pure. */
export function CreditsNote({ need, model }: { readonly need: StudioModelNeed | undefined; readonly model: string }): ReactElement | null {
  if (need === undefined || !usesCredits(need, model)) return null;
  return <span className="muted" data-testid="model-credits"> {USES_CREDITS_NOTE}</span>;
}

/** The credits note for `model` of `entryId`. */
export function ModelCreditsNote({ entryId, model }: { readonly entryId: string; readonly model: string }): ReactElement | null {
  const connection = useOptionalConnection()?.connection;
  const { generation } = useDevState();
  const [need, setNeed] = useState<StudioModelNeed | undefined>();
  const able = connection?.info?.capabilities.includes(MODEL_KEYS_CAPABILITY) === true;
  useEffect(() => {
    if (!able || connection === undefined) return;
    let alive = true;
    const key = `${entryId}:${generation}`;
    let read = known.get(key);
    if (read === undefined) {
      read = connection.call((api) => readModelNeed(api, entryId)).catch(() => { known.delete(key); return undefined; });
      known.set(key, read);
    }
    void read.then((found) => { if (alive) setNeed(found); });
    return () => { alive = false; };
  }, [connection, entryId, able, generation]);
  return <CreditsNote need={able ? need : undefined} model={model} />;
}
