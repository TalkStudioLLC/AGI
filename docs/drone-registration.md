# Registering a drone in F3IL

Registering an aircraft writes one memory into F3IL that says what the
aircraft is: its id, airframe, autopilot, firmware and release, MAVLink system
id, mesh node and Remote ID serial. After that, F3IL can answer "which aircraft
do we have, and what is each one running" from recall.

That is all it does. It gives F3IL no link to the aircraft and no way to
command one.

## Who registers

**The ground station registers each aircraft. The aircraft never does.**

- The F3IL bridge listens on `127.0.0.1:4300` on the F3IL machine only, so
  nothing on an aircraft can reach it, and it stays that way.
- The Scout has no onboard computer.
- The hex's Jetson is on a 5G link and can be lost with the airframe. It must
  not hold the F3IL token.

So registration is a ground step, done once per aircraft and again whenever its
release changes.

## What you need

- Node 18 or newer on the ground station.
- This repository checked out there (only `scripts/register-drone.js` and the
  registration files are used).
- The F3IL bridge running, and its token (`F3IL_API_TOKEN` in the F3IL
  machine's `.env`).

## Step 1 — write the registration file

One JSON file per aircraft. Start from `examples/drones/hex-01.json` or
`examples/drones/scout-01.json`.

| Field | Required | What to put |
|---|---|---|
| `id` | yes | Fleet id, lower case: `hex-01`, `scout-01`. Never reuse an id |
| `aircraft` | yes | Airframe, for example `spray hex (candidate 2)` |
| `autopilot` | yes | `Pixhawk 6X` or `BETAFPV F405 AIO` |
| `firmware` | yes | The ArduPilot tag, for example `ArduPilot Copter-4.7.3` |
| `release` | no | The `aircraft-vX.Y` git tag the aircraft is built from |
| `param_file`, `param_sha256` | no | The aircraft's parameter file and its hash from the release tag |
| `mavlink_sysid` | no | `SYSID_THISMAV` |
| `mesh_node` | no | The Meshtastic node id, for example `!a1b2c3d4` |
| `remote_id_serial` | no | The serial the Remote ID module broadcasts |
| `companion` | no | Onboard computer and package, or `null` for none |
| `payload_nodes` | no | DroneCAN node ids of the fitted bays, for example `[11]` |
| `operator`, `notes` | no | Free text |

Do not put a token, password or key in the file. The script refuses any field
whose name looks like a credential, and any field not in this table.

## Step 2 — reach the bridge

**Ground station and F3IL are the same machine:** nothing to do. The bridge is
at `http://127.0.0.1:4300`.

**Ground station is another computer:** do not publish port 4300 on the
network. Pick one:

1. Open an SSH tunnel from the ground station to the F3IL machine for the
   length of the registration, then use `http://127.0.0.1:4300` as if local:
   `ssh -N -L 4300:127.0.0.1:4300 <user>@<f3il-machine>`
2. Copy the registration files to the F3IL machine and run the script there.
3. For a permanent field setup, put both machines on a private network
   (WireGuard or Tailscale) and publish the bridge on that interface only.
   This is a deployment change to plan and review, not a step to do on the day.

## Step 3 — register

PowerShell, on the F3IL machine. The first line loads the token from `.env`
without displaying it:

```powershell
$env:F3IL_API_TOKEN = (Select-String -Path C:\Users\Tom\Documents\GitHub\AGI\.env -Pattern '^F3IL_API_TOKEN=').Line.Split('=', 2)[1]
```

```powershell
node scripts/register-drone.js examples/drones/hex-01.json --dry-run
```

```powershell
node scripts/register-drone.js examples/drones/hex-01.json
```

Bash, on a ground station using the tunnel (paste the token at the prompt; it
is not echoed and not saved in history):

```bash
read -rs F3IL_API_TOKEN && export F3IL_API_TOKEN
node scripts/register-drone.js hex-01.json
```

`--dry-run` prints the memory that would be written and contacts nothing. The
real run prints:

```
hex-01 registered: revision 1, memory 49d236d5-df99-48e5-bde1-dfc8f8486dda.
```

Set `F3IL_URL` if the bridge is not at `http://127.0.0.1:4300`.

## Step 4 — check it

- Run the same command again. It must answer `hex-01 is already registered
  (revision 1, ...). Nothing written.`
- Ask F3IL in Claude: "recall the drone registry". The record is in the
  context `drone-registry`, tagged `drone,registry,drone:hex-01`.
- Once the vault is deployed (`docs/phase-2.md`), open
  `http://127.0.0.1:4300/vault` and filter Context to `drone-registry`.

## When an aircraft changes

Edit its file (new release, new parameter hash, a swapped mesh node) and run
the script again. It writes **revision 2** as a new memory. The bridge only
appends, so revision 1 stays in memory until someone deletes it in the vault;
the highest revision is the current one.

To retire an aircraft, register it once more with `notes` saying it is retired
and when. Do not reuse its id.

## What gets stored, and where it goes

Each registration is one memory: a plain sentence for recall, followed by the
same fields as JSON, plus the revision, the time, and the name of the computer
that registered it. Like every other memory it is replicated to the R2 bucket
and included in the sealed snapshots. Serial numbers and the operator name go
with it, so leave out anything you do not want in the backups.

## Limits

- Tested on 2026-12-24 against a throwaway database: first registration,
  repeat, changed file, credential field refused, wrong token, no token, and
  bridge unreachable. **No aircraft has been registered in the real F3IL
  memory**, and the SSH tunnel route has not been tried.
- The example files hold placeholder serials, hashes and system ids. Replace
  them from the aircraft's release tag before registering.
- This is a registry, not telemetry. Sortie records, health alerts and live
  position do not go to F3IL; they stay in `hexops` and `hexfleet`.
- Nothing checks that a registration matches the real aircraft. The file is
  what the operator says is true.
