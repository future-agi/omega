// Which turn carries the page's one status (`run-status`, role=status): one concern, pure. It is the run the page
// follows (the route's run), and only once the page has read that run: the story can know its status sooner (the
// project change stream says "paused" with no read at all), but the map draws the page's own read of the run, so the
// page's status is said when the map can show it too, never a moment ahead of it. With no run in the route (a new
// conversation's last turn), it is the last turn. Every other turn says its status as `turn-status`.

/** The run whose turn says the page's status, or undefined while the page has not read the route's run yet. */
export function pageStatusRunId(routeRunId: string | undefined, lastRunId: string | undefined, readRunId: string | undefined): string | undefined {
  if (routeRunId === undefined) return lastRunId;
  return readRunId === routeRunId ? routeRunId : undefined;
}
