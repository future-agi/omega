// Node-only lifecycle host, following failure/failure-retry.test.tsx. Real component callbacks and effects run;
// DOM-only leaves can be mocked by each test. Key changes unmount their hooks, including pending async work.
import type * as React from "react";
import type { DependencyList, Dispatch, EffectCallback, ReactElement, ReactNode, SetStateAction } from "react";

let react: typeof React;
let current: Fiber | undefined;
const loading = new Set<Promise<unknown>>();
const defaults = new Map<unknown, unknown>();
const providers = new Map<unknown, unknown>();
const contextValues = new Map<unknown, unknown>();
const same = (a: DependencyList | undefined, b: DependencyList | undefined) =>
  a !== undefined && b !== undefined && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

class Fiber {
  cursor = 0;
  values: unknown[] = [];
  effects: Array<{ deps: DependencyList | undefined; cleanup: ReturnType<EffectCallback> }> = [];
  pending: Array<() => void> = [];
  layout: Array<() => void> = [];
  live = true;
  constructor(readonly type: unknown, readonly host: ActionHost) {}
  state<T>(initial: T | (() => T)): [T, Dispatch<SetStateAction<T>>] {
    const slot = this.cursor++;
    if (!(slot in this.values)) this.values[slot] = typeof initial === "function" ? (initial as () => T)() : initial;
    return [this.values[slot] as T, (update: SetStateAction<T>) => {
      if (!this.live) return;
      const next = typeof update === "function" ? (update as (v: T) => T)(this.values[slot] as T) : update;
      if (!Object.is(next, this.values[slot])) { this.values[slot] = next; this.host.dirty = true; }
    }];
  }
  ref<T>(initial: T) {
    const slot = this.cursor++;
    if (!(slot in this.values)) this.values[slot] = { current: initial };
    return this.values[slot] as { current: T };
  }
  memo<T>(factory: () => T, deps?: DependencyList): T {
    const slot = this.cursor++;
    const before = this.values[slot] as { deps: DependencyList | undefined; value: T } | undefined;
    if (before !== undefined && same(before.deps, deps)) return before.value;
    const value = factory();
    this.values[slot] = { deps, value };
    return value;
  }
  effect(effect: EffectCallback, deps?: DependencyList, layout = false) {
    const slot = this.cursor++;
    const before = this.effects[slot];
    if (before !== undefined && same(before.deps, deps)) return;
    (layout ? this.layout : this.pending).push(() => {
      if (typeof before?.cleanup === "function") before.cleanup();
      this.effects[slot] = { deps, cleanup: effect() };
    });
  }
  unmount() {
    this.live = false;
    for (const effect of this.effects) if (typeof effect?.cleanup === "function") effect.cleanup();
  }
}

export function hookReact(actual: typeof React): typeof React {
  react = actual;
  return {
    ...actual,
    createContext: (<T,>(value: T) => {
      const context = actual.createContext(value);
      defaults.set(context, value); providers.set(context.Provider, context);
      return context;
    }) as typeof React.createContext,
    // React.lazy yields an object type the host does not expand. Inside the host a lazy component is a function
    // component that stays the real lazy element (its Suspense fallback shows in a static render) until its loader
    // resolves, then re-renders as the loaded component; anywhere else it is the real lazy component.
    lazy: (<P extends object>(load: () => Promise<{ default: React.ComponentType<P> }>) => {
      const real = actual.lazy(load);
      let loaded: React.ComponentType<P> | undefined, started: Promise<void> | undefined;
      return function LazyHost(props: P): ReactNode {
        if (current === undefined) return actual.createElement(real as unknown as React.ComponentType<object>, props);
        const [, again] = current.state(0);
        if (started === undefined) { started = load().then((module) => { loaded = module.default; }); loading.add(started); void started.finally(() => loading.delete(started!)); }
        if (loaded === undefined) { void started.then(() => again(1)); return actual.createElement(real as unknown as React.ComponentType<object>, props); }
        return actual.createElement(loaded as React.ComponentType<object>, props);
      };
    }) as typeof React.lazy,
    useContext: (<T,>(context: React.Context<T>): T => {
      if (current === undefined) return actual.useContext(context);
      if (contextValues.has(context)) return contextValues.get(context) as T;
      if (defaults.has(context)) return defaults.get(context) as T;
      throw new Error("Unregistered context in ActionHost");
    }) as typeof React.useContext,
    useState: ((initial: unknown) => current === undefined ? actual.useState(initial) : current.state(initial)) as typeof React.useState,
    useRef: ((initial: unknown) => current === undefined ? actual.useRef(initial) : current.ref(initial)) as typeof React.useRef,
    useMemo: ((factory: () => unknown, deps: DependencyList) => current === undefined ? actual.useMemo(factory, deps) : current.memo(factory, deps)) as typeof React.useMemo,
    useCallback: ((callback: unknown, deps: DependencyList) => current === undefined ? actual.useCallback(callback as () => void, deps) : current.memo(() => callback, deps)) as typeof React.useCallback,
    useEffect: (effect: EffectCallback, deps?: DependencyList) => current === undefined ? actual.useEffect(effect, deps) : current.effect(effect, deps),
    useLayoutEffect: (effect: EffectCallback, deps?: DependencyList) => current === undefined ? actual.useLayoutEffect(effect, deps) : current.effect(effect, deps, true),
    useSyncExternalStore: ((subscribe: (changed: () => void) => () => void, snapshot: () => unknown, server?: () => unknown) => {
      if (current === undefined) return actual.useSyncExternalStore(subscribe, snapshot, server);
      const host = current.host;
      current.effect(() => subscribe(() => { host.dirty = true; }), [subscribe]);
      return snapshot();
    }) as typeof React.useSyncExternalStore
  };
}

export class ActionHost {
  dirty = true;
  tree: ReactNode;
  private fibers = new Map<string, Fiber>();
  private mounted = true;
  constructor(public view: () => ReactNode) { this.render(); }
  render() {
    for (let pass = 0; ; pass++) {
      if (pass > 30) throw new Error("Component did not settle");
      this.dirty = false;
      const seen = new Set<string>();
      const expand = (node: ReactNode, path: string): ReactNode => {
        if (Array.isArray(node)) return node.map((child, i) => expand(child, `${path}/${i}`));
        if (!react.isValidElement<{ children?: ReactNode; value?: unknown }>(node)) return node;
        path += `:${node.key ?? ""}`;
        if (providers.has(node.type)) {
          const context = providers.get(node.type);
          const had = contextValues.has(context), previous = contextValues.get(context);
          contextValues.set(context, node.props.value);
          try { return expand(node.props.children, `${path}/provider`); }
          finally { if (had) contextValues.set(context, previous); else contextValues.delete(context); }
        }
        if (typeof node.type === "function") {
          seen.add(path);
          let fiber = this.fibers.get(path);
          if (fiber === undefined || fiber.type !== node.type) {
            fiber?.unmount();
            fiber = new Fiber(node.type, this);
            this.fibers.set(path, fiber);
          }
          fiber.cursor = 0;
          current = fiber;
          let result: ReactNode;
          try { result = (node.type as (props: unknown) => ReactNode)(node.props); } finally { current = undefined; }
          return expand(result, `${path}/result`);
        }
        return react.cloneElement(node, undefined, expand(node.props.children, `${path}/children`));
      };
      this.tree = expand(this.view(), "root");
      for (const [path, fiber] of this.fibers) if (!seen.has(path)) { fiber.unmount(); this.fibers.delete(path); }
      for (const fiber of this.fibers.values()) for (const effect of fiber.layout.splice(0)) effect();
      for (const fiber of this.fibers.values()) for (const effect of fiber.pending.splice(0)) effect();
      if (!this.dirty) break;
    }
  }
  async settle() {
    // Lazy components wait for their loader: settling includes the loads that are under way.
    while (loading.size > 0) { await Promise.allSettled([...loading]); await Promise.resolve(); }
    for (let i = 0; i < 24; i++) { await Promise.resolve(); if (this.dirty && this.mounted) this.render(); }
  }
  unmount() { this.mounted = false; for (const fiber of this.fibers.values()) fiber.unmount(); }
}

export type ControlProps = {
  children?: ReactNode; onClick?: () => void; onChange?: (event: { target: { value: string; checked: boolean } }) => void;
  "data-testid"?: string; "data-version"?: number; "data-variant"?: string; className?: string; value?: unknown; disabled?: boolean;
};
export function controls(node: ReactNode, id: string): ReactElement<ControlProps>[] {
  const found: ReactElement<ControlProps>[] = [];
  react.Children.forEach(node, (child) => {
    if (!react.isValidElement<ControlProps>(child)) return;
    if (child.props["data-testid"] === id) found.push(child);
    found.push(...controls(child.props.children, id));
  });
  return found;
}
export function click(host: ActionHost, id: string, index = 0) {
  const control = controls(host.tree, id)[index];
  if (control?.props.onClick === undefined) throw new Error(`Missing clickable ${id}`);
  control.props.onClick(); host.render();
}
export function change(host: ActionHost, id: string, value: string, checked = false) {
  const control = controls(host.tree, id)[0];
  if (control?.props.onChange === undefined) throw new Error(`Missing editable ${id}`);
  control.props.onChange({ target: { value, checked } }); host.render();
}
export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
