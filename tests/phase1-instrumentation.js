#!/usr/bin/env node
/**
 * Phase 1 instrumentation checks (FINDINGS.md defects 3 and 5, backup metrics).
 *
 * Uses a throwaway database in the system temp folder, never the real
 * memory.db.
 *
 *   node tests/phase1-instrumentation.js      (exit 0 = all passed)
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, appendFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = mkdtempSync(join(tmpdir(), 'f3il-p1-'));
const TOKEN = 'phase1-test-token-0123456789abcdef';
const PORT = 43927;
const kids = [];
let failed = 0;
const check = (name, ok, detail = '') => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? '  — ' + detail : ''}`);
    if (!ok) failed++;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
function cleanEnv(extra) {
    const base = { ...process.env };
    for (const k of ['F3IL_API_TOKEN', 'F3IL_TOKEN_FILE', 'F3IL_DB_PATH', 'F3IL_ACTIVITY_LOG',
                     'MEMORY_HTTP_HOST', 'MEMORY_HTTP_PORT']) delete base[k];
    return { ...base, ...extra };
}
const traceLines = d => readFileSync(join(d, 'f3il-activity.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));

try {
    // --- MCP stdio server: a failed remember must be traced as a failure ----
    const mdir = join(dir, 'mcp'); mkdirSync(mdir);
    const mcp = spawn(process.execPath, [join(root, 'mcp-server.js')], {
        cwd: mdir, stdio: ['pipe', 'pipe', 'ignore'],
        env: cleanEnv({ F3IL_DB_PATH: join(mdir, 'memory.db'), F3IL_CACHE_DIR: join(dir, '.model-cache') }),
    });
    kids.push(mcp);
    const replies = new Map();
    let buf = '';
    mcp.stdout.on('data', c => {
        buf += c;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i); buf = buf.slice(i + 1);
            try { const m = JSON.parse(line); if (m.id != null) replies.set(m.id, m); } catch { /* log line */ }
        }
    });
    const rpc = async (id, method, params) => {
        mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        for (let i = 0; i < 600 && !replies.has(id); i++) await sleep(100);
        return replies.get(id);
    };
    const init = await rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {},
        clientInfo: { name: 'phase1-test', version: '1' } });
    check('mcp server answers initialize', !!init?.result?.serverInfo);

    const good = await rpc(2, 'tools/call', { name: 'remember', arguments: { content: 'a memory that stores', context: 'p1' } });
    check('good remember succeeds', /Stored memory/.test(good?.result?.content?.[0]?.text || '') && !good?.result?.isError,
        JSON.stringify(good));
    // No content: the NOT NULL column rejects it, so the write genuinely fails.
    const bad = await rpc(3, 'tools/call', { name: 'remember', arguments: { context: 'p1' } });
    check('failed remember still returns a readable message',
        /Failed to store memory/.test(bad?.result?.content?.[0]?.text || ''), JSON.stringify(bad));
    check('failed remember is flagged isError to the client', bad?.result?.isError === true);
    await sleep(400);
    const mt = traceLines(mdir).filter(e => e.tool === 'remember');
    check('trace: good remember ok:true', mt[0]?.ok === true, JSON.stringify(mt));
    check('trace: failed remember ok:false (defect 3)', mt[1]?.ok === false && !!mt[1]?.err, JSON.stringify(mt));
    mcp.kill();

    // --- HTTP bridge: src label and backup metrics --------------------------
    const bdir = join(dir, 'bridge'); mkdirSync(bdir);
    kids.push(spawn(process.execPath, [join(root, 'memory-http.js')], { cwd: bdir, stdio: 'ignore',
        env: cleanEnv({ MEMORY_HTTP_PORT: String(PORT), F3IL_DB_PATH: join(bdir, 'memory.db'),
            F3IL_API_TOKEN: TOKEN, F3IL_CACHE_DIR: join(dir, '.model-cache') }) }));
    const b = `http://127.0.0.1:${PORT}`;
    let up = false;
    for (let i = 0; i < 150 && !up; i++) { try { up = (await fetch(b + '/health')).ok; } catch { await sleep(200); } }
    check('bridge starts', up);
    const auth = { Authorization: `Bearer ${TOKEN}` };
    const post = body => fetch(b + '/remember', { method: 'POST', body: JSON.stringify(body),
        headers: { ...auth, 'Content-Type': 'application/json' } });
    check('bridge remember -> 201', (await post({ content: 'bridge memory', context: 'p1' })).status === 201);
    // What the Desktop MCP tracer writes: no src field. One call, one failure.
    const now = Math.floor(Date.now() / 1000);
    appendFileSync(join(bdir, 'f3il-activity.jsonl'),
        JSON.stringify({ t: now, tool: 'recall', ok: true, boot: true }) + '\n' +
        JSON.stringify({ t: now, tool: 'remember', ok: false, err: 'x' }) + '\n');
    await sleep(300);
    const metrics = async () => (await (await fetch(b + '/metrics', { headers: auth })).text()).split('\n');
    let m = await metrics();
    const has = line => m.includes(line);
    check('bridge call labelled src="bridge" (defect 5)', has('f3il_tool_calls_total{tool="remember",src="bridge"} 1'),
        m.filter(l => l.includes('remember')).join(' | '));
    check('desktop call labelled src="desktop"', has('f3il_tool_calls_total{tool="recall",src="desktop"} 1'));
    check('unused tool/source seeded at 0', has('f3il_tool_calls_total{tool="reflect",src="bridge"} 0'));
    check('errors split by source', has('f3il_tool_errors_total{src="desktop"} 1') && has('f3il_tool_errors_total{src="bridge"} 0'));
    check('events split by source', has('f3il_activity_events_total{src="desktop"} 2') && has('f3il_activity_events_total{src="bridge"} 1'));
    check('no restore drill yet -> 0', has('f3il_backup_restore_drill_ok 0') && has('f3il_backup_restore_drill_last_success_timestamp_seconds 0'));
    writeFileSync(join(bdir, '.f3il-restore-drill.json'), JSON.stringify({ ts: 1800000000, ok: true }));
    writeFileSync(join(bdir, '.f3il-sealed-backup.json'), JSON.stringify({ ts: 1800000100, ok: true }));
    m = await metrics();
    check('passed drill is reported', has('f3il_backup_restore_drill_ok 1') && has('f3il_backup_restore_drill_last_success_timestamp_seconds 1800000000'));
    check('sealed snapshot is reported', has('f3il_backup_sealed_last_success_timestamp_seconds 1800000100'));
    writeFileSync(join(bdir, '.f3il-restore-drill.json'), JSON.stringify({ ts: 1800000200, ok: false }));
    m = await metrics();
    check('failed drill is not counted as a success', has('f3il_backup_restore_drill_ok 0') &&
        has('f3il_backup_restore_drill_last_run_timestamp_seconds 1800000200') &&
        has('f3il_backup_restore_drill_last_success_timestamp_seconds 0'));
} catch (e) {
    check('test ran to completion', false, String(e && e.stack || e));
} finally {
    for (const k of kids) k.kill();
}
console.log(failed ? `\nFAILED: ${failed} check(s)` : '\nPASSED: phase 1 instrumentation');
process.exit(failed ? 1 : 0);
