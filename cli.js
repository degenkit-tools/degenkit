#!/usr/bin/env node
// degenkit — small, dependency-free checks for Robinhood Chain.
// Commands: doctor | token <addr> | pool <poolId> | fills [n]
import { readFileSync, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const RPC = process.env.RH_RPC || 'https://rpc.mainnet.chain.robinhood.com';
const PM = '0x8366a39CC670B4001A1121B8F6A443A643e40951';
const FUNDS_TOPIC = '0xafbab204e8271965231d37baed9b1abca8725b7409c70314455f68bc89142b91';

const call = async (method, params) => {
  const r = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
};

const hex = (n) => '0x' + n.toString(16);

function keccakSlot(poolId, slot) {
  // keccak256(abi.encode(poolId, slot)) without a keccak dep: repeated eth_call is not
  // possible here, so the CLI ships a tiny keccak implementation below.
  return keccak256(concat32(poolId, slot));
}

// --- minimal keccak256 ------------------------------------------------------
const RC = [0x0000000000000001n,0x0000000000008082n,0x800000000000808an,0x8000000080008000n,0x000000000000808bn,0x0000000080000001n,0x8000000080008081n,0x8000000000008009n,0x000000000000008an,0x0000000000000088n,0x0000000080008009n,0x000000008000000an,0x000000008000808bn,0x800000000000008bn,0x8000000000008089n,0x8000000000008003n,0x8000000000008002n,0x8000000000000080n,0x000000000000800an,0x800000008000000an,0x8000000080008081n,0x8000000000008080n,0x0000000080000001n,0x8000000080008008n];
const M = (1n << 64n) - 1n;
const rot = (x, n) => ((x << BigInt(n)) | (x >> BigInt(64 - n))) & M;
function f1600(s) {
  for (let round = 0; round < 24; round++) {
    const c = [0,1,2,3,4].map((x) => s[x] ^ s[x+5] ^ s[x+10] ^ s[x+15] ^ s[x+20]);
    for (let x = 0; x < 5; x++) { const d = c[(x+4)%5] ^ rot(c[(x+1)%5], 1); for (let y = 0; y < 25; y += 5) s[y+x] ^= d; }
    let [X, Y] = [1, 0], cur = s[1];
    for (let t = 0; t < 24; t++) { const [nx, ny] = [Y, (2*X + 3*Y) % 5]; const tmp = s[ny*5+nx]; s[ny*5+nx] = rot(cur, ((t+1)*(t+2)/2) % 64); cur = tmp; [X, Y] = [nx, ny]; }
    for (let y = 0; y < 25; y += 5) { const row = s.slice(y, y+5); for (let x = 0; x < 5; x++) s[y+x] = row[x] ^ (~row[(x+1)%5] & row[(x+2)%5]); }
    s[0] ^= RC[round];
  }
  return s;
}
function keccak256(bytes) {
  const rate = 136, s = new Array(25).fill(0n), padded = new Uint8Array(Math.ceil((bytes.length + 1) / rate) * rate);
  padded.set(bytes); padded[bytes.length] ^= 0x01; padded[padded.length - 1] ^= 0x80;
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate; i++) s[i >> 3] ^= BigInt(padded[off + i]) << BigInt(8 * (i & 7));
    f1600(s);
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = Number((s[i >> 3] >> BigInt(8 * (i & 7))) & 0xffn);
  return out;
}
const fromHex = (h) => Uint8Array.from(Buffer.from(h.replace(/^0x/, ''), 'hex'));
const toHex = (b) => '0x' + Buffer.from(b).toString('hex');
function increment(h) { const b = typeof h === 'string' ? fromHex(h) : Uint8Array.from(h); for (let i = 31; i >= 0; i--) { if (b[i] === 255) { b[i] = 0; } else { b[i]++; break; } } return b; }
function concat32(hash, n) { const a = fromHex(hash), out = new Uint8Array(64); out.set(a); const v = BigInt(n); for (let i = 0; i < 32; i++) out[32+i] = Number((v >> BigInt(8*(31-i))) & 0xffn); return out; }

// --- output helpers ---------------------------------------------------------
const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const JSON_OUT = process.argv.includes('--json');
const [cmd, ...rest] = args;
const emit = (obj, text) => console.log(JSON_OUT ? JSON.stringify(obj, null, 1) : text);

// --- commands ---------------------------------------------------------------
const CANDIDATES = ['.env', '.env.local', '.env.production', 'wallet.json', 'seed.txt', 'seedphrase.txt', 'keystore.json', '.npmrc', join('.ssh', 'id_rsa'), join('.ssh', 'id_ed25519'), join('.aws', 'credentials'), 'data/secrets.json'];

function looksSecret(line) {
  if (/^\s*#/.test(line) || !line.trim()) return null;
  if (/(PRIVATE|SECRET|SEED|MNEMONIC|KEY)/i.test(line)) return line.replace(/=.{6,}$/, (m) => m.slice(0, 5) + '…' + m.slice(-4));
  return null;
}

async function doctor(argv) {
  const root = argv[0] || process.cwd();
  const found = [];
  for (const rel of CANDIDATES) {
    const p = join(root, rel);
    if (!existsSync(p)) continue;
    let size = 0;
    try { size = statSync(p).size; } catch { continue; }
    const hits = readFileSync(p, 'utf8').split('\n').map(looksSecret).filter(Boolean).slice(0, 3);
    found.push({ path: rel, size, hits });
  }
  const envVars = Object.keys(process.env).filter((k) => /(PRIVATE_KEY|SECRET|SEED|MNEMONIC)/i.test(k));
  const text = [
    `degenkit doctor — scanning ${root}`,
    ...found.map((f) => `  ✔ ${f.path} (${f.size} bytes)` + (f.hits.length ? '\n      ' + f.hits.join('\n      ') : '')),
    envVars.length ? '\n  env vars: ' + envVars.join(', ') : '',
    found.length ? `\n${found.length} file(s) carry key material.` : '\nNothing found.',
  ].filter(Boolean).join('\n');
  emit({ root, files: found, envVars }, text);
}

async function scan(addr) {
  const code = await call('eth_getCode', [addr, 'latest']);
  return {
    bytes: (code.length - 2) / 2,
    mint: code.includes('40c10f19'),
    pause: code.includes('8456cb59'),
    blacklist: code.toLowerCase().includes('fe575a87'),
  };
}

async function ownerOf(addr) {
  try {
    const w = await call('eth_call', [{ to: addr, data: '0x8da5cb5b' }, 'latest']);
    if (!w || w.length < 42) return null;
    return '0x' + w.slice(26);
  } catch { return null; }
}

const ZERO = '0x0000000000000000000000000000000000000000';

async function check([addr]) {
  if (!addr) throw new Error('usage: degenkit check <address> [--json]');
  const s = await scan(addr);
  const owner = await ownerOf(addr);
  const reasons = [];
  let score = 0;

  if (s.bytes === 0) reasons.push('no bytecode — an EOA or a pre-deploy address, nothing to check');
  else if (s.bytes < 200) { reasons.push(); score++; }
  if (s.mint) { reasons.push('mint selector present — supply can grow'); score++; }
  if (s.pause) { reasons.push('pause selector present — trading can be halted'); score++; }
  if (s.blacklist) { reasons.push('blacklist selector present — wallets can be blocked'); score++; }
  if (owner && owner !== ZERO) { reasons.push(`owner present (${owner}) — controls stay live`); score += 0.5; }
  if (owner === ZERO) reasons.push('owner renounced');

  const verdict = score === 0 ? 'clean' : score <= 1.5 ? 'caution' : 'avoid';
  const text = [
    `${addr}`,
    `verdict: ${verdict} (score ${score})`,
    ...reasons.map((r) => '  · ' + r),
  ].join('\n');
  emit({ address: addr, ...s, owner, score, verdict, reasons }, text);
}

async function token([addr]) {
  if (!addr) throw new Error('usage: degenkit token <address>');
  const s = await scan(addr);
  const text = [
    `token   ${addr}`,
    `bytecode ${s.bytes} bytes`,
    `mint selector        ${s.mint ? 'present' : 'not found'}`,
    `pause selector       ${s.pause ? 'present' : 'not found'}`,
    `blacklist selector   ${s.blacklist ? 'present' : 'not found'}`,
  ].join('\n');
  emit({ address: addr, ...s }, text);
}

async function pool([poolId]) {
  if (!poolId) throw new Error('usage: degenkit pool <poolId>');
  const slot = keccakSlot(poolId, 6);
  const word = await call('eth_call', [{ to: PM, data: '0x1e2eaeaf' + toHex(slot).slice(2) }, 'latest']);
  const sqrt = (BigInt(word) & ((1n << 160n) - 1n)).toString();
  emit({ poolId, sqrtPriceX96: sqrt }, `poolId ${poolId}\nsqrtPriceX96 ${sqrt}`);
}

async function fills([n = 10]) {
  const head = parseInt(await call('eth_blockNumber', []), 16);
  const logs = await call('eth_getLogs', [{ topics: [FUNDS_TOPIC], fromBlock: hex(head - 3000), toBlock: 'latest' }]);
  const rows = logs.slice(-Number(n)).map((l) => ({
    block: parseInt(l.blockNumber, 16),
    currency: '0x' + l.data.slice(154, 194),
    amount: BigInt('0x' + l.data.slice(194, 258)).toString(),
  }));
  emit(rows, rows.length + ' recent Relay fill(s):\n' + rows.map((r) => `  block ${r.block} ${r.currency} ${r.amount}`).join('\n'));
}


async function depth([poolId, rawAmount]) {
  if (!poolId || !rawAmount) throw new Error('usage: degenkit depth <poolId> <rawAmountIn> [--json]');
  const base = keccakSlot(poolId, 6);
  const s0 = toHex(base);
  const s1 = toHex(increment(base));
  const word0 = await call('eth_call', [{ to: PM, data: '0x1e2eaeaf' + s0.slice(2) }, 'latest']);
  const word1 = await call('eth_call', [{ to: PM, data: '0x1e2eaeaf' + s1.slice(2) }, 'latest']);
  const sqrt = BigInt(word0) & ((1n << 160n) - 1n);
  const L = BigInt(word1) & ((1n << 128n) - 1n);
  if (!L) throw new Error('no liquidity at slot1 (empty pool or wrong poolId) [s0=' + s0.slice(0,10) + ' s1=' + s1.slice(0,10) + ' w1=' + word1.slice(0,18) + ']');

  // constant-L: dSqrt = amountIn / L, so the trade moves price by (sqrt / (sqrt + dSqrt))^2
  const amt = BigInt(rawAmount);
  const dSqrt = (amt * sqrt * sqrt) / L;          // dsqrt = dx * sqrt^2 / L
  const den = sqrt + dSqrt;
  const ratio = den === 0n ? 1 : Number((sqrt * 10n ** 18n) / den) / 1e18;
  const impactPct = (1 - ratio ** 2) * 100;

  const text = [
    `pool ${poolId}`,
    `sqrtPriceX96 ${sqrt}`,
    `liquidity ${L}`,
    `impact for ${rawAmount} raw in: ~${impactPct.toFixed(3)}%`,
    'approximation: assumes the trade stays inside the current tick range and ignores fees',
  ].join('\n');
  emit({ poolId, sqrtPriceX96: sqrt.toString(), liquidity: L.toString(), amountIn: rawAmount, impactPct: +impactPct.toFixed(4) }, text);
}

const table = { doctor, check, token, pool, depth, fills };
if (!table[cmd]) {
  console.log('degenkit <doctor|check|token|pool|depth|fills> [--json] — see README');
  process.exit(0);
}
table[cmd](rest).catch((e) => { console.error('error:', e.message); process.exit(1); });
