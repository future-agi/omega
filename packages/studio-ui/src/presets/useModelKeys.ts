// Which model providers have a credential here, for the model box in Settings for a node (STUDIO-10X §6.11, "only models
// with credentials found", §6.16): one concern. Read from `GET /studio/v1/model-keys` (names only, never a value) when
// the server says it can tell (`model-key-status`, omega dev and omega serve; or `model-keys`), once per opening and per loaded code;
// undefined while unread and on a server that cannot say (the box then checks nothing it cannot know). A Save that comes
// before the first answer asks with `readModelKeys` and waits for it.

import { useEffect, useState } from "react";
import type { StudioModelKeys } from "@omega/studio-protocol/client";
import { readsKeyStatus } from "../add-model/model-access.js";
import type { StudioConnection } from "../connection/connection.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { useDevState } from "../drift/DevEvents.js";

/** Which providers have a credential now; undefined when the server cannot say. */
export async function readModelKeys(connection: StudioConnection): Promise<StudioModelKeys | undefined> {
  if (!readsKeyStatus(connection.info?.capabilities)) return undefined;
  return connection.call((api) => api.send<StudioModelKeys>("GET", "/studio/v1/model-keys")).catch(() => undefined);
}

export function useModelKeys(): StudioModelKeys | undefined {
  const { connection } = useConnection();
  const { generation } = useDevState();
  const able = readsKeyStatus(connection.info?.capabilities);
  const [keys, setKeys] = useState<StudioModelKeys | undefined>();
  useEffect(() => {
    if (!able) { setKeys(undefined); return; }
    let alive = true;
    void readModelKeys(connection).then((found) => { if (alive) setKeys(found); });
    return () => { alive = false; };
  }, [connection, able, generation]);
  return keys;
}
