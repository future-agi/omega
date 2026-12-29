import { type ComponentType, lazy, Suspense, useState } from "react";
import { loopTurn } from "../../loop-turn.js";

/**
 * A screen whose code is loaded once the chat stands, so that the start does not wait for it. When it opens it is there in its first frame.
 * `lazy` alone leaves one frame without a card and without the message box, also when the code has come: the whole chat drops to the bottom
 * row and jumps back.
 */
export interface LaterScreen<Props> {
  readonly Screen: ComponentType<Props>;
  /** Loads the code. When that fails, the screen loads it again as it opens. */
  readonly load: () => Promise<void>;
}

let lastBegun: Promise<void> = Promise.resolve();

export function laterScreen<Props extends object>(
  load: () => Promise<ComponentType<Props>>,
): LaterScreen<Props> {
  let loaded: ComponentType<Props> | undefined;
  const get = async (): Promise<ComponentType<Props>> => {
    loaded ??= await load();
    return loaded;
  };
  const Lazy = lazy(async () => ({ default: await get() })) as unknown as ComponentType<Props>;
  return {
    Screen: function Later(props: Props) {
      // Decided once for each opening: the other kind in the same place would be a new screen, without what was typed in it.
      const [Now] = useState(() => loaded);
      return Now !== undefined ? (
        <Now {...props} />
      ) : (
        <Suspense fallback={null}>
          <Lazy {...props} />
        </Suspense>
      );
    },
    load: () => {
      // Several are asked for in one effect behind the chat's first picture. Each begins in a turn of the event loop of its own, and none
      // waits for another one to be there: all are done before somebody has typed much.
      lastBegun = lastBegun.then(loopTurn);
      return lastBegun.then(get).then(
        () => undefined,
        () => undefined,
      );
    },
  };
}
