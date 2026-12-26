// The tracing project pages, loaded the first time one opens: they sit outside the initial load so Home opens as fast as before
// (build/budgets.mjs), and a person who never opens Projects never fetches them. One module holds all three, so it is one download.

import { Suspense, type ReactElement } from "react"; import { lazyPart } from "../app/lazy-part.js";
import { importChunk, lazyChunk } from "../app/lazy-chunk.js";
import type { Navigate } from "../router/useRoute.js";

const load = () => import("./lazy-pages.js"), page = (again: boolean) => importChunk(again, "lazy-pages", load);
const Projects = lazyPart("Projects", (again) => page(again).then((module) => module.ProjectsScreen));
const Project = lazyPart("Project", (again) => page(again).then((module) => module.ProjectScreen));

const waiting = <main className="home-page" aria-busy="true"><div className="home-column"><p className="muted" role="status">Loading…</p></div></main>;

export function LazyProjectsScreen({ navigate }: { readonly navigate: Navigate }): ReactElement {
  return <Suspense fallback={waiting}><Projects navigate={navigate} /></Suspense>;
}
export function LazyProjectScreen({ projectId, navigate }: { readonly projectId: string; readonly navigate: Navigate }): ReactElement {
  return <Suspense fallback={waiting}><Project projectId={projectId} navigate={navigate} /></Suspense>;
}
/** The run's project as a link; its code loads when a run record opens, and the link appears once the project is read, as it would anyway. When its code does not load, its place says so and the record around it stays. */
export const LazyRunProjectLink = lazyChunk<{ readonly runId: string; readonly label?: string }>((retry) => page(retry).then((module) => module.RunProjectLink),
  { label: "The run's project", whenShown: true, Shell: ({ failed }) => failed ? <span className="muted" role="status">The run&apos;s project did not load.</span> : null });
