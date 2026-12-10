// The one model an entry calls, for words about a failure whose error names none (a provider's token exchange that
// refused the credentials names no model): one concern. omega dev's model need (`GET /entries/{id}/model-need`, served
// with `model-keys`) lists the models the entry's agents call; when there is exactly one, that is the model a failed
// agent step called. With several, or none, or no `model-keys`, nothing is named (the words say "the model"). Read only
// when asked for (a credentials failure), once per entry and loaded code, shared by the story's card and the map.

import { useEffect, useState } from "react";
import { useConnection } from "../connection/ConnectionProvider.js";
import { useDevState } from "../drift/DevEvents.js";
import { readModelNeed, readsKeyStatus, type StudioModelNeed } from "./model-access.js";

const known = new Map<string, Promise<string | undefined>>();

/** The entry's only model, from its model need: undefined when it calls none or several. Pure. */
export function onlyModel(need: Pick<StudioModelNeed, "model" | "models">): string | undefined {
  const models = new Set((need.models ?? []).map((item) => item.model));
  if (models.size === 0) return need.model ?? undefined;
  return models.size === 1 ? [...models][0] : undefined;
}

/** The one model `entryId` calls, once `wanted`; undefined until read, and when it calls none or several. */
export function useEntryModel(entryId: string | null | undefined, wanted: boolean): string | undefined {
  const { connection } = useConnection();
  const { generation } = useDevState();
  const [model, setModel] = useState<string | undefined>();
  const able = readsKeyStatus(connection.info?.capabilities);
  useEffect(() => {
    if (!wanted || !able || entryId === null || entryId === undefined) return;
    let alive = true;
    const key = `${entryId}:${generation}`;
    let read = known.get(key);
    if (read === undefined) {
      read = connection.call((api) => readModelNeed(api, entryId)).then(onlyModel, () => { known.delete(key); return undefined; });
      known.set(key, read);
    }
    void read.then((found) => { if (alive) setModel(found); });
    return () => { alive = false; };
  }, [connection, entryId, wanted, able, generation]);
  return wanted ? model : undefined;
}
