'use strict';

const crypto = require('crypto');
const BVAS = require('../engine/bvas');
const ValidatorKey = require('./validatorKey');

/**
 * Multi-round Byzantine-fault-tolerant consensus with leader rotation
 * (Tendermint-style), with real Ed25519-signed messages verified at every hop.
 *
 *   round r proposer = sortedValidators[(height + r) mod n]   (round-robin rotation)
 *   per round:  PROPOSE → PREVOTE(value|nil) → PRECOMMIT(value|nil)
 *   commit when ≥ τ_c weighted PRECOMMIT for ONE value; else advance to round r+1
 *
 * WHAT IS SIGNED (protocol v2). Every message, nil votes included, is signed over
 *   [domain, chain_id, type, height, round, value_id, valid_round, from]
 * where value_id is the SHA-256 of the canonical JSON of the value itself. So a signature
 * cannot be reused for another height, round, message type or value, and a proposer cannot
 * send different contents under one id. Tallies are per value_id: votes for different values
 * never add up to a quorum. v1 peers (no height, no value_id) are ignored: upgrade a
 * cluster's nodes together.
 *
 * SAFETY rests on τ_c>2/3 quorum intersection plus locking: a node that precommits a value
 * locks on it and prevotes nothing else, unless a proposal carries a proof-of-lock (a
 * verified prevote quorum) from a round at least as recent as its own lock. That exception
 * keeps LIVENESS when nodes hold different locks. A silent leader costs one timeout.
 *
 * Two execution modes share one state machine:
 *   • synchronous (InProcessBus): driven by runConsensusRound() — pump then
 *     fire timeouts, deterministically, until commit or maxRounds.
 *   • asynchronous (TCP): real setTimeout timers (enable with useTimers:true).
 */
const DOMAIN = 'darm-bft/2';
const TYPES = new Set(['PROPOSE', 'PREVOTE', 'PRECOMMIT']);

// How many rounds ahead of the current one a node will remember messages for. Bounds the
// memory a peer can make us hold: at most FUTURE_WINDOW rounds x (3 types x n senders).
const FUTURE_WINDOW = 64;

/** Deterministic JSON: object keys sorted, so equal values hash equally on every node. */
function canonicalJson(x) {
  if (Array.isArray(x)) return `[${x.map(canonicalJson).join(',')}]`;
  if (x && typeof x === 'object') return `{${Object.keys(x).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(x[k])}`).join(',')}}`;
  return JSON.stringify(x);
}

/** The id consensus votes on: a digest of the value as it appears on the wire. */
function valueId(value) {
  const wire = JSON.stringify(value);
  if (wire === undefined) throw new TypeError('a consensus value must be JSON-serialisable');
  return crypto.createHash('sha256').update(canonicalJson(JSON.parse(wire))).digest('hex');
}

/** Exact bytes a consensus message's signature covers. */
function signedBytes(chainId, m) {
  return Buffer.from(JSON.stringify([DOMAIN, chainId, m.type, m.height, m.round, m.value_id, m.valid_round ?? -1, m.from]));
}

/** Fill in `sig` (and nothing else). value_id is null for a nil vote. */
function signMessage(key, m, chainId = '') {
  return { ...m, sig: key.sign(signedBytes(chainId, m)) };
}

class BFTNode {
  constructor({ nodeId, key, validators, transport, tauC = 0.67, evaluate, onDecide, faulty = false, useTimers = false, timeoutMs = 300, maxRounds = null, wal = null, height = 0, chainId = '', autoConnect = true }) {
    this.nodeId = nodeId;
    this.key = key;
    this.validators = validators;
    this.transport = transport;
    if (!(typeof tauC === 'number' && tauC > 2 / 3 && tauC <= 1)) {
      throw new Error(`tauC must be in (2/3, 1] for quorum intersection (P40), got ${tauC}`);
    }
    this.tauC = tauC;
    this.evaluate = evaluate;
    this.onDecide = onDecide;
    this.faulty = faulty; // simulate a silent/crashed leader (for rotation tests)
    this.useTimers = useTimers;
    this.timeoutMs = timeoutMs;
    this.wal = wal; // optional write-ahead log for crash recovery
    this.height = height;
    this.chainId = chainId; // separates clusters that share validator keys
    this.validatorIds = [...validators.keys()].sort();
    // Simulated rounds are bounded (n+2). With real timers a node must keep retrying: a bounded
    // budget let misaligned nodes exhaust every round in ~2s under load and stall permanently.
    this.maxRounds = maxRounds || (useTimers ? 1000 : this.validatorIds.length + 2);
    this.totalWeight = [...validators.values()].reduce((s, v) => s + v.weight, 0) || 1;
    // autoConnect=false lets an owner multiplex one transport across several
    // consumers (e.g. consensus + state-sync), routing messages to handle().
    if (autoConnect) this.transport.connect(nodeId, (msg) => this.handle(msg));
    this._resetHeight();
  }

  _log(entry) {
    if (this.wal) this.wal.append({ ...entry, height: this.height, node: this.nodeId });
  }

  /**
   * Recover consensus state from the WAL after a crash/restart: the locked value, and the
   * last round entered. start() then resumes in the NEXT round, where this validator has
   * certainly not voted yet, so it cannot equivocate.
   */
  recoverFromWAL() {
    if (!this.wal) return { recovered: false };
    let maxRound = -1;
    for (const e of this.wal.replay()) {
      if (e.node !== this.nodeId || (e.height != null && e.height !== this.height)) continue;
      if (Number.isInteger(e.round)) maxRound = Math.max(maxRound, e.round);
      if (e.t === 'PREVOTE') this._r(e.round).prevoted = true;
      if (e.t === 'PRECOMMIT') {
        this._r(e.round).precommitted = true;
        if (e.choice === 'value') {
          // An entry without value_id (written by protocol v1) still counts as a lock, on an
          // unknown value: the node then votes nil until a proof-of-lock releases it.
          this.locked = { round: e.round, id: e.value_id || null };
          if (e.value_id && e.value !== undefined) {
            this._values.set(e.value_id, e.value);
            if (this._verifyPol(e.pol, e.value_id, e.round)) this.valid = { round: e.round, id: e.value_id, pol: e.pol };
          }
        }
      }
      if (e.t === 'DECIDE') this.decided = true;
    }
    if (maxRound >= 0) {
      this.round = maxRound;
      this.step = 'precommit';
      this._resumeRound = maxRound + 1;
    }
    return { recovered: maxRound >= 0 || this.decided, round: this.round, locked: !!this.locked, decided: this.decided };
  }

  _resetHeight() {
    this.value = null;
    this.round = -1;
    this.step = 'idle';
    this.decided = false;
    this.valueId = null; // digest of this.value (our own input)
    this.locked = null; // { round, id } — the value we last precommitted
    this.valid = null; // { round, id, pol } — latest value seen with a prevote quorum, and its proof
    this._values = new Map(); // value_id -> value, for our input and the proposals we accepted
    this._resumeRound = 0;
    this.rounds = new Map(); // round -> { proposal, prevotes:Map, precommits:Map, prevoted, precommitted }
    this._future = new Map(); // round -> Map(`type:sender` -> msg): AUTHENTICATED messages for rounds ahead of ours
    this._peerRound = new Map(); // validator id -> highest round it has authentically shown us
    this._timer = null;
  }

  _r(round) {
    if (!this.rounds.has(round)) this.rounds.set(round, { proposal: null, prevotes: new Map(), precommits: new Map(), prevoted: false, precommitted: false });
    return this.rounds.get(round);
  }

  _weight(id) {
    const v = this.validators.get(id);
    return v ? v.weight : 0;
  }

  proposerFor(round) {
    // Rotate the leader by both height and round so successive heights and
    // failed rounds pick different proposers.
    return this.validatorIds[(this.height + round) % this.validatorIds.length];
  }

  /**
   * Halt this instance: no more timers, messages or decisions. A node that replaces its
   * instance for a height (restart of a round, a re-attempt) must stop the old one, or two
   * instances of one validator would keep acting on the same height.
   */
  stop() {
    this.decided = true;
    if (this._timer) clearTimeout(this._timer);
    this._timer = null;
  }

  /** Begin consensus on `value`, at round 0 or, after WAL recovery, the first unused round. */
  start(value) {
    this.value = value;
    this.valueId = valueId(value);
    this._values.set(this.valueId, value);
    this.enterRound(this._resumeRound);
  }

  _sign(m) {
    return signMessage(this.key, { ...m, height: this.height, from: this.nodeId }, this.chainId);
  }

  /** Each node judges a value for itself; an evaluator that throws on it means NO. */
  _judge(value) {
    try {
      return this.evaluate(value) || { vote: 'NO', score: 0 };
    } catch (_e) {
      return { vote: 'NO', score: 0 };
    }
  }

  /** Do these senders (distinct by construction: Map keys) hold a τ_c quorum? */
  _isQuorum(ids) {
    let w = 0;
    for (const id of ids) w += this._weight(id);
    return w / this.totalWeight >= this.tauC;
  }

  enterRound(round) {
    if (this.decided || round > this.maxRounds) return;
    this.round = round;
    this.step = 'propose';
    this._log({ t: 'ENTER', round });
    const rs = this._r(round);
    if (this.proposerFor(round) === this.nodeId && !this.faulty) {
      // Re-propose a value that already won a prevote quorum, with the proof, so that nodes
      // locked on something older can move to it. Otherwise propose our own input.
      const lockedId = this.locked && this._values.has(this.locked.id) ? this.locked.id : null;
      const id = this.valid ? this.valid.id : lockedId || this.valueId;
      const value = this._values.get(id);
      rs.lastProposal = this._sign({ type: 'PROPOSE', round, value_id: id, valid_round: this.valid ? this.valid.round : -1, value, pol: this.valid ? this.valid.pol : [] });
      this._send(rs.lastProposal); // self-delivery prevotes it
    }
    this._arm('propose', round);
    if (this.decided || this.round !== round) return;
    this._replayBuffered(round);
  }

  /**
   * Who sent `msg`, if (and only if) it is well-formed, for this height, and cryptographically
   * authentic; else null. Every message type is signed, nil votes included.
   */
  _authenticSender(msg) {
    if (!msg || !TYPES.has(msg.type) || msg.height !== this.height || !Number.isInteger(msg.round) || msg.round < 0) return null;
    const known = this.validators.get(msg.from);
    if (!known) return null;
    if (msg.value_id !== null && typeof msg.value_id !== 'string') return null;
    if (msg.type === 'PROPOSE' && (msg.from !== this.proposerFor(msg.round) || msg.value_id === null)) return null;
    return ValidatorKey.verify(signedBytes(this.chainId, msg), msg.sig, known.publicKeyB64) ? msg.from : null;
  }

  /** Is `pol` a real prevote quorum for `id` in `round`? Each entry is a signed prevote. */
  _verifyPol(pol, id, round) {
    if (!Array.isArray(pol) || pol.length > this.validatorIds.length) return false;
    const senders = new Set();
    for (const m of pol) {
      if (!m || m.type !== 'PREVOTE' || m.round !== round || m.value_id !== id) return false;
      const from = this._authenticSender(m);
      if (!from) return false;
      senders.add(from);
    }
    return this._isQuorum(senders);
  }

  /**
   * A message for a round we have not reached. Messages used to be dropped here, and rounds
   * advanced only by local timers, so a validator that restarted (or lagged) could never line
   * up with peers that had moved on: liveness was lost after crash/restart churn. Now we
   * remember authentic future messages (bounded, one per type and sender) and, once enough
   * distinct validators are provably ahead, skip forward (Tendermint's round-skip rule).
   */
  _onFutureRound(msg) {
    if (!Number.isInteger(msg.round) || msg.round > this.round + FUTURE_WINDOW || msg.round > this.maxRounds) return;
    if (this.round < 0) return; // not started: this instance has no round to advance from
    const from = this._authenticSender(msg);
    if (!from) return;
    let bucket = this._future.get(msg.round);
    if (!bucket) { bucket = new Map(); this._future.set(msg.round, bucket); }
    const key = `${msg.type}:${from}`;
    if (!bucket.has(key)) bucket.set(key, msg); // first one wins; repeats cost a lookup only
    if (msg.round > (this._peerRound.get(from) ?? -1)) this._peerRound.set(from, msg.round);
    const target = this._skipTarget();
    if (target > this.round) this.enterRound(target);
  }

  /**
   * The highest round R such that validators holding more than the tolerated-Byzantine weight
   * (total x (1 - tauC), i.e. f+1 of 7 at tauC 0.67) have each authentically shown they are at
   * round >= R. At least one of them is honest, so R is a round the network really reached.
   */
  _skipTarget() {
    const byzantine = this.totalWeight * (1 - this.tauC);
    const ahead = [...this._peerRound]
      .filter(([, r]) => r > this.round)
      .map(([id, r]) => [this._weight(id), r])
      .sort((a, b) => b[1] - a[1]);
    let weight = 0;
    for (const [w, r] of ahead) {
      weight += w;
      if (weight > byzantine) return r;
    }
    return -1;
  }

  /** On entering `round`: process what we buffered for it; forget rounds we have passed. */
  _replayBuffered(round) {
    const bucket = this._future.get(round);
    for (const r of [...this._future.keys()]) if (r <= round) this._future.delete(r);
    if (!bucket) return;
    const order = { PROPOSE: 0, PREVOTE: 1, PRECOMMIT: 2 };
    for (const m of [...bucket.values()].sort((a, b) => order[a.type] - order[b.type])) {
      if (this.decided || this.round !== round) break;
      this.handle(m);
    }
  }

  _send(msg) {
    // self-deliver + broadcast (so the sender also tallies its own message)
    this.handle(JSON.parse(JSON.stringify(msg)));
    this.transport.broadcast(this.nodeId, msg);
  }

  /** Time out `step` of `round`, if that is still where we are. */
  _arm(step, round) {
    if (!this.useTimers || this.decided || this.round !== round || this.step !== step) return;
    if (this._timer) clearTimeout(this._timer);
    this._timer = setTimeout(() => {
      if (!this.decided && this.round === round && this.step === step) this.onTimeout();
    }, this.timeoutMs * (1 + 0.25 * Math.min(this.round, 16))); // grow (to 5x) so slow or drifted peers overlap
    if (this._timer.unref) this._timer.unref();
  }

  handle(msg) {
    if (this.decided || !msg || msg.height !== this.height) return;
    if (msg.round > this.round) return this._onFutureRound(msg); // ahead of us: remember it, maybe catch up
    // A commit quorum is final whichever round it formed in, so late precommits still count:
    // a node that timed out just before the last one arrived must not miss the decision.
    // So does a late proposal whose contents are all we lack. Other past messages are stale.
    if (msg.round < this.round && msg.type !== 'PRECOMMIT' && !(msg.type === 'PROPOSE' && this._awaiting(msg.round) === msg.value_id)) return;
    if (!this.rounds.has(msg.round) && msg.round < this.round) return; // a round we skipped: no state to add to
    if (!this._authenticSender(msg)) return;
    if (msg.type === 'PROPOSE') return this._onPropose(msg);
    if (msg.type === 'PREVOTE') return this._onPrevote(msg);
    if (msg.type === 'PRECOMMIT') return this._onPrecommit(msg);
  }

  /** value_id that holds a commit quorum in `round` but whose contents we never received. */
  _awaiting(round) {
    const rs = this.rounds.get(round);
    const id = rs && this._quorumValue(rs.precommits);
    return id && !this._values.has(id) ? id : undefined;
  }

  /** The value_id (not nil) that a quorum in `votes` agrees on, if any. */
  _quorumValue(votes) {
    const byId = new Map();
    for (const [from, m] of votes) if (m.value_id !== null) byId.set(m.value_id, [...(byId.get(m.value_id) || []), from]);
    for (const [id, senders] of byId) if (this._isQuorum(senders)) return id;
    return null;
  }

  _onPropose(msg) {
    const rs = this._r(msg.round);
    // First proposal wins. An equivocating leader's other one is only kept if a quorum chose it.
    if (rs.proposal && this._awaiting(msg.round) !== msg.value_id) return;
    let id;
    try { id = valueId(msg.value); } catch (_e) { return; }
    if (id !== msg.value_id) return; // the contents are not what was signed
    const vr = msg.valid_round;
    if (!Number.isInteger(vr) || vr < -1 || vr >= msg.round) return;
    if (vr >= 0 && !this._verifyPol(msg.pol, id, vr)) return;
    if (!this._values.has(id)) this._values.set(id, msg.value);
    if (!rs.proposal) rs.proposal = { id, validRound: vr };
    if (msg.round === this.round) {
      this._doPrevote(msg.round);
      this._checkPrevotes(msg.round);
    }
    this._checkPrecommits(msg.round);
  }

  /**
   * Re-send this node's latest current-round messages. Under lossy transports
   * a node's prevote/precommit may be dropped; periodic re-broadcast (gossip
   * amplification) lets peers eventually receive it without weakening safety —
   * the messages are byte-identical and idempotent on receipt.
   */
  rebroadcast() {
    if (this.decided) return;
    const rs = this.rounds.get(this.round);
    if (!rs) return;
    if (rs.lastProposal) this.transport.broadcast(this.nodeId, rs.lastProposal);
    if (rs.lastPrevote) { this.handle(JSON.parse(JSON.stringify(rs.lastPrevote))); this.transport.broadcast(this.nodeId, rs.lastPrevote); }
    if (rs.lastPrecommit) { this.handle(JSON.parse(JSON.stringify(rs.lastPrecommit))); this.transport.broadcast(this.nodeId, rs.lastPrecommit); }
  }

  _doPrevote(round) {
    const rs = this._r(round);
    if (rs.prevoted) return;
    rs.prevoted = true;
    this.step = 'prevote';
    // Locked: prevote the locked value and nothing else, unless this proposal proves that a
    // quorum prevoted it at or after our lock round (then nobody can have committed ours).
    // Not locked: judge the proposal on its merits.
    const p = rs.proposal;
    const released = !this.locked || (p && p.validRound >= this.locked.round);
    let id = null;
    if (this.locked && !(p && released && p.id !== this.locked.id)) id = this.locked.id;
    else if (p && this._judge(this._values.get(p.id)).vote === 'YES') id = p.id;

    let vote = null;
    if (id !== null) {
      // The vote kept as evidence in the memory chain (BVAS), beside the consensus signature.
      const value = this._values.get(id);
      vote = { claim_id: value && value.claim_id, value_id: id, node_id: this.nodeId, vote: 'YES', vote_score: this._judge(value).score, publicKey: this.key.publicKeyB64 };
      vote.signature = this.key.sign(BVAS.canonicalVoteBytes(vote));
    }
    this._log({ t: 'PREVOTE', round, choice: id === null ? 'nil' : 'value', value_id: id }); // durable before sending
    const pv = { ...this._sign({ type: 'PREVOTE', round, value_id: id }), vote };
    rs.lastPrevote = pv;
    this._send(pv);
    // Sending delivers to ourselves first, so our own vote may just have completed a quorum and
    // moved us on. Arming regardless would replace the next step's timer with a dead one.
    this._arm('prevote', round);
  }

  _onPrevote(msg) {
    if (msg.value_id !== null) {
      const v = msg.vote;
      if (!v || v.vote !== 'YES' || v.node_id !== msg.from || v.value_id !== msg.value_id || v.publicKey !== this.validators.get(msg.from).publicKeyB64 || !BVAS.verifyVote(v)) return;
    }
    const rs = this._r(msg.round);
    if (rs.prevotes.has(msg.from)) return; // one vote per validator and round: the first counts
    rs.prevotes.set(msg.from, msg);
    this._checkPrevotes(msg.round);
  }

  _checkPrevotes(round) {
    const rs = this._r(round);
    const id = this._quorumValue(rs.prevotes);
    if (!id || !this._values.has(id)) return; // no quorum, or we have not seen its contents yet
    if (!this.valid || this.valid.round < round) {
      const pol = [...rs.prevotes.values()].filter((m) => m.value_id === id).map(({ vote, ...m }) => m);
      this.valid = { round, id, pol };
    }
    if (!rs.precommitted) this._doPrecommit(round, id);
  }

  _doPrecommit(round, id) {
    const rs = this._r(round);
    if (rs.precommitted) return;
    rs.precommitted = true;
    this.step = 'precommit';
    if (id === null) {
      this._log({ t: 'PRECOMMIT', round, choice: 'nil' });
    } else {
      this.locked = { round, id };
      // Durable before broadcasting, with everything needed to resume and re-propose the lock.
      this._log({ t: 'PRECOMMIT', round, choice: 'value', value_id: id, value: this._values.get(id), pol: this.valid.pol });
    }
    rs.lastPrecommit = this._sign({ type: 'PRECOMMIT', round, value_id: id });
    this._send(rs.lastPrecommit);
    this._arm('precommit', round);
  }

  _onPrecommit(msg) {
    const rs = this._r(msg.round);
    if (rs.precommits.has(msg.from)) return;
    rs.precommits.set(msg.from, msg);
    this._checkPrecommits(msg.round);
  }

  _checkPrecommits(round) {
    if (this.decided) return;
    const rs = this._r(round);
    const id = this._quorumValue(rs.precommits);
    if (!id || !this._values.has(id)) return; // never decide a value whose contents we lack
    this.decided = true;
    if (this._timer) clearTimeout(this._timer);
    const value = this._values.get(id);
    this._log({ t: 'DECIDE', round, value_id: id, claim_id: value && value.claim_id });
    const yes = [...rs.prevotes.values()].filter((m) => m.value_id === id).map((m) => m.vote);
    if (this.onDecide) this.onDecide({ committed: true, yes, claim_id: value && value.claim_id, value_id: id, value, round });
  }

  /** Timeout-driven progress: nil-vote or rotate to the next round. */
  onTimeout() {
    if (this.decided) return false;
    const rs = this._r(this.round);
    if (this.step === 'propose' && !rs.prevoted) {
      this._doPrevote(this.round); // no proposal seen → prevote nil (or value if locked)
      return true;
    }
    if (this.step === 'prevote' && !rs.precommitted) {
      this._doPrecommit(this.round, null); // no value quorum → precommit nil
      return true;
    }
    if (this.step === 'precommit') {
      if (this.round + 1 <= this.maxRounds) {
        this.enterRound(this.round + 1); // rotate leader
        return true;
      }
    }
    return false;
  }
}

/**
 * Synchronous driver for the InProcessBus: alternate message delivery (pump)
 * with timeout firing until a node commits or rounds are exhausted.
 */
function runConsensusRound(nodes, bus, value, { maxIterations = 400 } = {}) {
  nodes.forEach((n) => n.start(value));
  let idle = 0;
  for (let i = 0; i < maxIterations; i++) {
    bus.pump();
    if (nodes.some((n) => n.decided)) break;
    // Re-broadcast each node's latest votes (gossip amplification recovers
    // messages dropped by a lossy transport), then advance timeouts.
    for (const n of nodes) n.rebroadcast();
    let progressed = false;
    for (const n of nodes) progressed = n.onTimeout() || progressed;
    bus.pump();
    if (nodes.some((n) => n.decided)) break;
    // Allow several "quiet" iterations: under loss, amplification on a later
    // iteration may still deliver a quorum even when one pass made no progress.
    idle = progressed ? 0 : idle + 1;
    if (idle > nodes.length + 3) break;
  }
  return nodes.find((n) => n.decided) ? true : false;
}

module.exports = { BFTNode, runConsensusRound, signMessage, valueId };
