// APP deliverable — the "web-app builder" spec. Where `site` renders a static marketing page, `app` renders a
// WORKING interactive application: a data model + generated CRUD UI (list / create / edit / delete) that persists
// to the browser (localStorage). The pure {@link ../app/render.renderAppHtml} turns an AppSpec into ONE
// self-contained HTML file — no server, no build, no network — that a user can open and actually USE, or that the
// deliverable store serves/shares like any other artifact. (Server DB + payments are a separate hosting concern;
// a client-persisted CRUD app is a real, complete app for the vast majority of "build me a tool for X" requests.)

import type { DeliverableFacts, DeliverableFactsInput } from "../facts.js";

export type AppFieldType = "text" | "textarea" | "number" | "date" | "checkbox" | "select";

export interface AppField {
  /** Stable key used as the storage property (a-z0-9_). */
  readonly name: string;
  readonly label: string;
  readonly type: AppFieldType;
  /** Options for a `select` field. */
  readonly options?: readonly string[];
  readonly required?: boolean;
  /** Show this field as a column in the list view (default: the first 3 fields). */
  readonly inList?: boolean;
}

export interface AppEntity {
  /** Human singular, e.g. "Task". */
  readonly singular: string;
  /** Human plural, e.g. "Tasks". */
  readonly plural: string;
  readonly fields: readonly AppField[];
}

export interface AppTheme {
  readonly accent?: string;
  readonly mode?: "light" | "dark";
}

export interface AppSpec extends DeliverableFacts {
  readonly title: string;
  readonly tagline?: string;
  readonly theme?: AppTheme;
  readonly entity: AppEntity;
}

/** The generation-time input: the brief plus optional appearance steering (mirrors the site engine's input). */
export interface AppGenerationInput extends DeliverableFactsInput {
  /** The brief — what the app is for ("a habit tracker", "a CRM for my freelance clients"). */
  readonly prompt: string;
  /** Preferred appearance mode. */
  readonly mode?: "light" | "dark";
  /** Preferred accent color (a hex value like "#4f46e5", or a CSS color name). */
  readonly accent?: string;
}
