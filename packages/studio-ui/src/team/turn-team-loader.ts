// The agents a turn's tool step ran (turn-team.tsx): its code is a separate chunk, outside the page's initial load
// (build/budgets.mjs). It shows nothing while the chunk is held, and nothing when it does not load.

import { lazyChunk } from "../app/lazy-chunk.js";
import type { TurnTeamProps } from "./turn-team.js";

export const TurnTeam = lazyChunk<TurnTeamProps>(() => import("./turn-team.js").then((module) => module.TurnTeam));
