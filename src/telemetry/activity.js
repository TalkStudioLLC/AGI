/**
 * F3!L activity trace — makes the memory server observable.
 *
 * Every tool call through the MCP server (F3!L thinking) appends one JSON line
 * here. It's the human-readable record of "what F3!L is doing": which tool, on
 * how much input (length only, never the text), when, how long it took, and whether it was a session boot.
 *
 * Design rules:
 *  - Fail-safe: a trace failure must NEVER affect a tool call. Appends are
 *    fire-and-forget and every error is swallowed.
 *  - Network-free: just appends to a file on the /data mount, so it works in
 *    any launch mode (the per-session `docker run --rm` container included) and
 *    survives the container's removal. The always-on memory-api bridge reads
 *    this file to expose metrics + a /activity endpoint.
 *  - Non-invasive: writes to its own file, never to F3!L's memory.db.
 */

import { appendFile } from 'node:fs';
import { dirname, join } from 'node:path';

function head(s, n = 80) {
    if (s == null) return undefined;
    s = String(s).replace(/\s+/g, ' ').trim();
    return s.length > n ? s.slice(0, n) + '…' : s;
}

/** Length only — what the user said or stored never goes into the trace. */
function len(s) {
    return s == null ? undefined : String(s).length;
}

/**
 * Build a compact, tool-specific summary of the call from its arguments.
 * Privacy rule: no memory text, query text, premises or topics — only the
 * context label, sizes and flags. Telemetry ends up in more places than
 * memory.db does, so it must not be a second copy of the memory.
 */
function summarize(tool, args = {}) {
    switch (tool) {
        case 'remember':
            return { ctx: args.context, len: len(args.content) };
        case 'recall':
            // A recall on the identity context is F3!L's boot ritual.
            return { ctx: args.context, len: len(args.query),
                     boot: (args.context || '').toLowerCase() === 'identity' };
        case 'reason':
            return { len: len(args.goal || (args.premises && args.premises[0])),
                     method: args.method };
        case 'reflect':
            return { len: len(args.topic), depth: args.depth };
        case 'assess_confidence':
            return { len: len(args.statement) };
        default:
            return {};
    }
}

export class ActivityTracer {
    /** logPath defaults next to the memory DB: <db dir>/f3il-activity.jsonl */
    constructor(logPath) {
        this.logPath = logPath || process.env.F3IL_ACTIVITY_LOG ||
            join(dirname(process.env.F3IL_DB_PATH || '.'), 'f3il-activity.jsonl');
    }

    /** Record one tool call. Fire-and-forget; never throws. */
    record(tool, args, { ok, ms, err, out } = {}) {
        try {
            const now = new Date();
            const event = {
                ts: now.toISOString(),
                t: Math.floor(now.getTime() / 1000),
                tool,
                ok: ok !== false,
                ms: ms == null ? undefined : Math.round(ms),
                ...summarize(tool, args),
            };
            // Result count. Without this a recall that found nothing is
            // indistinguishable from one that found the right memory, so the
            // trace cannot tell retrieval from confabulation. Matches the
            // `out` field the memory-http bridge already emits.
            if (out != null) event.out = out;
            if (err) event.err = head(err, 200);
            appendFile(this.logPath, JSON.stringify(event) + '\n', () => {});
        } catch { /* observability must never break the server */ }
    }
}
