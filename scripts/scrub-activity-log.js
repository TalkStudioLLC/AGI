#!/usr/bin/env node
/**
 * One-time scrub of an existing f3il-activity.jsonl.
 *
 * Before Phase 0 the trace stored the first 80 characters of every memory and
 * query in an `in` field. This rewrites the file in place with `in` replaced
 * by `len` (the excerpt's length — the true length is gone), and trims `err`.
 *
 *   node scripts/scrub-activity-log.js [path/to/f3il-activity.jsonl]
 */
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';

const file = process.argv[2] || process.env.F3IL_ACTIVITY_LOG ||
    join(dirname(process.env.F3IL_DB_PATH || './memory.db'), 'f3il-activity.jsonl');

let text;
try { text = readFileSync(file, 'utf8'); } catch {
    console.log(`nothing to scrub: ${file} not found`); process.exit(0);
}
let scrubbed = 0, kept = 0, dropped = 0;
const out = [];
for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { dropped++; continue; } // partial line
    if ('in' in ev) {
        if (ev.len == null && ev.in != null) ev.len = String(ev.in).length;
        delete ev.in;
        scrubbed++;
    } else kept++;
    out.push(JSON.stringify(ev));
}
const tmp = file + '.tmp';
writeFileSync(tmp, out.length ? out.join('\n') + '\n' : '');
renameSync(tmp, file);
console.log(`scrubbed ${scrubbed}, already clean ${kept}, unparseable dropped ${dropped} -> ${file}`);
