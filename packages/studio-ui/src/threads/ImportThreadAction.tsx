// The rail's "Open a deployment chat…" (ImportThread.tsx says what the sheet does). The link stands in the rail on a connected
// omega dev or omega serve page; the sheet behind it, with the code that reads another deployment's chat, is its own chunk
// (app/lazy-chunk.ts), so the page's first load does not carry a sheet most visits never open (build/budgets.mjs).

import type { ReactElement } from "react";
import type { Navigate } from "../router/useRoute.js";
import { IMPORT_THREAD_ABILITIES, ImportThreadLauncher, importThreadChunk } from "./ImportThreadLauncher.js";

export { IMPORT_THREAD_ABILITIES };

/**
 * Whether the rail offers it. Not now: the sheet reads the other deployment from this page, and the page's own rule
 * (`connect-src 'self'`, studio routes/ui-assets.ts) stops every request to another server, so it never opened a chat.
 */
export const DEPLOYMENT_CHAT_OPENS: boolean = false;

const ImportThreadSheet = importThreadChunk(() => import("./ImportThread.js").then((module) => module.ImportThreadSheet));

/** The rail's link, with the sheet loaded as its own chunk (ImportThreadLauncher.tsx says when it is on or off). */
export function ImportThreadAction({ navigate }: { readonly navigate: Navigate }): ReactElement | null {
  return <ImportThreadLauncher navigate={navigate} Sheet={ImportThreadSheet} />;
}
