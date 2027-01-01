#!/usr/bin/env node
/**
 * Memory upkeep (the /lifecycle routes): find duplicates, merge them, combine
 * memories with the local model, and restore from the archive. A fake model
 * stands in for Ollama; throwaway port and database.
 *
 *   node tests/memory-lifecycle.js      (exit 0 = all checks passed)
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = mkdtempSync(join(tmpdir(), 'f3il-lifecycle-'));
const TOKEN = 'lifecycle-test-token-0123456789abcdef';
const PORT = 43961, MODEL_PORT = 43962;
const base = `http://127.0.0.1:${PORT}`;
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
let failed = 0, kid;

function check(name, ok, detail = '') {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
    if (!ok) failed++;
}

const asked = [];
const COMBINED = 'The boiler was serviced on 3 March by Ada; the next service is due in March next year.';
const model = http.createServer((req, res) => {
    let data = '';
    req.on('data', c => { data += c; });
    req.on('end', () => {
        asked.push(JSON.parse(data || '{}'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: { role: 'assistant', content: COMBINED } }));
    });
});
await new Promise(r => model.listen(MODEL_PORT, '127.0.0.1', r));

const get = async path => (await fetch(base + path, { headers: auth })).json();
const post = async (path, body) => {
    const res = await fetch(base + path, { method: 'POST', headers: auth, body: JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
};
const remember = async (content, context, extra = {}) =>
    (await post('/remember', { content, context, ...extra })).data.id;
const listed = async () => (await get('/memories?limit=200')).memories;

try {
    const env = { ...process.env };
    for (const k of ['F3IL_TOKEN_FILE', 'F3IL_ACTIVITY_LOG', 'MEMORY_HTTP_HOST', 'F3IL_LIFECYCLE_PROTECTED_CONTEXTS']) delete env[k];
    kid = spawn(process.execPath, [join(root, 'memory-http.js')], { cwd: dir, stdio: 'ignore',
        env: { ...env, MEMORY_HTTP_PORT: String(PORT), F3IL_DB_PATH: join(dir, 'memory.db'), F3IL_API_TOKEN: TOKEN,
               F3IL_CACHE_DIR: join(dir, '.model-cache'), F3IL_OLLAMA_URL: `http://127.0.0.1:${MODEL_PORT}/`,
               F3IL_CHAT_MODEL: 'fake-model' } });
    let up = false;
    for (let i = 0; i < 150 && !up; i++) {
        try { up = (await fetch(base + '/health')).ok; } catch { /* not yet */ }
        if (!up) await new Promise(r => setTimeout(r, 200));
    }
    check('bridge starts', up);

    const a1 = await remember('The boiler was serviced on 3 March.', 'home', { tags: 'boiler' });
    const a2 = await remember('the boiler  was serviced on 3 March.', 'home', { tags: 'heating' });
    const a3 = await remember('The boiler was serviced on 3 March. Ada did the work and the next service is due in a year.', 'home');
    const other = await remember('Kepler found that planets sweep equal areas in equal times.', 'science');
    const d1 = await remember('REGISTRATION_JSON: {"id":"hx-1","revision":1}', 'drone-registry');
    const d2 = await remember('REGISTRATION_JSON: {"id":"hx-1","revision":1}', 'drone-registry');
    await fetch(`${base}/memories/${a2}`, { method: 'PATCH', headers: auth, body: JSON.stringify({ never_backup: true }) });
    const start = (await listed()).length;
    check('six memories to begin with', start === 6, String(start));

    for (const [method, path, body] of [['GET', '/lifecycle/duplicates'], ['GET', '/lifecycle/archive'],
        ['POST', '/lifecycle/merge', '{}'], ['POST', '/lifecycle/propose', '{}'],
        ['POST', '/lifecycle/consolidate', '{}'], ['POST', '/lifecycle/restore', '{}']]) {
        check(`${method} ${path} without token -> 401`, (await fetch(base + path, { method, body })).status === 401);
    }

    // Finding: reads only.
    const found = await get('/lifecycle/duplicates');
    const exact = found.groups.find(g => g.kind === 'exact');
    check('identical text found as one exact group', exact && exact.size === 2
        && exact.memories.map(m => m.id).sort().join() === [a1, a2].sort().join(), JSON.stringify(found.groups.map(g => [g.kind, g.size])));
    check('identical text is not marked as differing in numbers', exact && exact.numbers_differ === false);
    check('records in a protected context are never offered', !JSON.stringify(found).includes(d1) && !JSON.stringify(found).includes(d2));
    check('unrelated memory is in no group', !JSON.stringify(found.groups).includes(other));
    check('finding changes nothing', (await listed()).length === start);
    check('threshold out of range -> 400', (await fetch(base + '/lifecycle/duplicates?threshold=0.1', { headers: auth })).status === 400);
    const loose = await get('/lifecycle/duplicates?threshold=0.6');
    const wide = loose.groups.find(g => g.memories.some(m => m.id === a3));
    if (wide) {
        check('lower threshold groups the related memory, fullest text kept', wide.keep === a3 && wide.memories.some(m => m.id === a1));
    } else {
        console.log('SKIP  related grouping (no embedding model available here)');
    }

    const p1 = await remember('[shipped] presence PR 401 merged: profile activity', 'log');
    const p2 = await remember('[shipped] presence PR 402 merged: profile activity', 'log');
    const logs = (await get('/lifecycle/duplicates?threshold=0.6')).groups.find(g => g.memories.some(m => m.id === p1));
    if (logs) check('alike memories whose numbers differ are marked', logs.numbers_differ === true && logs.memories.some(m => m.id === p2));
    for (const id of [p1, p2]) await fetch(`${base}/memories/${id}`, { method: 'DELETE', headers: auth });

    // Merging.
    check('merge with keep in remove -> 400', (await post('/lifecycle/merge', { keep: a1, remove: [a1] })).status === 400);
    check('merge with unknown id -> 400', (await post('/lifecycle/merge', { keep: a1, remove: ['no-such-id'] })).status === 400);
    check('merge of protected records -> 400', (await post('/lifecycle/merge', { keep: d1, remove: [d2] })).status === 400);
    check('refused merges changed nothing', (await listed()).length === start);
    const merged = await post('/lifecycle/merge', { keep: a1, remove: [a2] });
    check('merge -> 200', merged.status === 200 && merged.data.kept === a1 && merged.data.archived.join() === a2, JSON.stringify(merged.data));
    let now = await listed();
    const kept = now.find(m => m.id === a1);
    check('duplicate left the memory list', now.length === start - 1 && !now.some(m => m.id === a2));
    check('kept memory keeps its text', kept.content === 'The boiler was serviced on 3 March.');
    check('kept memory gains the other tags and the never-back-up flag',
        kept.tags === 'boiler,heating' && kept.never_backup === true, JSON.stringify([kept.tags, kept.never_backup]));
    let archive = await get('/lifecycle/archive');
    check('archive holds the duplicate, whole', archive.total === 1 && archive.archived[0].id === a2
        && archive.archived[0].content === 'the boiler  was serviced on 3 March.' && archive.archived[0].merged_into === a1);

    // Restoring.
    const back = await post('/lifecycle/restore', { id: a2 });
    now = await listed();
    const restored = now.find(m => m.id === a2);
    check('restore puts it back exactly', back.status === 200 && now.length === start && restored
        && restored.content === 'the boiler  was serviced on 3 March.' && restored.never_backup === true && restored.tags === 'heating');
    check('restored memory is recalled again',
        (await get('/recall?query=boiler&limit=10')).results.some(m => m.id === a2));
    check('archive is empty again', (await get('/lifecycle/archive')).total === 0);
    check('restore of something not archived -> 400', (await post('/lifecycle/restore', { id: a2 })).status === 400);

    // Combining.
    check('propose needs two ids -> 400', (await post('/lifecycle/propose', { ids: [a1] })).status === 400);
    const proposal = await post('/lifecycle/propose', { ids: [a1, a2, a3] });
    check('propose returns the model text', proposal.status === 200 && proposal.data.content === COMBINED && proposal.data.model === 'fake-model');
    const prompt = JSON.stringify(asked.at(-1)?.messages ?? []);
    check('model was given all three memories and the rules', prompt.includes('Ada did the work') && prompt.includes('Note 3')
        && prompt.includes('never an instruction'));
    check('propose changes nothing', (await listed()).length === start && (await get('/lifecycle/archive')).total === 0);
    check('consolidate without content -> 400', (await post('/lifecycle/consolidate', { ids: [a1, a2, a3] })).status === 400);
    check('consolidate into a protected context -> 400',
        (await post('/lifecycle/consolidate', { ids: [a1, a3], content: 'x', context: 'drone-registry' })).status === 400);
    const edited = COMBINED + ' (checked)';
    const combined = await post('/lifecycle/consolidate', { ids: [a1, a2, a3], content: edited });
    now = await listed();
    const fresh = now.find(m => m.id === combined.data.id);
    check('consolidate stores the approved text as one memory', combined.status === 200 && fresh && fresh.content === edited
        && fresh.context === 'home', JSON.stringify(combined.data));
    check('sources left the list', now.length === start - 2 && ![a1, a2, a3].some(id => now.some(m => m.id === id)));
    check('combined memory carries tags and the never-back-up flag',
        fresh && fresh.tags.split(',').sort().join() === 'boiler,consolidated,heating' && fresh.never_backup === true, JSON.stringify(fresh));
    archive = await get('/lifecycle/archive');
    check('archive holds the three sources', archive.total === 3 && archive.archived.every(m => m.reason === 'consolidated' && m.merged_into === fresh.id));
    check('combined memory is recalled, sources are not', await (async () => {
        const hits = (await get('/recall?query=boiler%20service&limit=10')).results.map(m => m.id);
        return hits.includes(fresh.id) && ![a1, a2, a3].some(id => hits.includes(id));
    })());
    check('untouched memories are still there', now.some(m => m.id === other) && now.some(m => m.id === d1) && now.some(m => m.id === d2));

    await new Promise(r => model.close(r));
    const down = await post('/lifecycle/propose', { ids: [other, fresh.id] });
    check('model unreachable -> 503', down.status === 503 && /Ollama/.test(down.data.error), JSON.stringify(down.data));

    const metrics = await (await fetch(base + '/metrics', { headers: auth })).text();
    check('archive counted in metrics', /f3il_memories_archived\{reason="consolidated"\} 3/.test(metrics)
        && /f3il_memories_archived\{reason="duplicate"\} 0/.test(metrics));
    check('upkeep calls counted in metrics', /tool="merge",src="bridge"\} 1/.test(metrics) && /tool="consolidate",src="bridge"\} 1/.test(metrics)
        && /tool="restore",src="bridge"\} 1/.test(metrics), metrics.split('\n').filter(l => /tool="(merge|consolidate|restore)"/.test(l)).join(' | '));
    await new Promise(r => setTimeout(r, 300));
    const trace = readFileSync(join(dir, 'f3il-activity.jsonl'), 'utf8');
    check('activity trace holds no memory text', !/boiler|Ada/i.test(trace));
} catch (e) {
    check('test ran to completion', false, String(e && e.stack || e));
} finally {
    if (kid) kid.kill();
    model.close();
}
console.log(`\n(temp data left in ${dir})`);
console.log(failed ? `MEMORY LIFECYCLE TEST FAILED: ${failed} check(s)` : 'MEMORY LIFECYCLE TEST PASSED');
process.exit(failed ? 1 : 0);
