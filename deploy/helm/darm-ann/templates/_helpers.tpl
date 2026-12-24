{{- define "darm-ann.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "darm-ann.fullname" -}}
{{- printf "%s" (include "darm-ann.name" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "darm-ann.labels" -}}
app: {{ include "darm-ann.name" . }}
app.kubernetes.io/name: {{ include "darm-ann.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{- end -}}

{{- define "darm-ann.selectorLabels" -}}
app: {{ include "darm-ann.name" . }}
{{- end -}}

{{/* Name of the Secret holding the tokens: the caller's own, or the one this chart creates. */}}
{{- define "darm-ann.tokensSecret" -}}
{{- if .Values.tokens.existingSecret -}}
{{- .Values.tokens.existingSecret -}}
{{- else -}}
{{- $help := "Set tokens.existingSecret, or both tokens.api and tokens.cluster (e.g. from `openssl rand -hex 32`). See deploy/README.md." -}}
{{- $_ := required (printf "tokens.api is empty, which would leave the API without authentication. %s" $help) .Values.tokens.api -}}
{{- $_ := required (printf "tokens.cluster is empty. %s" $help) .Values.tokens.cluster -}}
{{- if or (contains "change-me" .Values.tokens.api) (contains "change-me" .Values.tokens.cluster) -}}
{{- fail (printf "the change-me placeholder tokens are public and cannot be used. %s" $help) -}}
{{- end -}}
{{- include "darm-ann.fullname" . }}-tokens
{{- end -}}
{{- end -}}
