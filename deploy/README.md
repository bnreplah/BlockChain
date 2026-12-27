# Deploying DARM-ANN

Three ways to run a DARM-ANN cluster, smallest to largest.

## 1. Docker Compose (local / single host)

```bash
export GRAFANA_ADMIN_PASSWORD=$(openssl rand -hex 16)   # required; there is no default (or put it in .env)
sh deploy/test-deploy.sh   # generates tokens into .env, starts, smoke-tests
# nodes:      http://localhost:3001..3003/darm/dashboard
# monitor:    http://localhost:3001/darm/monitor
# Grafana:    http://localhost:3000   Prometheus: :9090   Alertmanager: :9093
```

## 2. Kubernetes — plain manifests

A 3-replica StatefulSet (stable per-pod identity + per-pod PVC for the LTM
snapshot), headless + client Services, and a ServiceMonitor. The tokens are not in
the manifest; pods wait until you have created the `darm-tokens` Secret.

```bash
kubectl create namespace darm-ann
kubectl -n darm-ann create secret generic darm-tokens \
  --from-literal=DARM_TOKENS="$(openssl rand -hex 32):operator,$(openssl rand -hex 32):read" \
  --from-literal=DARM_CLUSTER_TOKEN="$(openssl rand -hex 32)"
kubectl apply -f deploy/k8s/darm-ann.yaml
kubectl -n darm-ann get pods
kubectl -n darm-ann port-forward svc/darm-ann 3001:3001
```

## 3. Kubernetes — Helm

```bash
# create the namespace and the darm-tokens Secret as in section 2, then:
helm install darm deploy/helm/darm-ann \
  --namespace darm-ann \
  --set tokens.existingSecret=darm-tokens \
  --set image.tag=latest
```

There are no default tokens: without `tokens.existingSecret`, or both `tokens.api` and
`tokens.cluster`, the install fails with a message saying so. Prefer the Secret; values
passed with `--set` end up in the Helm release and your shell history. The old
`change-me-*` placeholders are public, so the chart and the app both refuse them.
**If a cluster is running with them, replace its tokens now.** That includes installs
made with `values-staging.yaml`, whose `existingSecret` setting used to be ignored.

Key `values.yaml` knobs: `replicaCount`, `image.*`, `tokens.*`, `persistence.*`,
`resources`, `serviceMonitor.enabled`, `autoscaling.*` (HPA, off by default),
`podDisruptionBudget.*` (on by default, `minAvailable: 2` keeps a quorum during
drains), and `config.*` (snapshot interval, TTL min-age, audit file, rate
limits, auto-remediation).

**Backup / restore:** each pod snapshots to its PVC and restores on restart, so
deleting a pod recovers its memory automatically (CI's kind smoke proves this).
For off-cluster backups, `POST /darm/backup?download=1` returns a portable
checksummed archive and `POST /darm/restore` hot-restores from one — see the
[backup tooling](../darm-ann/backup.js) and the
[tutorial](../darm-ann/TUTORIAL.md#5-back-up-and-restore).

### Notes

- **Image**: build once with `docker build -t darm-ann:latest .` and push to a
  registry your cluster can pull from (set `image.repository`/`tag`).
- **Identity**: each pod's self URL is its stable headless DNS name, so peers
  address each other deterministically.
- **Persistence**: the LTM snapshot + audit log live on a per-pod PVC and are
  restored on restart; `terminationGracePeriodSeconds` lets the snapshot-on-
  shutdown finish.
- **Security**: inter-node gossip uses
  `DARM_CLUSTER_TOKEN`. For consensus mTLS between pods, mount a CA + per-pod
  certs and pass them to the transport (see `darm-ann/consensus/certs.js`).
- **Monitoring**: the ServiceMonitor requires the Prometheus Operator;
  otherwise scrape `/darm/metrics` however you prefer.
