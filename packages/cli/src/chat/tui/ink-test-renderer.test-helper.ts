import type { ReactElement } from "react";
import { render as renderInk } from "ink-testing-library";

type InkRenderInstance = ReturnType<typeof renderInk>;

export function createTrackedInkRenderer(): {
  readonly render: typeof renderInk;
  readonly cleanup: () => void;
} {
  const active = new Set<InkRenderInstance>();

  const dispose = (instance: InkRenderInstance): void => {
    if (!active.delete(instance)) {
      return;
    }
    try {
      instance.unmount();
    } finally {
      instance.cleanup();
    }
  };

  const render = (tree: ReactElement): InkRenderInstance => {
    const instance = renderInk(tree);
    active.add(instance);
    return {
      ...instance,
      unmount: () => dispose(instance),
      cleanup: () => dispose(instance)
    };
  };

  return {
    render,
    cleanup: () => {
      for (const instance of [...active]) {
        dispose(instance);
      }
    }
  };
}
