/** The exact default browser tool set: a provider bump that adds, drops or renames a browser_* tool must change this list on purpose. */
export const DEFAULT_BROWSER_TOOLS: readonly string[] = Object.freeze([
  "browser_activate_tab", "browser_click", "browser_close_tab", "browser_console_messages", "browser_dom_query", "browser_drag", "browser_fill_form",
  "browser_handle_dialog", "browser_hover", "browser_links", "browser_list_tabs", "browser_navigate", "browser_network_requests", "browser_open", "browser_press_key",
  "browser_read_record", "browser_scroll", "browser_select", "browser_snapshot", "browser_table_aggregate", "browser_type", "browser_wait"
]);
