# Step 1: point the exporter at your collector. Put these where your app or CI job gets its
# environment; COLLECTOR_TOKEN comes from your secret store.
export OTEL_EXPORTER_OTLP_ENDPOINT=https://otel-collector.example.com:4318
export OTEL_EXPORTER_OTLP_HEADERS="authorization=Bearer ${COLLECTOR_TOKEN}"
export OTEL_SERVICE_NAME=order-desk
