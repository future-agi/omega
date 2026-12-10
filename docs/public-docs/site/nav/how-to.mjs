/** @module nav/how-to: the How-to tab (spec 2.5 and CR1's additions), one group per task area. */
import { tab } from "./_lib.mjs";

/** Task pages per directory under how-to/, in reading order. */
const TASKS = {
  agents: [
    ...["define-an-agent-in-files", "define-agents-in-markdown", "build-an-agent-from-a-brief", "run-a-personal-agent"],
    ...["continue-a-conversation", "limit-turns-and-tool-calls", "cancel-a-run", "read-token-usage", "verify-before-you-answer", "stop-a-stuck-loop",
      "parse-model-output", "add-tools-from-middleware"]
  ],
  models: [
    ...["switch-providers", "use-a-local-model", "use-vertex-ai", "use-open-models-on-vertex-ai", "run-the-cookbook-on-your-provider", "fall-back-between-models"],
    ...["retry-failed-model-calls", "retry-failed-model-calls-options", "cap-spend", "cache-responses-by-meaning"],
    ...["set-model-parameters", "version-prompts", "write-a-custom-provider", "stream-tokens", "get-typed-json", "send-images-and-files"],
    ...["use-tools-with-models-without-tool-calling"]
  ],
  tools: [
    ...["define-a-validated-tool", "handle-a-failing-tool", "require-approval", "keep-approvals-across-restarts", "deny-tools-by-default"],
    ...["call-a-rest-api", "connect-an-mcp-server", "run-commands-in-a-sandbox", "keep-a-shell-session", "let-an-agent-edit-code-safely", "audit-every-tool-call"],
    ...["trial-a-tool-before-trusting-it", "run-read-only-tools-in-parallel", "package-and-sign-a-skill", "install-a-plugin", "use-the-omega-hub"],
    ...["give-an-agent-a-computer", "review-a-computer-session", "replay-a-computer-session", "hand-the-desktop-to-a-person", "run-code-with-a-code-interpreter", "call-an-http-endpoint"]
  ],
  memory: [
    ...["remember-a-conversation", "summarize-long-conversations", "remember-a-user", "isolate-tenants", "answer-questions-over-documents", "index-a-website-or-database"],
    ...["extract-a-knowledge-graph", "explain-a-recall", "erase-a-users-data", "erase-owned-memory-blocks", "replace-an-edited-shared-block", "store-only-verified-claims", "expire-stale-facts"],
    ...["review-team-memory", "keep-secrets-out-of-memory", "move-memory-between-backends", "serve-memory-over-http", "keep-conversations-in-mongodb"],
    ...["walk-through-the-memory-journey"]
  ],
  retrieval: ["hybrid-search", "qdrant-vector-store", "any-memory-backend-as-a-vector-store", "answer-questions-from-a-sql-database", "answer-from-retrieved-documents", "improve-recall-with-query-transforms", "load-pdfs-web-pages-and-office-files", "answer-questions-across-sources", "enrich-documents-with-metadata", "answer-questions-from-a-knowledge-graph", "query-a-knowledge-graph-with-cypher-templates", "route-questions-to-the-right-source", "add-context-to-chunks-before-indexing", "sentence-window-retrieval", "auto-merging-retrieval", "rerank-with-hosted-models", "chat-with-your-documents", "build-a-knowledge-graph-from-documents", "search-images-and-text-together", "persist-embedding-caches-and-parent-documents", "embed-locally-with-ollama", "keep-only-relevant-text-with-a-model", "answer-multi-step-questions", "load-documents-from-cloud-storage", "parse-scanned-documents", "load-spreadsheets-ebooks-and-email", "stream-answers-from-a-query-engine", "fuse-results-from-generated-queries", "retrieve-over-a-summary-tree", "search-nested-indexes-recursively", "load-documents-from-google-drive-notion-github-and-sharepoint", "answer-questions-over-many-sql-tables", "load-a-site-from-a-sitemap-or-firecrawl", "load-youtube-and-audio-transcripts", "load-a-folder-of-files", "answer-questions-over-json-and-tables", "retry-an-answer-that-fails-a-check", "search-images-and-text-together", "retry-an-answer-that-fails-a-check", "route-questions-to-the-right-query-engine", "run-documents-through-an-ingestion-pipeline"],
  workflows: [
    ...["pause-for-human-approval", "wait-for-a-reply", "resume-after-a-crash", "keep-workflow-state-on-a-thread", "save-checkpoints-to-your-own-store", "encrypt-checkpoints-at-rest"],
    ...["fork-a-run-from-a-checkpoint", "inspect-a-workflow-run", "run-background-jobs", "scale-out-workers", "schedule-a-nightly-agent"],
    ...["make-side-effects-idempotent", "share-a-queue-fairly", "recover-a-crashed-process", "keep-long-term-memory-in-postgres", "run-an-event-driven-workflow"]
  ],
  "multi-agent": [
    ...["route-to-specialists", "fan-out-research", "hand-off-between-agents", "agents-asking-agents", "plan-solve-verify", "review-research-with-a-society"],
    ...["let-a-model-delegate", "scale-workers-elastically", "verify-a-task-tree", "supervise-cli-coding-agents", "admit-delegated-workers"],
    ...["run-parallel-coding-lanes", "recover-crashed-workers", "run-an-orchestration-plan", "run-a-heavy-swarm", "store-a-named-team", "team-room"]
  ],
  production: [
    ...["test-without-an-api-key", "write-an-eval-suite", "write-a-model-graded-judge", "evaluate-retrieval-augmented-answers", "evaluate-a-retriever", "compare-two-answers-with-a-judge", "gate-a-release-in-ci", "catch-regressions"],
    ...["ab-test-a-workflow", "simulate-conversations", "optimize-a-prompt-or-workflow", "run-online-evals", "run-an-experiment", "evaluate-a-dataset"],
    ...["turn-a-trace-into-feedback", "export-traces-to-otlp", "benchmark-your-agent", "check-a-deployment", "generate-a-rag-eval-dataset"]
  ],
  observability: ["trace-your-own-functions", "trace-your-own-python-functions"],
  deploy: [
    ...["put-an-agent-in-slack-or-whatsapp", "run-a-telegram-bot", "verify-signed-webhooks", "pair-users-with-a-bot"],
    ...["stream-events-to-a-browser", "approve-tool-calls-from-a-web-ui", "protect-an-agent-endpoint", "export-traces-and-metrics", "deploy-from-python"]
  ]
};
const tasks = (directory) => [...TASKS[directory].map((slug) => `how-to/${directory}/${slug}`), `how-to/${directory}/*`];

export const HOW_TO = tab("How-to", [
  { title: "Agents & models", items: [{ page: "how-to/index", title: "All how-to guides" }, ...tasks("agents"), ...tasks("models"), "how-to/*"] },
  { title: "Tools & safety", items: tasks("tools") },
  { title: "Memory", items: tasks("memory") },
  { title: "Retrieval", items: tasks("retrieval") },
  { title: "Workflows & run records", items: tasks("workflows") },
  { title: "Multi-agent", items: tasks("multi-agent") },
  { title: "Evals & observability", items: [...tasks("production"), ...tasks("observability")] },
  { title: "Channels, UI & deploy", items: tasks("deploy") }
]);
