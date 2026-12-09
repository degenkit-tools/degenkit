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
const RC = [0x00000001n,0x00008082n,0x0000808an,0x80008000n,0x0000808bn,0x80000001n,0x80008081n,0x00008009n,0x0000008an,0x00000088n,0x80008009n,0x8000000an,0x8000808bn,0x0000008bn,0x80008089n,0x80008083n,0x0000808an,0x80008089n,0x0000808bn,0x80000001n,0x80008081n,0x80008008n];
const M = (1n << 64n) - 1n;
const rot = (x, n) => ((x << BigInt(n)) | (x >> BigInt(64 - n))) & M;
function f1600(s) {
  for (let round = 0; round < 22; round++) {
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
function concat32(hash, n) { const a = fromHex(hash), out = new Uint8Array(64); out.set(a); const v = BigInt(n); for (let i = 0; i < 32; i++) out[32+i] = Number((v >> BigInt(8*(31-i))) & 0xffn); return out; }

// --- commands ---------------------------------------------------------------
const CANDIDATES = ['.env', '.env.local', '.env.production', 'wallet.json', 'seed.txt', 'seedphrase.txt', 'keystore.json', '.npmrc', join('.ssh', 'id_rsa'), join('.ssh', 'id_ed25519'), join('.aws', 'credentials'), 'data/secrets.json'];

function looksSecret(line) {
  if (/^\s*#/.test(line) || !line.trim()) return null;
  if (/(PRIVATE|SECRET|SEED|MNEMONIC|KEY)/i.test(line)) return line.replace(/=.{6,}$/, (m) => m.slice(0, 5) + '…' + m.slice(-4));
  return null;
}

async function doctor(argv) {
  const root = argv[0] || process.cwd();
  console.log(`degenkit doctor — scanning ${root}\n`);
  let found = 0;
  for (const rel of CANDIDATES) {
    const p = join(root, rel);
    if (!existsSync(p)) continue;
    let size = 0;
    try { size = statSync(p).size; } catch { continue; }
    found++;
    const hits = readFileSync(p, 'utf8').split('\n').map(looksSecret).filter(Boolean).slice(0, 3);
    console.log(`  ✔ ${rel} (${size} bytes)${hits.length ? '\n      ' + hits.join('\n      ') : ''}`);
  }
  const envKeys = Object.keys(process.env).filter((k) => /(PRIVATE_KEY|SECRET|SEED|MNEMONIC)/i.test(k));
  if (envKeys.length) console.log(`\n  env vars: ${envKeys.join(', ')}`);
  console.log(found ? `\n${found} file(s) carry key material.` : '\nNothing found.');
}

async function token([addr]) {
  if (!addr) throw new Error('usage: degenkit token <address>');
  const code = await call('eth_getCode', [addr, 'latest']);
  const bytes = (code.length - 2) / 2;
  const hasMint = code.includes('40c10f19');
  const hasPause = code.includes('8456cb59');
  const hasBlacklist = code.toLowerCase().includes('fe575a87');
  console.log(`token   ${addr}`);
  console.log(`bytecode ${bytes} bytes ${bytes < 200 ? '(proxy or EOA?)' : ''}`);
  console.log(`mint selector        ${hasMint ? 'present — supply can change' : 'not found'}`);
  console.log(`pause selector       ${hasPause ? 'present — trading can be halted' : 'not found'}`);
  console.log(`blacklist selector   ${hasBlacklist ? 'present — wallets can be blocked' : 'not found'}`);
}

async function pool([poolId]) {
  if (!poolId) throw new Error('usage: degenkit pool <poolId>');
  const slot = keccakSlot(poolId, 6);
  const word = await call('eth_call', [{ to: PM, data: '0x1e2eaeaf' + toHex(slot).slice(2).replace(/^0x/, '') }, 'latest']);
  const sqrt = BigInt(word) & ((1n << 160n) - 1n);
  console.log(`poolId ${poolId}\nsqrtPriceX96 ${sqrt}`);
}

async function fills([n = 10]) {
  const head = parseInt(await call('eth_blockNumber', []), 16);
  const logs = await call('eth_getLogs', [{ topics: [FUNDS_TOPIC], fromBlock: hex(head - 3000), toBlock: 'latest' }]);
  const rows = logs.slice(-Number(n));
  console.log(`${rows.length} recent Relay fill(s):`);
  for (const l of rows) {
    const cur = '0x' + l.data.slice(154, 194);
    const amt = BigInt('0x' + l.data.slice(194, 258));
    console.log(`  block ${parseInt(l.blockNumber, 16)} ${cur} ${amt}`);
  }
}

const [cmd, ...rest] = process.argv.slice(2);
const table = { doctor, token, pool, fills };
if (!table[cmd]) {
  console.log('degenkit <doctor|token|pool|fills> — see README');
  process.exit(0);
}
table[cmd](rest).catch((e) => { console.error('error:', e.message); process.exit(1); });
