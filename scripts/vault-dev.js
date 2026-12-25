#!/usr/bin/env node
/**
 * Run the vault against a throwaway database with a few sample memories, for
 * working on the page. Never touches the real memory.db.
 *
 *   npm run vault:dev      then open http://127.0.0.1:4311/vault
 *
 * The token below is a fixed development value for the throwaway database
 * only; it unlocks nothing else.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = mkdtempSync(join(tmpdir(), 'f3il-vault-dev-'));
const PORT = process.env.VAULT_DEV_PORT || '4311';
const TOKEN = 'vault-dev-only-token-not-a-secret-0000';
const base = `http://127.0.0.1:${PORT}`;

const env = { ...process.env };
for (const k of ['F3IL_TOKEN_FILE', 'F3IL_ACTIVITY_LOG', 'MEMORY_HTTP_HOST']) delete env[k];
const kid = spawn(process.execPath, [join(root, 'memory-http.js')], {
    cwd: dir, stdio: 'inherit',
    env: { ...env, MEMORY_HTTP_PORT: PORT, F3IL_DB_PATH: join(dir, 'memory.db'), F3IL_API_TOKEN: TOKEN,
           F3IL_CACHE_DIR: join(dir, '.model-cache') },
});
kid.on('exit', code => process.exit(code ?? 0));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => kid.kill());

const SAMPLES = [
    ['Kepler dataset: the search recovered T = a*sqrt(a) with test R² 0.9997.', 'sr-lab', 'semantic', 'law,kepler'],
    ['Pendulum dataset: recovered T = 2*sqrt(L) and ignored the mass column.', 'sr-lab', 'semantic', 'law,pendulum'],
    ['Restore drill passed against the replica; restored and live counts matched.', 'operations', 'episodic', 'backup'],
    ['A long note.\n' + Array.from({ length: 12 }, (_, i) => `Line ${i + 1} of a memory long enough to be folded in the list.`).join('\n'), 'notes', 'episodic', null],
    ['Sample private note that should never leave this machine.', 'personal', 'emotional', 'private'],
    ['<b>Markup in a memory</b> must show as text, not as formatting. <script>alert(1)</script>', 'notes', 'episodic', 'html'],
];

for (let i = 0; i < 150; i++) {
    try { if ((await fetch(base + '/health')).ok) break; } catch { /* not yet */ }
    await new Promise(r => setTimeout(r, 200));
}
for (const [content, context, type, tags] of SAMPLES) {
    await fetch(base + '/remember', {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ content, context, type, tags }),
    });
}
console.error(`\nVault dev server: ${base}/vault`);
console.error(`Development token (throwaway database only): ${TOKEN}`);
console.error(`Data in ${dir}\n`);
