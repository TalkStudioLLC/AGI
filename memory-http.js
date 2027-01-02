/**
 * F3IL Memory — HTTP bridge
 *
 * A thin HTTP front-end over the SAME MemoryManager the MCP server uses, so
 * non-Node processes (the Python SR-lab backend) can feed memory ORGANICALLY —
 * i.e. write a discovered, held-out-verified law the moment a run produces one.
 *
 * Why HTTP and not a direct SQLite write from Python: recall is 65% embedding
 * similarity, and embeddings are generated here (Node, all-MiniLM-L6-v2). A row
 * inserted straight into memory.db without a vector is keyword-only — a
 * second-class memory F3!L's semantic recall would miss. Going through
 * MemoryManager.store() means every organic memory is embedded like any other.
 *
 * It opens the SAME memory.db (F3IL_DB_PATH, /data/memory.db in container mode),
 * so laws written here are recall-able by F3!L in Claude Desktop. Reads/writes
 * are low-volume (verified laws only); a busy_timeout guards the rare overlap
 * with the stdio server.
 *
 * Endpoints:
 *   GET  /health                      -> { ok }   (liveness only; no data, no auth)
 *   GET  /metrics                     (auth)
 *   GET  /activity?limit=..           (auth)
 *   POST /remember  { content, context?, type?, emotional_weight?, confidence?, tags? }  (auth)
 *   GET  /recall?query=..&context=..&limit=..                                             (auth)
 *
 * Vault (Phase 2) — a person managing their own memories from the page at /vault:
 *   GET    /vault, /vault/app.js, /vault/style.css   static page; holds no memory data, no auth
 *   GET    /memories?query=&context=&type=&flagged=&limit=&offset=                        (auth)
 *   PATCH  /memories/:id  { content?, context?, type?, emotional_weight?, confidence?, tags?, never_backup? }  (auth)
 *   DELETE /memories/:id                                                                  (auth)
 *
 * Upkeep (src/memory/lifecycle.js) — find duplicates, merge them, combine related
 * memories with the local model. Nothing is deleted: replaced memories move to
 * an archive table and can be restored.
 *   GET  /lifecycle/duplicates?threshold=0.92          groups of alike memories (reads only)   (auth)
 *   POST /lifecycle/merge        { keep, remove: [ids] }                                       (auth)
 *   POST /lifecycle/propose      { ids }                the model's combined text; changes nothing (auth)
 *   POST /lifecycle/consolidate  { ids, content, context? }                                    (auth)
 *   GET  /lifecycle/archive?limit=&offset=                                                     (auth)
 *   POST /lifecycle/restore      { id }                                                        (auth)
 *
 * Auth: every endpoint except /health needs `Authorization: Bearer <token>`
 * (see src/utils/auth.js). The listener binds to 127.0.0.1 unless
 * MEMORY_HTTP_HOST says otherwise (the container sets 0.0.0.0 and compose
 * publishes the port on the host's loopback only).
 *
 * /remember and /recall are additive: they only append and read. The vault
 * routes are the one place a memory is edited or deleted, and only by whoever
 * holds the token. They are not MCP tools, so F3!L cannot rewrite itself.
 */

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { appendFile } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryManager } from './src/memory/manager.js';
import { loadToken, isAuthorized } from './src/utils/auth.js';
import { answer, parseChat, ModelUnavailable, CHAT_MODEL, OLLAMA_URL } from './src/agent/chat.js';
import { findDuplicates, merge, propose, consolidate, listArchive, restore, ensureArchive, archiveCounts,
         LifecycleError, DEFAULT_THRESHOLD } from './src/memory/lifecycle.js';
import { CONTEXT as DRONE_CONTEXT, TRACKED_FIELDS, currentFleet, isMissing } from './src/drones/registry.js';

const PORT = parseInt(process.env.MEMORY_HTTP_PORT || '4300', 10);
const HOST = process.env.MEMORY_HTTP_HOST || '127.0.0.1';
const DB_PATH = process.env.F3IL_DB_PATH || './memory.db';
// The activity trace the MCP server appends to (same /data dir as memory.db).
const ACTIVITY_LOG = process.env.F3IL_ACTIVITY_LOG || join(dirname(DB_PATH), 'f3il-activity.jsonl');

const { token: API_TOKEN, source: TOKEN_SOURCE, created: TOKEN_CREATED } = loadToken(DB_PATH);

// The vault page: three fixed files, looked up by exact path (no path joining
// from the request, so nothing outside this list can be served).
const VAULT_DIR = join(dirname(fileURLToPath(import.meta.url)), 'vault');
const VAULT_FILES = {
    '/vault': ['index.html', 'text/html; charset=utf-8'],
    '/vault/': ['index.html', 'text/html; charset=utf-8'],
    '/vault/app.js': ['app.js', 'text/javascript; charset=utf-8'],
    '/vault/style.css': ['style.css', 'text/css; charset=utf-8'],
};
const VAULT_HEADERS = {
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
};
const MEMORY_ID = /^\/memories\/([A-Za-z0-9-]{1,64})$/;

/** Validate a vault edit. Returns { changes } or { error }. */
function parseEdit(body) {
    const changes = {};
    if (body.content !== undefined) {
        if (typeof body.content !== 'string' || !body.content.trim()) return { error: 'content must be a non-empty string' };
        if (body.content.length > 100_000) return { error: 'content is too long' };
        changes.content = body.content;
    }
    for (const f of ['context', 'type']) {
        if (body[f] === undefined) continue;
        if (typeof body[f] !== 'string' || !body[f].trim() || body[f].length > 200) return { error: `${f} must be a short non-empty string` };
        changes[f] = body[f].trim();
    }
    if (body.tags !== undefined) {
        if (body.tags !== null && (typeof body.tags !== 'string' || body.tags.length > 2000)) return { error: 'tags must be a string or null' };
        changes.tags = body.tags === '' ? null : body.tags;
    }
    for (const f of ['emotional_weight', 'confidence']) {
        if (body[f] === undefined) continue;
        const n = Number(body[f]);
        if (typeof body[f] === 'boolean' || body[f] === null || !Number.isFinite(n) || n < -1 || n > 1) return { error: `${f} must be a number between -1 and 1` };
        changes[f] = n;
    }
    if (body.never_backup !== undefined) {
        if (typeof body.never_backup !== 'boolean') return { error: 'never_backup must be true or false' };
        changes.never_backup = body.never_backup;
    }
    if (Object.keys(changes).length === 0) return { error: 'nothing to change' };
    return { changes };
}

/** Length only — memory text and queries never go into the activity trace. */
function traceLen(s) {
    return s == null ? undefined : String(s).length;
}

/**
 * Append an activity event for a call that came through the bridge (i.e. the
 * SR-lab backend feeding memory), tagged src:"bridge" so it's distinguishable
 * from F3!L's own Desktop tool calls (src absent). Fire-and-forget.
 */
function recordActivity(tool, extra = {}) {
    try {
        const now = new Date();
        const ev = { ts: now.toISOString(), t: Math.floor(now.getTime() / 1000),
                     tool, ok: true, src: 'bridge', ...extra };
        if (ev.err) ev.err = String(ev.err).slice(0, 200);
        appendFile(ACTIVITY_LOG, JSON.stringify(ev) + '\n', () => {});
    } catch { /* observability must never break a memory call */ }
}

/** Read + parse the F3!L activity trace (newest last). Missing file -> []. */
async function loadActivity() {
    let text;
    try {
        text = await readFile(ACTIVITY_LOG, 'utf8');
    } catch {
        return []; // no activity yet
    }
    const events = [];
    for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try { events.push(JSON.parse(line)); } catch { /* skip partial line */ }
    }
    return events;
}

/**
 * Backup status files written next to memory.db by the backup tools
 * (scripts/backup/*.sh). Missing or unreadable -> null, never an error.
 */
async function readStatus(name) {
    try { return JSON.parse(await readFile(join(dirname(DB_PATH), name), 'utf8')); } catch { return null; }
}

/** Prometheus exposition text aggregated from the activity trace + db. */
async function buildMetrics() {
    const events = await loadActivity();
    // Seed every known tool at 0 so counters are always present — otherwise a
    // tool with no calls yet is absent from the scrape and Grafana keeps
    // showing its last non-null value (a stale count) instead of 0.
    const KNOWN_TOOLS = ['recall', 'remember', 'reason', 'reflect', 'assess_confidence', 'revise', 'forget', 'chat', 'merge', 'consolidate', 'restore'];
    // `src` separates F3!L's own Claude Desktop tool calls ("desktop": the MCP
    // tracer writes no src) from calls that came through this bridge
    // ("bridge": the SR-lab backend, or a test). Without it a smoke test is
    // indistinguishable from cognition. FINDINGS.md defect 5.
    const KNOWN_SRCS = ['desktop', 'bridge'];
    const label = v => String(v).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 40);
    const srcOf = e => label(e.src || 'desktop');
    const byToolSrc = new Map();
    for (const t of KNOWN_TOOLS) for (const s of KNOWN_SRCS) byToolSrc.set(`${t}|${s}`, 0);
    const errorsBySrc = new Map(KNOWN_SRCS.map(s => [s, 0]));
    const eventsBySrc = new Map(KNOWN_SRCS.map(s => [s, 0]));
    let boots = 0, lastT = 0;
    for (const e of events) {
        const src = srcOf(e), key = `${label(e.tool)}|${src}`;
        byToolSrc.set(key, (byToolSrc.get(key) || 0) + 1);
        eventsBySrc.set(src, (eventsBySrc.get(src) || 0) + 1);
        if (e.boot) boots++;
        if (e.ok === false) errorsBySrc.set(src, (errorsBySrc.get(src) || 0) + 1);
        if (e.t && e.t > lastT) lastT = e.t;
    }
    let memories = 0;
    try { memories = (await manager.getQuery('SELECT COUNT(*) AS n FROM memories'))?.n ?? 0; } catch { /* */ }

    const L = [];
    L.push('# HELP f3il_tool_calls_total F3!L tool calls, by tool and source (desktop|bridge)');
    L.push('# TYPE f3il_tool_calls_total counter');
    for (const [key, n] of byToolSrc) {
        const [tool, src] = key.split('|');
        L.push(`f3il_tool_calls_total{tool="${tool}",src="${src}"} ${n}`);
    }
    L.push('# HELP f3il_sessions_total F3!L session boots (recall on the identity context)');
    L.push('# TYPE f3il_sessions_total counter');
    L.push(`f3il_sessions_total ${boots}`);
    L.push('# HELP f3il_activity_events_total Total recorded F3!L cognitive events');
    L.push('# TYPE f3il_activity_events_total counter');
    for (const [src, n] of eventsBySrc) L.push(`f3il_activity_events_total{src="${src}"} ${n}`);
    L.push('# HELP f3il_tool_errors_total F3!L tool calls that errored');
    L.push('# TYPE f3il_tool_errors_total counter');
    for (const [src, n] of errorsBySrc) L.push(`f3il_tool_errors_total{src="${src}"} ${n}`);
    L.push('# HELP f3il_last_activity_timestamp_seconds Unix time of the most recent F3!L activity');
    L.push('# TYPE f3il_last_activity_timestamp_seconds gauge');
    L.push(`f3il_last_activity_timestamp_seconds ${lastT}`);
    L.push('# HELP f3il_memories_total Rows currently in memory.db');
    L.push('# TYPE f3il_memories_total gauge');
    L.push(`f3il_memories_total ${memories}`);
    let flagged = 0;
    try { flagged = (await manager.getQuery('SELECT ifnull(SUM(never_backup), 0) AS n FROM memories'))?.n ?? 0; } catch { /* */ }
    L.push('# HELP f3il_memories_never_backup Memories flagged "never back up" in the vault');
    L.push('# TYPE f3il_memories_never_backup gauge');
    L.push(`f3il_memories_never_backup ${flagged}`);
    L.push('# HELP f3il_memories_archived Memories moved to the archive by upkeep, by reason');
    L.push('# TYPE f3il_memories_archived gauge');
    const archivedBy = new Map([['duplicate', 0], ['consolidated', 0]]);
    for (const r of await archiveCounts(manager)) archivedBy.set(r.reason, r.count);
    for (const [reason, n] of archivedBy) L.push(`f3il_memories_archived{reason="${reason}"} ${n}`);
    // Backups (Phase 1). 0 = never run, so "no restore test in 30 days" and
    // "never tested" both alert on the same expression.
    const drill = await readStatus('.f3il-restore-drill.json');
    const sealed = await readStatus('.f3il-sealed-backup.json');
    const num = v => (Number.isFinite(Number(v)) ? Number(v) : 0);
    L.push('# HELP f3il_backup_restore_drill_last_run_timestamp_seconds Unix time of the last restore drill (0 = never)');
    L.push('# TYPE f3il_backup_restore_drill_last_run_timestamp_seconds gauge');
    L.push(`f3il_backup_restore_drill_last_run_timestamp_seconds ${num(drill?.ts)}`);
    L.push('# HELP f3il_backup_restore_drill_last_success_timestamp_seconds Unix time of the last restore drill that passed (0 = never)');
    L.push('# TYPE f3il_backup_restore_drill_last_success_timestamp_seconds gauge');
    L.push(`f3il_backup_restore_drill_last_success_timestamp_seconds ${drill?.ok === true ? num(drill.ts) : 0}`);
    L.push('# HELP f3il_backup_restore_drill_ok 1 if the last restore drill passed, 0 if it failed or never ran');
    L.push('# TYPE f3il_backup_restore_drill_ok gauge');
    L.push(`f3il_backup_restore_drill_ok ${drill?.ok === true ? 1 : 0}`);
    L.push('# HELP f3il_backup_sealed_last_success_timestamp_seconds Unix time of the last sealed (age-encrypted) snapshot (0 = never)');
    L.push('# TYPE f3il_backup_sealed_last_success_timestamp_seconds gauge');
    L.push(`f3il_backup_sealed_last_success_timestamp_seconds ${sealed?.ok === true ? num(sealed.ts) : 0}`);
    // Drone registry (docs/drone-registration.md): the current registration of
    // each aircraft, read from the "drone-registry" memories. A handful of
    // aircraft, so the per-aircraft labels stay small.
    let fleet = [];
    try {
        const rows = await manager.allQuery('SELECT content FROM memories WHERE context = ?', [DRONE_CONTEXT]);
        fleet = currentFleet(rows.map(r => r.content));
    } catch { /* registry unreadable: report an empty fleet */ }
    const lv = v => String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\s+/g, ' ').trim().slice(0, 80);
    const shortHash = v => (isMissing(v) ? 'none' : [].concat(v).map(h => String(h).slice(0, 12)).join('+'));
    L.push('# HELP f3il_drones_registered Aircraft with a current registration in F3IL memory');
    L.push('# TYPE f3il_drones_registered gauge');
    L.push(`f3il_drones_registered ${fleet.length}`);
    L.push('# HELP f3il_drone_info Current registration of an aircraft (value is always 1; the labels carry the record)');
    L.push('# TYPE f3il_drone_info gauge');
    for (const { record: r } of fleet) {
        L.push(`f3il_drone_info{id="${lv(r.id)}",aircraft="${lv(r.aircraft ?? 'unknown')}",autopilot="${lv(r.autopilot ?? 'unknown')}",` +
            `firmware="${lv(r.firmware ?? 'unknown')}",release="${isMissing(r.release) ? 'none' : lv(r.release)}",` +
            `param_sha="${lv(shortHash(r.param_sha256))}",sysid="${isMissing(r.mavlink_sysid) ? 'none' : lv(r.mavlink_sysid)}",` +
            `companion="${isMissing(r.companion) ? 'no' : 'yes'}"} 1`);
    }
    L.push('# HELP f3il_drone_registration_revision Revision number of the aircraft\'s current registration');
    L.push('# TYPE f3il_drone_registration_revision gauge');
    for (const reg of fleet) L.push(`f3il_drone_registration_revision{id="${lv(reg.record.id)}"} ${num(reg.revision)}`);
    L.push('# HELP f3il_drone_registered_timestamp_seconds Unix time the aircraft\'s current registration was written');
    L.push('# TYPE f3il_drone_registered_timestamp_seconds gauge');
    for (const reg of fleet) {
        const t = Date.parse(reg.registered_at);
        L.push(`f3il_drone_registered_timestamp_seconds{id="${lv(reg.record.id)}"} ${Number.isFinite(t) ? Math.floor(t / 1000) : 0}`);
    }
    L.push('# HELP f3il_drone_field_missing 1 if the registration lacks this field or still holds an example placeholder');
    L.push('# TYPE f3il_drone_field_missing gauge');
    for (const { record: r } of fleet) {
        for (const f of TRACKED_FIELDS) L.push(`f3il_drone_field_missing{id="${lv(r.id)}",field="${f}"} ${isMissing(r[f]) ? 1 : 0}`);
    }
    L.push('# HELP memory_bridge_up 1 if the memory bridge is serving');
    L.push('# TYPE memory_bridge_up gauge');
    L.push('memory_bridge_up 1');
    return L.join('\n') + '\n';
}

const manager = new MemoryManager(DB_PATH);
await manager.initialize();
// Tolerate the occasional lock from the Claude Desktop stdio server sharing
// this file — wait rather than error out.
try { await manager.runQuery('PRAGMA busy_timeout = 5000'); } catch { /* non-fatal */ }
await ensureArchive(manager);

function send(res, code, body) {
    const payload = JSON.stringify(body);
    res.writeHead(code, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
    });
    res.end(payload);
}

function readJson(req) {
    return new Promise((resolve, reject) => {
        let data = '';
        req.on('data', (c) => {
            data += c;
            if (data.length > 1_000_000) reject(new Error('body too large'));
        });
        req.on('end', () => {
            if (!data) return resolve({});
            try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
        });
        req.on('error', reject);
    });
}

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://localhost:${PORT}`);
    try {
        if (req.method === 'GET' && url.pathname === '/health') {
            return send(res, 200, { ok: true });
        }

        // The vault page itself: static files with no memory data in them.
        if (req.method === 'GET' && VAULT_FILES[url.pathname]) {
            const [file, type] = VAULT_FILES[url.pathname];
            const body = await readFile(join(VAULT_DIR, file));
            res.writeHead(200, { 'Content-Type': type, 'Content-Length': body.length, ...VAULT_HEADERS });
            return res.end(body);
        }

        // Everything below touches memory or its trace: token required.
        if (!isAuthorized(req.headers, API_TOKEN)) {
            res.setHeader('WWW-Authenticate', 'Bearer');
            return send(res, 401, { error: 'unauthorized' });
        }

        if (req.method === 'GET' && url.pathname === '/metrics') {
            const body = await buildMetrics();
            res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' });
            return res.end(body);
        }

        if (req.method === 'GET' && url.pathname === '/activity') {
            const limit = Math.min(500, parseInt(url.searchParams.get('limit') || '50', 10));
            const events = await loadActivity();
            return send(res, 200, { ok: true, count: events.length, events: events.slice(-limit).reverse() });
        }

        if (req.method === 'POST' && url.pathname === '/remember') {
            const t0 = Date.now();
            const body = await readJson(req);
            if (!body.content || typeof body.content !== 'string') {
                return send(res, 400, { error: 'content (string) is required' });
            }
            let stored;
            try {
                stored = await manager.store({
                    content: body.content,
                    context: body.context || 'general',
                    type: body.type || 'episodic',
                    emotional_weight: Number(body.emotional_weight) || 0,
                    confidence: body.confidence == null ? 1.0 : Number(body.confidence),
                    tags: body.tags ?? null,
                });
            } catch (err) {
                // A failed write must show up as an error, not vanish (defect 3).
                recordActivity('remember', { ok: false, ctx: body.context, len: traceLen(body.content),
                                             ms: Date.now() - t0, err: err && err.message });
                throw err;
            }
            recordActivity('remember', { ctx: body.context, len: traceLen(body.content), id: stored.id, ms: Date.now() - t0 });
            return send(res, 201, { ok: true, id: stored.id });
        }

        if (req.method === 'GET' && url.pathname === '/recall') {
            const t0 = Date.now();
            const query = url.searchParams.get('query') || '';
            if (!query) return send(res, 400, { error: 'query is required' });
            const context = url.searchParams.get('context') || null;
            const limit = parseInt(url.searchParams.get('limit') || '10', 10);
            let results;
            try {
                results = await manager.search(query, context, limit);
            } catch (err) {
                recordActivity('recall', { ok: false, ctx: context, len: traceLen(query),
                                           ms: Date.now() - t0, err: err && err.message });
                throw err;
            }
            recordActivity('recall', { ctx: context, len: traceLen(query), out: results.length, ms: Date.now() - t0 });
            return send(res, 200, { ok: true, count: results.length, results });
        }

        if (req.method === 'GET' && url.pathname === '/memories') {
            const q = url.searchParams;
            const int = (name, dflt, max) => {
                const n = parseInt(q.get(name) ?? '', 10);
                return Number.isFinite(n) && n >= 0 ? Math.min(n, max) : dflt;
            };
            const flagged = q.get('flagged') === 'true' ? true : q.get('flagged') === 'false' ? false : null;
            const { total, rows } = await manager.list({
                query: (q.get('query') || '').slice(0, 500),
                context: q.get('context') || null,
                type: q.get('type') || null,
                flagged,
                limit: Math.max(1, int('limit', 50, 200)),
                offset: int('offset', 0, 1_000_000),
            });
            const memories = rows.map(r => ({ ...r, never_backup: r.never_backup === 1 }));
            return send(res, 200, { ok: true, total, count: memories.length, memories, facets: await manager.facets() });
        }

        // The local agent: recall, then ask the model on this machine. Reads
        // memory only; saving an exchange is a separate /remember call.
        if (req.method === 'POST' && url.pathname === '/chat') {
            const t0 = Date.now();
            let body;
            try { body = await readJson(req); } catch { return send(res, 400, { error: 'body must be JSON' }); }
            const parsed = parseChat(body);
            if (parsed.error) return send(res, 400, { error: parsed.error });
            try {
                const out = await answer(manager, parsed);
                recordActivity('chat', { len: traceLen(parsed.message), out: out.sources.length, ms: Date.now() - t0 });
                return send(res, 200, { ok: true, ...out });
            } catch (err) {
                recordActivity('chat', { ok: false, len: traceLen(parsed.message), ms: Date.now() - t0, err: err && err.message });
                if (err instanceof ModelUnavailable) return send(res, 503, { error: err.message });
                throw err;
            }
        }

        // Upkeep. Every change moves memories to the archive; none is deleted.
        if (url.pathname.startsWith('/lifecycle/')) {
            const action = url.pathname.slice('/lifecycle/'.length);
            const t0 = Date.now();
            if (req.method === 'GET' && action === 'duplicates') {
                const raw = url.searchParams.get('threshold');
                const threshold = raw == null ? DEFAULT_THRESHOLD : Number(raw);
                if (!(threshold >= 0.5 && threshold <= 1)) return send(res, 400, { error: 'threshold must be between 0.5 and 1' });
                return send(res, 200, { ok: true, ...(await findDuplicates(manager, { threshold })) });
            }
            if (req.method === 'GET' && action === 'archive') {
                const int = (name, dflt, max) => {
                    const n = parseInt(url.searchParams.get(name) ?? '', 10);
                    return Number.isFinite(n) && n >= 0 ? Math.min(n, max) : dflt;
                };
                return send(res, 200, { ok: true, ...(await listArchive(manager, {
                    limit: Math.max(1, int('limit', 50, 200)), offset: int('offset', 0, 1_000_000) })) });
            }
            const writes = { merge: ['merge', merge], consolidate: ['consolidate', consolidate], restore: ['restore', restore] };
            if (req.method === 'POST' && (writes[action] || action === 'propose')) {
                let body;
                try { body = await readJson(req); } catch { return send(res, 400, { error: 'body must be JSON' }); }
                if (!body || typeof body !== 'object') return send(res, 400, { error: 'body must be a JSON object' });
                try {
                    if (action === 'propose') return send(res, 200, { ok: true, ...(await propose(manager, body)) });
                    const [tool, run] = writes[action];
                    const out = await run(manager, body);
                    // Ids and counts only: the trace never holds memory text.
                    recordActivity(tool, { id: out.kept ?? out.id, out: out.archived ? out.archived.length : 1, ms: Date.now() - t0 });
                    return send(res, 200, { ok: true, ...out });
                } catch (err) {
                    if (err instanceof LifecycleError) return send(res, 400, { error: err.message });
                    if (err instanceof ModelUnavailable) return send(res, 503, { error: err.message });
                    if (writes[action]) recordActivity(writes[action][0], { ok: false, ms: Date.now() - t0, err: err && err.message });
                    throw err;
                }
            }
            return send(res, 404, { error: 'not found' });
        }

        const idMatch = MEMORY_ID.exec(url.pathname);
        if (idMatch && (req.method === 'PATCH' || req.method === 'DELETE')) {
            const id = idMatch[1];
            const t0 = Date.now();
            const tool = req.method === 'PATCH' ? 'revise' : 'forget';
            let parsed = null;
            if (req.method === 'PATCH') {
                let body;
                try { body = await readJson(req); } catch { return send(res, 400, { error: 'body must be JSON' }); }
                parsed = parseEdit(body && typeof body === 'object' ? body : {});
                if (parsed.error) return send(res, 400, { error: parsed.error });
            }
            const existing = await manager.getQuery('SELECT id FROM memories WHERE id = ?', [id]);
            if (!existing) return send(res, 404, { error: 'no such memory' });
            try {
                if (req.method === 'PATCH') {
                    const row = await manager.update(id, parsed.changes);
                    const { embedding, ...memory } = row;
                    // Field names only: the trace never holds memory text.
                    recordActivity(tool, { id, fields: Object.keys(parsed.changes).join(','), ms: Date.now() - t0 });
                    return send(res, 200, { ok: true, memory: { ...memory, never_backup: memory.never_backup === 1 } });
                }
                await manager.remove(id);
                recordActivity(tool, { id, ms: Date.now() - t0 });
                return send(res, 200, { ok: true, id });
            } catch (err) {
                recordActivity(tool, { ok: false, id, ms: Date.now() - t0, err: err && err.message });
                throw err;
            }
        }

        return send(res, 404, { error: 'not found' });
    } catch (err) {
        console.error('bridge error:', err);
        return send(res, 500, { error: String(err && err.message || err) });
    }
});

server.listen(PORT, HOST, () => {
    console.error(`🌉 F3IL memory HTTP bridge listening on ${HOST}:${PORT} (db=${DB_PATH})`);
    console.error(`🧠 local agent: model ${CHAT_MODEL} at ${OLLAMA_URL}`);
    console.error(`🔐 auth required; token from ${TOKEN_SOURCE}${TOKEN_CREATED ? ' (newly generated)' : ''}`);
});
