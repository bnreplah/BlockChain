'use strict';

/**
 * DARM-ANN v6.0 — comprehensive unit + integration test suite.
 * Pure Node.js, no framework, no deps.  Run: `node darm-ann/test.js`
 *
 * Covers every module: NN, embedder, LSH, both memory blockchains, RRC,
 * knowledge graph + GTE, ESE, BVAS, validator keys, BFT + transport, CDCP,
 * salience/decay/triage, RCE, Markov chain-graph, TinyLM/NgramLM/registry,
 * navigator, chain adapters, swarm, self-correction, and the facade.
 */

const assert = require('assert');
const crypto = require('crypto');

let passed = 0;
let failed = 0;
let group = '';
function section(name) {
  group = name;
  console.log(`\n[${name}]`);
}
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}\n      ${err.message}`);
  }
}

const DarmAnn = require('./index');
const { fast } = (() => ({ fast: (extra = {}) => new DarmAnn({ nodeId: 'test', config: { cdcp: { tMinAgeMs: 0 }, ...extra } }) }))();

// ───────────────────────── nn/network ─────────────────────────
section('nn/network (MLP backprop)');
{
  const { MLP } = require('./nn/network');
  test('learns XOR (loss → ~0)', () => {
    const net = new MLP({ sizes: [2, 8, 1], activations: ['tanh', 'sigmoid'], lr: 0.05, seed: 3 });
    const X = [[0, 0], [0, 1], [1, 0], [1, 1]];
    const Y = [[0], [1], [1], [0]];
    const loss = net.fit(X, Y, { epochs: 3000, loss: 'bce' });
    assert.ok(loss < 0.05, `loss ${loss}`);
    assert.ok(net.predict([1, 0])[0] > 0.8 && net.predict([1, 1])[0] < 0.2);
  });
  test('deterministic given seed', () => {
    const a = new MLP({ sizes: [3, 4, 1], seed: 9 });
    const b = new MLP({ sizes: [3, 4, 1], seed: 9 });
    assert.deepStrictEqual(Array.from(a.predict([1, 2, 3])), Array.from(b.predict([1, 2, 3])));
  });
}

// ───────────────────────── nn/embedder ─────────────────────────
section('nn/embedder (skip-gram)');
{
  const Embedder = require('./nn/embedder');
  const { cosineSimilarity } = require('./util/embedding');
  test('identical text → identical unit vector', () => {
    const e = new Embedder({ dim: 48 });
    const v = e.embed('byzantine fault tolerance');
    assert.ok(Math.abs(cosineSimilarity(v, e.embed('byzantine fault tolerance')) - 1) < 1e-9);
    let n = 0;
    for (const x of v) n += x * x;
    assert.ok(Math.abs(Math.sqrt(n) - 1) < 1e-9);
  });
  test('training pulls co-occurring words together', () => {
    const e = new Embedder({ dim: 48, lr: 0.1 });
    ['tls forward secrecy ephemeral keys', 'forward secrecy encryption keys', 'banana smoothie yogurt honey'].forEach((t) => e.observe(t));
    e.train({ epochs: 200 });
    const rel = cosineSimilarity(e.embed('tls secrecy'), e.embed('ephemeral encryption keys'));
    const unrel = cosineSimilarity(e.embed('tls secrecy'), e.embed('banana smoothie'));
    assert.ok(rel > unrel, `rel ${rel} unrel ${unrel}`);
  });
}

// ───────────────────────── util/lsh ─────────────────────────
section('util/lsh');
{
  const { LSHIndex } = require('./util/lsh');
  const { embed } = require('./util/embedding');
  test('retrieves an inserted vector as candidate; remove works', () => {
    const idx = new LSHIndex({ dim: 64, tables: 3, bits: 16 });
    const e = embed('quorum intersection safety', 64);
    idx.insert('x', e, { v: 1 });
    assert.ok(idx.candidates(e).has('x'));
    assert.ok(idx.remove('x'));
    assert.ok(!idx.candidates(e).has('x'));
  });
}

// ───────────────────────── memory/chain ─────────────────────────
section('memory/chain (blockchain primitive)');
{
  const Chain = require('./memory/chain');
  test('append + validate', () => {
    const c = new Chain({ name: 't' });
    c.append({ a: 1 });
    c.append({ a: 2 });
    assert.strictEqual(c.height, 3); // genesis + 2
    assert.ok(c.validate().valid);
  });
  test('tampering is detected', () => {
    const c = new Chain({});
    c.append({ a: 1 });
    c.append({ a: 2 });
    c.blocks[1].payload.a = 999; // tamper
    const v = c.validate();
    assert.ok(!v.valid && v.brokenAt === 1);
  });
  test('repair() self-corrects a broken chain', () => {
    const c = new Chain({});
    c.append({ a: 1 });
    c.append({ a: 2 });
    c.blocks[1].payload.a = 999;
    const repaired = c.repair();
    assert.ok(repaired >= 1);
    assert.ok(c.validate().valid);
  });
  test('PoW difficulty produces leading zeros', () => {
    const c = new Chain({ difficulty: 2 });
    const b = c.append({ x: 1 });
    assert.ok(b.hash.startsWith('00'));
    assert.ok(c.validate().valid);
  });
  test('prune removes matching payloads and re-links', () => {
    const c = new Chain({});
    c.append({ keep: false });
    c.append({ keep: true });
    c.prune((p) => p.keep === false);
    assert.ok(c.validate().valid);
  });
}

// ───────────────────────── memory/shortTermMemory ─────────────────────────
section('memory/shortTermMemory (STM blockchain)');
{
  const STM = require('./memory/shortTermMemory');
  const { embed } = require('./util/embedding');
  const mk = (text) => ({ claim_id: crypto.randomUUID(), claim_text: text, embedding: embed(text, 64), confidence: 0.9, salience: 0.7, source_traces: [], validation: {}, created_at: Date.now(), expires_at: Date.now() + 1000, promoted: false, state: 'PENDING', replays: 0, retry_count: 0 });
  test('insert appends to the STM blockchain', () => {
    const s = new STM({ dim: 64 });
    s.insert(mk('alpha claim'));
    assert.strictEqual(s.size, 1);
    assert.strictEqual(s.chain.height, 2);
    assert.ok(s.validateChain().valid);
  });
  test('nearestNeighbor finds a similar entry', () => {
    const s = new STM({ dim: 64 });
    s.insert(mk('byzantine fault tolerance quorum'));
    const hit = s.nearestNeighbor(embed('byzantine fault tolerance quorum', 64));
    assert.ok(hit && hit.similarity > 0.99);
  });
  test('pruneExpired drops expired entries', () => {
    const s = new STM({ dim: 64 });
    s.insert(mk('soon expired'));
    const removed = s.pruneExpired(Date.now() + 5000);
    assert.strictEqual(removed, 1);
    assert.strictEqual(s.size, 0);
  });
}

// ───────────────────────── memory/longTermMemory ─────────────────────────
section('memory/longTermMemory (LTM blockchain)');
{
  const LTM = require('./memory/longTermMemory');
  const { embed } = require('./util/embedding');
  const mem = (text, conf = 0.9) => ({ claim_text: text, embedding: embed(text, 64), confidence: conf, salience: 0.7, consensus_votes: [], proposer: 'p', validation: {} });
  test('commit + LSH query + chain validity', () => {
    const l = new LTM({ dim: 64 });
    const b = l.commit(mem('forward secrecy via ephemeral keys'));
    assert.strictEqual(l.size, 1);
    const hit = l.query(embed('forward secrecy via ephemeral keys', 64), 0.85);
    assert.ok(hit && hit.block.hash === b.hash);
    assert.ok(l.validate().valid);
  });
  test('associative graph wires related memories', () => {
    const l = new LTM({ dim: 64, assocThreshold: 0.3 });
    l.commit(mem('byzantine fault tolerance honest validators safety'));
    l.commit(mem('byzantine fault tolerance quorum consensus safety'));
    assert.ok(l.graphStats().edges >= 1);
  });
  test('supersede removes from served index', () => {
    const l = new LTM({ dim: 64 });
    const b = l.commit(mem('to be superseded'));
    l.markSuperseded(b.hash, null);
    assert.strictEqual(l.query(embed('to be superseded', 64), 0.85), null);
  });
}

// ───────────────────────── memory/rrc ─────────────────────────
section('memory/rapidRetrievalCache');
{
  const RRC = require('./memory/rapidRetrievalCache');
  const { embed } = require('./util/embedding');
  test('index + O(1) hit + invalidate', () => {
    const r = new RRC({ dim: 64 });
    const block = { hash: 'h1', embedding: embed('tendermint bft consensus', 64), claim_text: 'tendermint bft consensus', confidence: 0.95, validation: {} };
    r.indexBlock(block);
    const hit = r.query(embed('tendermint bft consensus', 64));
    assert.ok(hit && hit.source === 'h1');
    assert.ok(r.invalidate('h1'));
    assert.strictEqual(r.query(embed('tendermint bft consensus', 64)), null);
  });
}

// ───────────────────────── engine/knowledgeGraph + gte ─────────────────────────
section('engine/gte (real graph traversal)');
{
  const GTE = require('./engine/gte');
  const KG = require('./engine/knowledgeGraph');
  test('BFS supports related grounded claims', () => {
    const g = new GTE({});
    g.addGrounded('byzantine fault tolerance honest validators');
    const v = g.bfsValidate('byzantine fault tolerance quorum', null, 2);
    assert.ok(v.score > 0 && v.conflict_score === 0);
  });
  test('DFS grounds a reachable claim, not an unrelated one', () => {
    const g = new GTE({});
    g.addGrounded('merkle proofs verify inclusion logarithmic');
    assert.strictEqual(g.dfsAudit('merkle proofs inclusion').type, 'Grounded');
    assert.strictEqual(g.dfsAudit('completely unrelated banana').type, 'Ungrounded');
  });
  test('refuted claim yields conflict', () => {
    const g = new GTE({});
    g.addRefuted('the chain accepts double spends freely');
    const v = g.bfsValidate('chain accepts double spends', null, 2);
    assert.ok(v.conflict_score > 0);
  });
  test('Dijkstra and A* find a path through shared entities', () => {
    const kg = new KG();
    kg.addClaim('alpha beta shared');
    kg.addClaim('shared gamma delta');
    const a = KG.claimNodeId('alpha beta shared');
    const b = KG.claimNodeId('shared gamma delta');
    const d = kg.dijkstra(a, b);
    const s = kg.aStar(a, b);
    assert.ok(d.distance < Infinity && d.path.length >= 3);
    assert.ok(s.distance < Infinity);
  });
}

// ───────────────────────── engine/ese ─────────────────────────
section('engine/ese (deep ensemble + temperature scaling)');
{
  const ESE = require('./engine/ese');
  const Embedder = require('./nn/embedder');
  test('learns to separate taught (valid) from refuted (invalid)', () => {
    const emb = new Embedder({ dim: 48 });
    const ese = new ESE({ embedder: emb, dim: 48, seed: 2 });
    ['secure hashing prevents tampering', 'consensus requires honest majority', 'cryptographic signatures verify identity'].forEach((t) => ese.addExample(t, 1));
    ['the moon is made of cheese', 'gravity pushes objects upward', 'fire is cold'].forEach((t) => ese.addExample(t, 0));
    const good = ese.calibratedConfidence('cryptographic signatures verify identity');
    const bad = ese.calibratedConfidence('the moon is made of cheese');
    assert.ok(good > bad, `good ${good} bad ${bad}`);
  });
  test('epistemic uncertainty is in [0,1]', () => {
    const emb = new Embedder({ dim: 32 });
    const ese = new ESE({ embedder: emb, dim: 32 });
    ese.addExample('alpha fact', 1);
    const u = ese.estimateEpistemicUncertainty('totally novel unrelated thing');
    assert.ok(u >= 0 && u <= 1);
  });
}

// ───────────────────────── consensus/validatorKey + bvas signatures ─────────────────────────
section('consensus/validatorKey (Ed25519)');
{
  const ValidatorKey = require('./consensus/validatorKey');
  const BVAS = require('./engine/bvas');
  test('sign/verify round-trips; tamper fails', () => {
    const k = new ValidatorKey();
    const msg = Buffer.from('consensus message');
    const sig = k.sign(msg);
    assert.ok(ValidatorKey.verify(msg, sig, k.publicKeyB64));
    assert.ok(!ValidatorKey.verify(Buffer.from('tampered'), sig, k.publicKeyB64));
  });
  test('BVAS verifies a genuine vote and rejects a forged one', () => {
    const k = new ValidatorKey();
    const vote = { claim_id: 'c1', node_id: 'n1', vote: 'YES', vote_score: 0.9, publicKey: k.publicKeyB64 };
    vote.signature = k.sign(BVAS.canonicalVoteBytes(vote));
    assert.ok(BVAS.verifyVote(vote));
    const forged = { ...vote, vote_score: 0.1 }; // changed signed field
    assert.ok(!BVAS.verifyVote(forged));
  });
}

// ───────────────────────── engine/bvas (5-stage) ─────────────────────────
section('engine/bvas (5-stage pipeline)');
{
  const BVAS = require('./engine/bvas');
  const LTM = require('./memory/longTermMemory');
  const { embed } = require('./util/embedding');
  test('passes a clean candidate, gates a low-confidence one', () => {
    const bvas = new BVAS({ ltm: new LTM({ dim: 64 }), thetaConf: 0.6 });
    const ok = bvas.validate({ claim_text: 'valid claim', embedding: embed('valid claim', 64), confidence: 0.9 });
    assert.ok(ok.ok && ok.score >= 0.6);
    const low = bvas.validate({ claim_text: 'weak claim', embedding: embed('weak claim', 64), confidence: 0.3 });
    assert.ok(!low.ok);
  });
}

// ───────────────────────── consensus/bft + transport ─────────────────────────
section('consensus/bft (multi-round signed BFT + leader rotation)');
{
  const { InProcessBus } = require('./consensus/transport');
  const { BFTNode, runConsensusRound } = require('./consensus/bft');
  const ValidatorKey = require('./consensus/validatorKey');

  function cluster(n, evaluators, faulty = () => false) {
    const keys = Array.from({ length: n }, () => new ValidatorKey());
    const validators = new Map();
    keys.forEach((k, i) => validators.set(`v${i}`, { publicKeyB64: k.publicKeyB64, weight: 1 }));
    const bus = new InProcessBus();
    let decision = null;
    const nodes = keys.map((k, i) => new BFTNode({ nodeId: `v${i}`, key: k, validators, transport: bus, tauC: 0.67, evaluate: evaluators(i), faulty: faulty(i), onDecide: (r) => { if (!decision) decision = r; } }));
    return { nodes, bus, decision: () => decision };
  }

  test('commits when all honest nodes vote YES', () => {
    const c = cluster(7, () => () => ({ vote: 'YES', score: 0.9 }));
    runConsensusRound(c.nodes, c.bus, { claim_id: 'c1' });
    assert.ok(c.decision() && c.decision().committed);
    assert.strictEqual(c.decision().round, 0);
  });
  test('tolerates f < n/3 Byzantine (2 of 7 vote NO) and still commits', () => {
    const c = cluster(7, (i) => () => ({ vote: i < 2 ? 'NO' : 'YES', score: i < 2 ? 0.1 : 0.9 }));
    runConsensusRound(c.nodes, c.bus, { claim_id: 'c2' });
    assert.ok(c.decision() && c.decision().committed, 'should commit with 5/7 YES');
  });
  test('does NOT commit when quorum fails (3 of 7 vote NO)', () => {
    const c = cluster(7, (i) => () => ({ vote: i < 3 ? 'NO' : 'YES', score: i < 3 ? 0.1 : 0.9 }));
    runConsensusRound(c.nodes, c.bus, { claim_id: 'c3' });
    assert.ok(!c.decision(), 'must not reach 2/3 with only 4/7 YES');
  });
  test('leader rotation: silent round-0 leader → round-1 leader commits', () => {
    // v0 is the round-0 proposer but is faulty (silent). Honest nodes time out,
    // rotate, and the round-1 proposer (v1) drives the commit.
    const c = cluster(7, () => () => ({ vote: 'YES', score: 0.9 }), (i) => i === 0);
    runConsensusRound(c.nodes, c.bus, { claim_id: 'c4' });
    assert.ok(c.decision() && c.decision().committed, 'should still commit despite a silent leader');
    assert.ok(c.decision().round >= 1, `expected rotation to round ≥1, got ${c.decision().round}`);
  });
}

// ───────────────────────── consensus/cdcp ─────────────────────────
section('consensus/cdcp (consensus-driven consolidation)');
{
  test('untaught claim cannot be consolidated', () => {
    const node = fast();
    node.observe({ claim: 'unverifiable assertion xyz', reward: 1, epistemic: { conf_cal: 0.9, u_ep: 0.05 } });
    const r = node.consolidate(node.stm.all()[0].claim_id);
    assert.notStrictEqual(r.status, 'PROMOTED');
    assert.strictEqual(node.ltm.size, 0);
  });
  test('taught claim reaches quorum → committed to LTM', () => {
    const node = fast();
    const c = 'forward secrecy uses ephemeral key exchange';
    node.teach(c);
    node.observe({ claim: c, reward: 1, epistemic: { conf_cal: 0.92, u_ep: 0.05 } });
    const r = node.consolidate(node.stm.all()[0].claim_id);
    assert.strictEqual(r.status, 'PROMOTED', `got ${r.status}`);
    assert.strictEqual(node.ltm.size, 1);
  });
}

// ───────────────────────── pipeline (salience/decay/triage) ─────────────────────────
section('pipeline (salience, decay, triage)');
{
  const { salienceScore, novelty } = require('./pipeline/salience');
  const { decayScore } = require('./pipeline/decay');
  const { DEFAULT_CONFIG } = require('./config');
  test('salience composite in [0,1]; novelty falls with similarity', () => {
    const s = salienceScore({ nov: 1, rlrfWeight: 1, accessFreq: 0, confidence: 0.9 }, DEFAULT_CONFIG.salience);
    assert.ok(s > 0 && s <= 1);
    const { embed } = require('./util/embedding');
    const a = embed('alpha beta', 64);
    assert.ok(novelty(a, [a]) < 0.01);
  });
  test('decay: older < fresher; replays reinforce', () => {
    const e = { salience: 0.8, created_at: Date.now(), replays: 0 };
    assert.ok(decayScore(e, Date.now() + 24 * 3600e3, DEFAULT_CONFIG) < decayScore(e, Date.now(), DEFAULT_CONFIG));
    const r = { salience: 0.8, created_at: Date.now(), replays: 10 };
    const t = Date.now() + 3600e3;
    assert.ok(decayScore(r, t, DEFAULT_CONFIG) > decayScore(e, t, DEFAULT_CONFIG));
  });
  test('triage expires fully-decayed STM entries', () => {
    const node = fast();
    node.observe({ claim: 'transient note', reward: 0.6, epistemic: { conf_cal: 0.65, u_ep: 0.2 } });
    const r = node.triage({ now: Date.now() + 1000 * 3600e3 });
    assert.ok(r.expired >= 1 || node.stm.size === 0);
  });
}

// ───────────────────────── engine/rce ─────────────────────────
section('engine/rce (replay & consolidation)');
{
  test('replay consolidates a taught survivor to LTM', () => {
    const node = fast();
    const c = 'group relative policy optimisation reduces variance';
    node.teach(c);
    node.observe({ claim: c, reward: 1, epistemic: { conf_cal: 0.9, u_ep: 0.05 } });
    const report = node.replay();
    assert.ok(report.promoted >= 1, `promoted ${report.promoted}`);
  });
}

// ───────────────────────── markov chain-graph ─────────────────────────
section('markov/markovGraph (chain graph)');
{
  const MarkovGraph = require('./markov/markovGraph');
  test('transition counts → probabilities; link-chain overlay tracks order', () => {
    const g = new MarkovGraph();
    g.visit('a'); g.visit('b'); g.visit('a'); g.visit('b'); g.visit('c');
    assert.ok(g.prob('a', 'b') > 0);
    assert.strictEqual(g.nextBest('a'), 'b');
    assert.strictEqual(g.chainNext('a'), 'b'); // overlay: a was followed by b
    assert.ok(g.stats().states === 3);
  });
  test('random walk stays within the graph', () => {
    const g = new MarkovGraph();
    g.observeTransition('x', 'y'); g.observeTransition('y', 'z');
    const path = g.randomWalk('x', 5, () => 0);
    assert.ok(path.length >= 1 && path[0] === 'x');
  });
}

// ───────────────────────── nn/tinyLM, ngramLM, registry ─────────────────────────
section('nn/tinyLM + ngramLM + registry (SLMs)');
{
  const TinyLM = require('./nn/tinyLM');
  const NgramLM = require('./nn/ngramLM');
  const ModelRegistry = require('./nn/modelRegistry');
  const Embedder = require('./nn/embedder');
  test('TinyLM scores an observed transition above an unobserved one', () => {
    const A = 'alpha encryption keys handshake protocol';
    const B = 'beta consensus quorum commit safety';
    const C = 'gamma photosynthesis chlorophyll sunlight leaves';
    const emb = new Embedder({ dim: 48, lr: 0.1 });
    [A, B, C].forEach((t) => emb.observe(t));
    emb.train({ epochs: 120 });
    const lm = new TinyLM({ embedder: emb, dim: 48, seed: 4 });
    for (let i = 0; i < 8; i++) {
      lm.observeTransition(A, B); // A → B is the only observed transition
      lm.observeTransition(B, C);
    }
    lm.trainIfDirty({ epochs: 1200 });
    const good = lm.score(A, B); // observed transition
    const bad = lm.score(A, C); // never observed from A
    assert.ok(good > bad, `observed ${good.toFixed(3)} should beat unobserved ${bad.toFixed(3)}`);
    assert.ok(good >= 0 && good <= 1);
  });
  test('NgramLM gives higher likelihood to trained text', () => {
    const lm = new NgramLM({ n: 2 });
    lm.train('byzantine fault tolerance requires honest majority');
    const seen = lm.logLikelihood('byzantine fault tolerance');
    const unseen = lm.logLikelihood('xylophone quasar nebula');
    assert.ok(seen > unseen);
  });
  test('registry routes by kind', () => {
    const r = new ModelRegistry();
    r.register('t', { mark: 1 }, { kind: 'tinyLM' });
    r.register('s', { mark: 2 }, { kind: 'slm' });
    assert.strictEqual(r.route({ kind: 'slm' }).model.mark, 2);
  });
}

// ───────────────────────── markov/navigator ─────────────────────────
section('markov/navigator (model-directed traversal)');
{
  test('navigator produces a directed path over the chain graph', () => {
    const node = fast();
    const claims = ['start node alpha', 'middle node beta', 'final node gamma'];
    for (const c of claims) node.observe({ claim: c, reward: 0.9, epistemic: { conf_cal: 0.8, u_ep: 0.1 } });
    const { path } = node.navigate('start node alpha', 5);
    assert.ok(path.length >= 1 && path[0] === 'start node alpha');
  });
}

// ───────────────────────── network/chainAdapter ─────────────────────────
section('network/chainAdapter (poly-chain morphism)');
{
  const { standaloneAdapter, powAdapter } = require('./network/chainAdapter');
  test('standalone adapter produces a linked hash', () => {
    const a = standaloneAdapter();
    const r1 = a.commit({ claim_text: 'x', confidence: 0.9 }, '00');
    const r2 = a.commit({ claim_text: 'y', confidence: 0.9 }, r1.hash);
    assert.ok(r1.hash && r2.hash && r1.hash !== r2.hash);
  });
  test('pow adapter mines leading zeros', () => {
    const a = powAdapter({ difficulty: 3 });
    const r = a.commit({ claim_text: 'z', confidence: 0.9 }, '00');
    assert.ok(r.hash.startsWith('000'));
  });
  test('morph swaps substrate at runtime, preserving blocks', () => {
    const node = new DarmAnn({ nodeId: 'morph', config: { cdcp: { tMinAgeMs: 0 } }, adapter: standaloneAdapter() });
    const c1 = 'distributed ledgers use hash chains';
    node.teach(c1);
    node.observe({ claim: c1, reward: 1, epistemic: { conf_cal: 0.9, u_ep: 0.05 } });
    node.consolidate(node.stm.all()[0].claim_id);
    const before = node.ltm.size;
    node.morph(powAdapter({ difficulty: 2 }));
    const c2 = 'photosynthesis converts light to energy in plants';
    node.teach(c2);
    node.observe({ claim: c2, reward: 1, epistemic: { conf_cal: 0.9, u_ep: 0.05 } });
    node.consolidate(node.stm.all().find((e) => !e.promoted).claim_id);
    assert.strictEqual(node.ltm.size, before + 1);
    assert.ok(node.ltm.blocks[before].hash.startsWith('00'));
  });
}

// ───────────────────────── network/swarm ─────────────────────────
section('network/swarm (cross-chain pollination)');
{
  const { standaloneAdapter, powAdapter } = DarmAnn.adapters;
  test('pollination disseminates a memory to a peer chain', () => {
    const a = new DarmAnn({ nodeId: 'A', config: { cdcp: { tMinAgeMs: 0 } }, adapter: standaloneAdapter() });
    const b = new DarmAnn({ nodeId: 'B', config: { cdcp: { tMinAgeMs: 0 } }, adapter: powAdapter({ difficulty: 1 }) });
    const c = 'cross chain pollination spreads validated knowledge';
    a.teach(c);
    a.observe({ claim: c, reward: 1, epistemic: { conf_cal: 0.95, u_ep: 0.05 } });
    a.consolidate(a.stm.all()[0].claim_id);
    const swarm = new DarmAnn.Swarm({ nodes: [a, b] });
    const report = swarm.pollinate({ topK: 5 });
    assert.ok(report.accepted >= 1);
    assert.ok(b.ltm.size >= 1, 'peer B re-consolidated the pollinated memory');
  });
}

// ───────────────────────── self-correction ─────────────────────────
section('self-correction');
{
  test('selfCorrect repairs a tampered STM blockchain', () => {
    const node = fast();
    node.observe({ claim: 'a durable claim worth keeping', reward: 1, epistemic: { conf_cal: 0.9, u_ep: 0.05 } });
    node.stm.chain.blocks[1].payload.claim_text = 'TAMPERED';
    assert.ok(!node.stm.validateChain().valid);
    const report = node.selfCorrect();
    assert.ok(report.stmRepaired >= 1);
    assert.ok(node.stm.validateChain().valid);
  });
  test('selfCorrect supersedes an LTM entry that becomes refuted', () => {
    const node = fast();
    const c = 'the protocol is perfectly secure forever';
    node.teach(c);
    node.observe({ claim: c, reward: 1, epistemic: { conf_cal: 0.9, u_ep: 0.05 } });
    node.consolidate(node.stm.all()[0].claim_id);
    assert.strictEqual(node.ltm.size, 1);
    node.refute(c); // new evidence contradicts it
    const report = node.selfCorrect();
    assert.ok(report.superseded >= 1);
    assert.ok(node.ltm.blocks[0].superseded);
  });
}

// ───────────────────────── consensus WAL (crash recovery) ─────────────────────────
section('consensus/wal (crash recovery)');
{
  const WAL = require('./consensus/wal');
  const { InProcessBus } = require('./consensus/transport');
  const { BFTNode, valueId } = require('./consensus/bft');
  const ValidatorKey = require('./consensus/validatorKey');
  test('WAL append + replay round-trips', () => {
    const w = new WAL();
    w.append({ t: 'ENTER', round: 0 });
    w.append({ t: 'PRECOMMIT', round: 0, choice: 'value' });
    assert.strictEqual(w.replay().length, 2);
    assert.strictEqual(w.replay()[1].choice, 'value');
  });
  test('recovers a lock from WAL → will not equivocate after restart', () => {
    const key = new ValidatorKey();
    const validators = new Map([['v0', { publicKeyB64: key.publicKeyB64, weight: 1 }]]);
    const wal = new WAL();
    // Simulate a pre-crash node that entered round 0 and precommitted the value.
    wal.append({ t: 'ENTER', round: 0, height: 0, node: 'v0' });
    wal.append({ t: 'PREVOTE', round: 0, height: 0, node: 'v0', choice: 'value' });
    const value = { claim_id: 'tcp' };
    wal.append({ t: 'PRECOMMIT', round: 0, height: 0, node: 'v0', choice: 'value', value_id: valueId(value), value, pol: [] });
    // Restart: a fresh node whose policy would now vote NO.
    const node = new BFTNode({ nodeId: 'v0', key, validators, transport: new InProcessBus(), tauC: 0.67, evaluate: () => ({ vote: 'NO', score: 0.1 }), wal });
    const rec = node.recoverFromWAL();
    assert.ok(rec.recovered && rec.locked, 'should recover a lock');
    // Because it is locked, a prevote in a later round must still choose 'value'.
    // Even when handed a different input, and although its policy now says NO.
    const sent = [];
    node.transport.broadcast = (_f, m) => { if (m.type === 'PREVOTE') sent.push(m); };
    node.start({ claim_id: 'something-else' });
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].value_id, valueId(value), 'locked node must keep prevoting its value (no equivocation)');
    assert.strictEqual(sent[0].round, 1, 'and only in a round it has not voted in');
  });
}

// ───────────────────────── replicated state machine: live membership via consensus ─────────────────────────
// ───────────────────────── gossip mempool ─────────────────────────
section('consensus/mempool (gossip tx propagation)');
{
  const { InProcessBus } = require('./consensus/transport');
  const Mempool = require('./consensus/mempool');
  const ValidatorKey = require('./consensus/validatorKey');

  function gossipNet(n, fanout = 3) {
    const bus = new InProcessBus();
    const ids = Array.from({ length: n }, (_, i) => `v${i}`);
    // Seeded PRNG → deterministic gossip fan-out (no flaky coverage).
    let s = 12345;
    const rng = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
    const pools = ids.map((id) => new Mempool({ nodeId: id, key: new ValidatorKey(), transport: bus, fanout, ttl: n + 2, rng }));
    pools.forEach((p) => p.setPeers(ids));
    pools.forEach((p) => bus.connect(p.nodeId, (msg) => p.handle(msg)));
    return { bus, pools };
  }

  test('a tx submitted at one node reaches every node via gossip', () => {
    const { bus, pools } = gossipNet(6);
    pools[3].submit('memory', { claim: 'gossiped fact' });
    bus.pump();
    assert.ok(pools.every((p) => p.size() === 1), 'all nodes hold the tx');
    const ids = new Set(pools.map((p) => p.take(1)[0].id));
    assert.strictEqual(ids.size, 1, 'same tx id everywhere');
  });

  test('duplicate gossip is deduplicated (no infinite re-broadcast)', () => {
    const { bus, pools } = gossipNet(5);
    const tx = pools[0].submit('memory', { claim: 'dup' });
    bus.pump();
    // Re-inject the same tx at another node; pool size must stay 1.
    pools[2].handle({ type: 'TX_GOSSIP', ttl: 5, tx });
    bus.pump();
    assert.ok(pools.every((p) => p.size() === 1));
  });

  test('a forged tx (bad signature) is dropped by peers', () => {
    const { bus, pools } = gossipNet(4);
    const tx = pools[0].submit('memory', { claim: 'real' });
    const forged = { ...tx, payload: { claim: 'tampered' } }; // id no longer matches/sig invalid
    pools[1].handle({ type: 'TX_GOSSIP', ttl: 4, tx: forged });
    bus.pump();
    assert.ok(pools.every((p) => p.size() === 1), 'forged tx not admitted');
  });

  test('committed txns are removed from the pool', () => {
    const { bus, pools } = gossipNet(3);
    const tx = pools[0].submit('memory', { claim: 'to commit' });
    bus.pump();
    pools.forEach((p) => p.remove([tx.id]));
    assert.ok(pools.every((p) => p.size() === 0));
    // Dedup memory persists: re-gossip does not re-admit a committed tx.
    pools[1].handle({ type: 'TX_GOSSIP', ttl: 3, tx });
    bus.pump();
    assert.ok(pools.every((p) => p.size() === 0), 'committed tx not re-admitted');
  });
}

// ───────────────────────── fault injection (safety + liveness) ─────────────────────────
section('consensus/bft fault injection');
{
  const { InProcessBus } = require('./consensus/transport');
  const { BFTNode, runConsensusRound } = require('./consensus/bft');
  const ValidatorKey = require('./consensus/validatorKey');

  function cluster(n, faults, evaluators) {
    const keys = Array.from({ length: n }, () => new ValidatorKey());
    const validators = new Map();
    keys.forEach((k, i) => validators.set(`v${i}`, { publicKeyB64: k.publicKeyB64, weight: 1 }));
    const bus = new InProcessBus({ faults });
    let decision = null;
    const nodes = keys.map((k, i) => new BFTNode({ nodeId: `v${i}`, key: k, validators, transport: bus, tauC: 0.67, evaluate: (evaluators && evaluators(i)) || (() => ({ vote: 'YES', score: 0.9 })), onDecide: (r) => { if (!decision) decision = r; } }));
    return { nodes, bus, decision: () => decision };
  }

  test('liveness: random 20% message drop still reaches commit', () => {
    let seed = 42;
    const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const c = cluster(7, { drop: () => rand() < 0.2 });
    runConsensusRound(c.nodes, c.bus, { claim_id: 'drop20' });
    assert.ok(c.decision() && c.decision().committed, 'should still commit under 20% loss');
    assert.ok(c.bus.stats.dropped > 0, 'drops actually occurred');
  });

  test('liveness: a partitioned minority (2 of 7) does not block commit', () => {
    // Cut v5,v6 off from everyone — the 5-node majority must still commit.
    const partition = new Set();
    for (const a of ['v5', 'v6']) for (const b of ['v0', 'v1', 'v2', 'v3', 'v4']) { partition.add(`${a}|${b}`); }
    const c = cluster(7, { partition });
    runConsensusRound(c.nodes, c.bus, { claim_id: 'partition' });
    assert.ok(c.decision() && c.decision().committed, 'majority commits despite the partition');
  });

  test('safety: total partition (no quorum reachable) does NOT commit', () => {
    // Split into {v0,v1,v2} | {v3,v4,v5,v6}; neither side reaches 2/3 of 7.
    const A = ['v0', 'v1', 'v2'];
    const B = ['v3', 'v4', 'v5', 'v6'];
    const partition = new Set();
    for (const a of A) for (const b of B) partition.add(`${a}|${b}`);
    const c = cluster(7, { partition });
    runConsensusRound(c.nodes, c.bus, { claim_id: 'split' });
    assert.ok(!c.decision(), 'no side has a 2/3 quorum → must not commit');
  });
}

// ───────────────────────── Byzantine equivocation ─────────────────────────
section('consensus/bft Byzantine equivocation');
{
  const { InProcessBus } = require('./consensus/transport');
  const { BFTNode, runConsensusRound, signMessage, valueId } = require('./consensus/bft');
  const ValidatorKey = require('./consensus/validatorKey');
  const BVAS = require('./engine/bvas');

  function honestCluster(n, byzantineIdx = []) {
    const keys = Array.from({ length: n }, () => new ValidatorKey());
    const validators = new Map();
    keys.forEach((k, i) => validators.set(`v${i}`, { publicKeyB64: k.publicKeyB64, weight: 1 }));
    const bus = new InProcessBus();
    let decision = null;
    const nodes = keys.map((k, i) => new BFTNode({ nodeId: `v${i}`, key: k, validators, transport: bus, tauC: 0.67, evaluate: () => ({ vote: 'YES', score: 0.9 }), onDecide: (r) => { if (!decision) decision = r; } }));
    return { keys, validators, bus, nodes, decision: () => decision };
  }

  test('an equivocating voter is counted once per round (no double-weight)', () => {
    const c = honestCluster(7);
    // The honest round-0 proposer is whoever proposerFor(0) selects.
    const proposerId = c.nodes[0].proposerFor(0);
    c.nodes.forEach((nd) => nd.start({ claim_id: 'equiv' }));
    c.bus.pump();
    // v1 (Byzantine) sends a SECOND, differently-scored prevote for the same round.
    const vIdx = 1;
    const id = valueId({ claim_id: 'equiv' });
    const dup = { claim_id: 'equiv', value_id: id, node_id: 'v1', vote: 'YES', vote_score: 0.123456, publicKey: c.keys[vIdx].publicKeyB64 };
    dup.signature = c.keys[vIdx].sign(BVAS.canonicalVoteBytes(dup));
    c.nodes.forEach((nd) => nd.handle({ ...signMessage(c.keys[vIdx], { type: 'PREVOTE', height: 0, round: 0, value_id: id, from: 'v1' }), vote: dup }));
    c.bus.pump();
    // Each honest node's round-0 prevote tally has exactly ONE entry for v1.
    for (const nd of c.nodes) {
      const rs = nd.rounds.get(0);
      assert.notStrictEqual(rs.prevotes.get('v1').vote.vote_score, 0.123456, 'the first vote stands; the second is not counted');
    }
  });

  test('safety: f Byzantine equivocators cannot forge a quorum (4 honest of 7 < 2/3)', () => {
    // 3 Byzantine nodes (v0,v1,v2) try to push a value while the 4 honest nodes
    // (v3..v6) vote NO. 4/7 < ⌈2/3·7⌉=5, so no commit may occur.
    const keys = Array.from({ length: 7 }, () => new ValidatorKey());
    const validators = new Map();
    keys.forEach((k, i) => validators.set(`v${i}`, { publicKeyB64: k.publicKeyB64, weight: 1 }));
    const bus = new InProcessBus();
    let decision = null;
    const nodes = keys.map((k, i) => new BFTNode({
      nodeId: `v${i}`, key: k, validators, transport: bus, tauC: 0.67,
      evaluate: () => ({ vote: i < 3 ? 'YES' : 'NO', score: i < 3 ? 0.9 : 0.0 }),
      onDecide: (r) => { if (!decision) decision = r; },
    }));
    runConsensusRound(nodes, bus, { claim_id: 'byz' });
    assert.ok(!decision, 'Byzantine minority cannot manufacture a 2/3 quorum');
  });

  test('a vote with a valid signature but wrong signer identity is rejected', () => {
    const c = honestCluster(5);
    // Forge: claim to be v2 but sign with v4's key (publicKey won't match v2's).
    const forged = { claim_id: 'x', node_id: 'v2', vote: 'YES', vote_score: 0.9, publicKey: c.keys[4].publicKeyB64 };
    forged.signature = c.keys[4].sign(BVAS.canonicalVoteBytes(forged));
    const target = c.nodes[0];
    target.start({ claim_id: 'x' });
    const id = valueId({ claim_id: 'x' });
    target.handle({ ...signMessage(c.keys[4], { type: 'PREVOTE', height: 0, round: 0, value_id: id, from: 'v2' }), vote: forged });
    const rs = target.rounds.get(0);
    // v2's slot must not be filled by a key that isn't v2's registered key.
    assert.ok(!rs.prevotes.has('v2'), 'identity-mismatched vote rejected');
  });
}

section('consensus/replica (live membership as consensus txns)');
{
  const { InProcessBus } = require('./consensus/transport');
  const { Replica, runHeight } = require('./consensus/replica');
  const ValidatorKey = require('./consensus/validatorKey');
  const WAL = require('./consensus/wal');

  function makeReplicas(n) {
    const keys = Array.from({ length: n }, () => new ValidatorKey());
    const base = new Map();
    keys.forEach((k, i) => base.set(`v${i}`, { publicKeyB64: k.publicKeyB64, weight: 1 }));
    const reps = keys.map((k, i) => new Replica({ nodeId: `v${i}`, key: k, validators: base, tauC: 0.67 }));
    return { keys, reps };
  }

  test('cluster grows and shrinks live, with every replica agreeing', () => {
    const bus = new InProcessBus();
    const { reps } = makeReplicas(4);

    assert.ok(runHeight(reps, bus, { type: 'memory', claim: 'genesis fact' }).committed);
    assert.ok(reps.every((r) => r.height === 1 && r.size() === 4));

    // JOIN: a brand-new validator (its own key) added via a consensus txn.
    const v4 = new ValidatorKey();
    const join = { type: 'add-validator', nodeId: 'v4', publicKeyB64: v4.publicKeyB64, weight: 1 };
    assert.ok(runHeight(reps, bus, join).committed);
    assert.ok(reps.every((r) => r.size() === 5), 'all replicas grew to 5');

    // The new node starts from the agreed state and participates next height.
    const r4 = new Replica({ nodeId: 'v4', key: v4, validators: reps[0].set, tauC: 0.67 });
    r4.height = reps[0].height;
    const all = [...reps, r4];
    assert.ok(runHeight(all, bus, { type: 'memory', claim: 'post-join fact' }).committed, 'commits with 5 validators');
    assert.ok(all.every((r) => r.size() === 5 && r.height === 3));

    // LEAVE: remove v4 via consensus.
    assert.ok(runHeight(all, bus, { type: 'remove-validator', nodeId: 'v4' }).committed);
    assert.ok(reps.every((r) => r.size() === 4), 'all replicas shrank to 4');
    // Every replica agrees on the committed log.
    const ref = JSON.stringify(reps[0].log.map((e) => e.value));
    assert.ok(reps.every((r) => JSON.stringify(r.log.map((e) => e.value)) === ref), 'logs agree');
  });

  test('memory consolidation through the RSM yields one replicated LTM', () => {
    const LongTermMemory = require('./memory/longTermMemory');
    const Embedder = require('./nn/embedder');
    const bus = new InProcessBus();
    const keys = Array.from({ length: 4 }, () => new ValidatorKey());
    const base = new Map();
    keys.forEach((k, i) => base.set(`v${i}`, { publicKeyB64: k.publicKeyB64, weight: 1 }));
    // Each replica applies committed memory txns to its OWN LTM + embedder.
    // Deterministic init ⇒ identical embeddings ⇒ identical block hashes.
    const ltms = keys.map(() => new LongTermMemory({ dim: 64 }));
    const embs = keys.map(() => new Embedder({ dim: 64 }));
    const reps = keys.map((k, i) =>
      new Replica({
        nodeId: `v${i}`, key: k, validators: base, tauC: 0.67,
        apply: (value) => {
          if (value.type === 'memory') ltms[i].commit({ claim_text: value.claim, embedding: embs[i].embed(value.claim), confidence: value.confidence || 0.9, salience: 0.7, consensus_votes: [], proposer: 'rsm', validation: {} });
        },
      })
    );
    runHeight(reps, bus, { type: 'memory', claim: 'forward secrecy via ephemeral keys', confidence: 0.9 });
    runHeight(reps, bus, { type: 'memory', claim: 'merkle proofs verify inclusion', confidence: 0.9 });
    const heads = ltms.map((l) => l.blocks.map((b) => b.hash).join(','));
    assert.ok(ltms.every((l) => l.size === 2), 'each replica committed 2 blocks');
    assert.ok(heads.every((h) => h === heads[0]), 'all LTM chains are byte-identical');
  });

  test('WAL recovery rebuilds replica state after a crash', () => {
    const bus = new InProcessBus();
    const keys = Array.from({ length: 4 }, () => new ValidatorKey());
    const base = new Map();
    keys.forEach((k, i) => base.set(`v${i}`, { publicKeyB64: k.publicKeyB64, weight: 1 }));
    const wals = keys.map(() => new WAL());
    const reps = keys.map((k, i) => new Replica({ nodeId: `v${i}`, key: k, validators: base, tauC: 0.67, wal: wals[i] }));
    const v4 = new ValidatorKey();
    runHeight(reps, bus, { type: 'memory', claim: 'a' });
    runHeight(reps, bus, { type: 'add-validator', nodeId: 'v4', publicKeyB64: v4.publicKeyB64, weight: 1 });
    assert.strictEqual(reps[0].height, 2);

    // "Crash" v0 and rebuild from its WAL.
    const recovered = new Replica({ nodeId: 'v0', key: keys[0], validators: base, tauC: 0.67, wal: wals[0] });
    const rec = recovered.recover();
    assert.ok(rec.recovered && recovered.height === 2 && recovered.size() === 5, JSON.stringify(rec));
  });

  test('WAL compaction (wired to a state snapshot) keeps recovery correct', () => {
    const bus = new InProcessBus();
    const keys = Array.from({ length: 4 }, () => new ValidatorKey());
    const base = new Map();
    keys.forEach((k, i) => base.set(`v${i}`, { publicKeyB64: k.publicKeyB64, weight: 1 }));
    const wal = new WAL();
    const reps = keys.map((k, i) => new Replica({ nodeId: `v${i}`, key: k, validators: base, tauC: 0.67, wal: i === 0 ? wal : new WAL() }));
    runHeight(reps, bus, { type: 'memory', claim: 'a' });
    runHeight(reps, bus, { type: 'memory', claim: 'b' });
    runHeight(reps, bus, { type: 'memory', claim: 'c' });
    const before = wal.replay().length;
    const snap = reps[0].snapshotState();
    reps[0].compactWAL(); // safe: state is captured by the snapshot
    assert.ok(wal.replay().length < before, 'WAL shrank after compaction');

    // Restart from snapshot + (compacted) WAL.
    const r = new Replica({ nodeId: 'v0', key: keys[0], validators: base, tauC: 0.67, wal });
    r.loadState(snap);
    r.recover();
    assert.strictEqual(r.height, reps[0].height, 'recovered height matches');
    assert.strictEqual(r.size(), reps[0].size());
  });
}

// ───────────────────────── mempool-driven RSM (any node proposes) ─────────────────────────
section('consensus/replica driven by the gossip mempool');
{
  const { InProcessBus } = require('./consensus/transport');
  const { Replica, runHeight } = require('./consensus/replica');
  const Mempool = require('./consensus/mempool');
  const ValidatorKey = require('./consensus/validatorKey');

  test('txns submitted at any node propagate and are committed by the proposer', () => {
    const consensusBus = new InProcessBus();
    const gossipBus = new InProcessBus();
    const n = 4;
    const keys = Array.from({ length: n }, () => new ValidatorKey());
    const base = new Map();
    keys.forEach((k, i) => base.set(`v${i}`, { publicKeyB64: k.publicKeyB64, weight: 1 }));
    const ids = keys.map((_, i) => `v${i}`);
    let s = 99;
    const rng = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
    const reps = keys.map((k, i) => new Replica({ nodeId: `v${i}`, key: k, validators: base, tauC: 0.67 }));
    const pools = keys.map((k, i) => new Mempool({ nodeId: `v${i}`, key: k, transport: gossipBus, fanout: 3, ttl: n + 2, rng }));
    pools.forEach((p) => p.setPeers(ids));
    pools.forEach((p) => gossipBus.connect(p.nodeId, (m) => p.handle(m)));

    // Two DIFFERENT nodes submit txns (not an orchestrator).
    const t1 = pools[2].submit('memory', { claim: 'fact from node 2' });
    const t3 = pools[0].submit('memory', { claim: 'fact from node 0' });
    gossipBus.pump();
    assert.ok(pools.every((p) => p.size() === 2), 'both txns reached every mempool');

    // Each height: the round-robin proposer pulls its OWN mempool's head tx.
    for (let h = 0; h < 2; h++) {
      const proposerId = ids[(reps[0].height) % ids.length];
      const pIdx = ids.indexOf(proposerId);
      const tx = pools[pIdx].take(1)[0];
      const value = { type: 'memory', claim: tx.payload.claim, txId: tx.id };
      const r = runHeight(reps, consensusBus, value);
      assert.ok(r.committed, `height ${h} committed`);
      pools.forEach((p) => p.remove([tx.id])); // committed txns leave every pool
    }
    assert.ok(reps.every((rp) => rp.height === 2), 'two heights committed');
    assert.ok(pools.every((p) => p.size() === 0), 'all submitted txns consumed');
    // Every replica agrees on the same ordered log.
    const ref = JSON.stringify(reps[0].log.map((e) => e.value.claim));
    assert.ok(reps.every((rp) => JSON.stringify(rp.log.map((e) => e.value.claim)) === ref), 'logs agree');
  });
}

// ───────────────────────── dynamic validator-set membership ─────────────────────────
section('dynamic validator-set membership');
{
  test('add/remove validators changes the live quorum set; consensus uses it', () => {
    const node = fast();
    const c = 'membership changes apply at the next consolidation epoch';
    node.teach(c);
    const before = node.cdcp.voters.length;
    const added = node.addValidator();
    assert.strictEqual(node.cdcp.voters.length, before + 1);
    assert.strictEqual(node.cdcp._validatorSet().size, before + 1, 'round uses the new set');
    const rem = node.removeValidator(added.nodeId);
    assert.ok(rem.ok && node.cdcp.voters.length === before);
    assert.ok(node.removeValidator(node.self.nodeId).ok === false, 'cannot remove self');
    assert.ok(node.state().cluster.membershipVersion >= 2);
    // Consolidation still works against the (changed) set.
    node.observe({ claim: c, reward: 1, epistemic: { conf_cal: 0.9, u_ep: 0.05 } });
    assert.strictEqual(node.consolidate(node.stm.all()[0].claim_id).status, 'PROMOTED');
  });
}

// ───────────────────────── persistence (deploy / restart) ─────────────────────────
section('persistence (save / load)');
{
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  test('snapshot → restore preserves LTM, retrieval, chains, markov', () => {
    const node = fast();
    const c = 'persisted consolidated knowledge survives restart';
    node.teach(c);
    node.observe({ claim: c, reward: 1, epistemic: { conf_cal: 0.92, u_ep: 0.05 } });
    node.consolidate(node.stm.all()[0].claim_id);
    node.observe({ claim: 'a second observed step', reward: 0.8, epistemic: { conf_cal: 0.8, u_ep: 0.1 } });
    assert.strictEqual(node.ltm.size, 1);

    const file = path.join(os.tmpdir(), `darm-snap-${process.pid}-${Date.now()}.json`);
    node.save(file);
    const restored = DarmAnn.load(file, { config: { cdcp: { tMinAgeMs: 0 } } });
    fs.unlinkSync(file);

    assert.strictEqual(restored.ltm.size, 1, 'LTM blocks restored');
    assert.ok(restored.ltm.validate().valid, 'restored LTM chain valid');
    const q = restored.query(c);
    assert.ok(q.hit && (q.tier === 'RRC' || q.tier === 'LTM'), `restored retrieval ${q.tier}`);
    assert.ok(restored.markov.stats().states >= 1, 'markov graph restored');
    assert.ok(restored.embedder.vocabSize() > 0, 'embedder vocab restored');
  });
}

// ───────────────────────── facade integration ─────────────────────────
// ───────────────────────── metrics (Prometheus exposition) ─────────────────────────
// ───────────────────────── throughput benchmark ─────────────────────────
// ───────────────────────── task manager (monitor) ─────────────────────────
// ───────────────────────── RBAC (scoped tokens) ─────────────────────────
// ───────────────────────── rate limiter ─────────────────────────
section('rateLimiter (token bucket)');
{
  const RateLimiter = require('./rateLimiter');
  test('allows up to capacity then blocks with retryAfter', () => {
    let t = 1000;
    const rl = new RateLimiter({ capacity: 3, refillPerSec: 1, now: () => t });
    assert.ok(rl.allow('k').ok);
    assert.ok(rl.allow('k').ok);
    assert.ok(rl.allow('k').ok);
    const blocked = rl.allow('k');
    assert.ok(!blocked.ok && blocked.retryAfterMs > 0);
  });
  test('refills over time', () => {
    let t = 0;
    const rl = new RateLimiter({ capacity: 2, refillPerSec: 2, now: () => t });
    rl.allow('k'); rl.allow('k');
    assert.ok(!rl.allow('k').ok, 'empty bucket blocks');
    t = 1000; // 1s → +2 tokens
    assert.ok(rl.allow('k').ok, 'refilled after 1s');
  });
  test('keys are independent', () => {
    let t = 0;
    const rl = new RateLimiter({ capacity: 1, refillPerSec: 1, now: () => t });
    assert.ok(rl.allow('a').ok);
    assert.ok(rl.allow('b').ok, 'different key has its own bucket');
    assert.ok(!rl.allow('a').ok);
  });
}

// ───────────────────────── audit log ─────────────────────────
section('auditLog (operator action trail)');
{
  const AuditLog = require('./auditLog');
  test('records and lists newest-first; filters by action', () => {
    const a = new AuditLog();
    a.record({ actor: 'token:abcd…', action: 'teach', method: 'POST', status: 200 });
    a.record({ actor: 'token:abcd…', action: 'replay', method: 'POST', status: 200 });
    const list = a.list({ limit: 10 });
    assert.strictEqual(list[0].action, 'replay');
    assert.strictEqual(a.list({ action: 'teach' }).length, 1);
  });
  test('ring buffer bounds memory', () => {
    const a = new AuditLog({ max: 3 });
    for (let i = 0; i < 10; i++) a.record({ action: 'x' + i });
    assert.strictEqual(a.size(), 3);
    assert.strictEqual(a.list({ limit: 10 })[0].action, 'x9');
  });
}

// ───────────────────────── backup / restore ─────────────────────────
section('backup (snapshot archive + restore)');
{
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const backup = require('./backup');
  const DarmAnn = require('./index');

  function tmpNodeDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'darm-bk-'));
    const node = new DarmAnn({ nodeId: 'bk', config: { cdcp: { tMinAgeMs: 0 } } });
    const c = 'archived knowledge survives a PVC migration';
    node.teach(c);
    node.observe({ claim: c, reward: 1, epistemic: { conf_cal: 0.92, u_ep: 0.05 } });
    node.consolidate(node.stm.all()[0].claim_id);
    node.save(path.join(dir, 'node.json'));
    fs.writeFileSync(path.join(dir, 'audit.log'), '{"action":"teach"}\n');
    return { dir, ltm: node.ltm.size };
  }

  test('create → verify → restore round-trip preserves a valid LTM', () => {
    const { dir, ltm } = tmpNodeDir();
    assert.strictEqual(ltm, 1);
    const archive = backup.createArchive(dir, backup.allFiles());
    assert.deepStrictEqual(archive.files.sort(), ['audit.log', 'node.json']);
    assert.ok(backup.verifyArchive(archive).ok, 'archive verifies');

    const restoreDir = fs.mkdtempSync(path.join(os.tmpdir(), 'darm-rs-'));
    const written = backup.restoreArchive(archive, restoreDir);
    assert.ok(written.includes('node.json') && written.includes('audit.log'));
    const restored = DarmAnn.load(path.join(restoreDir, 'node.json'), { config: { cdcp: { tMinAgeMs: 0 } } });
    assert.strictEqual(restored.ltm.size, 1);
    assert.ok(restored.ltm.validate().valid, 'restored chain valid');

    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(restoreDir, { recursive: true, force: true });
  });

  test('corruption is detected (checksum + digest)', () => {
    const { dir } = tmpNodeDir();
    const archive = backup.createArchive(dir, backup.allFiles());
    // Tamper with a file's content but not its checksum → checksum mismatch.
    archive.entries['node.json'].content = Buffer.from('garbage').toString('base64');
    const r = backup.verifyArchive(archive);
    assert.ok(!r.ok && /checksum|digest|invalid|load/.test(r.reason), r.reason);
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

section('rbac (scoped token authorization)');
{
  const rbac = require('./rbac');
  test('parses single + multi token specs into scopes', () => {
    const m = rbac.buildTokenScopes({ authToken: 'legacy', tokensSpec: 'a:read, b:operator, c' });
    assert.strictEqual(m.get('legacy'), 'operator');
    assert.strictEqual(m.get('a'), 'read');
    assert.strictEqual(m.get('b'), 'operator');
    assert.strictEqual(m.get('c'), 'operator'); // default when no scope
  });
  test('read scope: GET allowed, POST forbidden (403)', () => {
    const m = rbac.buildTokenScopes({ tokensSpec: 'r:read' });
    assert.strictEqual(rbac.authorize(m, 'GET', 'r').status, 200);
    const post = rbac.authorize(m, 'POST', 'r');
    assert.ok(!post.ok && post.status === 403 && post.need === 'operator' && post.have === 'read');
  });
  test('operator scope: GET and POST allowed', () => {
    const m = rbac.buildTokenScopes({ tokensSpec: 'o:operator' });
    assert.strictEqual(rbac.authorize(m, 'GET', 'o').status, 200);
    assert.strictEqual(rbac.authorize(m, 'POST', 'o').status, 200);
  });
  test('unknown token → 401; empty config → auth disabled (allow)', () => {
    const m = rbac.buildTokenScopes({ tokensSpec: 'o:operator' });
    assert.strictEqual(rbac.authorize(m, 'GET', 'nope').status, 401);
    assert.ok(rbac.authorize(new Map(), 'POST', '').ok); // disabled passes through
  });
}

section('taskManager (operation tracking)');
{
  const TaskManager = require('./taskManager');
  test('create → start → step → finish lifecycle with progress + events', () => {
    const tm = new TaskManager();
    const events = [];
    tm.on('update', (t) => events.push(t.status));
    const t = tm.create('replay', { label: 'x', total: 4 });
    assert.strictEqual(t.status, 'queued');
    tm.start(t.id);
    tm.step(t.id, 'half', 2);
    assert.strictEqual(tm.get(t.id).progress, 0.5);
    tm.finish(t.id, { ok: true });
    const done = tm.get(t.id);
    assert.strictEqual(done.status, 'done');
    assert.strictEqual(done.progress, 1);
    assert.ok(done.result.ok);
    assert.ok(events.includes('running') && events.includes('done'));
  });
  test('run() wraps an async fn; failures are captured', async () => {
    const tm = new TaskManager();
    const okTask = await tm.run('snapshot', { label: 's' }, async (ctl) => { ctl.step('working', 1); return 42; });
    assert.strictEqual(okTask.result, 42);
    let threw = false;
    try { await tm.run('replay', {}, async () => { throw new Error('boom'); }); } catch (_e) { threw = true; }
    assert.ok(threw);
    const failed = tm.list({ status: 'failed' });
    assert.ok(failed.length === 1 && failed[0].error === 'boom');
  });
  test('summary counts by status; list respects limit', () => {
    const tm = new TaskManager();
    for (let i = 0; i < 5; i++) tm.finish(tm.start(tm.create('triage').id).id);
    const s = tm.summary();
    assert.strictEqual(s.done, 5);
    assert.strictEqual(tm.list({ limit: 2 }).length, 2);
  });
}

section('bench (throughput pipeline)');
{
  const { runBenchmark } = require('./bench');
  test('drives all txns through mempool→consensus→LTM with identical chains', () => {
    const r = runBenchmark({ txns: 40, validators: 4, batch: 5 });
    assert.strictEqual(r.committedTxns, 40, 'all txns committed');
    assert.strictEqual(r.ltmBlocks, 40, 'LTM grew by every txn');
    assert.ok(r.ltmAgreement, 'all replica LTM chains byte-identical under load');
    assert.ok(r.throughputTps > 0, 'positive throughput');
  });
}

// ───────────────────────── agentic layer ─────────────────────────
section('agents/registry (linked-list registration)');
{
  const AgentRegistry = require('./agents/registry');
  test('register appends links and assigns ids; list is in order', () => {
    const r = new AgentRegistry();
    const a = r.register({ name: 'know-1', tier: 'knowledgeable', capabilities: ['teach', 'query'] });
    const b = r.register({ name: 'work-1', tier: 'worker', capabilities: ['execute'] });
    assert.ok(a.id && b.id && a.id !== b.id);
    assert.strictEqual(r.size, 2);
    const list = r.list();
    assert.deepStrictEqual(list.map((x) => x.name), ['know-1', 'work-1']);
  });
  test('re-register by id updates in place (no duplicate link)', () => {
    const r = new AgentRegistry();
    const a = r.register({ name: 'a', tier: 'worker', capabilities: ['execute'] });
    r.register({ id: a.id, name: 'a', tier: 'worker', capabilities: ['execute', 'run-tool'] });
    assert.strictEqual(r.size, 1);
    assert.deepStrictEqual(r.get(a.id).capabilities, ['execute', 'run-tool']);
  });
  test('findByCapability returns rank-ascending online agents', () => {
    const r = new AgentRegistry();
    r.register({ name: 'k', tier: 'knowledgeable', capabilities: ['route'] });
    r.register({ name: 'n', tier: 'narrow', capabilities: ['route'] });
    r.register({ name: 'g', tier: 'generalist', capabilities: ['route'] });
    const found = r.findByCapability('route');
    assert.deepStrictEqual(found.map((x) => x.tier), ['narrow', 'generalist', 'knowledgeable']);
  });
  test('reapStale marks lapsed agents offline; deregister unlinks', () => {
    const r = new AgentRegistry({ heartbeatTimeoutMs: 10 });
    const a = r.register({ name: 'a', tier: 'worker', capabilities: ['execute'] });
    r.reapStale(Date.now() + 1000);
    assert.strictEqual(r.get(a.id).status, 'offline');
    assert.ok(r.deregister(a.id));
    assert.strictEqual(r.size, 0);
  });
  test('toJSON/load round-trips the linked list', () => {
    const r = new AgentRegistry();
    r.register({ name: 'a', tier: 'generalist', capabilities: ['route', 'reason'] });
    r.register({ name: 'b', tier: 'worker', capabilities: ['execute'] });
    const r2 = new AgentRegistry().load(r.toJSON());
    assert.strictEqual(r2.size, 2);
    assert.deepStrictEqual(r2.list().map((x) => x.name), ['a', 'b']);
  });
}

section('agents/router (tier-aware dispatch)');
{
  const AgentRegistry = require('./agents/registry');
  const AgentRouter = require('./agents/router');
  test('prefers the lowest-capable tier that advertises the capability', () => {
    const r = new AgentRegistry();
    r.register({ name: 'k', tier: 'knowledgeable', capabilities: ['route', 'query'] });
    r.register({ name: 'dumb', tier: 'narrow', capabilities: ['route'] });
    const out = new AgentRouter(r).route('route');
    assert.ok(out.ok && out.agent.tier === 'narrow', 'dumb router picked for plain routing');
  });
  test('escalates to a higher tier when only it has the capability', () => {
    const r = new AgentRegistry();
    r.register({ name: 'dumb', tier: 'narrow', capabilities: ['route'] });
    r.register({ name: 'k', tier: 'knowledgeable', capabilities: ['route', 'teach'] });
    const out = new AgentRouter(r).route('teach');
    assert.ok(out.ok && out.agent.tier === 'knowledgeable');
  });
  test('no agent → ok:false; LRU spreads within a tier', () => {
    const r = new AgentRegistry();
    assert.strictEqual(new AgentRouter(r).route('nope').ok, false);
    r.register({ name: 'w1', tier: 'worker', capabilities: ['execute'] });
    r.register({ name: 'w2', tier: 'worker', capabilities: ['execute'] });
    const router = new AgentRouter(r);
    const first = router.route('execute').agent.id;
    const second = router.route('execute').agent.id;
    assert.notStrictEqual(first, second, 'consecutive routes spread across workers');
  });
}

section('agents/tiers');
{
  const { TIERS, ascending, rankOf, isTier } = require('./agents/tiers');
  test('four tiers ordered worker < narrow < generalist < knowledgeable', () => {
    assert.deepStrictEqual(ascending(), ['worker', 'narrow', 'generalist', 'knowledgeable']);
    assert.ok(rankOf('knowledgeable') > rankOf('worker'));
    assert.ok(isTier('narrow') && !isTier('bogus'));
    assert.ok(TIERS.narrow.canRoute && !TIERS.worker.canRoute);
  });
}

section('agents/vpn (configurable Tailscale login server)');
{
  const { tailscaleAdapter, adapterFor } = require('./agents/vpn');
  const Agent = require('./agents/agent');
  test('login server is configurable via opts and threads through adapterFor', () => {
    const a = tailscaleAdapter({ loginServer: 'https://headscale.example.net' });
    assert.strictEqual(a.loginServer, 'https://headscale.example.net');
    const b = adapterFor('tailscale', { loginServer: 'https://control.acme' });
    assert.strictEqual(b.loginServer, 'https://control.acme');
  });
  test('Agent forwards loginServer config into its Tailscale adapter', () => {
    const agent = new Agent({ name: 'x', tier: 'worker', vpn: 'tailscale', loginServer: 'https://ctrl.local', modelUrl: 'http://m' });
    assert.strictEqual(agent.vpnAdapter.loginServer, 'https://ctrl.local');
  });
  test('default (no login server) leaves it null — uses Tailscale default coordinator', () => {
    const a = tailscaleAdapter({});
    assert.strictEqual(a.loginServer, null);
  });
}

// ───────────────────────── v7.2 Distributed AI Lens (fabric) ─────────────────────────
section('fabric/acs (ACS identity + signed advertisements)');
{
  const ACS = require('./fabric/acs');
  const crypto = require('crypto');
  test('ACSN is the Ed25519 identity; advertisements are signed + verifiable', () => {
    const acs = ACS.fromSeed(crypto.createHash('sha256').update('a').digest(), { name: 'a' });
    assert.ok(acs.acsn && acs.publicKeyB64);
    const ad = acs.advertise({ model_classes: ['tinylm'], trust_score: 0.9, latency_class: 5, sync_classes: ['async'], conf_classes: ['redact'] });
    assert.strictEqual(ad.type, 'ADVERTISE');
    assert.ok(ACS.verifyAdvertisement(ad), 'signature verifies');
    const tampered = { ...ad, capability: { ...ad.capability, trust_score: 0.1 } };
    assert.ok(!ACS.verifyAdvertisement(tampered), 'tampered advertisement rejected');
  });
  test('expired advertisements are rejected; WITHDRAW is signed', () => {
    const acs = ACS.fromSeed(crypto.createHash('sha256').update('b').digest());
    const ad = acs.advertise({ model_classes: ['x'] }, { ttlMs: 1 });
    assert.ok(!ACS.verifyAdvertisement(ad, Date.now() + 10), 'expired ad invalid');
    const w = acs.withdraw(ad.id);
    assert.strictEqual(w.type, 'WITHDRAW');
    assert.ok(ACS.verifyAdvertisement(w, 0), 'signed WITHDRAW verifies');
  });
  test('peering policy: open peers all; selective peers allow-list only', () => {
    const open = ACS.fromSeed(crypto.createHash('sha256').update('o').digest());
    assert.ok(open.peersWith('anyone'));
    const sel = new ACS({ peering: { mode: 'selective', allow: ['friend'] } });
    assert.ok(sel.peersWith('friend') && !sel.peersWith('stranger'));
  });
}

section('fabric/dirp (trust-pruned Dijkstra routing)');
{
  const RIB = require('./fabric/rib');
  const ACS = require('./fabric/acs');
  const dirp = require('./fabric/dirp');
  const crypto = require('crypto');

  function acsWith(seed, cap) {
    const a = ACS.fromSeed(crypto.createHash('sha256').update(seed).digest());
    return { acs: a, ad: a.advertise(cap) };
  }

  test('routes to the matching provider; hop path returned (P64 loop-free)', () => {
    const rib = new RIB();
    const origin = acsWith('O', { model_classes: ['route'], trust_score: 0.95, latency_class: 1, sync_classes: ['async'], conf_classes: ['redact'] });
    const prov = acsWith('P', { model_classes: ['tinylm'], trust_score: 0.9, latency_class: 5, price_curve: 2, sync_classes: ['async'], conf_classes: ['redact'] });
    rib.ingestAdvertise(origin.ad); rib.ingestAdvertise(prov.ad);
    rib.addPeering(origin.acs.acsn, prov.acs.acsn);
    const sel = dirp.selectRoute(rib, { originAcsn: origin.acs.acsn, match: (c) => c.model_classes.includes('tinylm'), constraints: { sync_class: 'async', conf_class: 'redact' } });
    assert.ok(sel.ok && sel.target === prov.acs.acsn && sel.hops === 1);
  });
  test('trust floor prunes low-trust hops', () => {
    const rib = new RIB();
    const origin = acsWith('O2', { model_classes: ['route'], trust_score: 0.9, latency_class: 1, sync_classes: ['async'], conf_classes: ['redact'] });
    const bad = acsWith('BAD', { model_classes: ['tinylm'], trust_score: 0.2, latency_class: 1, sync_classes: ['async'], conf_classes: ['redact'] });
    rib.ingestAdvertise(origin.ad); rib.ingestAdvertise(bad.ad);
    rib.addPeering(origin.acs.acsn, bad.acs.acsn);
    const sel = dirp.selectRoute(rib, { originAcsn: origin.acs.acsn, match: (c) => c.model_classes.includes('tinylm'), constraints: {}, opts: { trustFloor: 0.5 } });
    assert.ok(!sel.ok, 'low-trust provider pruned below floor');
  });
  test('ACS-path loop prevention (P64) drops jobs whose path contains me', () => {
    const hdr = dirp.buildRouteHeader({ job_class: 'inference', acsPath: ['a', 'b'] });
    assert.ok(dirp.wouldLoop(hdr, 'a') && !dirp.wouldLoop(hdr, 'c'));
  });
  test('neutrality (P81): cost uses only advertised properties, cheaper path wins', () => {
    const rib = new RIB();
    const origin = acsWith('O3', { model_classes: ['route'], trust_score: 0.95, latency_class: 1, sync_classes: ['async'], conf_classes: ['redact'] });
    const cheap = acsWith('CHEAP', { model_classes: ['tinylm'], trust_score: 0.9, latency_class: 2, price_curve: 1, sync_classes: ['async'], conf_classes: ['redact'] });
    const dear = acsWith('DEAR', { model_classes: ['tinylm'], trust_score: 0.9, latency_class: 2, price_curve: 50, sync_classes: ['async'], conf_classes: ['redact'] });
    [origin, cheap, dear].forEach((x) => rib.ingestAdvertise(x.ad));
    rib.addPeering(origin.acs.acsn, cheap.acs.acsn); rib.addPeering(origin.acs.acsn, dear.acs.acsn);
    const sel = dirp.selectRoute(rib, { originAcsn: origin.acs.acsn, match: (c) => c.model_classes.includes('tinylm'), constraints: {} });
    assert.strictEqual(sel.target, cheap.acs.acsn, 'lowest-cost provider chosen');
  });
}

section('fabric/privacy (conf ladder + onion routing)');
{
  const priv = require('./fabric/privacy');
  test('conf ladder rungs are ordered redact<attested<blind<sealed', () => {
    assert.ok(priv.rungOf('redact') < priv.rungOf('attested'));
    assert.ok(priv.rungOf('attested') < priv.rungOf('blind'));
    assert.ok(priv.rungOf('blind') < priv.rungOf('sealed'));
  });
  test('rung-0 redaction strips identifiers', () => {
    const r = priv.redact('mail bob@x.com from 10.0.0.1 id 123456789');
    assert.ok(/<email>/.test(r) && /<ip>/.test(r) && /<num>/.test(r));
  });
  test('onion requires >=3 relays (P65); builds + peels to redacted exit', () => {
    assert.ok(!priv.validate({ privacy_mode: 'onion', conf_class: 'redact', hops: 2 }).ok);
    assert.ok(priv.validate({ privacy_mode: 'onion', conf_class: 'redact', hops: 3 }).ok);
    const relays = [priv.newRelayIdentity(), priv.newRelayIdentity(), priv.newRelayIdentity()].map((r, i) => ({ acsn: 'r' + i, publicKeyRaw: r.publicKeyRaw, priv: r.privateKey }));
    const { onion, ephemerals } = priv.buildOnion('secret user@x.com', relays);
    let cur = onion, delivered = null;
    for (let i = 0; i < 3; i++) { const p = priv.peelOnion(relays[i].priv, ephemerals[i], cur); if (p.delivered != null) { delivered = p.delivered; break; } cur = p.inner; }
    assert.ok(delivered && delivered.includes('<email>') && !delivered.includes('user@x.com'));
  });
}

section('fabric/ccil (roles + PoUI economics)');
{
  const CCIL = require('./fabric/ccil');
  test('role ladder: stake+uptime+bvas elevates LEAF→ANCHOR', () => {
    const c = new CCIL({ stakeMin: 100 });
    c.attach('n1', { stake: 500, uptime: 0.995, bvas: 0.9 });
    assert.strictEqual(c.role('n1'), 'LEAF');
    c.reconcile('n1');
    assert.strictEqual(c.role('n1'), 'ANCHOR');
  });
  test('P67 undetected fraud = (1-q)^k; P68 S_min = (1-q)/q·gain', () => {
    const c = new CCIL({ q: 0.2 });
    assert.ok(Math.abs(c.undetectedFraudProbability(3) - Math.pow(0.8, 3)) < 1e-9);
    assert.ok(Math.abs(c.minStakeForIncentiveCompatibility(100) - (0.8 / 0.2) * 100) < 1e-6);
  });
  test('slash reduces stake + demotes; validator sortition elects from anchors', () => {
    const c = new CCIL({ stakeMin: 100 });
    ['a', 'b', 'c'].forEach((n) => { c.attach(n, { stake: 300, uptime: 0.995, bvas: 0.9 }); c.reconcile(n); });
    const elected = c.electValidators(2, 42);
    assert.strictEqual(elected.length, 2);
    assert.ok(elected.every((n) => c.role(n) === 'VALIDATOR'));
    c.slash('a', 'false-attest');
    assert.notStrictEqual(c.role('a'), 'VALIDATOR');
  });
}

section('fabric/sal (provider classes + rail registry)');
{
  const SAL = require('./fabric/sal');
  test('adapter conformance gates registration (P79 substrate independence)', () => {
    const sal = new SAL();
    const good = new SAL.AdapterACS({ acsn: 'x', providerClass: 'CSP', profile: { sync_classes: ['async'], conf_classes: ['redact'], price_curve: 1, attest: true } });
    assert.ok(sal.registerAdapter(good).ok);
    const bad = new SAL.AdapterACS({ acsn: 'y', providerClass: 'CSP', profile: { sync_classes: ['async'] } });
    assert.ok(!sal.registerAdapter(bad).ok, 'non-conforming CSP rejected');
  });
  test('rail registry: SETTLE validated against a profile; P82 liveness', () => {
    const sal = new SAL();
    assert.ok(!sal.settlementLive(), 'no rails → settlement not live');
    const r = sal.registerRail({ finality_bound: 5000, proof_format: 'merkle', escrow_primitive: 'htlc', dispute_hook: 'arb', denomination: 'credit' });
    assert.ok(r.ok && sal.settlementLive());
    const v = sal.validateSettle({ rail_id: r.rail_id, proof: 'p', amount: 5 });
    assert.ok(v.ok);
    assert.ok(!sal.validateSettle({ rail_id: 'nope', proof: 'p' }).ok);
  });
}

section('fabric (end-to-end lifecycle)');
{
  const Fabric = require('./fabric');
  const crypto = require('crypto');
  test('ADVERTISE→ROUTE→execute→ATTEST→SETTLE across two ACSs', async () => {
    const A = Fabric.fromSeed(crypto.createHash('sha256').update('tA').digest(), { ccil: { stake: 600, uptime: 1, bvas: 0.9 } });
    const B = Fabric.fromSeed(crypto.createHash('sha256').update('tB').digest());
    const ad = B.advertise({ model_classes: ['tinylm'], trust_score: 0.9, latency_class: 5, price_curve: 2, sync_classes: ['async'], conf_classes: ['redact'] });
    A.gossipIn(ad); A.peerWith(B.acsn); A.ccil.attach(B.acsn, { stake: 800, uptime: 0.99, bvas: 0.9 });
    A.sal.registerRail({ finality_bound: 5000, proof_format: 'merkle', escrow_primitive: 'htlc', dispute_hook: 'arb', denomination: 'credit' });
    const res = await A.runJob({ payload: 'contact bob@x.com', budget: 10 }, { match: (c) => c.model_classes.includes('tinylm'), sync_class: 'async', conf_class: 'redact' });
    assert.ok(res.ok && res.route.target === B.acsn);
    assert.ok(/<email>/.test(JSON.stringify(res.output)), 'redaction applied at egress');
    assert.ok(Fabric.verifyAttest(res.attest), 'ATTEST verifies');
    assert.ok(res.settle && res.settle.valid, 'SETTLE valid');
  });
}

section('fabric/memoryFederation (blockchains as the memory fabric)');
{
  const Fabric = require('./fabric');
  const MemoryFederation = require('./fabric/memoryFederation');
  const LongTermMemory = require('./memory/longTermMemory');
  const { embed } = require('./util/embedding');
  const crypto = require('crypto');

  // Build an LTM blockchain with a committed memory (simulating consolidation).
  function ltmWith(claim) {
    const ltm = new LongTermMemory({ dim: 64 });
    ltm.commit({ claim_text: claim, embedding: embed(claim, 64), confidence: 0.92, salience: 0.7, consensus_votes: [], proposer: 'x', validation: {} });
    return ltm;
  }

  test('a node answers a QUERY from its own LTM blockchain shard', () => {
    const claim = 'photosynthesis converts light to chemical energy';
    const ltm = ltmWith(claim);
    const fed = new MemoryFederation({ acsn: 'acs-1', ltmProvider: () => ltm, embed: (t) => embed(t, 64), trustScore: 0.9 });
    const ans = fed.answerLocal(claim);
    assert.ok(ans.hit && ans.claim === claim && ans.blockHash);
    assert.ok(ans.score > 0 && ans.similarity > 0.9);
    const miss = fed.answerLocal('utterly unrelated xylophone quasar');
    assert.ok(!miss.hit);
  });

  test('federated QUERY picks the best shard across nodes (memory fabric)', () => {
    const claim = 'the citric acid cycle occurs in the mitochondria';
    // Node A has an empty LTM; node B holds the fact on its blockchain.
    const A = new Fabric({ ltmProvider: () => new LongTermMemory({ dim: 64 }), embed: (t) => embed(t, 64) });
    const bLtm = ltmWith(claim);
    const B = new Fabric({ ltmProvider: () => bLtm, embed: (t) => embed(t, 64) });
    const bAns = B.answerQuery(claim);
    const fed = A.federatedQuery(claim, { peerAnswers: [bAns] });
    assert.ok(fed.hit, 'federated hit across shards');
    assert.strictEqual(fed.fromAcs, B.acsn, 'answer sourced from B blockchain');
    assert.strictEqual(fed.claim, claim);
  });

  test('checkpoints bind head+height and verify; breathing re-advertises + checkpoints', () => {
    const ltm = ltmWith('a durable fact');
    const f = new Fabric({ ltmProvider: () => ltm, embed: (t) => embed(t, 64) });
    f.advertise({ model_classes: ['tinylm'], trust_score: 0.9 });
    const cp = f.checkpointMemory();
    assert.ok(cp && cp.height === 1 && MemoryFederation.verifyCheckpoint(cp));
    assert.ok(!MemoryFederation.verifyCheckpoint({ ...cp, head: 'tampered' }), 'tampered checkpoint rejected');
    const br = f.breathe({ refreshCapability: { model_classes: ['tinylm'], trust_score: 0.9 } });
    assert.ok(br.reAdvertised >= 1 && br.checkpoint && br.memoryValid);
  });
}

section('metrics (Prometheus exposition)');
{
  const metrics = require('./metrics');
  test('renders valid Prometheus text with core gauges', () => {
    const node = fast();
    node.teach('observability metric fact');
    node.observe({ claim: 'observability metric fact', reward: 1, epistemic: { conf_cal: 0.9, u_ep: 0.05 } });
    const text = metrics.render(node, { mempoolSize: 3, uptimeSeconds: 12.7, networkNodes: 2 });
    assert.ok(/# TYPE darm_tier_entries gauge/.test(text), 'has tier gauge');
    assert.ok(/darm_tier_entries\{tier="STM"\} \d+/.test(text), 'has STM tier line');
    assert.ok(/darm_stm_chain_valid 1/.test(text), 'reports STM chain valid');
    assert.ok(/darm_mempool_size 3/.test(text), 'includes extra mempool gauge');
    assert.ok(/darm_uptime_seconds 12/.test(text), 'includes uptime counter');
    // Every metric line is name{labels}? value (well-formed exposition).
    for (const l of text.split('\n')) {
      if (!l || l.startsWith('#')) continue;
      assert.ok(/^[a-z_]+(\{[^}]*\})? -?\d+(\.\d+)?$/.test(l), `well-formed: "${l}"`);
    }
  });
}

section('consensus/bft round catch-up (restart / lag)');
{
  const { InProcessBus } = require('./consensus/transport');
  const { BFTNode, signMessage, valueId } = require('./consensus/bft');
  const ValidatorKey = require('./consensus/validatorKey');
  const BVAS = require('./engine/bvas');

  // n=7, tauC=0.67 => f=2: skipping a round needs 3 (= f+1) distinct validators provably ahead.
  function lagging() {
    const keys = Array.from({ length: 7 }, () => new ValidatorKey());
    const validators = new Map();
    keys.forEach((k, i) => validators.set(`v${i}`, { publicKeyB64: k.publicKeyB64, weight: 1 }));
    const node = new BFTNode({ nodeId: 'v0', key: keys[0], validators, transport: new InProcessBus(), tauC: 0.67, evaluate: () => ({ vote: 'YES', score: 0.9 }) });
    node.start({ claim_id: 'c' });
    return { node, keys };
  }
  const C = valueId({ claim_id: 'c' });
  const signedPrecommit = (keys, i, round, value_id = C, height = 0) => signMessage(keys[i], { type: 'PRECOMMIT', height, round, value_id, from: `v${i}` });
  const signedNilPrevote = (keys, i, round, height = 0) => ({ ...signMessage(keys[i], { type: 'PREVOTE', height, round, value_id: null, from: `v${i}` }), vote: null });
  const signedValuePrevote = (keys, i, round, value = { claim_id: 'c' }, height = 0) => {
    const value_id = valueId(value);
    const vote = { claim_id: value.claim_id, value_id, node_id: `v${i}`, vote: 'YES', vote_score: 0.9, publicKey: keys[i].publicKeyB64 };
    vote.signature = keys[i].sign(BVAS.canonicalVoteBytes(vote));
    return { ...signMessage(keys[i], { type: 'PREVOTE', height, round, value_id, from: `v${i}` }), vote };
  };

  test('a lagging node jumps to the round that f+1 distinct validators have authentically reached', () => {
    const { node, keys } = lagging();
    assert.strictEqual(node.round, 0);
    node.handle(signedPrecommit(keys, 1, 3));
    node.handle(signedPrecommit(keys, 2, 3));
    assert.strictEqual(node.round, 0, 'two validators (f) are not enough: they could both be Byzantine');
    node.handle(signedPrecommit(keys, 3, 3));
    assert.strictEqual(node.round, 3, 'three (f+1) include an honest one, so round 3 is real');
  });

  test('the jump target is the round f+1 validators reached, not the highest anyone claims', () => {
    const { node, keys } = lagging();
    node.handle(signedPrecommit(keys, 1, 6));
    node.handle(signedPrecommit(keys, 2, 2));
    node.handle(signedPrecommit(keys, 3, 4));
    assert.strictEqual(node.round, 2, 'only round 2 is reached by all three (f+1) validators; 4 by two, 6 by one');
    node.handle(signedPrecommit(keys, 4, 5));
    assert.strictEqual(node.round, 4, 'now three validators (6, 5, 4) are at round >= 4, so it is vouched for');
  });

  test('one Byzantine validator cannot drag a node forward, however many rounds it claims', () => {
    const { node, keys } = lagging();
    for (let r = 1; r <= 9; r++) { node.handle(signedPrecommit(keys, 1, r)); node.handle(signedValuePrevote(keys, 1, r)); }
    assert.strictEqual(node.round, 0, 'a single sender, repeated, is still one validator');
  });

  test('unsigned or forged messages never count toward a skip; signed nil prevotes do', () => {
    const { node, keys } = lagging();
    const forger = new ValidatorKey();
    for (const i of [1, 2, 3, 4]) {
      const { sig, ...unsigned } = signedNilPrevote(keys, i, 5);
      node.handle(unsigned);
      node.handle(signMessage(forger, { type: 'PRECOMMIT', height: 0, round: 5, value_id: C, from: `v${i}` }));
    }
    node.handle(signMessage(forger, { type: 'PRECOMMIT', height: 0, round: 5, value_id: C, from: 'not-a-validator' }));
    assert.strictEqual(node.round, 0, 'spoofed or unauthenticated messages must not move the node');
    for (const i of [1, 2, 3]) node.handle(signedNilPrevote(keys, i, 5));
    assert.strictEqual(node.round, 5, 'an authentic nil vote is evidence of a round like any other');
  });

  test('future-round memory is bounded: far-away rounds are ignored and repeats are not stored twice', () => {
    const { node, keys } = lagging();
    for (let r = 1; r <= 5000; r++) node.handle(signedPrecommit(keys, 1, r));
    assert.ok(node._future.size <= 64, `at most the window of rounds is held, got ${node._future.size}`);
    const before = [...node._future.values()].reduce((a, b) => a + b.size, 0);
    for (let k = 0; k < 50; k++) node.handle(signedPrecommit(keys, 1, 2));
    assert.strictEqual([...node._future.values()].reduce((a, b) => a + b.size, 0), before, 'a repeated (type, sender, round) is stored once');
  });

  test('messages buffered for a round are replayed when the node enters it (no lost votes)', () => {
    const { node, keys } = lagging();
    // 3 validators vouch for round 2; their precommits are buffered and replayed on entry,
    // so the round-2 tally already holds them and nothing has to be re-sent.
    for (const i of [1, 2, 3]) node.handle(signedPrecommit(keys, i, 2));
    assert.strictEqual(node.round, 2);
    const rs = node.rounds.get(2);
    for (const i of [1, 2, 3]) assert.ok(rs.precommits.has(`v${i}`), `v${i}'s buffered precommit was applied`);
  });

  test('a stale or earlier-round message after the jump is still ignored', () => {
    const { node, keys } = lagging();
    for (const i of [1, 2, 3]) node.handle(signedPrecommit(keys, i, 3));
    node.handle(signedPrecommit(keys, 4, 1));
    assert.ok(!node.rounds.has(1) || !node.rounds.get(1).precommits.has('v4'), 'round 1 is behind us');
  });

  test('messages for another height never move, fill the buffer or reach a tally', () => {
    const { node, keys } = lagging();
    for (const i of [1, 2, 3, 4, 5, 6]) {
      node.handle(signedPrecommit(keys, i, 8, C, 1));
      node.handle(signedPrecommit(keys, i, 0, C, 1));
      node.handle({ ...signedPrecommit(keys, i, 0, C, 1), height: 0 }); // relabelled: the signature no longer fits
    }
    assert.strictEqual(node.round, 0);
    assert.strictEqual(node._future.size, 0);
    assert.ok(!node.decided && node.rounds.get(0).precommits.size === 0);
  });

  test('a node that has not started yet remembers nothing and cannot be skipped', () => {
    const keys = Array.from({ length: 7 }, () => new ValidatorKey());
    const validators = new Map();
    keys.forEach((k, i) => validators.set(`v${i}`, { publicKeyB64: k.publicKeyB64, weight: 1 }));
    const node = new BFTNode({ nodeId: 'v0', key: keys[0], validators, transport: new InProcessBus(), tauC: 0.67, evaluate: () => ({ vote: 'YES', score: 0.9 }) });
    for (const i of [1, 2, 3]) node.handle(signedPrecommit(keys, i, 3));
    assert.strictEqual(node._future.size, 0);
    node.start({ claim_id: 'c' });
    assert.strictEqual(node.round, 0, 'starting begins at round 0 as before');
  });

  // ── value binding, tallies, proof-of-lock ──
  const X = { claim_id: 'c', text: 'x' };
  const Y = { claim_id: 'c', text: 'y' }; // same claim_id, different contents
  const propose = (keys, node, round, value, extra = {}) => {
    const from = node.proposerFor(round);
    return { ...signMessage(keys[Number(from.slice(1))], { type: 'PROPOSE', height: 0, round, value_id: valueId(value), valid_round: -1, from, ...extra.signed }), value, pol: [], ...extra.body };
  };

  test('value ids do not depend on key order, and differ when contents differ under one claim_id', () => {
    assert.strictEqual(valueId({ a: 1, b: { c: 2, d: 3 } }), valueId({ b: { d: 3, c: 2 }, a: 1 }));
    assert.notStrictEqual(valueId(X), valueId(Y));
    assert.strictEqual(valueId({ e: Float32Array.from([1, 2]) }), valueId(JSON.parse(JSON.stringify({ e: Float32Array.from([1, 2]) }))));
  });

  test('precommits for different values never add up to a quorum', () => {
    const { node, keys } = lagging();
    for (const i of [1, 2, 3]) node.handle(signedPrecommit(keys, i, 0));
    for (const i of [4, 5, 6]) node.handle(signedPrecommit(keys, i, 0, valueId(Y)));
    assert.ok(!node.decided, '3 + 3 of 7 is not 5 of 7 for anything');
  });

  test('prevotes for different values never add up to a quorum', () => {
    const { node, keys } = lagging(); // node's own prevote is for {claim_id:c}
    for (const i of [1, 2]) node.handle(signedValuePrevote(keys, i, 0));
    for (const i of [3, 4, 5]) node.handle(signedValuePrevote(keys, i, 0, Y));
    assert.ok(!node.locked);
    node.handle(signedValuePrevote(keys, 6, 0));
    assert.ok(!node.locked, 'four matching votes of seven are still short');
  });

  test('a proposal whose contents differ from the signed id is rejected', () => {
    const { node, keys } = lagging();
    for (const i of [1, 2, 3]) node.handle(signedPrecommit(keys, i, 1)); // move to round 1, led by v1
    node.handle({ ...propose(keys, node, 1, X), value: Y });
    assert.strictEqual(node.rounds.get(1).proposal, null);
    node.handle(propose(keys, node, 1, X));
    assert.strictEqual(node.rounds.get(1).proposal.id, valueId(X));
  });

  test('a precommit quorum for a value we never received waits for its contents', () => {
    const keys = Array.from({ length: 7 }, () => new ValidatorKey());
    const validators = new Map(keys.map((k, i) => [`v${i}`, { publicKeyB64: k.publicKeyB64, weight: 1 }]));
    let got = null;
    const node = new BFTNode({ nodeId: 'v3', key: keys[3], validators, transport: new InProcessBus(), tauC: 0.67, evaluate: () => ({ vote: 'YES', score: 0.9 }), onDecide: (r) => { got = r; } });
    node.start({ claim_id: 'mine' });
    for (const i of [0, 1, 2, 4, 5]) node.handle(signedPrecommit(keys, i, 0, valueId(X)));
    assert.strictEqual(got, null, 'must not report a decision on unknown contents, nor on its own input');
    node.onTimeout(); node.onTimeout(); node.onTimeout(); // moves on to round 1 meanwhile
    assert.strictEqual(node.round, 1);
    node.handle(propose(keys, node, 0, X));
    assert.deepStrictEqual(got.value, X, 'the late proposal completes the round-0 decision');
  });

  test('a commit quorum completed by a late precommit from a past round still decides', () => {
    const { node, keys } = lagging();
    for (const i of [1, 2, 3, 4]) node.handle(signedPrecommit(keys, i, 0));
    node.onTimeout(); node.onTimeout();
    assert.strictEqual(node.round, 1);
    node.handle(signedPrecommit(keys, 5, 0));
    assert.ok(node.decided);
  });

  // Lock v0 on {claim_id:c} at round 0, then bring it to `round`.
  function lockedAt(round) {
    const { node, keys } = lagging();
    for (const i of [1, 2, 3, 4]) node.handle(signedValuePrevote(keys, i, 0));
    assert.deepStrictEqual(node.locked, { round: 0, id: C });
    while (node.round < round) node.onTimeout();
    return { node, keys, vote: () => node.rounds.get(round).prevotes.get('v0').value_id };
  }
  const pol = (keys, ids, round, value) => ids.map((i) => { const { vote, ...m } = signedValuePrevote(keys, i, round, value); return m; });

  test('a locked node does not move to another value without a proof-of-lock', () => {
    const { node, keys, vote } = lockedAt(2);
    node.handle(propose(keys, node, 2, Y));
    assert.strictEqual(vote(), C);
  });

  test('a valid proof-of-lock from a later round releases the lock (liveness)', () => {
    const { node, keys, vote } = lockedAt(2);
    node.handle(propose(keys, node, 2, Y, { signed: { valid_round: 1 }, body: { pol: pol(keys, [1, 2, 3, 4, 5], 1, Y) } }));
    assert.strictEqual(vote(), valueId(Y));
  });

  test('forged, short, padded or mismatched proofs-of-lock are rejected', () => {
    for (const make of [
      (k) => pol(k, [1, 2, 3, 4], 1, Y), // below quorum
      (k) => pol(k, [1, 1, 1, 1, 1], 1, Y), // one validator, repeated
      (k) => pol(k, [1, 2, 3, 4, 5], 0, Y), // other round
      (k) => pol(k, [1, 2, 3, 4, 5], 1, X), // other value
      (k) => pol(k, [1, 2, 3, 4, 5], 1, Y).map((m, i) => (i ? m : { ...m, sig: 'AAAA' })),
      () => null,
    ]) {
      const { node, keys } = lockedAt(2);
      node.handle(propose(keys, node, 2, Y, { signed: { valid_round: 1 }, body: { pol: make(keys) } }));
      assert.strictEqual(node.rounds.get(2).proposal, null);
    }
  });

  test('a value that won prevotes is re-proposed with a proof other nodes accept', () => {
    const { node, keys } = lockedAt(6);
    const sent = [];
    node.transport.broadcast = (_f, m) => sent.push(m);
    while (node.round < 7) node.onTimeout(); // round 7 is v0's turn again
    const p = sent.find((m) => m.type === 'PROPOSE');
    assert.strictEqual(p.value_id, C);
    assert.strictEqual(p.valid_round, 0);
    const other = new BFTNode({ nodeId: 'v5', key: keys[5], validators: node.validators, transport: new InProcessBus(), tauC: 0.67, evaluate: () => ({ vote: 'YES', score: 0.9 }) });
    assert.ok(other._verifyPol(p.pol, C, 0));
  });

  test('malformed messages and a throwing evaluator are survived', () => {
    const { node, keys } = lagging();
    for (const m of [null, 1, {}, { type: 'PREVOTE' }, { type: 'PRECOMMIT', height: 0, round: 0 }, { type: 'PROPOSE', height: 0, round: 0, from: 'v0', value_id: {} }, { type: 'PRECOMMIT', height: 0, round: 0.5, from: 'v1', value_id: C }, { type: 'nope', height: 0, round: 0, from: 'v1' }]) node.handle(m);
    node.evaluate = () => { throw new Error('boom'); };
    for (const i of [1, 2, 3]) node.handle(signedPrecommit(keys, i, 1));
    node.handle(propose(keys, node, 1, X));
    assert.strictEqual(node.rounds.get(1).prevotes.get('v0').value_id, null, 'cannot judge it: votes nil');
  });

  test('vote evidence is bound to the contents voted on', () => {
    const { vote } = signedValuePrevote([new ValidatorKey()], 0, 0, X);
    assert.ok(BVAS.verifyVote(vote));
    assert.ok(!BVAS.verifyVote({ ...vote, value_id: valueId(Y) }));
    const { value_id, ...stripped } = vote;
    assert.ok(!BVAS.verifyVote(stripped));
  });
}

section('facade integration');
{
  test('observe → consolidate → query end-to-end; state() reports chains', () => {
    const node = fast();
    const c = 'sharp wave ripples drive hippocampal replay';
    node.teach(c);
    node.observe({ claim: c, reward: 1, epistemic: { conf_cal: 0.92, u_ep: 0.05 } });
    node.consolidate(node.stm.all()[0].claim_id);
    const q = node.query(c);
    assert.ok(q.hit && (q.tier === 'RRC' || q.tier === 'LTM'));
    const st = node.state();
    assert.ok(st.chains.stmValid && st.chains.ltmValid);
    assert.ok(st.markov.states >= 1 && st.models.length === 2 && st.vocab > 0);
  });
  test('selfDeploy returns an autonomous node; stop clears timers', () => {
    const node = DarmAnn.selfDeploy({ difficulty: 1, config: { cdcp: { tMinAgeMs: 0 } } });
    assert.ok(node._timers && node._timers.length === 3);
    node.stop();
    assert.strictEqual(node._timers, null);
  });
}

// ───────────────────────── fabric/compute (CPU+GPU pool, CDCP admission) ─────────────────────────
section('fabric/compute (CPU+GPU pooling, P39 admission model, τ_c tallies)');
{
  const C = require('./fabric/compute');
  const ACS = require('./fabric/acs');
  const RIB = require('./fabric/rib');
  const ValidatorKey = require('./consensus/validatorKey');
  const close = (got, want, rel) => assert.ok(Math.abs(got - want) / want <= rel, `got ${got}, paper says ${want}`);

  test('P39 model reproduces Paper 1/2 tables and H1', () => {
    const t = C.Threshold;
    close(C.admissionProbability(7, 0.01, 0, t.TWO_THIRDS), 2.1e-9, 0.03);
    close(C.admissionProbability(7, 0.01, 0.5, t.TWO_THIRDS), 4.74e-4, 0.01);
    close(C.admissionProbability(21, 0.01, 0.5, t.TWO_THIRDS), 2.151e-4, 0.01);
    close(C.admissionProbability(21, 5e-4, 0, t.TWO_THIRDS), 7.1e-42, 0.03);
    close(C.admissionProbability(13, 0.01, 0.3, t.TWO_THIRDS), 9.3e-6, 0.04);
    const n7 = C.admissionProbability(7, 0.01, 0.5, t.TWO_THIRDS);
    close(n7 / C.admissionProbability(21, 0.01, 0.5, t.TWO_THIRDS), 2.2, 0.02);
    close(n7 / C.admissionProbability(7, 0.01, 0.5, t.STRICT), 17.57, 0.02);
    assert.strictEqual(C.quorum(t.TWO_THIRDS, 21), 14);
    assert.throws(() => C.validateThreshold({ num: 1, den: 2 }));
  });

  test('CDCP refuses tau_c <= 2/3 and reports a modeled admission bound', () => {
    assert.throws(() => fast({ cdcp: { tMinAgeMs: 0, tauC: 0.6 } }), /tauC/);
    const { BFTNode } = require('./consensus/bft');
    assert.throws(() => new BFTNode({ nodeId: 'x', key: new ValidatorKey(), validators: new Map(), transport: { register() {}, on() {} }, tauC: NaN }), /tauC/);
    const node = fast();
    const m = node.cdcp.modeledAdmission();
    assert.ok(/modeled/.test(m.label));
    assert.strictEqual(m.by_correlation.length, 3);
  });

  test('ACS adverts are bound to their key: no hijacked ADVERTISE or WITHDRAW', () => {
    const victim = new ACS();
    const attacker = new ACS();
    const rib = new RIB();
    const ad = victim.advertise({ trust_score: 0.9, latency_class: 1 });
    assert.ok(rib.ingestAdvertise(ad).ok);
    // Attacker re-signs a record claiming the victim's ACSN.
    const forged = attacker.advertise({ trust_score: 1 });
    const { publicKey, signature, id, ...body } = forged;
    const hijack = { ...body, acsn: victim.acsn };
    const resigned = { ...hijack, publicKey, signature: attacker.key.sign(ACS.canonicalBytes(hijack)), id: ACS.capabilityId(victim.acsn, hijack.capability) };
    assert.ok(!rib.ingestAdvertise(resigned).ok, 'cannot advertise as another ACS');
    const wbody = { type: 'WITHDRAW', acsn: victim.acsn, seq: 99, capabilityId: ad.id, issuedAt: Date.now() };
    const wforged = { ...wbody, publicKey: attacker.publicKeyB64, signature: attacker.key.sign(ACS.canonicalBytes(wbody)) };
    assert.ok(!rib.ingestWithdraw(wforged).ok, 'cannot withdraw another ACS capability');
    assert.strictEqual(rib.adsFor(victim.acsn).length, 1);
    // Unbounded or missing lifetimes are refused.
    const now = Date.now();
    const forever = { type: 'ADVERTISE', acsn: victim.acsn, seq: 5, capability: {}, issuedAt: now };
    const signedForever = { ...forever, publicKey: victim.publicKeyB64, signature: victim.key.sign(ACS.canonicalBytes(forever)), id: ACS.capabilityId(victim.acsn, {}) };
    assert.ok(!ACS.verifyAdvertisement(signedForever), 'advert without expiry rejected');
    assert.throws(() => victim.advertise({}, { ttlMs: ACS.MAX_TTL_MS + 1 }));
  });

  test('phones contribute only with owner consent; CPUs and GPUs are both offered', () => {
    const cpu = { kind: 'cpu', backend: 'cpu', gflops: 96, memory_mb: 8192, share_pct: 100 };
    const unplugged = C.offer({ formFactor: 'phone', devices: [cpu], conditions: { on_battery: true, charging: false, battery_pct: 90 } });
    assert.strictEqual(unplugged.devices.length, 0);
    const charging = C.offer({ formFactor: 'phone', devices: [cpu], conditions: { on_battery: true, charging: true, battery_pct: 90 } });
    assert.strictEqual(charging.devices.length, 1);
    assert.strictEqual(charging.devices[0].share_pct, 50);
    const gpu = { kind: 'gpu', backend: 'cuda', gflops: 80000, memory_mb: 24576, share_pct: 100 };
    const server = C.offer({ formFactor: 'server', devices: [cpu, gpu] });
    assert.strictEqual(server.devices.length, 2);
    assert.throws(() => C.validateCompute({ form_factor: 'server', devices: [{ ...gpu, gflops: 1e12 }] }));
    assert.throws(() => C.validateCompute({ form_factor: 'server', devices: [{ ...gpu, backend: 'cpu' }] }));
  });

  test('routing and planning pool CPUs and GPUs from the RIB', () => {
    const rib = new RIB();
    const nodes = [0, 1, 2, 3].map(() => new ACS());
    const cpu = { kind: 'cpu', backend: 'cpu', gflops: 128, memory_mb: 16384, share_pct: 100 };
    const devs = [[cpu], [cpu], [cpu, { kind: 'gpu', backend: 'cuda', gflops: 1280, memory_mb: 24576, share_pct: 100 }], [cpu, { kind: 'gpu', backend: 'rocm', gflops: 1280, memory_mb: 24576, share_pct: 100 }]];
    nodes.forEach((n, i) => rib.ingestAdvertise(n.advertise({ trust_score: 0.9, compute: C.offer({ formFactor: 'server', devices: devs[i] }) })));
    assert.strictEqual(rib.advertisersOf(C.computeMatch({ device: 'gpu' })).length, 2);
    const providers = C.providersFromRib(rib);
    assert.strictEqual(providers.length, 4);
    const inputs = Array.from({ length: 60 }, (_, i) => crypto.createHash('sha256').update(String(i)).digest('hex'));
    const plan = C.planShards({ coordinator: nodes[0].acsn, providers, spec: { inputs, redundancy: 2 } });
    assert.ok(plan.gpuShards > 0 && plan.cpuShards > 0, 'both kinds used');
    for (let s = 0; s < inputs.length; s++) {
      const ws = plan.assignments.filter((a) => a.shard === s).map((a) => a.worker);
      assert.strictEqual(new Set(ws).size, ws.length, 'replicas on distinct providers');
    }
    const cpuOnly = C.planShards({ coordinator: nodes[0].acsn, providers, spec: { inputs, redundancy: 1, device: 'cpu' } });
    assert.strictEqual(cpuOnly.gpuShards, 0);
    const spot = C.planShards({ coordinator: nodes[0].acsn, providers, spec: { inputs, redundancy: 1, spotCheck: 0.5 } });
    assert.ok(spot.spotCheckedShards > 10 && spot.spotCheckedShards < 50, `spot checks: ${spot.spotCheckedShards}`);
  });

  test('tallies admit at tau_c, flag dissent, and reject outsiders and forgeries', () => {
    const keys = [0, 1, 2].map(() => new ValidatorKey());
    const cpu = { kind: 'cpu', backend: 'cpu', gflops: 128, memory_mb: 16384, share_pct: 100 };
    const providers = keys.map((k) => ({ acsn: k.address, trust: 1, compute: C.offer({ formFactor: 'server', devices: [cpu] }) }));
    const inputs = ['a', 'b'].map((x) => crypto.createHash('sha256').update(x).digest('hex'));
    const plan = C.planShards({ coordinator: keys[0].address, providers, spec: { inputs, redundancy: 3 } });
    const rec = (k, shard, output) => C.signReceipt(k, { job: plan.job, shard, input: inputs[shard], output, device: 'cpu', backend: 'cpu', units: 1, elapsedMs: 5, completedAt: 0 });
    const receipts = [];
    for (const shard of [0, 1]) keys.forEach((k, i) => receipts.push(rec(k, shard, shard === 1 && i === 2 ? 'lie' : `out${shard}`)));
    receipts.push(rec(new ValidatorKey(), 0, 'outsider'));
    const forged = JSON.parse(JSON.stringify(receipts[0]));
    forged.receipt.output = 'forged';
    receipts.push(forged);
    const result = C.tallyReceipts(plan, receipts);
    assert.ok(result.complete);
    assert.strictEqual(result.rejected, 2);
    assert.deepStrictEqual(result.dissenters, [{ worker: keys[2].address, shard: 1 }]);
    const strict = C.tallyReceipts({ ...plan, spec: { ...plan.spec, threshold: C.Threshold.STRICT } }, receipts);
    assert.ok(!strict.complete && strict.shards[1].status === 'disputed', '0.9 needs 3 of 3; shard abstains');
  });
}

// ───────────────────────── consensus timers ─────────────────────────
async function timerTest() {
  section('consensus/bft timers (a node must never be left without one)');
  const { InProcessBus } = require('./consensus/transport');
  const { BFTNode, signMessage, valueId } = require('./consensus/bft');
  const ValidatorKey = require('./consensus/validatorKey');
  const BVAS = require('./engine/bvas');
  const value = { claim_id: 't' };
  const id = valueId(value);
  const make = (nodeId) => {
    const keys = Array.from({ length: 7 }, () => new ValidatorKey());
    const validators = new Map(keys.map((k, i) => [`v${i}`, { publicKeyB64: k.publicKeyB64, weight: 1 }]));
    return { keys, node: new BFTNode({ nodeId, key: keys[Number(nodeId.slice(1))], validators, transport: new InProcessBus(), tauC: 0.67, useTimers: true, timeoutMs: 10, evaluate: () => ({ vote: 'YES', score: 0.9 }) }) };
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  const leader = make('v0').node; // proposes, hears nobody
  leader.start(value);
  await wait(300);
  test('a leader that hears nobody still rotates (its own prevote must not kill its timer)', () => {
    assert.ok(leader.round >= 2, `stuck in round ${leader.round}`);
  });
  leader.stop();

  const { keys, node } = make('v3');
  node.start(value);
  for (const i of [1, 2, 4, 5]) {
    const vote = { claim_id: 't', value_id: id, node_id: `v${i}`, vote: 'YES', vote_score: 0.9, publicKey: keys[i].publicKeyB64 };
    vote.signature = keys[i].sign(BVAS.canonicalVoteBytes(vote));
    node.handle({ ...signMessage(keys[i], { type: 'PREVOTE', height: 0, round: 0, value_id: id, from: `v${i}` }), vote });
  }
  // The leader's proposal arrives last: our own prevote completes the quorum.
  node.handle({ ...signMessage(keys[0], { type: 'PROPOSE', height: 0, round: 0, value_id: id, valid_round: -1, from: 'v0' }), value, pol: [] });
  const lockedNow = !!node.locked;
  await wait(300);
  test('a node whose own prevote completes the quorum still times out of precommit', () => {
    assert.ok(lockedNow, 'precondition: it precommitted at once');
    assert.ok(node.round >= 2, `stuck in round ${node.round}`);
  });
  node.stop();
}

// ───────────────────────── consensus over real TCP sockets ─────────────────────────
async function tcpTest() {
  section('consensus/bft over real TCP (multi-socket)');
  const { TcpTransport } = require('./consensus/transport');
  const { BFTNode } = require('./consensus/bft');
  const ValidatorKey = require('./consensus/validatorKey');
  const N = 4;
  const base = 18200 + Math.floor(Math.random() * 300);
  const keys = Array.from({ length: N }, () => new ValidatorKey());
  const validators = new Map();
  keys.forEach((k, i) => validators.set('v' + i, { publicKeyB64: k.publicKeyB64, weight: 1 }));
  const transports = [];
  let decided = 0;
  for (let i = 0; i < N; i++) {
    const t = new TcpTransport({ nodeId: 'v' + i, port: base + i });
    await t.listen();
    transports.push(t);
  }
  for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) if (i !== j) transports[i].addPeer('v' + j, '127.0.0.1', base + j);
  const nodes = transports.map((t, i) => new BFTNode({ nodeId: 'v' + i, key: keys[i], validators, transport: t, tauC: 0.67, useTimers: true, timeoutMs: 150, evaluate: () => ({ vote: 'YES', score: 0.9 }), onDecide: () => { decided += 1; } }));
  await new Promise((r) => setTimeout(r, 200));
  nodes.forEach((n) => n.start({ claim_id: 'tcp-claim' })); // all nodes enter round 0; proposer broadcasts
  await new Promise((r) => setTimeout(r, 1500));
  transports.forEach((t) => t.close());
  test('reaches commit across 4 nodes over TCP', () => {
    assert.ok(decided >= Math.ceil((2 * N) / 3), `only ${decided}/${N} committed`);
  });
}

async function httpJsonTest() {
  section('network/httpJson (node-to-node HTTP client)');
  const http = require('http');
  const httpJson = require('./network/httpJson');
  const seen = [];
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => { b += d; }).on('end', () => {
      seen.push({ url: req.url, method: req.method, auth: req.headers.authorization, body: b });
      if (req.url === '/redirect') { res.writeHead(307, { Location: '/stolen' }); return res.end(); }
      if (req.url === '/hang') return undefined;
      if (req.url === '/fail') { res.statusCode = 503; return res.end('{}'); }
      return res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const outcome = (o) => httpJson(o).then((v) => ({ v }), (e) => ({ e }));
  const headers = { Authorization: 'Bearer t' };
  const ok = await outcome({ uri: `${base}/a`, method: 'POST', headers, body: { x: 1 } });
  const fail = await outcome({ uri: `${base}/fail` });
  const redirect = await outcome({ uri: `${base}/redirect`, method: 'POST', headers, body: {} });
  const hang = await outcome({ uri: `${base}/hang`, timeoutMs: 100 });
  const scheme = await outcome({ uri: 'data:application/json,{}' });
  srv.closeAllConnections();
  srv.close();
  test('sends and parses JSON, with headers', () => {
    assert.deepStrictEqual(ok.v, { ok: true });
    assert.deepStrictEqual(seen[0], { url: '/a', method: 'POST', auth: 'Bearer t', body: '{"x":1}' });
  });
  test('rejects error statuses, timeouts and non-HTTP schemes', () => {
    assert.strictEqual(fail.e.statusCode, 503);
    assert.ok(hang.e && scheme.e);
  });
  test('never follows a redirect (a peer cannot bounce the cluster token elsewhere)', () => {
    assert.strictEqual(redirect.e.statusCode, 307);
    assert.ok(!seen.some((r) => r.url === '/stolen'));
  });
}

async function mtlsTest() {
  section('consensus transport mTLS (encrypted + mutually authenticated)');
  const { generatePKI, hasOpenSSL } = require('./consensus/certs');
  if (!hasOpenSSL()) { test('mTLS (skipped: openssl unavailable)', () => assert.ok(true)); return; }
  const { TcpTransport } = require('./consensus/transport');
  const { ca, nodes, dir } = generatePKI(['v0', 'v1']);
  const base = 18700 + Math.floor(Math.random() * 200);
  const t0 = new TcpTransport({ nodeId: 'v0', port: base, tls: { key: nodes.v0.key, cert: nodes.v0.cert, ca } });
  const t1 = new TcpTransport({ nodeId: 'v1', port: base + 1, tls: { key: nodes.v1.key, cert: nodes.v1.cert, ca } });
  let got = null;
  t1.connect('v1', (m) => { got = m; });
  await t0.listen();
  await t1.listen();
  t0.addPeer('v1', '127.0.0.1', base + 1);
  await t0.send('v0', 'v1', { type: 'PREVOTE', hello: 'mtls' });
  await new Promise((r) => setTimeout(r, 300));

  // An unauthenticated plain-TCP dialer must not be able to exchange app data.
  const net = require('net');
  let plainData = false;
  await new Promise((r) => { const s = net.connect(base, '127.0.0.1', () => s.write('{"x":1}\n')); s.on('error', () => r()); s.on('data', () => { plainData = true; }); setTimeout(r, 400); });

  t0.close();
  t1.close();
  try { require('fs').rmSync(dir, { recursive: true, force: true }); } catch (_e) {}
  test('authenticated nodes exchange a message; unauthenticated dialer rejected', () => {
    assert.ok(got && got.hello === 'mtls', 'mTLS peer received the consensus message');
    assert.ok(!plainData, 'plain-TCP dialer got no application data');
  });
}

// ───────────────────────── request/input checks ─────────────────────────
section('security (deny by default, peers, paths, identity seed)');
{
  const security = require('./security');
  test('only exact static/probe paths are open, and only for GET', () => {
    assert.ok(security.isOpen('GET', '/darm/health'));
    for (const [m, p] of [['GET', '/darm/state'], ['GET', '/DARM/state'], ['GET', '/darm/health/'], ['POST', '/darm/health'], ['POST', '/darm/alerts'], ['GET', '/agents']]) {
      assert.ok(!security.isOpen(m, p), `${m} ${p} must need a token`);
    }
  });
  test('state-changing GETs need operator scope', () => {
    for (const p of ['/mine', '/consensus', '/Mine/']) assert.strictEqual(security.authMethod('GET', p), 'POST', p);
    assert.strictEqual(security.authMethod('GET', '/blockchain'), 'GET');
  });
  test('peer URLs: plain http(s) origins only, no metadata address, allowlist honoured', () => {
    assert.strictEqual(security.peerOrigin('http://darm2:3002'), 'http://darm2:3002');
    for (const bad of ['file:///etc/passwd', 'http://u:p@h:1', 'http://h:1/path', 'http://h:1/?q=1', 'http://169.254.169.254', 'http://2852039166', 'http://metadata.google.internal.', 'http://[::ffff:169.254.169.254]', 7, undefined]) {
      assert.strictEqual(security.peerOrigin(bad), null, String(bad));
    }
    assert.strictEqual(security.peerOrigin('http://evil:80', 'darm2:3002'), null);
    assert.strictEqual(security.peerOrigin('http://darm2:3002', 'darm2:3002'), 'http://darm2:3002');
  });
  test('file paths must be .json files directly inside the data directory', () => {
    assert.strictEqual(security.jsonFileIn('/data', '/data/a.json'), '/data/a.json');
    for (const bad of ['/etc/passwd', '/data/../etc/x.json', '/data/sub/a.json', '/data/acs.key', 5]) {
      assert.strictEqual(security.jsonFileIn('/data', bad), null, String(bad));
    }
  });
  test('the identity seed is random, private and stable across restarts', () => {
    const fs = require('fs');
    const dir = fs.mkdtempSync(require('path').join(require('os').tmpdir(), 'darm-seed-'));
    const keyFile = require('path').join(dir, 'acs.key');
    const first = security.acsSeed({ keyFile });
    assert.ok(security.acsSeed({ keyFile }).equals(first), 'same seed after restart');
    assert.strictEqual(fs.statSync(keyFile).mode & 0o777, 0o600);
    assert.ok(!security.acsSeed().equals(security.acsSeed()), 'no key file means a random seed');
    assert.throws(() => security.acsSeed({ hex: 'abc' }));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  test('a backup naming an unexpected file is rejected (no path traversal on restore)', () => {
    const backup = require('./backup');
    const content = Buffer.from('x');
    const entries = { '../evil': { content: content.toString('base64'), sha256: crypto.createHash('sha256').update(content).digest('hex'), bytes: 1 } };
    const manifest = { version: 1, createdAt: 1, files: ['../evil'], entries, digest: crypto.createHash('sha256').update(JSON.stringify(entries)).digest('hex') };
    assert.strictEqual(backup.verifyArchive(manifest).ok, false);
  });
}

timerTest()
  .then(tcpTest)
  .catch((e) => {
    failed += 1;
    console.log('  ✗ TCP consensus threw\n      ' + e.message);
  })
  .then(() => httpJsonTest())
  .then(() => mtlsTest())
  .catch((e) => {
    failed += 1;
    console.log('  ✗ mTLS transport threw\n      ' + e.message);
  })
  .finally(() => {
    console.log(`\n${passed} passed, ${failed} failed\n`);
    process.exit(failed === 0 ? 0 : 1);
  });
