#!/usr/bin/env node
/**
 * Phase 0 exit gate: "no endpoint without auth".
 *
 * Starts memory-http.js and web-server.js on throwaway ports against a
 * throwaway database in the system temp folder (never the real memory.db),
 * then checks that every memory endpoint refuses a request with no token or a
 * wrong token, answers with the right one, listens on loopback only, and that
 * the activity trace holds no memory or query text.
 *
 *   node tests/phase0-gate.js      (exit 0 = gate passed)
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir, networkInterfaces } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = mkdtempSync(join(tmpdir(), 'f3il-gate-'));
const TOKEN = 'gate-test-token-0123456789abcdef';
const SECRET = 'zebra-umbrella-secret-memory-text';
const BRIDGE = 43917, WEB = 43918;
const kids = [];
let failed = 0;

function check(name, ok, detail = '') {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
    if (!ok) failed++;
}

/** Spawn a server with a clean env: only what the test sets, never the caller's token. */
function start(file, cwd, env) {
    const base = { ...process.env };
    for (const k of ['F3IL_API_TOKEN', 'F3IL_TOKEN_FILE', 'F3IL_DB_PATH', 'F3IL_ACTIVITY_LOG',
                     'MEMORY_HTTP_HOST', 'MEMORY_HTTP_PORT', 'HOST', 'PORT']) delete base[k];
    const k = spawn(process.execPath, [join(root, file)], { cwd, env: { ...base, ...env }, stdio: 'ignore' });
    kids.push(k);
}
async function waitUp(port) {
    for (let i = 0; i < 150; i++) {
        try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return true; } catch { /* not yet */ }
        await new Promise(r => setTimeout(r, 200));
    }
    return false;
}
const status = async (url, opts = {}) => (await fetch(url, opts)).status;
const bearer = t => ({ Authorization: `Bearer ${t}` });
const json = { 'Content-Type': 'application/json' };

try {
    // --- memory-http.js with a configured token ----------------------------
    start('memory-http.js', dir, { MEMORY_HTTP_PORT: String(BRIDGE), F3IL_DB_PATH: join(dir, 'memory.db'),
        F3IL_API_TOKEN: TOKEN, F3IL_CACHE_DIR: join(dir, '.model-cache') });
    check('bridge starts', await waitUp(BRIDGE));
    const b = `http://127.0.0.1:${BRIDGE}`;
    const rememberBody = JSON.stringify({ content: SECRET, context: 'gate' });
    const bridgeRoutes = [
        ['GET', '/metrics'], ['GET', '/activity'],
        ['GET', `/recall?query=${SECRET}`], ['POST', '/remember', rememberBody],
        // Vault routes (Phase 2).
        ['GET', '/memories'], ['PATCH', '/memories/some-id', JSON.stringify({ never_backup: true })],
        ['DELETE', '/memories/some-id'],
        // Local agent.
        ['POST', '/chat', JSON.stringify({ message: 'hello' })],
        // Memory upkeep.
        ['GET', '/lifecycle/duplicates'], ['GET', '/lifecycle/archive'],
        ['POST', '/lifecycle/merge', JSON.stringify({ keep: 'a', remove: ['b'] })],
        ['POST', '/lifecycle/propose', JSON.stringify({ ids: ['a', 'b'] })],
        ['POST', '/lifecycle/consolidate', JSON.stringify({ ids: ['a', 'b'], content: 'x' })],
        ['POST', '/lifecycle/restore', JSON.stringify({ id: 'a' })],
    ];
    for (const [method, path, body] of bridgeRoutes) {
        const label = `bridge ${method} ${path.split('?')[0]}`;
        check(`${label} without token -> 401`, await status(b + path, { method, body, headers: json }) === 401);
        check(`${label} wrong token -> 401`,
            await status(b + path, { method, body, headers: { ...json, ...bearer('wrong-' + TOKEN) } }) === 401);
    }
    const health = await (await fetch(b + '/health')).json();
    check('bridge /health exposes no data', JSON.stringify(health) === '{"ok":true}', JSON.stringify(health));
    check('bridge POST /remember with token -> 201',
        await status(b + '/remember', { method: 'POST', body: rememberBody, headers: { ...json, ...bearer(TOKEN) } }) === 201);
    check('bridge GET /recall with token -> 200',
        await status(`${b}/recall?query=${SECRET}`, { headers: bearer(TOKEN) }) === 200);
    check('bridge GET /metrics with token -> 200', await status(b + '/metrics', { headers: bearer(TOKEN) }) === 200);

    await new Promise(r => setTimeout(r, 300));
    const trace = readFileSync(join(dir, 'f3il-activity.jsonl'), 'utf8');
    check('activity trace has events', trace.trim().split('\n').length >= 2);
    check('activity trace holds no memory or query text', !trace.includes(SECRET) && !/"in":/.test(trace));

    const lan = Object.values(networkInterfaces()).flat().find(i => i && i.family === 'IPv4' && !i.internal);
    if (lan) {
        let reachable = true;
        try { await fetch(`http://${lan.address}:${BRIDGE}/health`, { signal: AbortSignal.timeout(1500) }); }
        catch { reachable = false; }
        check(`bridge not listening on ${lan.address}`, !reachable);
    } else console.log('SKIP  no non-loopback interface to probe');

    // --- memory-http.js with NO token configured: generated, still locked --
    const dir2 = join(dir, 'fresh'); mkdirSync(dir2);
    start('memory-http.js', dir2, { MEMORY_HTTP_PORT: String(BRIDGE + 2), F3IL_DB_PATH: join(dir2, 'memory.db'),
        F3IL_CACHE_DIR: join(dir, '.model-cache') });
    const b2 = `http://127.0.0.1:${BRIDGE + 2}`;
    check('bridge with no configured token starts', await waitUp(BRIDGE + 2));
    check('  ...and still refuses without a token', await status(b2 + '/activity') === 401);
    const tf = join(dir2, '.f3il-token');
    check('  ...and wrote a token file', existsSync(tf));
    if (existsSync(tf)) {
        if (process.platform !== 'win32') check('  ...readable by owner only', (statSync(tf).mode & 0o077) === 0);
        check('  ...whose token works',
            await status(b2 + '/activity', { headers: bearer(readFileSync(tf, 'utf8').trim()) }) === 200);
    }

    // --- web-server.js -----------------------------------------------------
    const dir3 = join(dir, 'web'); mkdirSync(dir3);
    start('web-server.js', dir3, { PORT: String(WEB), F3IL_API_TOKEN: TOKEN, F3IL_DB_PATH: join(dir3, 'memory.db') });
    check('web server starts', await waitUp(WEB));
    const w = `http://127.0.0.1:${WEB}`;
    const webRoutes = [
        ['POST', '/api/remember', JSON.stringify({ content: 'x' })],
        ['POST', '/api/recall', JSON.stringify({ query: 'x' })],
        ['POST', '/api/reflect', JSON.stringify({ topic: 'x' })],
        ['GET', '/api/memories'], ['GET', '/api/anything-else'],
    ];
    for (const [method, path, body] of webRoutes) {
        check(`web ${method} ${path} without token -> 401`, await status(w + path, { method, body, headers: json }) === 401);
    }
    check('web GET /api/memories with token -> 200', await status(w + '/api/memories?query=x', { headers: bearer(TOKEN) }) === 200);
} catch (e) {
    check('gate ran to completion', false, String(e && e.stack || e));
} finally {
    for (const k of kids) k.kill();
}
console.log(`\n(temp data left in ${dir})`);
console.log(failed ? `GATE FAILED: ${failed} check(s)` : 'GATE PASSED: no endpoint without auth');
process.exit(failed ? 1 : 0);
