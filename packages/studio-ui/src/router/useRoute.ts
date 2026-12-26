// The page's route as React state: one concern. It follows the address bar (a link, a reload, back and
// forward all arrive as a hash change), and `navigate` pushes a new history entry for every new selection,
// so Back returns to the previous one. `replace` corrects the current entry without adding one. When a host
// frames the page, every route it shows is reported to the host (omega-embed/1 `embed.route`). Once this page is gone, because
// another person signed in, `navigate` moves nothing: the address is the next person's.

import { useCallback, useEffect, useRef, useState } from "react";
import { reportRouteToHost } from "../connection/embed.js";
import { parseRoute, routeHash, sameRoute, type StudioPageRoute } from "./routes.js";

export type Navigate = (route: StudioPageRoute, options?: { readonly replace?: boolean }) => void;

export function useRoute(): readonly [StudioPageRoute, Navigate] {
  const [route, setRoute] = useState<StudioPageRoute>(() => parseRoute(window.location.hash));
  useEffect(() => {
    const follow = () => {
      const next = parseRoute(window.location.hash);
      setRoute((current) => (sameRoute(current, next) ? current : next));
    };
    window.addEventListener("hashchange", follow);
    window.addEventListener("popstate", follow);
    return () => {
      window.removeEventListener("hashchange", follow);
      window.removeEventListener("popstate", follow);
    };
  }, []);
  useEffect(() => { reportRouteToHost(routeHash(route).slice(1)); }, [route]);
  const gone = useRef(false);
  useEffect(() => { gone.current = false; return () => { gone.current = true; }; }, []);
  const navigate = useCallback<Navigate>((next, options = {}) => {
    if (gone.current) return;
    const hash = routeHash(next);
    if (options.replace === true) {
      window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${hash}`);
      setRoute(parseRoute(hash));
    } else if (window.location.hash !== hash) window.location.hash = hash;
  }, []);
  return [route, navigate] as const;
}
