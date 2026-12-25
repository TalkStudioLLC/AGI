#!/usr/bin/env node
/**
 * Register an aircraft in F3IL memory.
 *
 *   node scripts/register-drone.js examples/drones/hex-01.json [--dry-run]
 *
 * Reads one registration file, writes one memory in the context
 * "drone-registry" through the F3IL bridge, and prints the memory id. Run it
 * on the ground station, never on an aircraft: the aircraft never holds the
 * F3IL token. See docs/drone-registration.md.
 *
 * Environment:
 *   F3IL_API_TOKEN   the bridge token (required; never printed)
 *   F3IL_URL         the bridge, default http://127.0.0.1:4300
 *
 * Registering the same file twice does nothing. Registering a changed file
 * writes a new revision; the bridge only appends, so older revisions stay
 * until someone removes them in the vault.
 */
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';

const CONTEXT = 'drone-registry';
const REQUIRED = ['id', 'aircraft', 'autopilot', 'firmware'];
const KNOWN = [...REQUIRED, 'release', 'param_file', 'param_sha256', 'mavlink_sysid', 'mesh_node',
               'remote_id_serial', 'companion', 'payload_nodes', 'operator', 'notes'];
// A registration describes an aircraft. It must not carry credentials.
const SECRET_NAME = /(token|secret|password|passwd|api[_-]?key|private[_-]?key|credential)/i;
const MARK = 'REGISTRATION_JSON: ';

function die(message) { console.error(`register-drone: ${message}`); process.exit(1); }

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const file = args.find(a => !a.startsWith('--'));
if (!file) die('usage: node scripts/register-drone.js <registration.json> [--dry-run]');

let reg;
try { reg = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { die(`cannot read ${file}: ${e.message}`); }
if (!reg || typeof reg !== 'object' || Array.isArray(reg)) die('the registration file must hold one JSON object');
for (const k of REQUIRED) if (typeof reg[k] !== 'string' || !reg[k].trim()) die(`"${k}" is required`);
if (!/^[a-z0-9][a-z0-9-]{1,31}$/.test(reg.id)) die('"id" must be 2 to 32 characters: lower-case letters, digits and hyphens');
for (const k of Object.keys(reg)) {
    if (SECRET_NAME.test(k)) die(`"${k}" looks like a credential; a registration must not carry one`);
    if (!KNOWN.includes(k)) die(`unknown field "${k}" (known: ${KNOWN.join(', ')})`);
}
const record = {};
for (const k of KNOWN) if (reg[k] !== undefined && reg[k] !== null && reg[k] !== '') record[k] = reg[k];

const url = (process.env.F3IL_URL || 'http://127.0.0.1:4300').replace(/\/+$/, '');
const token = (process.env.F3IL_API_TOKEN || '').trim();
if (!dryRun && !token) die('set F3IL_API_TOKEN (see docs/drone-registration.md)');
const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
const tag = `drone:${record.id}`;

async function call(path, options) {
    let res;
    try { res = await fetch(url + path, { ...options, headers, signal: AbortSignal.timeout(60_000) }); }
    catch (e) { die(`cannot reach ${url}: ${e.cause?.code || e.message}`); }
    if (res.status === 401) die('the bridge refused the token');
    const body = await res.json().catch(() => null);
    if (!res.ok) die(`${path.split('?')[0]} failed (${res.status}): ${body?.error || 'no detail'}`);
    return body;
}

/** Earlier registrations of this aircraft, newest revision first. */
async function previous() {
    const q = new URLSearchParams({ query: tag, context: CONTEXT, limit: '50' });
    const found = await call(`/recall?${q}`, { method: 'GET' });
    const mine = [];
    for (const m of found.results || []) {
        const at = String(m.content || '').indexOf(MARK);
        if (at < 0) continue;
        try {
            const parsed = JSON.parse(m.content.slice(at + MARK.length));
            if (parsed?.record?.id === record.id) mine.push({ memory: m.id, ...parsed });
        } catch { /* not a registration */ }
    }
    return mine.sort((a, b) => (b.revision || 0) - (a.revision || 0));
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const earlier = dryRun ? [] : await previous();
if (earlier.length && same(earlier[0].record, record)) {
    console.log(`${record.id} is already registered (revision ${earlier[0].revision}, memory ${earlier[0].memory}). Nothing written.`);
    process.exit(0);
}

const revision = (earlier[0]?.revision || 0) + 1;
const registered_at = new Date().toISOString();
const parts = [
    `Drone registered: ${record.id}, ${record.aircraft}.`,
    `Autopilot ${record.autopilot}, firmware ${record.firmware}${record.release ? `, release ${record.release}` : ''}.`,
    record.mavlink_sysid !== undefined ? `MAVLink system id ${record.mavlink_sysid}.` : '',
    record.mesh_node ? `Mesh node ${record.mesh_node}.` : '',
    record.remote_id_serial ? `Remote ID serial ${record.remote_id_serial}.` : '',
    `Companion computer: ${record.companion || 'none'}.`,
    record.operator ? `Operator: ${record.operator}.` : '',
    record.notes || '',
    `Revision ${revision}, registered ${registered_at} from ${hostname()}.`,
].filter(Boolean);
const content = `${parts.join(' ')}\n\n${MARK}${JSON.stringify({ revision, registered_at, record })}`;
const body = { content, context: CONTEXT, type: 'semantic', confidence: 1.0, tags: `drone,registry,${tag}` };

if (dryRun) {
    console.log(JSON.stringify(body, null, 2));
    process.exit(0);
}
const stored = await call('/remember', { method: 'POST', body: JSON.stringify(body) });
console.log(`${record.id} registered: revision ${revision}, memory ${stored.id}.`);
