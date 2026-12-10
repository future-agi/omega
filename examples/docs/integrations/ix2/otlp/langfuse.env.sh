# Send every run's trace to Langfuse Cloud (EU region). LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY
# are your Langfuse project's API keys; read them from your secret store.
export OTEL_EXPORTER_OTLP_ENDPOINT=https://cloud.langfuse.com/api/public/otel
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Basic%20$(printf '%s:%s' "$LANGFUSE_PUBLIC_KEY" "$LANGFUSE_SECRET_KEY" | base64 | tr -d '\n'),x-langfuse-ingestion-version=4"
