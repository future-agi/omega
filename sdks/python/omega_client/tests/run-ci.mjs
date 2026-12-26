import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const example = fileURLToPath(new URL("../examples/connect.py", import.meta.url));
const root = fileURLToPath(new URL("../../../../", import.meta.url));
const suites = [
  ["./test_client.py", "python-client-contract.json", true],
  ["./test_client_s2.py", "python-client-resources-tools.json", true],
  ["./test_examples_s2.py", "python-client-examples.json", false],
  ["./test_graph.py", "python-client-graph.json", false],
  ["./test_deployments.py", "python-deployments-client.json", true],
  ["./test_bundle.py", "python-bundle.json", false],
  ["./test_store.py", "python-client-store.json", false],
  ["./test_crons.py", "python-client-crons.json", false],
  ["./test_time_travel.py", "python-client-time-travel.json", false],
  ["./test_aio.py", "python-client-async.json", false],
  ["./test_types.py", "python-client-types.json", false],
  ["./test_assistants_search.py", "python-client-assistants-search.json", false],
  ["./test_run_webhooks.py", "python-client-run-webhooks.json", false],
  ["./test_langgraph_names.py", "python-client-langgraph-names.json", false],
  ["./test_breakpoints.py", "python-client-breakpoints.json", false],
  ["./test_counts.py", "python-client-counts.json", false],
  ["./test_cron_update_run.py", "python-client-cron-update-run.json", false],
  ["./test_assistants_update.py", "python-client-assistants-update.json", false],
  ["./test_assistants_keywords.py", "python-client-assistants-keywords.json", false],
  ["./test_crons_search.py", "python-client-crons-search.json", false],
  ["./test_crons_server_search.py", "python-client-crons-server-search.json", false],
  ["./test_runs_list.py", "python-client-runs-list.json", false],
  ["./test_runs_list_server_paging.py", "python-client-runs-list-server-paging.json", false],
  ["./test_runs_list_trace_id.py", "python-client-runs-list-trace-id.json", false],
  ["./test_runs_list_filters.py", "python-client-runs-list-filters.json", false],
  ["./test_traces_get.py", "python-client-traces-get.json", false],
  ["./test_runs_create_batch.py", "python-client-runs-create-batch.json", false],
  ["./test_runs_delete.py", "python-client-runs-delete.json", false],
  ["./test_evaluators.py", "python-client-evaluators.json", false],
  ["./test_experiments.py", "python-client-experiments.json", false],
  ["./test_datasets.py", "python-client-datasets.json", false],
  ["./test_datasets_bulk.py", "python-client-datasets-bulk.json", false],
  ["./test_prompts.py", "python-client-prompts.json", false],
  ["./test_interrupts_batch.py", "python-client-interrupts-batch.json", false],
  ["./test_assistant_graph.py", "python-client-assistant-graph.json", false],
  ["./test_assistants_subgraphs.py", "python-client-assistants-subgraphs.json", false],
  ["./test_cancel_wait.py", "python-client-cancel-wait.json", false],
  ["./test_runs_cancel_rollback_wait.py", "python-client-runs-cancel-rollback-wait.json", false],
  ["./test_thread_names.py", "python-client-thread-names.json", false],
  ["./test_thread_state_checkpoint.py", "task-2905/python-client-thread-state-checkpoint.json", false],
  ["./test_remote_graph_batch.py", "python-client-remote-graph-batch.json", false],
  ["./test_assistants_search_sort.py", "python-client-assistants-search-sort.json", false],
  ["./test_langgraph_constructors.py", "python-client-langgraph-constructors.json", false],
  ["./test_run_evaluations.py", "python-client-run-evaluations.json", false],
  ["./test_run_feedback.py", "python-client-run-feedback.json", false],
  ["./test_thread_prune.py", "python-client-thread-prune.json", false],
  ["./test_runs_cancel_many.py", "python-client-runs-cancel-many.json", false],
  ["./test_thread_create_id.py", "python-client-thread-create-id.json", false],
  ["./test_auth.py", "python-client-auth.json", false],
  ["./test_store_ttl_minutes.py", "python-client-store-ttl-minutes.json", false],
  ["./test_run_command.py", "python-client-run-command.json", false],
  ["./test_remote_graph_command.py", "python-client-remote-graph-command.json", false],
  ["./test_runs_after_seconds.py", "python-client-runs-after-seconds.json", false],
  ["./test_run_keywords.py", "python-client-run-keywords.json", false],
  ["./test_thread_keywords.py", "python-client-thread-keywords.json", false],
  ["./test_crons_keywords.py", "python-client-crons-keywords.json", false],
  ["./test_crons_search_select.py", "python-client-crons-search-select.json", false],
  ["./test_crons_enabled.py", "python-client-crons-enabled.json", false],
  ["./test_crons_create_enabled.py", "python-client-crons-create-enabled.json", false],
  ["./test_crons_update_absent_values.py", "python-client-crons-update-absent-values.json", false],
  ["./test_stream_subgraphs.py", "python-client-stream-subgraphs.json", false],
  ["./test_thread_values.py", "python-client-thread-values.json", false],
  ["./test_thread_ids_select.py", "python-client-thread-ids-select.json", false],
  ["./test_receipts.py", "python-client-receipts.json", false],
  ["./test_assistants_ids_names.py", "python-client-assistants-ids-names.json", false],
  ["./test_runs_memory_drift.py", "python-client-runs-memory-drift.json", false],
  ["./test_update_state_checkpoint.py", "python-client-update-state-checkpoint.json", false],
  ["./test_runs_list_multi_status.py", "python-client-runs-list-multi-status.json", false],
  ["./test_assistants_count_graph_id.py", "python-client-assistants-count-graph-id.json", false],
  ["./test_subgraph_checkpoints.py", "python-client-subgraph-checkpoints.json", false],
  ["./test_thread_chat.py", "python-client-thread-chat.json", false],
  ["./test_client_options.py", "python-client-options.json", false],
  ["./test_client_header_rule.py", "python-client-header-rule.json", false],
  // "-shared": the rule both clients share, on request(); the line above covers the Python client's own header settings.
  ["./test_header_rule.py", "python-client-header-rule-shared.json", false],
  ["./test_client_connect_bound.py", "python-client-connect-bound.json", false],
  ["./test_run_created.py", "python-client-run-created.json", false],
  ["./test_respond_early.py", "python-client-respond-early.json", false],
  ["./test_respond_early_empty_body.py", "python-client-respond-early-empty-body.json", false],
  ["./test_respond_early_untimed.py", "python-client-respond-early-untimed.json", false],
  ["./test_thread_prune_keep_latest.py", "python-client-thread-prune-keep-latest.json", false],
  ["./test_langgraph_run_parity.py", "python-client-langgraph-run-parity.json", false],
  ["./test_runs_stream_lazy.py", "python-client-runs-stream-lazy.json", false],
  ["./test_runs_cancel_action.py", "python-client-runs-cancel-action.json", false],
  ["./test_stream_mode_type.py", "python-client-stream-mode-type.json", false],
  ["./test_threads_langgraph_parity.py", "python-client-threads-langgraph-parity.json", false],
  ["./test_langgraph_list_shapes.py", "python-client-langgraph-shapes.json", false],
  ["./test_remotegraph_client_parity.py", "python-client-remotegraph-client-parity.json", false],
  ["./test_stream_waiting_interrupt.py", "python-client-stream-waiting-interrupt.json", false],
  ["./test_remotegraph_state_graph.py", "python-client-remotegraph-state-graph.json", false],
  ["./test_langgraph_async_durability.py", "python-client-langgraph-async-durability.json", false],
  ["./test_evaluate.py", "python-client-evaluate.json", false],
  ["./test_tracing.py", "python-client-tracing.json", false],
  ["./test_sandbox.py", "python-client-sandbox.json", false],
  ["./test_telemetry.py", "python-client-telemetry.json", false],
  ["./test_readme_operations.py", "python-client-readme-operations.json", false],
  ["./test_fleet_runs.py", "python-client-fleet-runs.json", false],
];
let failed = false;
for (const [file, report, oracle] of suites) {
  const tests = fileURLToPath(new URL(file, import.meta.url));
  const output = new URL(`../../../../.omega/${report}`, import.meta.url);
  mkdirSync(fileURLToPath(new URL(".", output)), { recursive: true });
  const result = spawnSync("python3", ["-I", tests, ...(oracle ? ["--js-oracle"] : []), "--report", fileURLToPath(output)], {
    cwd: root,
    env: { ...process.env, OMEGA_CLIENT_EXAMPLE: example },
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  failed ||= result.status !== 0;
}
// The JavaScript side of the deployment golden vectors: recompute every request and key from the built client.
const vectors = spawnSync(process.execPath, [fileURLToPath(new URL("./deployment-vectors.mjs", import.meta.url)), "--check"], { cwd: root, stdio: "inherit" });
if (vectors.error) throw vectors.error;
failed ||= vectors.status !== 0;
const bundleVectors = spawnSync(process.execPath, [fileURLToPath(new URL("./bundle-vectors.mjs", import.meta.url)), "--check"], { cwd: root, stdio: "inherit" });
if (bundleVectors.error) throw bundleVectors.error;
failed ||= bundleVectors.status !== 0;
process.exitCode = failed ? 1 : 0;
