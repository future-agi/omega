// The header's slot for a view's own control (one concern): the workspace puts its Story / Map toggle there below
// 1280 px (STUDIO-10X §6.3 widths table), so the toggle sits in the header and never in a bar over the story.

import { createContext, useContext } from "react";

/** The element the header keeps for a view's control; null until the header is drawn. */
export const HeaderSlotContext = createContext<HTMLElement | null>(null);

export function useHeaderSlot(): HTMLElement | null {
  return useContext(HeaderSlotContext);
}
