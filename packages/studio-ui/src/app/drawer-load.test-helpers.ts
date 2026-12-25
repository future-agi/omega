// The code of a registered drawer, in before a test draws it: a drawer asks for its chunk when it is first shown (lazy-chunk.ts).

import { STUDIO_DRAWERS } from "./registry.js";

export async function loadDrawer(id: string): Promise<void> {
  const drawer = STUDIO_DRAWERS.find((candidate) => candidate.id === id)?.Drawer as
    | { readonly load?: () => Promise<void> }
    | undefined;
  if (drawer?.load === undefined)
    throw new Error(`no registered drawer ${id} whose code is a chunk of its own`);
  await drawer.load();
}
