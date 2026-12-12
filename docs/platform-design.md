# F3IL companion platform — frontend, monitoring, devices, memory backup

Dec 12, 2026 · Tom Berchenbriter

## Summary

F3IL already has the hard part: a memory the user owns as one SQLite file, with local embeddings, an activity trace and a Prometheus/Grafana dashboard. Turning it into a companion platform takes four added layers: a browser-first frontend, full-stack monitoring, a device pairing protocol, and encrypted off-site backup.

The guiding rule stays the repo's own: identity lives in the memory, not the model. Every layer below is designed so the memory file stays the user's, stays inspectable, and can pass to an heir.

### Where the repo stands (commit 7966759, Nov 14 2026)

| Component | What it does today | Gap for a platform |
| --- | --- | --- |
| `mcp-server.js` + `src/memory/manager.js` | memory.db with `memories`, `relationships`, `reasoning_history`; MiniLM embeddings; hybrid recall | stdio only, one user per file, no WAL mode |
| `memory-http.js` (memory-api, port 4300) | `/health`, `/metrics`, `/activity`, `/remember`, `/recall` | no authentication |
| `web-server.js` | Express `/api/remember`, `/recall`, `/reflect`, `/memories` | parallel legacy path, no authentication |
| `cloud-memory-server.js` | MCP client for a Cloud Run memory API | requests carry no credentials |
| `src/telemetry/activity.js` | JSONL line per tool call | logs the first 80 characters of memory content and queries |
| `sr-lab/observability` | Pushgateway + Grafana dashboard, FINDINGS.md | 6 of 8 defects open, including the MCP integration being down (glibc mismatch) |
| Backups | memory file bind-mounted on the host | no off-site copy, no encryption |

## Architecture

![F3IL platform architecture · 4 layers](platform/architecture.png)

Phones and tablets come in through the API gateway; sensors and robots come in through MQTT. Only the F3IL core touches memory.db, and only IDs, counts and timings flow on to monitoring.

## Human-facing frontend

Build one installable PWA (React + Vite, as `sr-lab/frontend` already uses) that runs on a phone, a desktop and a wall tablet. The person signs in with a passkey, never a password.

### Screens

1. **Conversation.** Text plus push-to-talk voice, streamed replies. Under each reply, chips show which memories were pulled into context, so the line between context and long-term memory is visible.
2. **Memory vault.** Browse, search, edit, delete and export memories. Each memory carries flags for "never back up" and "share with care circle".
3. **Devices.** Every paired device with its last check-in, its permissions and a revoke button.
4. **Health and trust.** Memory service status, last backup and last restore test, and the recent activity trace.
5. **Care circle (opt-in).** A read-only digest for a named family member or successor.

### Design rules

- **Memory is visible and owned.** Each save shows "Saved: …" with undo, matching F3!L's user-invoked memory.
- **Honest framing.** The companion says it is an AI and never presents warmth as proven feeling.
- **Built for older users.** Base type of 18 px or more, high contrast, touch targets of at least 48 px, voice first, one main action per screen.
- **Works offline.** Recent memories cached in IndexedDB/OPFS; writes queue until the connection returns.
- **Safety net.** Per-session distress detection that hands off to real support resources, as already required in the F3!L plan.

## Monitoring stack

Extend the Grafana setup you already run into a full-stack view, with one trace ID following a tap in the browser through the API to the memory write. Add Grafana Faro in the browser, OpenTelemetry on the Node services, and Grafana Alloy as the collector feeding Prometheus, Loki and Tempo.

Faro is an open-source browser SDK that collects performance metrics, logs, exceptions, events and traces ([Grafana](https://grafana.com/oss/faro/?plcmt=oss-nav)). It can send to Grafana Alloy with its Faro receiver enabled, to Grafana Cloud, or to a custom receiver ([GitHub](https://github.com/grafana/grafana-javascript-agent)). Self-hosted, all of it fits in a new `observability` profile in the root `docker-compose.yml`.

| Layer | Tool | Captures | Alert when |
| --- | --- | --- | --- |
| Browser | Faro Web SDK | JS errors, Web Vitals, sessions, front-end traces | error rate rises; LCP over 2.5 s |
| API / edge | OpenTelemetry Node SDK | request traces, latency, status codes | p95 over 1 s; 5xx over 1% |
| Memory service | existing `f3il_*` metrics + activity trace shipped to Loki | remember/recall counts, recall latency, empty recalls, failed writes | any failed write |
| LLM calls | custom metrics | tokens, cost, latency per call | daily cost over budget |
| Devices | heartbeat metric per device | last seen, battery, firmware version | device silent over 10 min |
| Backup | Litestream metrics | replication lag, last sync, last restore test | lag over 5 min; no restore test in 30 days |

### Fixes that come first

- **Scrape, don't push.** Pushgateway is built for batch jobs. Long-running services should expose `/metrics` for Prometheus to scrape, which also addresses FINDINGS.md defect 2 (counters resetting).
- **Count writes, not attempts.** Record a failed memory write as an error (defects 3 and 4).
- **Label the source.** Restore the `src` label so test traffic is never mistaken for real use (defect 5).
- **Keep memory out of telemetry.** The activity trace stores the first 80 characters of every memory and query. Log IDs, lengths and result counts instead; telemetry ends up in more places than the memory file does.

## Adding devices

Pair every device with the OAuth 2.0 Device Authorization Grant (RFC 8628). It was written for internet-connected devices with no browser or limited input, which covers tablets, sensors and robots ([RFC 8628](https://rfc-editor.org/info/rfc8628)). The device shows a short code or QR, the owner approves it in the app with a passkey, and the device receives a token limited to what it needs.

![device pairing · 8 steps](platform/device-pairing.png)

The owner approves every device, and every token can be revoked from the Devices screen.

| Device class | Example | Pairs with | Talks over | Allowed to |
| --- | --- | --- | --- | --- |
| Personal screen | phone, laptop | passkey sign-in | HTTPS, WebSocket | everything the owner can do |
| Shared screen | wall tablet, smart display | device code | WebSocket | chat and recall; no memory export |
| Sensor | ESP32 door, fall or radon sensor | device code via QR at setup | MQTT over TLS | publish readings only |
| Robot (future) | care robot | device code, owner plus named successor | MQTT over TLS | receive commands the core approves |

### Lifecycle and safeguards

- **Least privilege.** Each device has its own ID, key pair and scopes, and gets its own MQTT topics.
- **Short-lived tokens.** Short access tokens with refresh; revoking a device stops it at the next refresh.
- **Stop approval phishing.** RFC 10027 warns that attackers can skip stealing credentials and instead trick people into approving a device ([RFC 10027](https://www.rfc-editor.org/rfc/rfc10027.txt)). Show the device's name, type and location on the approval screen, and let codes expire quickly.
- **Custodial mode.** If the owner stops checking in for a set period, devices drop to restricted mode and the named successor is notified. This is the protocol from the earlier discussion of robots outliving their owners.

## Backing up memories to the cloud

Keep `memory.db` on the user's machine as the source of truth and send two kinds of copy to object storage: a continuous stream for disaster recovery, and a nightly sealed snapshot that only the user's key can open. Cloudflare R2 is the natural target, since you already use Cloudflare. S3, GCS or Azure Blob work the same way.

| Tier | How | Protects against | Who can read it |
| --- | --- | --- | --- |
| Continuous | Litestream sidecar streaming changes to R2 | disk failure, a deleted container | you; the provider only sees ciphertext if SSE-C is used |
| Nightly sealed | `sqlite3 .backup`, encrypt with `age` on the device, upload | provider breach, a lost account, handing memory to an heir | only holders of your private key |
| Browser tier | OPFS database exported as an encrypted blob through a signed upload URL | a lost phone or laptop | only holders of your private key |

Litestream runs as a background process and replicates SQLite changes to another file or to S3 ([GitHub](https://github.com/benbjohnson/litestream)). Recent releases added Cloudflare R2 integration tests, a `status` command for checking replication, and server-side encryption with SSE-C and SSE-KMS ([v0.5.6 notes](https://newreleases.io/project/github/benbjohnson/litestream/release/v0.5.6)).

### Steps

1. Switch memory.db to WAL mode (`PRAGMA journal_mode=WAL;`). Litestream needs it, and the manager does not set it today.
2. Add Litestream to the `memory-api` container with a config like the one below. Check the config keys against the Litestream version you install.
3. Add a nightly job: `.backup`, then `age` encryption with your public key, then upload. Keep 30 daily and 12 monthly copies with R2 lifecycle rules.
4. Print your recovery key and store it offline. Give a sealed copy to your named successor so the memory can pass on, as in the care-robot discussion.
5. Run a restore into a scratch container monthly, and report "last successful restore" as a metric. A backup nobody has restored is not yet verified, which is the Truth Protocol applied to backups.

```yaml
dbs:
  - path: /data/memory.db
    replicas:
      - type: s3
        bucket: f3il-memory
        path: tom/memory.db
        endpoint: https://<account-id>.r2.cloudflarestorage.com
        region: auto
        access-key-id: ${R2_ACCESS_KEY_ID}
        secret-access-key: ${R2_SECRET_ACCESS_KEY}
```

### Managed alternative

Cloudflare Agent Memory is a managed persistent-memory service for agents, reachable from a Worker binding or a REST API ([Cloudflare docs](https://developers.cloudflare.com/agent-memory/index.md)). It is still in private beta. It also moves the memory into Cloudflare's store, which cuts against F3IL's rule that the memory is one file the user owns. Treat it as an optional cache, not the record.

## Fix-first risks found in the repo

Fix these four before you add devices or open the app to anyone else. Each one gets worse as the system connects more things.

- [ ] **Unauthenticated memory APIs.** `memory-http.js` and `web-server.js` accept `/remember` and `/recall` from anyone who can reach the port. Bind them to localhost, or put a token check or Cloudflare Access in front of them.
- [ ] **Cloud Run client sends no credentials.** `cloud-memory-server.js` calls a hard-coded Cloud Run URL with no auth header. Confirm whether that service is public. If it is, lock it down or shut it off.
- [ ] **Memory content in the activity log.** The trace keeps the first 80 characters of each memory and query in `f3il-activity.jsonl`. Log lengths and IDs instead, then delete the old log.
- [ ] **MCP integration down.** FINDINGS.md defect 8, the glibc mismatch after the image rebuild, is still open. Pin the base image so builds can be repeated.

## Short-term memory and promotion

Topics earn long-term storage through repetition spread over time, not through one intense session. Short-term memory is a cache of scored topics; long-term memory is memory.db, and only the user promotes into it.

- **Short-term store.** A Redis sorted set of topics, plus a hash per topic with last-seen time, session count and days seen. On a single machine, a SQLite table with the same fields works too.
- **No LLM per call.** Topics come from keyword extraction; the local MiniLM embeddings merge near-duplicates ("radon test", "radon mitigation") into one topic.
- **Weighted, fading scores.** Words the user typed count more than words the model said, and search queries count least. Scores decay with a half-life, worked out when read.
- **Suggestion rule.** A topic is suggested only when its score passes a threshold, it appeared in at least 3 sessions, and those sessions span 2 or more days.
- **Word cloud.** Size shows activation; colour shows fading, active, suggested or long-term. Tap to save, pin or dismiss. A dismissed topic is muted for 30 days.
- **Recall reinforces.** Each time a long-term memory is recalled, its topic gets a boost, so memories in use stay prominent.

Weights, half-life and thresholds are starting guesses, to be tuned against the activity log.

## Daily summary email

The summary email closes the loop: once a day it turns duties and activity into a short list of things to act on. It runs inside the nightly consolidation job, so the whole system makes one LLM call a day for it. Everything else is gathered by plain queries.

### What it gathers

| Source | What goes in |
| --- | --- |
| Word cloud | topics waiting for save or dismiss |
| Memory writes | count of memories saved, edited or deleted |
| Commitments | dated duties pulled from the day's conversations and the calendar |
| Devices | devices offline, low battery, or waiting for approval |
| Backup | last replication, last restore test |
| Monitoring | alerts that fired and whether they cleared |

### What the email looks like

1. **Needs you.** Memory suggestions with Save and Dismiss buttons, devices waiting for approval, anything broken.
2. **Today.** Commitments and deadlines, newest first.
3. **What happened.** Three to five lines on yesterday's activity.
4. **System health.** One line: memory, backup, devices, all green or not.

### Rules

- **Safe one-click actions.** Save and Dismiss use signed links that expire within a day. Approving a device or anything else sensitive opens the app and asks for a passkey, never a bare email link.
- **Keep memory text out by default.** Email lands in a mailbox the user doesn't control. Send topic names and counts, with a link to read the details in the app; full text is an opt-in setting.
- **Urgent items don't wait.** A failed backup or a silent safety sensor sends its own alert right away, outside the daily digest.
- **Care circle digest.** An opt-in second digest for a named family member, limited to the scopes the owner allowed.
- **Watch the watcher.** Record "last digest sent" as a metric and alert if a day is missed.
- **Sending.** Any transactional email service works, such as Cloudflare's email service, SendGrid or the Gmail API.

## Robots

A robot joins like any other device, through one small bridge in its own software. It keeps two kinds of memory: how to work in this home, which belongs to the robot, and what it learns about the person, which belongs to the person.

### Connecting

Many robots run ROS 2, where sensors, speech and tasks publish to named topics and commands arrive on others. An `f3il_bridge` node subscribes to the few topics that matter (speech transcripts, detected events, task results) and relays them over the same MQTT link as other devices. F3IL never needs to understand the robot's internals.

### Registering

1. **Identity from hardware.** On first boot the robot generates a key pair in its secure chip and shows a QR code on its screen, or speaks a pairing code.
2. **Owner approval.** The owner approves with a passkey, names a successor, and sets scopes, such as "may read the medication schedule" but "may not export memories".
3. **Its own memory.** The robot gets a fresh `robot.db` and its own MQTT topics, with read access to only the slices of the owner's memory it was granted.

### Forming memories

A robot experiences events, not words. The bridge turns each into a token such as `kitchen.mug`, `carol.pills.8am` or `stairs.obstacle`, stamped with time, confidence and the sensor that produced it. The same short-term cache then scores, fades and promotes tokens across sessions and days.

![robot memory split · home vs person](platform/robot-memory.png)

When a robot is reassigned, its home knowledge is wiped, while everything it learned about the person already sits in that person's own memory file.

### Safeguards

- **Evidence for physical memories.** A memory that changes how the robot moves or acts, such as a route or a medication time, needs sensor evidence from more than one day, and health items need human approval.
- **Short raw log.** Raw events are kept for a short rolling window and summarized nightly, so the robot never holds a permanent recording of the home.
- **Robot section in the daily email.** What the robot learned, what it wants to remember about the person, and any failed tasks.
- **Custodial mode.** If the owner goes quiet, the robot stops taking new commands, keeps caring for the person safely, and notifies the named successor.

## Phased roadmap

![roadmap · 4 phases, each with an exit gate](platform/roadmap.png)

Each phase ends at a gate that can be checked, in keeping with the Truth Protocol: the next phase starts only when the test under the diamond passes. The daily summary email ships last, once there are memories, devices and backups to report on. No dates are set yet.

## Sources

- [TalkStudioLLC/AGI repository](https://github.com/TalkStudioLLC/agi), commit 7966759
- [Grafana Faro overview](https://grafana.com/oss/faro/?plcmt=oss-nav)
- [Grafana Faro Web SDK on GitHub](https://github.com/grafana/grafana-javascript-agent)
- [Litestream on GitHub](https://github.com/benbjohnson/litestream)
- [Litestream v0.5.6 release notes](https://newreleases.io/project/github/benbjohnson/litestream/release/v0.5.6)
- [RFC 8628: OAuth 2.0 Device Authorization Grant](https://rfc-editor.org/info/rfc8628)
- [RFC 10027: cross-device flow security](https://www.rfc-editor.org/rfc/rfc10027.txt)
- [Cloudflare Agent Memory docs](https://developers.cloudflare.com/agent-memory/index.md)
