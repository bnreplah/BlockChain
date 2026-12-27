'use strict';

/**
 * Request and input checks for app.js. Pure and dependency-free so they are unit-testable.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Everything not listed here needs a token (deny by default). Matching is exact on purpose:
// Express treats /DARM/state and /darm/state as the same route, so a guard that matches
// prefixes can be walked around by changing the case. These are probes, the metrics scrape
// and static pages; the pages load their data with authenticated requests.
const OPEN_GET_PATHS = new Set([
  '/', '/bex', '/api/user', '/api/user/', '/darm', '/darm/dashboard', '/darm/monitor', '/darm/docs',
  '/darm/openapi.yaml', '/darm/health', '/darm/ready', '/darm/version', '/darm/metrics',
]);

function isOpen(method, reqPath) {
  return (method === 'GET' || method === 'HEAD') && OPEN_GET_PATHS.has(reqPath);
}

// GET routes that change state, or make this node call other nodes.
const OPERATOR_GET = /^\/(mine|consensus)\/?$/i;

/** The method to authorize as: a state-changing GET needs operator scope. */
function authMethod(method, reqPath) {
  return OPERATOR_GET.test(reqPath) ? 'POST' : method;
}

/**
 * Normalise a peer URL to its origin, or return null if it must not be used. Peers receive
 * the cluster token, so only plain http(s) origins are accepted. With an allowlist
 * ("host" or "host:port", comma separated) nothing else is.
 */
function peerOrigin(value, allowlist = '') {
  if (typeof value !== 'string' || value.length > 255) return null;
  let url;
  try { url = new URL(value); } catch (_e) { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  // Link-local addresses serve cloud instance metadata and are never a peer.
  if (/^169\.254\./.test(host) || host.startsWith('[fe80:') || host.startsWith('[::ffff:a9fe:') || host === 'metadata.google.internal') return null;
  const allowed = String(allowlist).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (allowed.length && !allowed.includes(host) && !allowed.includes(url.host.toLowerCase())) return null;
  return url.origin;
}

/** Resolve `candidate` and return it only if it is a .json file directly inside `dir`. */
function jsonFileIn(dir, candidate) {
  if (typeof candidate !== 'string') return null;
  const full = path.resolve(candidate);
  return path.dirname(full) === path.resolve(dir) && full.endsWith('.json') ? full : null;
}

/**
 * The 32-byte secret seed for this node's fabric identity: DARM_ACS_SEED (64 hex chars),
 * else the key file (created 0600 on first boot), else random for this run.
 */
function acsSeed({ hex = '', keyFile = null } = {}) {
  if (hex) {
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error('DARM_ACS_SEED must be 64 hex characters');
    return Buffer.from(hex, 'hex');
  }
  if (!keyFile) return crypto.randomBytes(32);
  fs.mkdirSync(path.dirname(keyFile), { recursive: true });
  try {
    fs.writeFileSync(keyFile, crypto.randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  const stored = fs.readFileSync(keyFile, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/.test(stored)) throw new Error(`${keyFile} does not hold a 32-byte hex seed`);
  return Buffer.from(stored, 'hex');
}

module.exports = { OPEN_GET_PATHS, isOpen, authMethod, peerOrigin, jsonFileIn, acsSeed };
