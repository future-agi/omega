// The server's keyed store (/studio/v1/store, table serve_memory_items): list namespaces, search, add, edit and delete.
// It is not Core MemoryStore and not a run's LangGraph Store (StoreBrowser reads that one, read-only).
//
// Server contract this sheet follows (packages/agent-server/src/serve/memory-store.ts; never changed from here):
//  - PUT replaces the whole item: expires_at, ttl_seconds and the index fields are all overwritten by the request. So an
//    edit sends the item's remaining seconds as `ttlSeconds` (a save without it would make an expiring item permanent) and
//    never sends `index`.
//  - Search needs a namespace prefix (`[]` searches every namespace); the client always sends one.
//  - 403 and also 404 can mean a policy refusal ("Store access refused."): a 404 alone does not mean "no store here".
//  - PUT takes no condition, so an edit reads the item again first: one that the program wrote meanwhile is not replaced
//    without a word.
//  - A value is a JSON object; the key is 1 to 256 bytes; a namespace is up to 8 parts of 1 to 128 bytes; ttlSeconds is a
//    whole number from 1 to 31536000.

import { useEffect, useRef, useState, type ReactElement } from "react";
import { StudioClientError, type StudioKeyedStoreItem, type StudioKeyedStoreSearch } from "@omega/studio-protocol/client";
import type { DrawerProps } from "../app/registry.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { refusedOnAttempt, refusedReason, SERVER_REFUSED_WORDS } from "../connection/caller-may.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import { jsonEqual, type Json } from "../state/json-patch.js";
import { DrawerLine, KEYED_STORE_LOADING, KeyedStoreFrame } from "./memory-frame.js";
import "../receipts/receipts.css";
import "./memory.css";

type JsonObject = StudioKeyedStoreItem["value"];

/**
 * The mask omega dev puts over a stored value that echoes a session key or env value (packages/core/src/secret-redaction.ts:18,
 * REDACTED_PLACEHOLDER). studio-ui must not import @omega/core, so the text is repeated here. Saving it back would write the
 * placeholder over the real secret.
 */
const REDACTED_PLACEHOLDER = "[redacted]";
const REFUSED = "Store access refused.";
const NOT_SERVED = "This server has no keyed store. Update omega, then restart omega dev.";
const REFUSED_LINE = "This server refused keyed store access for this Studio link.";
const FAILED_READ = "Could not read the keyed store. Reopen it to try again.";
const NAMESPACE_CAP = 100;
const MAX_TTL = 31_536_000;

const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
const own = <T extends object, K extends string>(value: T, field: K): boolean => Object.hasOwn(value, field);
const dotted = (namespace: readonly string[]) => namespace.join(".");
const json = (value: JsonObject) => JSON.stringify(value, null, 2);

type View = { readonly kind: "loading" } | { readonly kind: "not-served" } | { readonly kind: "refused" } | { readonly kind: "failed" }
  | { readonly kind: "ready"; readonly namespaces: readonly (readonly string[])[]; readonly items: readonly StudioKeyedStoreItem[];
    /** The items answer a prefix, a text or a filter: none of them does not mean that the store is empty. */
    readonly narrowed: boolean };

function classify(error: unknown): View {
  if (error instanceof StudioClientError) {
    if (error.status === 403 || error.message === REFUSED) return { kind: "refused" };
    if (error.status === 404 || error.status === 405) return { kind: "not-served" };
  }
  return { kind: "failed" };
}

/** The search form's request, or the one line that says what to fix. */
function searchOf(prefix: string, text: string, filter: string, limit: string): StudioKeyedStoreSearch | string {
  const parts = prefix.trim() === "" ? [] : prefix.trim().split(".");
  if (parts.some((part) => part === "")) return "Namespace parts are separated by single dots.";
  if (parts.length > 8) return "Use at most 8 namespace parts.";
  let parsed: JsonObject | undefined;
  if (filter.trim() !== "") {
    let value: unknown;
    try { value = JSON.parse(filter) as unknown; } catch { return "Filter must be a JSON object."; }
    if (value === null || typeof value !== "object" || Array.isArray(value)) return "Filter must be a JSON object.";
    parsed = value as JsonObject;
  }
  if (!/^[0-9]{1,3}$/.test(limit.trim()) || Number(limit) < 1 || Number(limit) > 100) return "Limit must be a whole number from 1 to 100.";
  return { namespacePrefix: parts, limit: Number(limit), ...(text.trim() === "" ? {} : { query: text.trim() }), ...(parsed === undefined ? {} : { filter: parsed }) };
}

interface Form {
  /** The item being edited; undefined: a new item. */
  readonly item: StudioKeyedStoreItem | undefined;
  readonly namespace: string; readonly key: string; readonly value: string; readonly ttl: string;
  /** An edited item whose expiry has passed: it has nothing left to save over. */
  readonly expired: boolean;
  /** What the store holds under this key now, once a save found it written or deleted since the form was filled. */
  readonly now?: { readonly item: StudioKeyedStoreItem | undefined };
}
const EMPTY_FORM: Form = { item: undefined, namespace: "", key: "", value: "{}", ttl: "", expired: false };

function formFor(item: StudioKeyedStoreItem): Form {
  const expiresAt = own(item, "expiresAt") && typeof item.expiresAt === "number" ? item.expiresAt : null;
  const left = expiresAt === null ? null : Math.ceil((expiresAt - Date.now()) / 1000);
  return { item, namespace: dotted(item.namespace), key: item.key, value: json(item.value), expired: left !== null && left <= 0,
    ttl: left === null ? "" : String(Math.max(1, left)) };
}

/** Whether the program wrote the item since the form was filled: another value, or another time of writing where both are known. */
function rewritten(before: StudioKeyedStoreItem, now: StudioKeyedStoreItem): boolean {
  return !jsonEqual(before.value as Json, now.value as Json) || (typeof before.updated_at === "string" && typeof now.updated_at === "string" && before.updated_at !== now.updated_at);
}

const isGone = (error: unknown): boolean => error instanceof StudioClientError && error.status === 404 && error.code === "not_found" && error.message !== REFUSED;

/** What Save would send, or the one line that says what to fix. */
function putOf(form: Form): { readonly namespace: readonly string[]; readonly key: string; readonly value: JsonObject; readonly ttlSeconds?: number } | string {
  const namespace = form.item !== undefined ? form.item.namespace : form.namespace.split(".");
  if (form.item === undefined && (namespace.length > 8 || namespace.some((part) => bytes(part) < 1 || bytes(part) > 128))) return "Use 1 to 8 namespace parts, each 1 to 128 bytes.";
  if (bytes(form.key) < 1 || bytes(form.key) > 256) return "Key must be 1 to 256 bytes.";
  let value: unknown;
  try { value = JSON.parse(form.value) as unknown; } catch { return "Value must be a JSON object."; }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return "Value must be a JSON object.";
  if (form.value.includes(REDACTED_PLACEHOLDER)) return "This value still shows [redacted] where a secret was hidden. Type the real value, or remove that field, then save.";
  if (form.ttl.trim() === "") return { namespace, key: form.key, value: value as JsonObject };
  const ttl = Number(form.ttl.trim());
  if (!/^[0-9]+$/.test(form.ttl.trim()) || ttl < 1 || ttl > MAX_TTL) return "Keep for must be a whole number of seconds from 1 to 31536000.";
  return { namespace, key: form.key, value: value as JsonObject, ttlSeconds: ttl };
}

function expires(item: StudioKeyedStoreItem): string | undefined {
  if (!own(item, "expiresAt") || typeof item.expiresAt !== "number") return undefined;
  const date = new Date(item.expiresAt);
  return Number.isNaN(date.getTime()) ? String(item.expiresAt) : date.toISOString();
}

const identity = (item: Pick<StudioKeyedStoreItem, "namespace" | "key">) => JSON.stringify([item.namespace, item.key]);

export function KeyedStoreSheet({ close }: Pick<DrawerProps, "close">): ReactElement {
  const { connection, epoch, gate } = useConnection();
  const writable = gate.kind === "ready";
  // Add, Save and Delete are the server's "store:write": a caller whose role leaves it out finds them off, with the reason once.
  const refused = refusedReason(connection.info, "store:write");
  // A refusal still met on Save or Delete (a 403, or the store's policy 404), in the role's words, said in the refused-note look.
  const [refusal, setRefusal] = useState<string>();
  const refusedWords = (error: unknown): string | undefined => refusedOnAttempt(error, "store:write", connection.info)
    ?? (error instanceof StudioClientError && error.message === REFUSED ? SERVER_REFUSED_WORDS : undefined);
  const [view, setView] = useState<View>({ kind: "loading" });
  const [prefix, setPrefix] = useState(""), [text, setText] = useState(""), [filter, setFilter] = useState(""), [limit, setLimit] = useState("20");
  const [note, setNote] = useState("");
  const [form, setForm] = useState<Form>();
  const [confirm, setConfirm] = useState<string>();
  const asked = useRef(0), active = useRef(true), working = useRef(false);
  const latest = useRef({ prefix, text, filter, limit }); latest.current = { prefix, text, filter, limit };
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);

  /** Reads namespaces and one search; `request` defaults to the form as it stands (or the first page, if the form is invalid). */
  const read = (request?: StudioKeyedStoreSearch) => {
    const ticket = ++asked.current;
    const now = latest.current;
    const checked = request ?? searchOf(now.prefix, now.text, now.filter, now.limit);
    const search: StudioKeyedStoreSearch = typeof checked === "string" ? { limit: 20 } : checked;
    const settle = (next: View) => { if (active.current && ticket === asked.current) setView(next); };
    return Promise.all([connection.call((api) => api.listStoreNamespaces({ limit: NAMESPACE_CAP })), connection.call((api) => api.searchStoreItems(search))])
      .then(([namespaces, found]) => settle({ kind: "ready", namespaces, items: found.items,
        narrowed: (search.namespacePrefix ?? []).length > 0 || search.query !== undefined || search.filter !== undefined }), (error: unknown) => settle(classify(error)));
  };
  useEffect(() => { void read({ limit: 20 }); }, [connection, epoch]);

  const search = (override?: string) => {
    const now = latest.current;
    const request = searchOf(override ?? now.prefix, now.text, now.filter, now.limit);
    if (typeof request === "string") { setNote(request); return; }
    setNote(""); setConfirm(undefined);
    void read(request);
  };
  const save = async () => {
    if (form === undefined || working.current || !writable || form.expired || refused !== null) return;
    const put = putOf(form);
    if (typeof put === "string") { setNote(put); return; }
    working.current = true; setNote(""); setRefusal(undefined);
    try {
      const { item: filled } = form;
      if (filled !== undefined && form.now === undefined) {
        const now = await connection.call((api) => api.getStoreItem(filled.namespace, filled.key)).catch((error: unknown) => { if (isGone(error)) return undefined; throw error; });
        if (!active.current) return;
        if (now === undefined || rewritten(filled, now)) { setForm((open) => open?.item === filled ? { ...open, now: { item: now } } : open); return; }
      }
      await connection.call((api) => api.putStoreItem(put));
      if (!active.current) return;
      setForm(undefined); setNote(`Saved ${put.key} in ${dotted(put.namespace)}.`);
      await read();
    } catch (error) {
      if (!active.current) return;
      const said = refusedWords(error);
      if (said !== undefined) setRefusal(said);
      else setNote(error instanceof StudioClientError ? error.message : "Could not save this item. Try again.");
    } finally { working.current = false; }
  };
  const remove = async (item: StudioKeyedStoreItem) => {
    if (working.current || !writable || refused !== null) return;
    working.current = true; setNote(""); setRefusal(undefined);
    try {
      await connection.call((api) => api.deleteStoreItem(item.namespace, item.key));
      if (!active.current) return;
      setConfirm(undefined); setNote(`Deleted ${item.key} from ${dotted(item.namespace)}.`);
      await read();
    } catch (error) {
      if (!active.current) return;
      setConfirm(undefined);
      if (isGone(error)) {
        setNote("This item was already gone."); await read();
      } else {
        const said = refusedWords(error);
        if (said !== undefined) setRefusal(said); else setNote("Could not delete this item. Try again.");
      }
    } finally { working.current = false; }
  };

  const layered = form !== undefined || confirm !== undefined;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // A modal over the sheet owns the keys; otherwise Escape closes the open form or confirmation, then the sheet.
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || document.querySelector('[aria-modal="true"]') !== null) return;
      event.preventDefault();
      if (layered) { event.stopPropagation(); setForm(undefined); setConfirm(undefined); setNote(""); } else close();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [close, layered]);

  const showAll = () => { setPrefix(""); setText(""); setFilter(""); setNote(""); setConfirm(undefined); void read({ limit: 20 }); };
  const shown = view.kind === "ready" ? view : undefined;
  const line = view.kind === "not-served" ? NOT_SERVED : view.kind === "refused" ? REFUSED_LINE : view.kind === "failed" ? FAILED_READ : note;
  const edit = (patch: Partial<Form>) => setForm((before) => before === undefined ? before : { ...before, ...patch });
  return <KeyedStoreFrame close={close} busy={view.kind === "loading"} takeFocus>
    {view.kind === "loading" ? <DrawerLine text={KEYED_STORE_LOADING} /> : null}
    {shown !== undefined && <section className="memory-store" aria-label="Keyed store">
      <p className="receipt-who">The key and value store this server keeps for your project: the one <code>client.store</code> and <code>omega store</code> use. It is not a run's memory. Changes save at once.</p>
      <h4>Namespaces</h4>
      {shown.namespaces.length === 0 ? <p>No namespaces yet.</p> : <ul className="memory-store-namespaces">{shown.namespaces.map((namespace) => {
        const label = dotted(namespace);
        return <li key={label}><button type="button" className="link-button" data-testid="keyed-store-namespace-link" onClick={() => { setPrefix(label); search(label); }}>{label}</button></li>;
      })}</ul>}
      {shown.namespaces.length >= NAMESPACE_CAP && <p className="receipt-who">Showing the first 100 namespaces. Type a prefix to find others.</p>}
      <form className="memory-controls" aria-label="Search the keyed store" onSubmit={(event) => { event.preventDefault(); search(); }}>
        <label>Namespace prefix<input aria-label="Namespace prefix" className="filter" value={prefix} placeholder="users.u1" data-testid="keyed-store-prefix" onChange={(event) => setPrefix(event.target.value)} /></label>
        <label>Text<input aria-label="Text" className="filter" value={text} data-testid="keyed-store-text" onChange={(event) => setText(event.target.value)} /></label>
        <label>Filter (JSON)<input aria-label="Filter (JSON)" className="filter" value={filter} placeholder='{"theme": "dark"}' data-testid="keyed-store-filter" onChange={(event) => setFilter(event.target.value)} /></label>
        <label>Limit<input aria-label="Limit" className="filter" type="number" min={1} max={100} value={limit} data-testid="keyed-store-limit" onChange={(event) => setLimit(event.target.value)} /></label>
        {/* Enter in a field clicks this default button; preventing the submit keeps it to one search. */}
        <button type="submit" data-testid="keyed-store-search" onClick={(event?: { preventDefault(): void }) => { event?.preventDefault(); search(); }}>Search</button>
      </form>
      {writable && form === undefined && <span className="refused-control">
        <button type="button" data-testid="keyed-store-add" disabled={refused !== null} data-refused={refused === null ? undefined : true} title={refused ?? undefined}
          aria-describedby={refused === null ? undefined : "keyed-store-why"}
          onClick={() => { if (refused !== null) return; setNote(""); setRefusal(undefined); setConfirm(undefined); setForm(EMPTY_FORM); }}>Add item</button>
        <RefusedNote reason={refused} id="keyed-store-why" className="refused-line" /></span>}
      {form !== undefined && <div className="memory-edit" role="group" aria-label={form.item === undefined ? "Add item" : "Edit item"} data-testid="keyed-store-form">
        {form.item === undefined
          ? <><label>Namespace<input aria-label="Namespace" value={form.namespace} placeholder="users.u1" data-testid="keyed-store-namespace" onChange={(event) => edit({ namespace: event.target.value })} /></label>
            <label>Key<input aria-label="Key" value={form.key} data-testid="keyed-store-key" onChange={(event) => edit({ key: event.target.value })} /></label></>
          : <dl className="receipt-chain"><dt>Namespace</dt><dd>{dotted(form.item.namespace)}</dd><dt>Key</dt><dd>{form.item.key}</dd></dl>}
        {form.expired ? <p>This item has expired.</p> : <>
          <label>Value<textarea aria-label="Value" value={form.value} rows={8} data-testid="keyed-store-value" onChange={(event) => edit({ value: event.target.value })} /></label>
          <label>Keep for (seconds)<input aria-label="Keep for (seconds)" value={form.ttl} inputMode="numeric" data-testid="keyed-store-ttl" onChange={(event) => edit({ ttl: event.target.value })} /></label>
          <p className="receipt-who">Saving replaces the whole item. Leave Keep for empty to keep it until it is deleted.</p>
          {form.now !== undefined && <div role="alert" data-testid="keyed-store-changed">
            <p>{form.now.item === undefined ? "This item was deleted since you opened it. Nothing was saved." : "This item was changed since you opened it. Nothing was saved. It now holds:"}</p>
            {form.now.item !== undefined && <pre className="memory-content">{json(form.now.item.value)}</pre>}
            {form.now.item !== undefined && <button type="button" data-testid="keyed-store-use-current" onClick={() => { setNote(""); setForm(formFor(form.now!.item!)); }}>Edit the value it holds now</button>}
          </div>}
          <button type="button" data-testid="keyed-store-save" onClick={() => { void save(); }}>{form.now === undefined ? "Save" : form.now.item === undefined ? "Add it again" : "Replace it anyway"}</button></>}
        <button type="button" data-testid="keyed-store-cancel" onClick={() => { setForm(undefined); setNote(""); }}>Cancel</button>
      </div>}
      <p className="receipt-who" role="status" data-testid="keyed-store-status">{refusal === undefined ? line : <RefusedNote reason={refusal} />}</p>
      {shown.items.length === 0 && shown.narrowed ? <p data-testid="keyed-store-no-match">No items match this search. <button type="button" className="link-button" data-testid="keyed-store-show-all" onClick={showAll}>Show all items</button></p>
        : shown.items.length === 0 ? <p>No items yet. {refused === null ? "Add one with Add item." : "Your role can read the keyed store here, not add to it."}</p> : <ul className="receipts">{shown.items.map((item) => {
        const id = identity(item), until = expires(item);
        return <li className="receipt" key={id}>
          <p className="receipt-who" style={{ overflowWrap: "anywhere" }}>{dotted(item.namespace)}</p>
          <p style={{ overflowWrap: "anywhere" }}>{item.key}</p>
          <pre className="memory-content">{json(item.value)}</pre>
          {until !== undefined && <p className="receipt-why">Expires {until}</p>}
          {writable && (confirm === id
            ? <div role="group" aria-label="Delete item confirmation" data-testid="keyed-store-confirm">
              <p>Delete {item.key} from {dotted(item.namespace)}? This can't be undone.</p>
              <button type="button" data-testid="keyed-store-confirm-delete" onClick={() => { void remove(item); }}>Delete</button>
              <button type="button" data-testid="keyed-store-keep" onClick={() => setConfirm(undefined)}>Keep</button></div>
            : <div className="memory-card-actions">
              <button type="button" className="link-button" data-testid="keyed-store-edit" disabled={refused !== null} title={refused ?? undefined}
                aria-describedby={refused === null ? undefined : "keyed-store-why"} onClick={() => { if (refused !== null) return; setRefusal(undefined); const next = formFor(item); setConfirm(undefined); setForm(next); setNote(next.expired ? "This item has expired." : ""); }}>Edit</button>
              <button type="button" className="link-button" data-testid="keyed-store-delete" disabled={refused !== null} title={refused ?? undefined}
                aria-describedby={refused === null ? undefined : "keyed-store-why"}
                onClick={() => { if (refused !== null) return; setForm(undefined); setNote(""); setRefusal(undefined); setConfirm(id); }}>Delete</button></div>)}
        </li>;
      })}</ul>}
    </section>}
    {shown === undefined && view.kind !== "loading" && <p className="receipt-who" role="status" data-testid="keyed-store-status">{line}</p>}
  </KeyedStoreFrame>;
}

