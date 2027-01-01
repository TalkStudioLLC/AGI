# Memory upkeep: duplicates and combining

F3IL's memory only grows. Upkeep lets a person find memories that repeat each
other and reduce them, from the "Tidy up" section of the vault page.

## What it does

- **Find duplicates.** Groups memories with identical text (ignoring case and
  spacing) or at least 92% alike by their vectors. "Find related" uses 78%.
  Each group is built around the memory that would be kept, the one with the
  fullest text, and every other member is at least that alike to it.
- **Keep one, archive the rest.** The kept memory's text is untouched. It gains
  the others' tags, and is flagged "never back up" if any of them was.
- **Combine with the local model.** The model on this machine (the same one as
  "Ask F3IL") writes one memory from the ones you include. You read it, edit it
  and save it. The sources are archived and the new memory carries the tag
  `consolidated`.
- **Archive and restore.** A memory that is merged away or combined moves,
  whole, to the `memory_archive` table in the same database. Restore puts it
  back exactly as it was. The memory that replaced it stays.

## What it will not do

- Nothing runs on its own, and nothing is deleted. Every change is a click by
  someone holding the token. These are not MCP tools, so F3IL cannot rewrite
  its own memory this way.
- Memories in a protected context are never offered, merged or combined. By
  default that is `drone-registry`, whose memories are records where near-copies
  are revisions. Set `F3IL_LIFECYCLE_PROTECTED_CONTEXTS` (comma-separated) to
  change the list.
- Alike is not the same as duplicate. Log-style memories often differ only in a
  number, such as a PR or a date. A group like that is marked "the numbers or
  dates differ" and should usually be left alone or combined, not merged.

## Routes

All need the bearer token. See the header of `memory-http.js`.

| Route | Does |
|---|---|
| `GET /lifecycle/duplicates?threshold=0.92` | Groups of alike memories. Reads only. |
| `POST /lifecycle/merge` `{ keep, remove: [ids] }` | Keep one, archive the others. |
| `POST /lifecycle/propose` `{ ids }` | The model's combined text. Changes nothing. |
| `POST /lifecycle/consolidate` `{ ids, content, context? }` | Store the approved text, archive the sources. |
| `GET /lifecycle/archive` | What is in the archive. |
| `POST /lifecycle/restore` `{ id }` | Put one archived memory back. |

A group holds at most 12 memories. `f3il_memories_archived{reason}` counts the
archive in `/metrics`. The activity trace records ids and counts, never text.

## Limits

- The archive lives in `memory.db`, so it is covered by the same backups, and a
  memory flagged "never back up" is still in it.
- The archive cannot be emptied from the page. Deleting for good stays a
  separate, deliberate act.
- Finding compares every pair, which is fine for thousands of memories and is
  capped at 5000.
- A merge or combine is one database transaction on the bridge's shared
  connection. A write from another request in the same few milliseconds joins
  that transaction.

## Tests

`npm run test:lifecycle` (throwaway database, fake model). The routes are also
in the no-endpoint-without-auth gate, `npm run test:gate`.
