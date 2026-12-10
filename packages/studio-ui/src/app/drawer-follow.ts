// Inside a run's drawer: moves the page to another run (a fork the drawer just made) while the drawer stays open on the
// run it was opened on, so the header and the map name the new run at once. Undefined outside a drawer host.
import { createContext } from "react";

export const DrawerFollow = createContext<((runId: string) => void) | undefined>(undefined);
