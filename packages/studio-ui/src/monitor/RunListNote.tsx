export const RUN_LIST_LOADING_NOTE_ID = "monitor-run-list-loading-note";
export const RUN_LIST_LOADING_REASON = "Run lists are unavailable while loading.";

export function runListDescription(loading: boolean): string | undefined {
  return loading ? RUN_LIST_LOADING_NOTE_ID : undefined;
}
