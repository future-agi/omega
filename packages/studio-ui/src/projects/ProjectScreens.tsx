// The tracing project pages, loaded the first time one opens: they sit outside the initial load so Home opens as fast as before
// (build/budgets.mjs), and a person who never opens Projects never fetches them. One module holds all three, so it is one download.

import { lazy, Suspense, type ReactElement } from "react";
import type { Navigate } from "../router/useRoute.js";

const load = () => import("./lazy-pages.js");
const Projects = lazy(() => load().then((module) => ({ default: module.ProjectsScreen })));
const Project = lazy(() => load().then((module) => ({ default: module.ProjectScreen })));
const Link = lazy(() => load().then((module) => ({ default: module.RunProjectLink })));

const waiting = <main className="home-page" aria-busy="true"><div className="home-column"><p className="muted" role="status">Loading…</p></div></main>;

export function LazyProjectsScreen({ navigate }: { readonly navigate: Navigate }): ReactElement {
  return <Suspense fallback={waiting}><Projects navigate={navigate} /></Suspense>;
}
export function LazyProjectScreen({ projectId, navigate }: { readonly projectId: string; readonly navigate: Navigate }): ReactElement {
  return <Suspense fallback={waiting}><Project projectId={projectId} navigate={navigate} /></Suspense>;
}
/** The run's project as a link; its code loads when a run record opens, and the link appears once the project is read, as it would anyway. */
export function LazyRunProjectLink({ runId, label }: { readonly runId: string; readonly label?: string }): ReactElement {
  return <Suspense fallback={null}><Link runId={runId} {...(label === undefined ? {} : { label })} /></Suspense>;
}
