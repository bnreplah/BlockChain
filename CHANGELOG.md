# Changelog

All notable changes to the DARM-ANN implementation in this repository.
Format loosely follows [Keep a Changelog](https://keepachangelog.com/).

## [Unreleased] — Deployment hardening

- **Security: authentication bypass fixed.** The guard matched paths case-sensitively while
  Express routes are case-insensitive, so `/DARM/...` skipped it. Every route now needs a token
  except an exact list of probes, the metrics scrape and static pages.
- **Security:** the chain and peer routes (`/register-node*`, `/transaction*`, `/mine`,
  `/recieve-new-block`, `/consensus`, `/blockchain`, explorer lookups) had no authentication.
  Peer URLs must be plain http(s) origins (`DARM_PEER_ALLOWLIST` narrows them), and one
  unreachable peer no longer crashes the node.
- **Security:** the fabric identity was derived from the node's public URL, so anyone could forge
  its adverts. It is now a random seed in `acs.key` next to the snapshot. **The ACSN changes once
  on upgrade.** Snapshot and restore paths are confined to the data directory; dashboard and
  monitor escape API values.
- **BREAKING:** a node without tokens refuses to start (`DARM_ALLOW_ANONYMOUS=1` for a
  loopback-only development node). `/login`, `/token`, `/logout`, `/register` and `/access` are
  removed: none of them worked. `jsonwebtoken` is no longer a dependency.
- **BREAKING:** `POST /darm/alerts` needs a token (`DARM_ALERT_TOKEN` in the compose setup).
- `.env` is no longer tracked. Its old values remain in git history: **rotate them**.
- Block propagation works (the miner posted to a misspelled path) and reports `failedPeers`.
  Limit: a node's long-term memory extends its own chain, after which peers refuse its blocks.
- New: `sh deploy/test-deploy.sh` starts and smoke-tests a 3-node cluster; compose ports are
  published on loopback only.

## [Unreleased] — BFT message binding, no default tokens, dependency cleanup

- **BREAKING (consensus wire format v2).** Every BFT message, nil votes included, is now
  signed over type, height, round, sender and the SHA-256 of the value; tallies are per
  value. Before, the signature covered only a caller-supplied `claim_id` (undefined in the
  cluster/RSM harnesses), so votes for different values or heights could be combined, and a
  leader could send different contents under one id. v1 peers are ignored: upgrade all
  validators of a cluster together. The in-process CDCP path needs no action.
- **Locking** follows Tendermint: a locked node changes value only on a verified
  proof-of-lock. The lock and its proof are stored in the WAL, and a recovered node resumes
  in a round it has not voted in.
- **Liveness fix:** a node whose own vote completed a quorum, and any round's proposer,
  overwrote its live timer with a dead one and could wait forever. Late precommits from past
  rounds now count, and round timeouts grow (to 5x).
- A decision reports the `value` agreed on, and waits for its contents if they are missing.
- **BREAKING (deploy).** No default API tokens. The Helm chart fails without
  `tokens.existingSecret` or explicit tokens; the plain manifest no longer contains a Secret;
  the app refuses `change-me-*`. `tokens.existingSecret`, used by `values-staging.yaml`, was
  ignored by the chart, so such installs ran with the public placeholders: **rotate them**.
- **Dependencies:** removed unused `eccrypto-js`, deprecated `request-promise` (now a small
  `fetch` helper with timeouts that never follows redirects) and `nodemon` (`node --watch`);
  updated `express` and `crypto-js`. `npm audit`: 25 production findings → 0. Needs Node 20+.

## [Unreleased] — Compute pooling and paper alignment

- **CPU + GPU compute pooling** (`fabric/compute.js`): `capability.compute`
  advertises CPUs, GPUs and NPUs (with share and live conditions);
  `computeMatch` routes by device kind through DIRP-1; `planShards` splits jobs
  across CPU and GPU providers by smooth weighted round robin with replicas on
  distinct providers that prefer different backends; owner-consent defaults
  keep phones out unless charging, unmetered and cool.
- **CDCP admission threshold applied to results** (Papers 1/2): tallies admit
  at ⌈τ_c·n⌉ of a shard's replicas and otherwise abstain; spot-check replicas
  implement P66/P67. Mirrors `darm-compute` in DARM-ANMN-LLM.
- **Corrected P39 model** (`admissionProbability`, Volume 1 §41): reproduces
  the papers' tables and Hypothesis H1; `cdcp.modeledAdmission()` reports it
  for the live validator count, labelled *modeled*.
- **Security fixes:** ADVERTISE/WITHDRAW records were accepted from any key
  for any ACSN, so anyone could advertise or withdraw capabilities as another
  ACS (route hijack / routing DoS) — the ACSN is now bound to the signing key;
  adverts must carry a bounded (≤ 1 h), unexpired lifetime not issued in the
  future, an id matching their content, and ≤ 16 KiB size. τ_c ≤ 2/3 (which
  voids quorum intersection, P40) is now refused by CDCP, BFTNode and Replica
  instead of being accepted from config or `DARM_TAU_C`.

## [7.2] — Distributed AI Lens (substrate-agnostic fabric)

Implements the DARM-ANN v7.2 whitepaper: each deployment becomes an **Autonomous
Cognitive System (ACS)** that routes jobs between subnets. `paperVersion` bumped
6.0 → 7.2; OpenAPI `version` 7.2 (39 paths, `fabric` tag).

- **ACS identity + capability advertisements** (`fabric/acs.js`, Part II §2.2):
  Ed25519 identity = ACSN; signed, TTL-scoped ADVERTISE/WITHDRAW; peering policy.
- **Routing Information Base** (`fabric/rib.js`, §2.3): verified advertisements +
  peering graph; no directory authority.
- **DIRP-1 routing** (`fabric/dirp.js`, §2.4): **trust-pruned Dijkstra over the
  RIB graph** (the GTE's shortest-path primitive over a different graph) with
  ACS-path loop prevention. Implements P63, P64, P81 as testable code.
- **Privacy plane** (`fabric/privacy.js`, Part III): confidential-execution
  ladder (`redact`/`attested`/`blind`/`sealed`) + `privacy_mode` + real onion
  routing (X25519 per-hop, ≥3 relays, size-class padding) — P65. Rung-0
  redaction mandatory in onion mode.
- **CCIL** (`fabric/ccil.js`, Part IV): role ladder LEAF→RELAY→ANCHOR→VALIDATOR
  with stake-weighted validator sortition + slashing; PoUI (redundant
  spot-execution, TinyLM-verifier hook) with P67/P68 economics as code.
- **SAL** (`fabric/sal.js`, §4.4/§4.6): five provider classes (CSP/SRP/CEP/MRP/
  TAP) with conformance profiles + Adapter ACS (P79/P80), and the Rail Profile
  Registry (rail-agnostic SETTLE, P82).
- **Fabric facade + endpoints**: full `ADVERTISE→ROUTE→execute→ATTEST→SETTLE`
  lifecycle; `/fabric/{state,advertise,gossip,peer,route,job,query,federated-query,checkpoint,breathe,rails,adapters}`;
  `darm_fabric_*` metrics.
- **Memory fabric — blockchains as shared memory across nodes** (`fabric/
  memoryFederation.js`, §2.1): each node's **real LTM blockchain becomes a
  federated memory shard**. `answerQuery` runs a DIRP-1 QUERY against the LTM
  chain (returns the claim + its block hash + similarity·trust·confidence score);
  `federatedQuery` aggregates peer shards so a fact committed to one node's chain
  is recallable network-wide; `checkpointMemory` takes a verifiable global-chain
  checkpoint of the LTM head. LTM→checkpoints, RRC→cross-subnet federation.
  Endpoints `GET /fabric/query`, `POST /fabric/{federated-query,checkpoint}`;
  metrics `darm_fabric_memory_{height,valid,checkpoints}`.
- **Autonomous breathing — self-correcting, self-routing** (`fabric.breathe`/
  `startBreathing`/`stopBreathing`): a heartbeat tick (`ACS_BREATHE_MS`, default
  60 s) that re-advertises TTL-scoped capabilities (self-routing), reconciles the
  CCIL role to what was earned (self-correcting), and checkpoints the memory
  shard. Endpoint `POST /fabric/breathe`; metric `darm_fabric_breathing`.
- **Phase-1 demo** (`darm-ann/fabricDemo.js`, `npm run darm:fabric`): the
  roadmap §9.1 exit gate — a cross-ACS job with a verifiable receipt + settlement,
  plus the memory-fabric section (a fact committed to ACS-B's blockchain is
  recalled by ACS-A via federated QUERY) and an autonomous breath.
- **Substrate-agnostic core**: fabric modules name no vendor/network/product; a
  CI grep test enforces it (v7.2 §9.2). Docs in `darm-ann/FABRIC.md`.
- **Staging**: `deploy/helm/*/values-staging.yaml`, `STAGING.md` (managed-k8s
  runbook), `.env.example`. CI adds the fabric demo, fabric HTTP smoke, and the
  vendor-name grep test.
- Tests: +33 unit (acs/dirp/privacy/ccil/sal + memory federation + end-to-end)
  and 2 fabric integration tests (job lifecycle + memory federation). 118 unit +
  13 integration green.

## [Unreleased]

### Added — agentic layer
- **Agent tiers** (`darm-ann/agents/tiers.js`): knowledgeable / generalist /
  narrow ("dumb router") / worker (runner-like operating plane).
- **Linked-list agent registry** (`agents/registry.js`, mirroring the repo's
  Chain motif) for agentic registration + tool-capability discovery; the model
  also `observe()`s each registration into memory.
- **Tier-aware router** (`agents/router.js`): dispatches a capability to the
  lowest-capable tier that advertises it, escalating upward; LRU spread.
- **Come-online lifecycle** (`agents/agent.js` + `agents/vpn.js`): join a VPN
  (Tailscale / generic WireGuard / local) → register tier + capabilities →
  heartbeat → deregister on shutdown.
- HTTP endpoints `POST /agents/register|heartbeat|deregister`, `GET /agents`,
  `GET /agents/route`, `GET /agents/escalation`; `darm_agents{tier}` +
  `darm_agents_online` metrics.
- **Deployable templates**: agent Dockerfile with Tailscale built in
  (`deploy/agent/`), and a `darm-agents` Helm chart that deploys a configurable
  fleet of agent tiers. Docs in `darm-ann/AGENTS.md`.
- Tests: agent registry/router/tiers unit tests + a full agentic lifecycle
  integration test (real Agent client → VPN up → register → route → deregister).

### Added — testing & docs hardening
- **Chaos / soak harness** (`darm-ann/chaos.js`, `npm run darm:chaos`): runs the
  multi-process BFT cluster through many heights while randomly killing and
  restarting validators (WAL recovery), asserting liveness + safety (no fork) —
  per-height and final whole-run agreement.
- **Network-partition chaos** (`--partition`, `npm run darm:chaos:partition`):
  splits the cluster so neither side has a quorum, asserts NO progress during
  the split (safety), then heals and asserts progress resumes with agreement.
  This surfaced and fixed a real harness bug (the BFT node was overwriting the
  partition-aware transport dispatcher via autoConnect).
- **Performance-regression gate** in the benchmark (`--min-tps=N` /
  `BENCH_MIN_TPS`): best-of-iterations throughput must meet the SLO or the run
  fails. Wired into CI.
- **OpenAPI 3.1 spec** (`darm-ann/openapi.yaml`, 25 paths) served at
  `GET /darm/openapi.yaml` with a Swagger UI at `GET /darm/docs`.
- CI: chaos/soak + partition smokes, performance-regression gate, OpenAPI
  validation, an in-cluster docs/spec/version check in the kind job, and
  multi-arch (amd64 + arm64) image builds with provenance + SBOM in the release.

### Added — production-readiness pass
- `/darm/version` (build/version info) and `/darm/ready` (readiness probe);
  `darm_build_info` Prometheus metric; version surfaced in `/darm/health`.
- **Integration test harness** (`darm-ann/integration.test.js`, `npm run
  darm:integration`): boots the real server and exercises the full HTTP API —
  version/health/ready, RBAC, rate limiting, the teach→observe→consolidate→query
  lifecycle, gossip mempool, tasks/monitor, audit, metrics, and a
  backup→restore round-trip across two server instances. 10 tests.
- Helm chart hardening: non-root `podSecurityContext`/`securityContext`,
  read-only root FS (+ `/tmp` emptyDir), and an opt-in `NetworkPolicy`.
- Dockerfile runs as the non-root `node` user; build-arg version injection
  (`GIT_COMMIT`, `BUILD_TIME`).

### Added — earlier in this branch
- DARM-ANN v6.0 memory architecture: real ANN (`nn/`), STM + LTM blockchains,
  weighted Markov chain-graph, SLM/TinyLM navigation, RRC, RCE, GTE, ESE, BVAS.
- Multi-round, leader-rotating BFT consensus with Ed25519-signed messages,
  WAL crash recovery, mTLS transport, in-process + TCP transports.
- Replicated state machine: live validator membership via consensus, shared-LTM
  replication, new-node TCP join with state-sync.
- Gossip transaction mempool; CDCP consensus-driven consolidation.
- Persistence (periodic + on-shutdown snapshots), backup/restore tooling and
  endpoints (`/darm/backup`, `/darm/restore`).
- Observability: Prometheus metrics, Grafana dashboard, alert rules +
  Alertmanager, alert-driven auto-remediation, task monitor (SSE).
- Security: RBAC scoped tokens, per-token rate limiting, audit log, server TLS,
  inter-node auth.
- Operator tooling: CLI, dashboard, monitor view.
- Deployment: Docker, Docker Compose (+ Prometheus/Grafana/Alertmanager),
  Kubernetes manifests, Helm chart (HPA, PDB, NetworkPolicy, ServiceMonitor).
- CI: unit + integration tests, demo, multi-process consensus + RSM smokes,
  benchmark, load test, Docker/compose smokes, kind e2e (with PVC restore
  drill), signed release (image + SBOM + cosign).
- Getting-started tutorial (`darm-ann/TUTORIAL.md`).

### Tests
- 87 unit/integration tests (`npm run darm:test`).
- 10 HTTP integration tests (`npm run darm:integration`).
