{{/* Name helpers, standard chart shape. */}}
{{- define "omega-multinode-node.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "omega-multinode-node.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name (include "omega-multinode-node.name" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "omega-multinode-node.labels" -}}
app.kubernetes.io/name: {{ include "omega-multinode-node.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: omega-multinode
omega.multinode.demo: "1"
{{- end -}}

{{- define "omega-multinode-node.selectorLabels" -}}
app.kubernetes.io/name: {{ include "omega-multinode-node.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{/*
The name of the Secret carrying OMEGA_LEASE_PG. An operator-managed Secret wins; otherwise the
chart makes one (demo path).
*/}}
{{- define "omega-multinode-node.leaseSecretName" -}}
{{- if .Values.lease.existingSecret -}}
{{- .Values.lease.existingSecret -}}
{{- else -}}
{{- printf "%s-lease" (include "omega-multinode-node.fullname" .) -}}
{{- end -}}
{{- end -}}

{{/*
The name of the Secret carrying OMEGA_NODE_TOKEN, the bearer token every request to a node must
present. An operator-managed Secret wins; otherwise the chart makes one.
*/}}
{{- define "omega-multinode-node.authSecretName" -}}
{{- if .Values.auth.existingSecret -}}
{{- .Values.auth.existingSecret -}}
{{- else -}}
{{- printf "%s-auth" (include "omega-multinode-node.fullname" .) -}}
{{- end -}}
{{- end -}}

{{- define "omega-multinode-node.postgresName" -}}
{{- printf "%s-postgres" (include "omega-multinode-node.fullname" .) -}}
{{- end -}}

{{/*
THE GUARD. It runs in the opposite direction to the hosted product's chart, and for a reason worth stating:
The hosted product's chart pins replicaCount to 1 because its daemon is a single writer with no fence. This chart
deploys a workload whose every durable write carries a store-side fencing token, so more than one
replica is the POINT - and rendering zero replicas, silently, would defeat the only thing it exists
to demonstrate. A chart should fail closed on the value that carries its meaning.
*/}}
{{- define "omega-multinode-node.validate" -}}
{{- if not (kindIs "float64" .Values.replicaCount) -}}
{{- if not (kindIs "int64" .Values.replicaCount) -}}
{{- fail "replicaCount must be a number" -}}
{{- end -}}
{{- end -}}
{{- if lt (int .Values.replicaCount) 1 -}}
{{- fail (printf "replicaCount must be >= 1 (got %v). This chart exists to run more than one replica against one lease store; rendering zero would hide that." .Values.replicaCount) -}}
{{- end -}}
{{- if and (not .Values.lease.existingSecret) (not .Values.lease.connectionString) (not .Values.lease.postgres.enabled) -}}
{{- fail "no lease control plane: set lease.existingSecret, or lease.connectionString, or lease.postgres.enabled=true. N replicas with no SHARED store are N unrelated servers." -}}
{{- end -}}
{{- if ge (int .Values.lease.renewIntervalMs) (int .Values.lease.ttlMs) -}}
{{- fail (printf "lease.renewIntervalMs (%v) must be well under lease.ttlMs (%v), or a replica loses its own leases between heartbeats." .Values.lease.renewIntervalMs .Values.lease.ttlMs) -}}
{{- end -}}
{{- $runStore := .Values.runStore | default dict -}}
{{- if $runStore.url -}}
{{- fail "runStore.url is refused: a run store URL carries a password. Put the URL in a Secret and set runStore.urlSecretRef.name (and runStore.urlSecretRef.key if the key is not OMEGA_STUDIO_RUN_STORE_URL)." -}}
{{- end -}}
{{- $ref := $runStore.urlSecretRef | default dict -}}
{{- if and (hasKey $ref "name") (not (kindIs "string" $ref.name)) -}}
{{- fail "runStore.urlSecretRef.name must be a string: pass the Secret name with --set-string." -}}
{{- end -}}
{{- if and $ref.name (not $ref.key) -}}
{{- fail "runStore.urlSecretRef.key is empty: name the key of the Secret that holds the run store URL." -}}
{{- end -}}
{{- end -}}

