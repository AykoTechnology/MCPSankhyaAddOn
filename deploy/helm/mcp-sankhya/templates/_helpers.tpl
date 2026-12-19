{{/* Names are fixed on purpose: the release and the namespace are both "mcp-sankhya" (validations.yaml),
     and MCP_ALLOWED_HOSTS, the NetworkPolicies and the probes rely on these exact names. */}}
{{- define "mcp.ns" -}}mcp-sankhya{{- end -}}

{{- define "mcp.image" -}}
{{- $root := index . 0 -}}
{{- $img := index . 1 -}}
{{- printf "%s/%s@%s" $root.Values.image.registry $img.repository $img.digest -}}
{{- end -}}

{{- define "mcp.pullSecrets" -}}
{{- with .Values.image.pullSecrets }}
imagePullSecrets:
  {{- range . }}
  - name: {{ . | quote }}
  {{- end }}
{{- end }}
{{- end -}}

{{/* Database host as the pods see it. TLS is verified, so this exact name is in the server certificate. */}}
{{- define "mcp.dbHost" -}}
{{- if .Values.postgresql.enabled -}}mcp-sankhya-postgres.mcp-sankhya.svc.cluster.local{{- else -}}{{ .Values.database.external.host }}{{- end -}}
{{- end -}}

{{- define "mcp.dbPort" -}}
{{- if .Values.postgresql.enabled -}}5432{{- else -}}{{ .Values.database.external.port }}{{- end -}}
{{- end -}}

{{- define "mcp.dbName" -}}
{{- if .Values.postgresql.enabled -}}{{ .Values.postgresql.database }}{{- else -}}{{ .Values.database.external.name }}{{- end -}}
{{- end -}}

{{/* Name of the Secret that holds ONLY the public CA the pods trust for the database ("" = system CAs). */}}
{{- define "mcp.dbCaSecret" -}}
{{- if .Values.postgresql.enabled -}}mcp-sankhya-postgres-ca{{- else -}}{{ .Values.database.external.caSecret }}{{- end -}}
{{- end -}}

{{/* Volume + mount + env so node-postgres verifies the server against the database CA. */}}
{{- define "mcp.dbCaVolume" -}}
{{- if include "mcp.dbCaSecret" . }}
- name: db-ca
  secret:
    secretName: {{ include "mcp.dbCaSecret" . }}
    items: [{ key: ca.crt, path: ca.crt }]
{{- end }}
{{- end -}}
{{- define "mcp.dbCaMount" -}}
{{- if include "mcp.dbCaSecret" . }}
- { name: db-ca, mountPath: /etc/postgres-ca, readOnly: true }
{{- end }}
{{- end -}}
{{/* Internal CA for the ERP only (SANKHYA_CA_FILE); the database CA keeps NODE_EXTRA_CA_CERTS to itself. */}}
{{- define "mcp.erpCaVolume" -}}
{{- if .Values.mcp.erpCa.configMapName }}
- name: erp-ca
  configMap:
    name: {{ .Values.mcp.erpCa.configMapName | quote }}
    items: [{ key: ca.crt, path: ca.crt }]
{{- end }}
{{- end -}}
{{- define "mcp.erpCaMount" -}}
{{- if .Values.mcp.erpCa.configMapName }}
- { name: erp-ca, mountPath: /etc/erp-ca, readOnly: true }
{{- end }}
{{- end -}}
{{- define "mcp.erpCaEnv" -}}
{{- if .Values.mcp.erpCa.configMapName }}
- { name: SANKHYA_CA_FILE, value: /etc/erp-ca/ca.crt }
{{- end }}
{{- end -}}
{{- define "mcp.dbCaEnv" -}}
{{- if include "mcp.dbCaSecret" . }}
- { name: NODE_EXTRA_CA_CERTS, value: /etc/postgres-ca/ca.crt }
{{- end }}
{{- end -}}

{{/* The restricted pod security context shared by every application pod (uid 65532, distroless). */}}
{{- define "mcp.podSecurity" -}}
runAsNonRoot: true
runAsUser: 65532
runAsGroup: 65532
seccompProfile: { type: RuntimeDefault }
{{- end -}}

{{- define "mcp.containerSecurity" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities: { drop: [ALL] }
{{- end -}}

{{/* Non-secret ConfigMap keys must never look like a credential. */}}
{{- define "mcp.checkExtraConfig" -}}
{{- range $k, $v := . }}
{{- if regexMatch "(?i)(password|passwd|secret|token|api_?key|credential|private|database_url)" $k }}
{{- fail (printf "extraConfig.%s looks like a secret: secrets go in a Kubernetes Secret, never in values." $k) }}
{{- end }}
{{- end }}
{{- end -}}

{{/* Egress rule to the database: the in-cluster pod, or the external instance's CIDR. */}}
{{- define "mcp.dbEgress" -}}
{{- if .Values.postgresql.enabled -}}
- to: [{ podSelector: { matchLabels: { app.kubernetes.io/name: mcp-sankhya-postgres } } }]
  ports: [{ protocol: TCP, port: 5432 }]
{{- else -}}
- to: [{ ipBlock: { cidr: {{ .Values.networkPolicy.externalDatabase.cidr | quote }} } }]
  ports: [{ protocol: TCP, port: {{ .Values.networkPolicy.externalDatabase.port }} }]
{{- end -}}
{{- end -}}
