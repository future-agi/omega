// Whether the agent of the chat shown makes its model calls where Studio does not see them: one concern. A reply's run line then says that
// they are not counted, never that there were none. The screen that knows the entry provides it (chat/ChatScreen.tsx).

import { createContext, useContext } from "react";

const CallsUnseen = createContext(false);
export const CallsUnseenScope = CallsUnseen.Provider;
export const useCallsUnseen = (): boolean => useContext(CallsUnseen);
