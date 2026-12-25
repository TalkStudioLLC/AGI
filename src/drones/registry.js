/**
 * Drone registry — how an aircraft registration is stored in F3IL memory and
 * read back. One registration is one memory in the context "drone-registry":
 * a plain sentence for recall, then MARK and the same data as JSON.
 *
 * Written by scripts/register-drone.js, read by the bridge's /metrics.
 * See docs/drone-registration.md.
 */

export const CONTEXT = 'drone-registry';
export const MARK = 'REGISTRATION_JSON: ';

/** Optional fields whose absence the fleet dashboard reports per aircraft. */
export const TRACKED_FIELDS = ['release', 'param_sha256', 'mavlink_sysid', 'mesh_node', 'remote_id_serial', 'operator'];

/** { revision, registered_at, record } from a memory's text, or null. */
export function parseRegistration(content) {
    const text = String(content ?? '');
    const at = text.indexOf(MARK);
    if (at < 0) return null;
    try {
        const parsed = JSON.parse(text.slice(at + MARK.length));
        if (!parsed || typeof parsed.record !== 'object' || parsed.record === null) return null;
        if (typeof parsed.record.id !== 'string' || !parsed.record.id) return null;
        return parsed;
    } catch {
        return null;
    }
}

/** The current registration of each aircraft (highest revision), sorted by id. */
export function currentFleet(contents) {
    const latest = new Map();
    for (const content of contents) {
        const reg = parseRegistration(content);
        if (!reg) continue;
        const seen = latest.get(reg.record.id);
        if (!seen || (reg.revision || 0) > (seen.revision || 0)) latest.set(reg.record.id, reg);
    }
    return [...latest.values()].sort((a, b) => a.record.id.localeCompare(b.record.id));
}

/** A field counts as missing when it is absent, empty, or still an example placeholder. */
export function isMissing(value) {
    if (value === undefined || value === null || value === '') return true;
    if (Array.isArray(value)) return value.length === 0 || value.some(isMissing);
    return typeof value === 'string' && /^replace-with/i.test(value.trim());
}
