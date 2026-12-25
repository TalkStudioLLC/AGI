#!/usr/bin/env node
/**
 * Phase 2, first slice: the memory vault.
 *
 * Starts memory-http.js on a throwaway port against a throwaway database in
 * the system temp folder (never the real memory.db). The database is created
 * first with the pre-vault schema and one row, so the migration is exercised
 * the way it will run against a real install.
 *
 *   node tests/phase2-vault.js      (exit 0 = all checks passed)
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import sqlite3 from 'sqlite3';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = mkdtempSync(join(tmpdir(), 'f3il-vault-'));
const dbFile = join(dir, 'memory.db');
const TOKEN = 'vault-test-token-0123456789abcdef';
const PORT = 43931;
const base = `http://127.0.0.1:${PORT}`;
const OLD_TEXT = 'walrus-lantern old memory written before the vault existed';
const SECRET = 'heron-anvil private memory text';
let failed = 0;
let kid;

function check(name, ok, detail = '') {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
    if (!ok) failed++;
}
const auth = { Authorization: `Bearer ${TOKEN}` };
const json = { 'Content-Type': 'application/json' };
async function call(method, path, body, headers = auth) {
    const res = await fetch(base + path, { method, headers: { ...headers, ...(body ? json : {}) },
        body: body ? JSON.stringify(body) : undefined });
    let data = null;
    try { data = await res.clone().json(); } catch { /* not JSON */ }
    return { status: res.status, data, res };
}
function sql(db, method, query, params = []) {
    return new Promise((resolve, reject) => db[method](query, params, (err, out) => (err ? reject(err) : resolve(out))));
}

try {
    // --- a database from before the vault: no never_backup column ----------
    const old = new sqlite3.Database(dbFile);
    await sql(old, 'run', `CREATE TABLE memories (
        id TEXT PRIMARY KEY, content TEXT NOT NULL, context TEXT, type TEXT DEFAULT 'episodic',
        emotional_weight REAL DEFAULT 0, confidence REAL DEFAULT 1.0, timestamp TEXT NOT NULL,
        person_id TEXT, tags TEXT, parent_id TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, embedding TEXT)`);
    await sql(old, 'run', `INSERT INTO memories (id, content, context, timestamp) VALUES (?, ?, ?, ?)`,
        ['old-1', OLD_TEXT, 'legacy', '2026-01-01T00:00:00.000Z']);
    await new Promise(r => old.close(r));

    const env = { ...process.env };
    for (const k of ['F3IL_API_TOKEN', 'F3IL_TOKEN_FILE', 'F3IL_DB_PATH', 'F3IL_ACTIVITY_LOG',
                     'MEMORY_HTTP_HOST', 'MEMORY_HTTP_PORT']) delete env[k];
    kid = spawn(process.execPath, [join(root, 'memory-http.js')], { cwd: dir, stdio: 'ignore',
        env: { ...env, MEMORY_HTTP_PORT: String(PORT), F3IL_DB_PATH: dbFile, F3IL_API_TOKEN: TOKEN,
               F3IL_CACHE_DIR: join(dir, '.model-cache') } });
    let up = false;
    for (let i = 0; i < 150 && !up; i++) {
        try { up = (await fetch(base + '/health')).ok; } catch { /* not yet */ }
        if (!up) await new Promise(r => setTimeout(r, 200));
    }
    check('bridge starts on a pre-vault database', up);

    // --- migration ----------------------------------------------------------
    let r = await call('GET', '/memories');
    check('GET /memories -> 200', r.status === 200);
    check('the old memory survived the migration', r.data?.total === 1 && r.data.memories[0].content === OLD_TEXT);
    check('...and is not flagged by default', r.data?.memories[0].never_backup === false);
    check('no embedding vectors in the listing', !('embedding' in (r.data?.memories[0] || {})));

    // --- auth ---------------------------------------------------------------
    for (const [method, path, body] of [['GET', '/memories'], ['PATCH', '/memories/old-1', { never_backup: true }],
                                        ['DELETE', '/memories/old-1']]) {
        check(`${method} ${path} without token -> 401`, (await call(method, path, body, {})).status === 401);
        check(`${method} ${path} wrong token -> 401`,
            (await call(method, path, body, { Authorization: 'Bearer wrong-' + TOKEN })).status === 401);
    }
    r = await call('GET', '/memories');
    check('refused calls changed nothing', r.data?.total === 1 && r.data.memories[0].never_backup === false);

    // --- the page itself ----------------------------------------------------
    for (const [path, type] of [['/vault', 'text/html'], ['/vault/app.js', 'text/javascript'], ['/vault/style.css', 'text/css']]) {
        const page = await fetch(base + path);
        const text = await page.text();
        check(`GET ${path} -> 200 ${type}`, page.status === 200 && (page.headers.get('content-type') || '').startsWith(type));
        check(`  ${path} holds no memory text or token`, !text.includes(OLD_TEXT) && !text.includes(TOKEN));
    }
    const csp = (await fetch(base + '/vault')).headers.get('content-security-policy') || '';
    check('vault page sends a strict CSP', csp.includes("default-src 'none'") && csp.includes("script-src 'self'") && !csp.includes('unsafe'));
    check('no path outside the vault is served', (await fetch(base + '/vault/../memory-http.js')).status !== 200
        && (await fetch(base + '/vault/%2e%2e/package.json')).status !== 200);

    // --- list, search, filter ----------------------------------------------
    const ids = [];
    for (const [content, context] of [[SECRET, 'private'], ['kepler third law verified', 'physics'], ['pendulum period law', 'physics']]) {
        const made = await call('POST', '/remember', { content, context });
        ids.push(made.data?.id);
    }
    check('three memories stored', ids.every(Boolean));
    r = await call('GET', '/memories');
    check('listing shows all four', r.data?.total === 4 && r.data.count === 4);
    check('facets count contexts', r.data?.facets?.contexts?.find(c => c.name === 'physics')?.count === 2 && r.data.facets.total === 4);
    r = await call('GET', '/memories?query=' + encodeURIComponent('law physics'));
    check('search needs every term', r.data?.total === 2);
    r = await call('GET', '/memories?query=' + encodeURIComponent('100%'));
    check('search treats % literally', r.data?.total === 0);
    r = await call('GET', '/memories?context=private');
    check('context filter', r.data?.total === 1 && r.data.memories[0].id === ids[0]);
    r = await call('GET', '/memories?limit=2&offset=0');
    const r2 = await call('GET', '/memories?limit=2&offset=2');
    check('paging', r.data?.count === 2 && r2.data?.count === 2 && r.data.total === 4
        && new Set([...r.data.memories, ...r2.data.memories].map(m => m.id)).size === 4);

    // --- flag ---------------------------------------------------------------
    r = await call('PATCH', `/memories/${ids[0]}`, { never_backup: true });
    check('flag a memory -> 200', r.status === 200 && r.data?.memory?.never_backup === true);
    r = await call('GET', '/memories?flagged=true');
    check('flagged filter finds exactly it', r.data?.total === 1 && r.data.memories[0].id === ids[0] && r.data.facets.flagged === 1);
    r = await call('GET', '/memories?flagged=false');
    check('unflagged filter excludes it', r.data?.total === 3 && !r.data.memories.some(m => m.id === ids[0]));
    const metrics = await (await fetch(base + '/metrics', { headers: auth })).text();
    check('metric f3il_memories_never_backup is 1', /^f3il_memories_never_backup 1$/m.test(metrics));
    r = await call('PATCH', `/memories/${ids[0]}`, { never_backup: false });
    check('unflag -> 200', r.status === 200 && r.data?.memory?.never_backup === false);
    await call('PATCH', `/memories/${ids[0]}`, { never_backup: true });

    // --- edit ---------------------------------------------------------------
    r = await call('PATCH', `/memories/${ids[1]}`, { content: 'kepler third law, corrected', context: 'astronomy', tags: 'orbit' });
    check('edit text, context and tags', r.status === 200 && r.data?.memory?.content === 'kepler third law, corrected'
        && r.data.memory.context === 'astronomy' && r.data.memory.tags === 'orbit');
    check('edit response carries no vector', !('embedding' in (r.data?.memory || {})));
    r = await call('GET', '/memories?query=corrected');
    check('the edit is what the list now returns', r.data?.total === 1 && r.data.memories[0].id === ids[1]);
    for (const [label, body] of [['empty text', { content: '   ' }], ['non-boolean flag', { never_backup: 'yes' }],
                                 ['out-of-range weight', { emotional_weight: 7 }], ['nothing to change', {}],
                                 ['unknown field only', { id: 'x' }]]) {
        check(`edit rejected: ${label} -> 400`, (await call('PATCH', `/memories/${ids[1]}`, body)).status === 400);
    }
    check('edit of a missing memory -> 404', (await call('PATCH', '/memories/nope', { context: 'x' })).status === 404);

    // --- delete -------------------------------------------------------------
    r = await call('DELETE', `/memories/${ids[2]}`);
    check('delete -> 200', r.status === 200 && r.data?.id === ids[2]);
    check('delete again -> 404', (await call('DELETE', `/memories/${ids[2]}`)).status === 404);
    r = await call('GET', '/memories');
    check('three memories left, the deleted one gone', r.data?.total === 3 && !r.data.memories.some(m => m.id === ids[2]));
    check('other methods on a memory -> 404', (await call('PUT', `/memories/${ids[0]}`, { context: 'x' })).status === 404);

    // --- trace --------------------------------------------------------------
    await new Promise(res => setTimeout(res, 300));
    const trace = readFileSync(join(dir, 'f3il-activity.jsonl'), 'utf8');
    check('edits and deletes are traced', /"tool":"revise"/.test(trace) && /"tool":"forget"/.test(trace));
    check('trace holds no memory text', !trace.includes('heron-anvil') && !trace.includes('corrected') && !trace.includes('walrus'));
} catch (e) {
    check('test ran to completion', false, String(e && e.stack || e));
} finally {
    if (kid) kid.kill();
}
console.log(`\n(temp data left in ${dir})`);
console.log(failed ? `VAULT TEST FAILED: ${failed} check(s)` : 'VAULT TEST PASSED');
process.exit(failed ? 1 : 0);
