# Kubernetes (internal, not publicly exposed)

Platform decided: an internal Kubernetes cluster, reachable only from the company network, with a
route to the Sankhya service. Nothing here creates an Ingress, a LoadBalancer or a NodePort.

| Piece | What it is |
|---|---|
| `base/` | namespace (Pod Security `restricted`), service accounts without API token, config maps, `mcp` and `admin` Deployments, ClusterIP Services, PodDisruptionBudgets, NetworkPolicies |
| `migrate/` | one Job per release with the DDL database role (`node dist/cli/admin.js migrate`) |

## Per-environment values
Replace every `REPLACE-*` value in `base/configmaps.yaml` and the `REPLACE:` CIDRs in
`base/networkpolicies.yaml` through a kustomize overlay of your cluster, not in this base. The
pipeline sets the two image digests (`kustomization.yaml`); a digest of zeros never starts.

## Secrets (never in Git)
Three Secrets are expected in the namespace, created by External Secrets or the CSI driver from the vault:

| Secret | Keys | Read by |
|---|---|---|
| `mcp-secrets` | `DATABASE_URL` (DML role), `SANKHYA_USER`, `SANKHYA_PASSWORD`, `AYKO_API_KEY`, `AUDIT_HMAC_KEY`, `OTEL_EXPORTER_OTLP_HEADERS` | `mcp` |
| `admin-secrets` | `DATABASE_URL` (DML role), `ADMIN_OIDC_CLIENT_ID`, `ADMIN_OIDC_CLIENT_SECRET`, `ADMIN_OIDS` and/or `ADMIN_GROUP_IDS`, `ENTRA_*` | `admin` |
| `migrate-secrets` | `DATABASE_URL` (DDL role) | migration Job |

Use one database role per process. Keep the `mcp` role away from the `admin_*` tables it never needs.

## Rollout
```bash
kubectl create -k deploy/k8s/migrate && kubectl -n mcp-sankhya wait --for=condition=complete job -l app.kubernetes.io/name=mcp-sankhya-migrate --timeout=10m
kubectl apply -k deploy/k8s/base
kubectl -n mcp-sankhya rollout status deploy/mcp-sankhya deploy/mcp-sankhya-admin
```

## Network goals (checked by `test/unit/k8s.test.ts`)
- `mcp` accepts only namespaces labelled `mcp-sankhya/access=true`; egress only to ERP, database and OTLP.
- `admin` accepts only namespaces labelled `mcp-sankhya/admin-access=true`; egress only to database and
  the Graph/Entra path (proxy CIDR). **No route to the ERP.**
- `migrate` talks to the database only. Everything else is denied.

Not verified in this repository: the manifests were not applied to a cluster (no `kubectl`/cluster
in the build environment); the tests check structure and the rules above.
