// The tracing project pages, loaded the first time one opens: they sit outside the initial load so Home opens as fast as before
// (build/budgets.mjs), and a person who never opens Projects never fetches them. One module holds all three, so it is one download.

import { Suspense, type ReactElement } from "react"; import { lazyPart } from "../app/lazy-part.js";
import { PageChunkShell } from "../app/chunk-frame.js";
import { importChunk, lazyChunk, type ChunkShellState } from "../app/lazy-chunk.js";
import type { Navigate } from "../router/useRoute.js";

const load = () => import("./lazy-pages.js");
const page = (retry: boolean) => importChunk(retry, "lazy-pages", load);
const shell = (label: string) => ({ label, whenShown: true as const, Shell: ({ failed, retry }: ChunkShellState): ReactElement => <PageChunkShell label={label} failed={failed} retry={retry} /> });
const Link = lazyPart("This turn's project", (again) => page(again).then((module) => module.RunProjectLink));

export const LazyProjectsScreen = lazyChunk<{ readonly navigate: Navigate }>((retry) => page(retry).then((module) => module.ProjectsScreen), shell("Projects"));
export const LazyProjectScreen = lazyChunk<{ readonly projectId: string; readonly navigate: Navigate }>((retry) => page(retry).then((module) => module.ProjectScreen), shell("Project"));
/** The run's project as a link; its code loads when a run record opens, and the link appears once the project is read, as it would anyway. */
export function LazyRunProjectLink({ runId, label }: { readonly runId: string; readonly label?: string }): ReactElement {
  return <Suspense fallback={null}><Link runId={runId} {...(label === undefined ? {} : { label })} /></Suspense>;
}
