#!/usr/bin/env node
/**
 * Drone registry: scripts/register-drone.js writes registrations through the
 * bridge, and the bridge's /metrics reports the current fleet from them.
 * Throwaway port and database; never the real memory.db.
 *
 *   node tests/drone-registry.js      (exit 0 = all checks passed)
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = mkdtempSync(join(tmpdir(), 'f3il-drones-'));
const TOKEN = 'drone-test-token-0123456789abcdef';
const PORT = 43941;
const base = `http://127.0.0.1:${PORT}`;
let failed = 0;
let kid;

function check(name, ok, detail = '') {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
    if (!ok) failed++;
}
const env = { ...process.env };
for (const k of ['F3IL_API_TOKEN', 'F3IL_TOKEN_FILE', 'F3IL_DB_PATH', 'F3IL_ACTIVITY_LOG', 'F3IL_URL',
                 'MEMORY_HTTP_HOST', 'MEMORY_HTTP_PORT']) delete env[k];

function register(record, extraEnv = {}) {
    const file = join(dir, `${String(record.id).replace(/[^A-Za-z0-9-]/g, '_')}.json`);
    writeFileSync(file, JSON.stringify(record));
    const out = spawnSync(process.execPath, [join(root, 'scripts/register-drone.js'), file], {
        env: { ...env, F3IL_URL: base, F3IL_API_TOKEN: TOKEN, ...extraEnv }, encoding: 'utf8' });
    return { code: out.status, text: (out.stdout + out.stderr).trim() };
}
const metrics = async () => (await fetch(base + '/metrics', { headers: { Authorization: `Bearer ${TOKEN}` } })).text();
const has = (text, line) => text.split('\n').includes(line);

const hex = (id, sysid, extra = {}) => ({ id, aircraft: 'spray hex (candidate 2)', autopilot: 'Pixhawk 6X (SITL hexax)',
    firmware: 'ArduPilot Copter-4.7.3', param_file: 'sim/sitl/hex_v2.parm', param_sha256: '6e6ba26a0000aaaa1111bbbb',
    mavlink_sysid: sysid, companion: 'hexops (SITL companion)', payload_nodes: [11], notes: 'SITL, not a real aircraft', ...extra });
const scout = { id: 'sc-1', aircraft: 'Scout micro quad (candidate 3)', autopilot: 'BETAFPV F405 AIO (SITL quad)',
    firmware: 'ArduPilot Copter-4.7.3', param_file: 'sim/sitl/scout_v3.parm', param_sha256: '0311cba70000cccc2222dddd',
    mavlink_sysid: 11, companion: null, payload_nodes: [], notes: 'SITL, not a real aircraft' };

try {
    kid = spawn(process.execPath, [join(root, 'memory-http.js')], { cwd: dir, stdio: 'ignore',
        env: { ...env, MEMORY_HTTP_PORT: String(PORT), F3IL_DB_PATH: join(dir, 'memory.db'), F3IL_API_TOKEN: TOKEN,
               F3IL_CACHE_DIR: join(dir, '.model-cache') } });
    let up = false;
    for (let i = 0; i < 150 && !up; i++) {
        try { up = (await fetch(base + '/health')).ok; } catch { /* not yet */ }
        if (!up) await new Promise(r => setTimeout(r, 200));
    }
    check('bridge starts', up);

    let m = await metrics();
    check('empty fleet reports 0 aircraft', has(m, 'f3il_drones_registered 0') && !/^f3il_drone_info\{/m.test(m));

    for (const rec of [hex('hx-1', 1), hex('hx-2', 2), hex('hx-3', 3, { payload_nodes: [12] }), scout]) {
        const r = register(rec);
        check(`register ${rec.id}`, r.code === 0 && /registered: revision 1/.test(r.text), r.text);
    }
    check('repeat writes nothing', /already registered \(revision 1/.test(register(hex('hx-1', 1)).text));
    const upper = register(hex('HX-9', 9));
    check('upper-case id refused with a hint', upper.code === 1 && upper.text.includes('"hx-9", not "HX-9"'), upper.text);

    m = await metrics();
    check('four aircraft registered', has(m, 'f3il_drones_registered 4'));
    check('info line carries the record', has(m,
        'f3il_drone_info{id="hx-1",aircraft="spray hex (candidate 2)",autopilot="Pixhawk 6X (SITL hexax)",' +
        'firmware="ArduPilot Copter-4.7.3",release="none",param_sha="6e6ba26a0000",sysid="1",companion="yes"} 1'));
    check('Scout has no companion', /f3il_drone_info\{id="sc-1",.*sysid="11",companion="no"\} 1/.test(m));
    check('revision 1 for every aircraft', ['hx-1', 'hx-2', 'hx-3', 'sc-1'].every(id => has(m, `f3il_drone_registration_revision{id="${id}"} 1`)));
    const ts = Number((m.match(/^f3il_drone_registered_timestamp_seconds\{id="hx-1"\} (\d+)$/m) || [])[1]);
    check('registration time is now', Math.abs(ts - Date.now() / 1000) < 120, String(ts));
    check('missing release is reported', has(m, 'f3il_drone_field_missing{id="hx-1",field="release"} 1'));
    check('present parameter hash is not', has(m, 'f3il_drone_field_missing{id="hx-1",field="param_sha256"} 0'));

    // A changed file is a new revision, and the metrics follow the newest one.
    const changed = register(hex('hx-2', 2, { release: 'aircraft-v0.1', firmware: 'ArduPilot Copter-4.7.4',
        param_sha256: ['6c74ed420000eeee', '6e6ba26a0000aaaa'], remote_id_serial: 'replace-with-the-module-serial' }));
    check('changed file -> revision 2', /registered: revision 2/.test(changed.text), changed.text);
    m = await metrics();
    check('still four aircraft', has(m, 'f3il_drones_registered 4'));
    check('hx-2 shows revision 2 only', has(m, 'f3il_drone_registration_revision{id="hx-2"} 2')
        && (m.match(/^f3il_drone_info\{id="hx-2"/mg) || []).length === 1);
    check('hx-2 info follows the new record', /f3il_drone_info\{id="hx-2",.*firmware="ArduPilot Copter-4\.7\.4",release="aircraft-v0\.1",param_sha="6c74ed420000\+6e6ba26a0000"/.test(m));
    check('release no longer missing', has(m, 'f3il_drone_field_missing{id="hx-2",field="release"} 0'));
    check('an example placeholder counts as missing', has(m, 'f3il_drone_field_missing{id="hx-2",field="remote_id_serial"} 1'));

    // Text that is not a registration, or tries to break the exposition format.
    const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
    await fetch(base + '/remember', { method: 'POST', headers: auth,
        body: JSON.stringify({ content: 'A note about drones, not a registration.', context: 'drone-registry' }) });
    await fetch(base + '/remember', { method: 'POST', headers: auth, body: JSON.stringify({ context: 'drone-registry',
        content: 'x\n\nREGISTRATION_JSON: ' + JSON.stringify({ revision: 1, registered_at: 'never',
            record: { id: 'odd-1', aircraft: 'quote " backslash \\ newline \n end', autopilot: 'a', firmware: 'f' } }) }) });
    m = await metrics();
    check('a plain note is not counted as an aircraft', has(m, 'f3il_drones_registered 5'));
    check('awkward label text is escaped', has(m,
        'f3il_drone_info{id="odd-1",aircraft="quote \\" backslash \\\\ newline end",autopilot="a",firmware="f",release="none",param_sha="none",sysid="none",companion="no"} 1'));
    check('every metric line is well formed', m.split('\n').filter(l => l && !l.startsWith('#'))
        .every(l => /^[a-z0-9_]+(\{([a-z0-9_]+="([^"\\\n]|\\.)*",?)*\})? -?[0-9.e+]+$/.test(l)));
} catch (e) {
    check('test ran to completion', false, String(e && e.stack || e));
} finally {
    if (kid) kid.kill();
}
console.log(`\n(temp data left in ${dir})`);
console.log(failed ? `DRONE REGISTRY TEST FAILED: ${failed} check(s)` : 'DRONE REGISTRY TEST PASSED');
process.exit(failed ? 1 : 0);
