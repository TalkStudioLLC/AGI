/**
 * F3IL API auth — one bearer token for every HTTP surface over memory.db.
 *
 * Rule: no memory endpoint answers without the token. Fail closed.
 *
 * The token comes from F3IL_API_TOKEN. If that is unset, a random token is
 * generated once and kept in a 0600 file next to the database
 * (<data dir>/.f3il-token, or F3IL_TOKEN_FILE), so a fresh install is locked
 * by default instead of open by default. The token itself is never logged.
 */

import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function tokenFilePath(dbPath) {
    return process.env.F3IL_TOKEN_FILE ||
        join(dirname(dbPath || process.env.F3IL_DB_PATH || './memory.db'), '.f3il-token');
}

/** Resolve the API token: env first, then the token file, else create one. */
export function loadToken(dbPath) {
    const fromEnv = (process.env.F3IL_API_TOKEN || '').trim();
    if (fromEnv) {
        if (fromEnv.length < 24) {
            throw new Error('F3IL_API_TOKEN is too short (need at least 24 characters)');
        }
        return { token: fromEnv, source: 'env' };
    }
    const file = tokenFilePath(dbPath);
    try {
        const existing = readFileSync(file, 'utf8').trim();
        if (existing.length >= 24) return { token: existing, source: file };
    } catch { /* no file yet */ }
    const token = randomBytes(32).toString('hex');
    writeFileSync(file, token + '\n', { mode: 0o600 });
    try { chmodSync(file, 0o600); } catch { /* best effort on Windows */ }
    return { token, source: file, created: true };
}

function sha(s) { return createHash('sha256').update(String(s)).digest(); }

/** Constant-time check of an Authorization: Bearer header (or X-API-Key). */
export function isAuthorized(headers, token) {
    const auth = headers['authorization'] || '';
    const presented = auth.startsWith('Bearer ') ? auth.slice(7).trim()
        : (headers['x-api-key'] || '');
    if (!presented) return false;
    return timingSafeEqual(sha(presented), sha(token));
}

/** Express middleware form. */
export function requireAuth(token) {
    return (req, res, next) => {
        if (isAuthorized(req.headers, token)) return next();
        res.set('WWW-Authenticate', 'Bearer');
        res.status(401).json({ error: 'unauthorized' });
    };
}

export function isLoopback(host) {
    return host === '127.0.0.1' || host === '::1' || host === 'localhost';
}
