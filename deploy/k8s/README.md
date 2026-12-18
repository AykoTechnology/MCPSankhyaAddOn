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

## Secrets: native Kubernetes Secrets, never in Git
The vault is the cluster's own Secret store. Three Secrets are expected in the namespace:

| Secret | Keys | Read by |
|---|---|---|
| `mcp-secrets` | `DATABASE_URL` (DML role), `SANKHYA_USER`, `SANKHYA_PASSWORD`, `AYKO_API_KEY`, `AUDIT_HMAC_KEY`, optional `OTEL_EXPORTER_OTLP_HEADERS` | `mcp` |
| `admin-secrets` | `DATABASE_URL` (DML role), `ADMIN_OIDC_CLIENT_ID`, `ADMIN_OIDC_CLIENT_SECRET`, `ADMIN_OIDS` and/or `ADMIN_GROUP_IDS`, optional `ENTRA_*` (all four or none) | `admin` |
| `migrate-secrets` | `DATABASE_URL` (DDL role) | migration Job |

Use one database role per process. Keep the `mcp` role away from the `admin_*` tables it never needs.

**Create or rotate one** from an env file kept outside the repository (`chmod 600`, deleted afterwards).
The checker prints key names only, never values, and refuses a file that is group/other readable,
tracked by git, holds a key of another process, or still has a placeholder:
```bash
node scripts/k8s/check-secret-env.mjs mcp /secure/mcp.env
kubectl -n mcp-sankhya create secret generic mcp-secrets --from-env-file=/secure/mcp.env --dry-run=client -o yaml | kubectl apply -f -
kubectl -n mcp-sankhya rollout restart deploy/mcp-sankhya   # env vars are read at start, not live
```

**Preconditions on the cluster** (not something this repository can enforce or test):
- **Encryption at rest** for `secrets` in etcd (`EncryptionConfiguration` with `aescbc` or a KMS provider).
  Without it the values sit in clear text in etcd and in its backups.
- **RBAC:** `base/rbac.yaml` allows only `get/update/patch` by name and `create` to one small group.
  `list`/`watch` on Secrets return every value, so nobody gets them; also keep `cluster-admin` rare.
- Audit logging of Secret access on the API server, and etcd reachable only from the control plane.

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
