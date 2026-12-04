# Mock TSSA – TrueSight Server Automation emulator for Helix Automation Console

> Unofficial test tool. It isn't made, endorsed or supported by BMC. It holds only fake servers and fake
> data. While the tunnel is on, its address is public and it uses default credentials, so keep it to test use.

## Quick start

You need [Node.js 18 or later](https://nodejs.org).

- **Windows:** double-click `start-windows.bat`.
- **macOS:** Control-click `start-macos.command` and choose **Open**, or run `bash start-macos.command` in Terminal.
- **Any system:** run `node start.js`. Add `--no-tunnel` to stay local, or `--no-browser` to skip opening the console.

The first run downloads `cloudflared`, starts the mock and opens `http://localhost:9842`. The window shows the
Host Name to enter in HAC. Press Ctrl+C there to stop. Default sign-in: `BLAdmin`, role `BLAdmins`, password
`password`.

The [project site](https://cody-helixops.github.io/TSSAMockServer/) has a walkthrough and a status table.

## About

A self-contained, zero-dependency Node.js service that pretends to be a TrueSight Server
Automation (TSSA) 26.3 application server. Point the HAC **Server Automation Connector**
(`tssa-connector`) at it and you get servers, Windows/Linux patch catalogs, NSH scripts,
BLPackages, jobs and job runs with realistic, streaming job logs, without a real TSSA install.

| Listener | Default | Serves |
|---|---|---|
| HTTPS | `9843` | TSSA REST API `/rest/api/v1` + `/rest/api/v2`, BLCLI SOAP `/services/*`, web console `/`, endpoint list `/rest/apidocs` |
| HTTP | `9842` | Same content without TLS, for local browsing and testing (`MOCK_HTTP_PORT=0` disables it) |

## What's inside

- **24 servers.** 12 Windows (2016/2019/2022/2025) and 12 Linux (RHEL 8/9, Oracle Linux 8,
  Ubuntu 22.04, SLES 15). Each server has properties (ENVIRONMENT, APPLICATION, LOCATION,
  SUPPLIER, CUSTOMER, OWNER, PATCH_WINDOW) and a missing-patch state. One server
  (`win-app-03`) has a dead agent so you can see failures.
- **Server groups.** Static groups plus smart groups: All Windows, All Linux, Production,
  Web Tier, Apex-Online.
- **6 patch catalogs.**
  - Windows: cumulative updates, .NET, SQL, Edge, Defender, servicing stack. Uses KB numbers,
    bulletin IDs and CVEs.
  - Linux: RHEL 9, RHEL 8, Oracle Linux 8, Ubuntu 22.04 and SUSE 15. Uses RHSA/ELSA/USN/SUSE-SU
    advisories with real-looking package names.
  - Each catalog has containers (All, Critical and Important, Monthly). A catalog update job
    adds new patches and marks some servers as missing them.
- **Depot.**
  - 13 NSH scripts that produce real-looking output (df, Get-PSDrive, health checks, chrony,
    w32tm, and others).
  - 7 BLPackages, software packages (MSI/RPM), depot files, and 4 compliance templates.
- **45 jobs.**
  - Patching jobs: analysis only, and analysis plus remediation.
  - NSH script jobs, BLPackage deploy jobs, file deploy, compliance, snapshot, and a batch job
    (health check → patch → validate).
  - About two weeks of run history is generated on first start.
- **Job engine.** Each run plans a timeline per target:
  - Connect to the agent, then analysis.
  - A generated remediation deploy job runs as a child run: Simulate → Stage → Commit,
    installs each patch with exit codes 0 or 3010, then reboots.
  - Logs appear progressively while the run executes.
  - Runs can be aborted, cancelled, or re-run on failed targets.
  - Results persist: a successful remediation removes the patches from the server's missing list.
- **Failure simulation.** You set the per-target failure rate. Failures include WUA errors
  `0x80244022`, MSI `1603`, curl timeouts and RPM conflicts, and each failure triggers a rollback.
- **API Inspector.** Every request the connector sends is recorded with headers, body and
  response. Requests the mock does not implement are flagged **NOT IMPLEMENTED**, so you can see
  exactly what the connector expects.

State is saved to `data/state.json`, so it survives restarts. Use **Settings → Reset all data**
or `npm run reset` to reseed it.

## Run it

Requires Node.js 18 or later. There are no npm dependencies.

```bash
cd mock-tssa
node server.js
```

Then open `http://localhost:9842/`, or `https://<host>:9843/` and accept the self-signed
certificate.

On Windows, `start-mock.ps1` does all of this in one step. It starts the mock (hidden, logging to
`data/mock-console.log`) if it isn't already running, waits for the Cloudflare tunnel, checks that
the public URL reaches the mock, opens the console, and prints the URL (the host name is also
copied to the clipboard):

```powershell
powershell -ExecutionPolicy Bypass -File .\start-mock.ps1
# The tunnel URL stopped working (for example a VPN dropped it): start a new tunnel and write
# its host into the connector's config\application.properties. Then restart the connector and
# click Update on the connector in HAC so it picks up the new host.
powershell -ExecutionPolicy Bypass -File .\start-mock.ps1 -NewTunnel -ConnectorDir C:\path\to\connector
```

On first start the mock generates `certs/mock-tssa.crt` and `certs/mock-tssa.key` with OpenSSL.
The certificate's SAN covers `localhost`, the machine hostname, every local IPv4 address and
anything listed in `MOCK_HOSTNAMES`. On Windows, Git for Windows' bundled `openssl.exe` is found
automatically.

| Env var | Default | Meaning |
|---|---|---|
| `MOCK_HTTPS_PORT` | `9843` | TSSA application port |
| `MOCK_HTTP_PORT` | `9842` | Plain-HTTP console port (`0` disables it) |
| `MOCK_BIND` | `0.0.0.0` | Bind address |
| `MOCK_HOSTNAMES` | – | Extra comma-separated DNS names for the cert SAN (the first one is also the CN) |
| `MOCK_CERT` / `MOCK_KEY` | `certs/mock-tssa.*` | Use your own PEM cert and key |
| `MOCK_TUNNEL` | `cloudflare` | Starts a Cloudflare Tunnel on boot; `off` disables it |
| `MOCK_TUNNEL_TOKEN` | – | Run a *named* Cloudflare tunnel (fixed hostname) instead of a quick tunnel |
| `MOCK_TUNNEL_HOSTNAME` | – | The public hostname routed to that named tunnel (shown on the dashboard) |
| `MOCK_CLOUDFLARED` | `bin/cloudflared.exe` | Path to the `cloudflared` binary (PATH is also searched) |

### Users, sessions and authentication

The mock has three built-in users. Users you add in **Settings** are merged with these defaults, not used instead of them.

| User | Roles | Password |
|---|---|---|
| `BLAdmin` | `BLAdmins`, `RBACAdmins` | `password` |
| `HACService` | `BLAdmins` | `password` |

- `POST /rest/api/v1/sessions` with `"authentication_type": "RSSO"` succeeds for any configured user without checking the password, because RSSO carries an SSO token the mock does not validate. With strict auth on, unknown RSSO users are rejected.
- With strict auth off, a session id the mock never issued (16+ characters of letters, digits, `_` or `-`) is accepted as `BLAdmin`/`BLAdmins` instead of returning `401`. The HAC connector caches session ids and validates them with `GET /rest/api/v1/sessions`.
- Sessions are saved to `data/sessions.json` and survive mock restarts.

### Cloudflare Tunnel (on by default)

On start the mock launches `cloudflared` (from `bin/` or PATH) as a detached process. It publishes the
HTTPS port at a public `https://<random>.trycloudflare.com` URL, which is logged to the console and
shown on the dashboard. The tunnel's pid and URL are saved in `data/tunnel.json`.

- **Restarting the mock keeps the tunnel and its URL.** The mock re-adopts its own `cloudflared`. It
  checks the process's command line first, so it never touches other `cloudflared` tunnels on the
  machine.
- **If `cloudflared` dies, the mock starts a new one,** and a quick tunnel gets a new URL.
- **To stop the tunnel:** `node server.js --stop-tunnel`. Killing the whole process tree, as some
  process managers do, also stops it.

- **HAC values:** Host Name = the `*.trycloudflare.com` host, Application Port = `443`. Cloudflare
  presents a publicly trusted certificate, so no truststore import is needed.
- **Quick-tunnel hostnames change every time the mock (or the tunnel) restarts.** Update the HAC
  connector's Host Name after each restart. For a stable hostname, create a named tunnel in the
  Cloudflare Zero Trust dashboard with its public hostname pointing at `https://localhost:9843`
  (enable *No TLS Verify*). Then start the mock with `MOCK_TUNNEL_TOKEN=<token>` and
  `MOCK_TUNNEL_HOSTNAME=<hostname>`.
- **The mock is reachable from the internet while the tunnel runs.** Turn on *Strict
  authentication* in Settings and use the same password in HAC to stop anonymous logins.

Run the smoke test against a running instance:

```bash
node test/smoke.js https://localhost:9843
```

## Connecting Helix Automation Console

### The quick way: the console's HAC Connector page

Open **http://localhost:9842/#connector** in a browser on the mock's machine (requests through the
tunnel are refused). Enter the Helix URL and your Helix sign-in (user name and password, or an access
key), check the install folder, and click **Set up and start connector**. It logs each step:

1. **Java.** Finds an Eclipse Temurin (AdoptOpenJDK) runtime, version 17, 21 or 25, or installs
   `EclipseAdoptium.Temurin.21.JRE` with winget.
2. **Hosts file.** Adds `127.0.0.1 tssa.connector.bmc.com tssa.connector.helixops.ai` (Windows asks
   for administrator approval). Use the connector machine's IP if the connector runs elsewhere.
3. **HAC sign-in.** Credentials stay in the mock's memory and are never written to disk.
4. **HAC connector.** Finds or creates the tenant's Server Automation connector and sets its TSSA
   host to the tunnel, port 443, `BLAdmin`/`BLAdmins`, SRP (the same as Edit → Update).
5. **Package.** Downloads the connector into the install folder (default `mock-tssa\connector`),
   stops any other copy on this machine, and starts it. The mock then sends job callbacks to it,
   and the built-in Helix worker (`lib/helix-connector.js`) stands by while it runs.
6. **Catalogs.** Adds each mock catalog HAC doesn't have yet and waits until HAC shows it Complete.
7. **Patch policies.** Creates `Mock TSSA - <catalog>` for each catalog without a policy, targeting
   `/Servers/Smart Groups/<catalog> Servers`, runs it, and syncs the results.

Untick **Then add the mock catalogs…** to stop after step 5. While signed in, **Add catalogs to HAC**
and **Create and run patch policies** run steps 6 and 7 on their own. The page also has Start, Stop,
Restart and **Point at current tunnel** buttons, and shows the connector log with credentials masked.
`connector/` is git-ignored because it holds the connector's HAC credentials.

### The manual way

The on-prem `tssa-connector` (Java) makes outbound HTTPS calls to the TSSA application server, so
the mock only needs to be reachable **from the connector host** on port 9843.

1. **Choose where to run the mock.** The simplest option is the connector host itself. Any VM the
   connector can reach also works.
2. **Open the port** if you run it on a different host (elevated PowerShell):
   ```powershell
   New-NetFirewallRule -DisplayName "Mock TSSA 9843" -Direction Inbound -Protocol TCP -LocalPort 9843 -Action Allow
   ```
3. **Generate the cert for the name HAC will use.** Delete `certs/`, then start the mock with
   `MOCK_HOSTNAMES=<that name>`:
   ```powershell
   $env:MOCK_HOSTNAMES="mock-tssa.lab.local"; node server.js
   ```
4. **Trust the cert if the connector rejects it.** BMC ships TSSA with self-signed certs, so the
   connector normally accepts them. If the connector log shows `PKIX path building failed`, import
   the mock cert into the JRE the connector uses (the path is in `checkEnv.bat`/`checkEnv.sh`),
   then restart the connector service:
   ```powershell
   keytool -importcert -noprompt -alias mock-tssa -file certs\mock-tssa.crt -keystore "<JAVA_HOME>\lib\security\cacerts" -storepass changeit
   ```
5. **Configure the connector in HAC, before you download or run it.** Go to **Configuration →
   Connectors → Add a Connector**, choose the Server Automation Connector type and click **Create**.
   For a connector that already exists, use **Action → Edit** instead. With a Cloudflare tunnel, the
   Host Name is the tunnel host and the port is `443`:

   | HAC field | Value |
   |---|---|
   | Truesight Server Automation Host Name | mock host name or IP (must match the cert SAN) |
   | Truesight Server Automation Application Port | `9843` |
   | Truesight Server Automation Role Name | `BLAdmins` |
   | Truesight Server Automation Version | `26.3.00.130` (configurable in Settings) |
   | User Name / Password | `BLAdmin` / anything (or the password set in Settings when *Strict authentication* is on) |
   | Role | `BLAdmins` |
   | Authentication Method | Secure Remote Password |
   | TSSA Properties | e.g. `ENVIRONMENT,APPLICATION,LOCATION,SUPPLIER` |
   | Collection Mode | `5` minutes or more |

6. **Download and run the connector.** Unzip the package HAC gives you for this connector on a
   machine with Java, then run `run.bat` (Windows) or `run.sh` (macOS or Linux).
7. **Watch it connect.** The connector shows **Running** under Configuration → Connectors. Open the
   console's **API Inspector**. Every call the connector makes shows up there.

> ⚠️ **Re-pointing an existing connector.** BMC documents that switching the TSSA connector to an
> application server that is not part of the same load balancer or DR set **duplicates asset data**
> in HAC. The mock's 24 `*.mock.lab` servers, patches and jobs will be added alongside whatever the
> real TSSA already sent. Use a sandbox or demo tenant, or accept the extra mock
> assets. Note the current connector settings before you change them so you can switch back.

### Job callbacks (catalog sync)

HAC doesn't poll for catalog syncs. When you save a catalog schedule, HAC sends TSSA a callback URL
in `notifications.notification_url` (for example
`https://tssa.connector.bmc.com/forward?url=/api/v2/catalogs/notify?...`) and shows the catalog as
"In Progress" until TSSA posts to it. A real TSSA server resolves `tssa.connector.*` through a
hosts-file entry that points at the connector machine. The connector's `/forward` endpoint then
relays the post to HAC.

The mock does the same:

- When HAC saves a schedule that has a callback URL, the mock runs a catalog update straight away
  (setting `update_on_schedule_save`).
- When a catalog update or a job run starts and finishes, the mock POSTs
  `{jobId, jobRunId, jobName, jobType, progressStatus: RUNNING|COMPLETE|FAILED, status, catalogId,
  startTime, endTime}` to the callback URL. Jobs pick up a callback URL from
  `notifications.notification_url` in their create or execute body.
- It sends `tssa.connector.*` URLs to the `connector_url` setting (default
  `https://localhost:8443`) instead, so no hosts-file entry is needed.
- It retries as the URL's `retry_count` and `retry_pause` ask.
- While the real connector (the Java process from the zip) listens on its `server.port`, the mock's
  built-in Helix worker stands by, because two workers with one worker id race for requests. Callbacks
  then go to the real connector's `/forward` (`https://127.0.0.1:<port>`). When it stops, the built-in
  worker takes over within 30 seconds.

The console's **Callbacks** page shows each post with its payload and HAC's response, and lets you
resend it. `POST /mock/catalogs/{id}/update` starts a catalog update by hand.

### Response formats copied from a real TSSA 26.3 server

`tools/capture-real-tssa.ps1` saves the GET responses HAC reads from a real server. The mock now
returns those shapes to TSSA clients (requests without the console's `x-mock-ui` header):

- `GET /servers`: `{server_list, total_records, links: []}`, with nested `os`, `agent_state`,
  `device_state` and `agent_version` objects. `additional_detail=true` adds a `properties` map.
- `GET /servers/{id}`: `{server: {..., acl}, properties, links: []}`.
- `GET /catalogs/{id}`: `id, name, is_usable, schedules, acl, filters`, plus a `status` object for
  the latest catalog update (setting `catalog_status`, on by default). The capture had no `status`,
  but HAC's Add Catalog refuses a catalog unless its latest update passed.
- `GET /catalogs/{id}/containers`: `{patch_containers: [{bulletin: {...}}], total_records, links: []}`.
- `GET /api/v2/catalogs/{id}/patches`: `{patches: [{hotfix: {...}}], total_records}`.
- `POST` and `GET /sessions`, `GET /actuator/info`: the real field sets.

Only Windows catalogs were captured. Linux containers (`{errata}`) and patches (`{rpm}` /
`{debian_package}`) follow the same pattern but are guesses.

### Patch policies in HAC

Run a policy with **Execute Now**. About 50 seconds after the run finishes, HAC reads the results by
itself, as it does with a real TSSA (no **Sync** needed). It then shows the scan run, each asset's
status, its logs and its missing patches, and fills the dashboard's Patch tab. This works because the
mock's run-finished notification now matches a real TSSA's (`lib/notify.js`): `COMPLETE` is
`{"name":"COMPLETE","id":4,"description":"Completed"}` (id 2 is `RUNNING`), and a patching run also lists
its analysis child run (job type 7016 `RPM Linux Patch Analysis Job` on Linux).

The Missing, Installed and Scanned counts per asset in **Scan Run Results** come from `analysis.servers` in
the run's `GET .../results` reply, copied from a real TSSA 26.3. Each server starts from a fixed made-up
installed count (32 to 54 for Windows, 1,350 to 1,510 for Linux, like the installed RPMs a real scan
reports). Patches a remediation run installs are added to it, so the next scan shows more installed and
fewer missing. The patch types follow the job's catalog: Windows scans report `114 Hotfix Windows
Installable`, Linux scans `68 RPM Installable` with container type `0 Unknown`, as a real RPM Linux
Patching Job does. An asset with missing patches shows as
**warning**. HAC counts only assets without warnings as "scanned", as it does with a real TSSA.

HAC's **Installed** and **Scanned** per asset are `installed_patch_count` and missing + installed from
`analysis.servers`, as seen on a real TSSA (3885: Linux run 4800 shows 1,493 installed, the same as the
TSSA summary). For policies whose OS vendor is **Red Hat**, HAC instead takes Installed from
`installed_patch_count_using_catalog` ("installed using catalog") and shows 0 if it is 0 (tested
2026-12-03: RHEL 9 run 2003531 showed 0, run 2003558 with the field set showed 5,870). So for Red Hat
and Oracle Linux catalogs the mock sets it to the installed count, and also reports errata counts in
`containers` (type `5103 Red Hat Errata`). HAC ignores them if the reply has anything besides `id`, `analysis` and `remediation`, so
the mock's own `results` list is only sent to the mock console. The patch list also carries `INSTALLED`
rows for remediated patches, as a real TSSA lists installed catalog patches.

To patch the same servers again, click **Undo patch remediation** on the console's Settings page: every
patch a remediation run installed becomes missing again, and installed counts drop back. For only some
servers, `POST /mock/patches-reset` with `{"servers": ["name or id", ...]}`. Run a scan (Execute Now in
HAC) afterwards so HAC sees the missing patches.

To install patches, create a remediation operation (dashboard **Remediate**, or **Create Operation**), then
use **Execute Now** on it. HAC schedules the job about 90 seconds ahead. When the run has finished, click
**Sync** on the operation to bring in the results.

To skip clicking **Sync**, open **HAC Auto-Sync** in the mock console and follow the steps there. You paste
a script into the console of your signed-in HAC tab, and it calls Sync every 30 seconds on patch policies and
patching operations with a TSSA job (a job name starting `TS_`) and on compliance scan policies. Keep that tab open. Reloading HAC stops
the script, and it stops by itself after 8 hours. A Sync with nothing new costs one `GET jobruns` per policy
on the mock, so expect about 8 extra lines a minute in the API Inspector. Each Sync also updates the
operation's `modified_at` in HAC.

The script is [public/hac-auto-sync.js](public/hac-auto-sync.js). HAC's content security policy blocks both
loading it from the mock and calling the mock from the page, so it has to be pasted, and it can't wait for a
"run finished" signal.

Compliance works the same way. Create a policy under **Manage > Compliance Scan Policies**, use **Execute
Now**, then **Sync**. HAC then shows the scan run, each asset's rule counts, the rules for an asset, the logs
and the dashboard's Compliance tab. If a Sync fails on a run, HAC keeps that half-read run and won't read it
again, so the next attempt needs a new run.

To remediate compliance, select the policy on the dashboard's Compliance tab, click **Remediate** and finish
the wizard. HAC creates the job through `remediate-async` and waits for the mock's `notifyop` callback, which
takes a few seconds. Then use **Execute Now** and **Sync**. The servers that were fixed scan as fully compliant
from then on. To demo it again, click **Undo compliance remediation** under Settings in the mock console.

Ad hoc jobs are under **Create Operation > Adhoc Job Selections**: NSH Script (15 jobs), Deploy (7) and Batch (5).
Pick a job and a "Save Job in" folder. HAC makes an execution task from it and schedules Execute Now about 90
seconds ahead. Jobs added to the seed reach an existing data file at start-up, without a reset.

What HAC reads, and where each shape comes from:

| Call | HAC needs | Source |
|---|---|---|
| `PATCH /patching-jobs/{id}` | `schedule_id`. Without it HAC returns 400 with `message` as the error | BMC "Examples of REST APIs", then tested |
| `GET .../jobruns` | `job_run`, `job`, `schedule_id`, `role_executed`, `user_executed`, `YYYY-MM-DD HH:mm:ss.SSS` times, lowercase `progress_status` | BMC "Examples of REST APIs" |
| `GET .../jobruns/{id}/results` | `analysis.patches.missing`, `analysis.scanned_machines` | BMC "Examples of REST APIs" |
| `GET .../results/analysis` | `patch_list`. Each row needs an uppercase `patch_status` and a severity of Info, Low, Medium, High or Critical | Tested against HAC |
| `GET .../results/analysis/servers/` | `list`. `has_errors` and `progress_status` decide each asset's result. With no rows HAC marks the run FAILED | Tested against HAC, bean `TSSAResultResponse` |
| `GET .../jobruns/{id}/events` | `job_run_events` | Tested against HAC |
| `GET .../results` on a patching run | `analysis` with `patches` and `containers` (`missing`, `installed`), `scanned_machines`, `not_scanned_machines`, `servers[]` (`id`, `name`, `missing_patch_count`, `installed_patch_count`, container counts) and `failed_servers[]`. HAC's per-asset counts come from `servers` | Real TSSA 26.3 reply, then tested |
| `GET .../results/analysis/servers/` | `list` of `TSSAJobRunResult` rows with `object_type` 7001 (Windows) or 7017 (Linux), `exit_code`, and `has_warnings` true when patches are missing (asset status "warning") | Real TSSA 26.3 reply, then tested |
| `POST /groups/{job or depot}` | `{ "group": { id, name, path } }`. A flat group fails with "Error while creating Group", whatever the status | Tested against HAC |
| `GET .../results/remediation` and `.../results/remediation/servers/` | `list` of per-server results (bean `TSSAJobRunResult`) | Tested against HAC |
| `PUT /patching-jobs/{id}` | The job's `schedules`, each with an `id`. Execute Now on an operation sends `{ once: { datetime }, timezone }`, and the server runs it then | BMC "Examples of REST APIs", then tested |
| `POST /compliance-jobs/remediate-async` | Any 200, then a `POST` of the job object to `callback_url` (`/api/v2/policies/notifyop`). Any other body sets the operation to `CREATION_FAILED`. HAC then runs it through `deploy-jobs` and reads its runs through `compliance-jobs` | Bean `ComplianceRemediationJob`, then tested |
| `GET .../results?size=0` on a deploy, NSH or batch run | `list` and `total_records`, with `size=0` meaning all rows | Bean `TSSAResultResponse`, then tested |
| `GET /nshscript-jobs`, `/deploy-jobs`, `/batch-jobs` | The wizard reads `nshscript_job_list`, `deploy_job_list` or `batch_job_list`, not `jobs` | HAC's page code |
| `GET /{type}-jobs/{id}` | `targets.server_groups`, `script_parameters_details`, deploy `software_list[0]` and `basic`, batch `members` | HAC's page code, bean `BatchJob` |
| Deploy `software_list[0].properties` (and `local_properties`) | HAC's wizard shows `properties` (`name`, `description`, `value`) as "Configure Script Parameter". The BLPackage's local properties (bean `BLPackageParamDetails`: `name`, `value`, `data_type`, `required`, `editable`, `description`). Items use them as `??NAME??`. Set in `ADHOC_BLPACKAGES` in `lib/seed.js` (e.g. Notepad++) | Connector jar `bsa-connector-common` |
| Execution task `overridden_bl_package_props` | `[{ name, value }]` with `is_overridden_bl_package_props` (bean `BLDeployExecutionTask`). The mock logs every execution-task body as `[execution-task]` and applies the values to the run (job log: `Property NAME = ...`) | Connector jar, not yet seen from HAC |
| `POST` and `PUT /execution-tasks` | Reply with `execution_task_id`. `POST` carries `job: { id }`, and `PUT` carries the Execute Now schedule | Bean `ExecutionTask`, then tested |
| `POST /compliance-jobs` | Reads `templates: [{ id }]`. Without a match the mock answers 404 "Template not found", which HAC shows as the error | Tested against HAC |
| `GET .../results/servers/` on a compliance run | `list`, one row per server with `id`, `name`, `compliant_rules`, `non_compliant_rules` and `indeterminate_rules`. With no rows HAC marks the run FAILED | Bean `ComplianceJobRunSummaryByTarget`, then tested |
| `GET .../results/rules` | `list`, a flat list of rule rows with `server_id`, `server_name`, `rule_id`, `rule_name` and `status`. HAC groups them by server, and a server with no rows fails the Sync. `status` must be `compliant`, `noncompliant` or `indeterminate`. HAC's error message lists `NON_COMPLIANT`, but it rejects that spelling | Tested against HAC |

`results/analysis` and `results/analysis/servers/` have no published sample. HAC reads them in the
background, so a failure in either doesn't show as an error: assets or the dashboard just stay empty.

Known gaps:

- **Results don't arrive by themselves (fixed 2026-12-03 for patch policies).** Patch policy runs now
  fetch their results without Sync (see Patch policies above). The text below is the earlier state.
  `POST /api/v2/policies/notify` returned an empty 500, also through
  the real connector, so **Sync** was needed after each run. Until then an executed operation still shows
  as not scheduled. The mock can't call Sync itself, which is why HAC Auto-Sync runs in your browser: HAC's
  Sync needs a console session with a TSSA site, and only a browser sign-in gets one. With a Helix access key, `verify-context` answers
  "Login to TSSA Connector failed." without calling the mock, and Sync fails on `getActiveSite()`. Through
  the connector's `/forward`, Sync fails with "Connector not found for connectorID :null".
- **HAC gets at most 250 patch rows per run.** With more than about 256 rows in one `results/analysis`
  response, HAC's patch report stops updating with no error, and HAC never asks for a second page. A
  Windows run has about 350 rows, so the mock sends the first 250, shared across the servers with the
  most severe patches first. The dashboard and asset lists show that subset; the mock console shows all.
- **Installed patch counts are partly made up.** Each server starts from a fixed base number, plus the
  patches remediation runs installed on it. The missing counts are real.
- **Daily, weekly and monthly schedules don't run.** The mock only runs `once` schedules, so a compliance
  policy set to "Daily at 22:00" saves and shows that schedule but runs only with **Execute Now**.
- **An asset's rule list is a sample.** An asset reports counts out of the template's full rule total (212
  for CIS Windows), but its rule list shows only the mock's sample rules (7 on Windows), so the two don't add up.
- **Ad hoc Deploy operations need a Sync after the run (fixed 2026-12-02).** HAC learns about the run from
  TSSA's job notification: the run-started notification creates the operation run (status In Progress, with
  the job log), and **Sync** then reads the results and sets **Success**. Without an accepted notification,
  Sync fails with "Index 0 out of bounds for length 0", because the operation has no run yet. That is what
  happened before: the mock's notification body was wrong and HAC answered 500. The same error appeared with
  a real TSSA in another tenant, because its connector listened on 9443 and every notification to
  `tssa.connector.bmc.com:443` was refused. The mock now sends TSSA's real body (`lib/notify.js`, from
  `JobRunStatusNotificationImpl` in `bladelogic_infra.jar`), including `executionTaskId`, the execution task
  HAC created. With a real TSSA the operation turns Success without a Sync; on the mock the run-finished
  notification gets a 200 but doesn't finish the run yet (the `progressStatus` value is still unconfirmed),
  so click **Sync** once the run is done.
  Earlier notes, kept for reference: Ad hoc NSH operations failed the same way.
  Workaround, confirmed 2026-12-02: a Batch operation wrapping the deploy job ("Install Notepad++ 8.9.9.1")
  reaches **Success** after Sync. HAC reads the member deploy run and results, then `batch-jobs/.../jobruns`,
  stays SYNCING for about a minute, reads `batch-jobs/.../jobruns/{run}` and marks it Success. HAC shows no
  parameter fields for batch operations, so the member deploy job runs with its package defaults.
  Also on 2026-12-01 an ad hoc NSH operation ("Install Notepad++ 8.9.9.1 - Windows") failed the same way after its
  run had finished, also with an asset group as target (so the `[""]` HAC stores as `asset_options.assets` for a
  single asset is not the cause). The run itself takes HAC's parameter values (`overridden_script_params`).
- **The synchronous `POST /compliance-jobs/remediate` is a stub.** It only starts a deploy job. HAC uses
  `remediate-async`.
- **Remediation really removes patches.** A successful run clears the servers' missing patches, as on a real
  server, so another run has nothing to deploy and its results show no assets.
- **The dashboard keeps older patches for failed assets.** An asset that fails in the latest run keeps its
  patches from the run before, so dashboard totals can be a little above the latest run's.

### Business services (Top 10 Services at Risk)

HAC takes services from BMC Discovery, not from TSSA. A managed asset only counts toward a service when
Discovery knows the same host. The `*.mock.lab` servers don't exist in Discovery, so the Patch dashboard's
"Top 10 Services at Risk" stays empty.

`server-identities.json` gives mock servers the name and IP address of hosts Discovery already knows. It
is keyed by the mock's original short name (for example `win-web-01`). Pick hosts from HAC's
**Assets > Discovered Assets** export that have a service and the same OS family as the mock server, so
the patch catalog still fits.

- The mapping is applied at start-up and after a reset.
- **Each name gets its own server id.** HAC keeps matching an asset by the name it first saw for that
  id. A server renamed under the same id keeps its HAC asset, but HAC then drops its patch results
  (Missing Patches stays 0) and never links it to the Discovery host. With a new id, HAC creates a fresh
  asset under the new name. Jobs, groups, run history and missing patches move to the new id.
- To undo it, remove an entry (or the file) and restart. The server gets its `*.mock.lab` name and its
  original id back. Switching back to a name later reuses the id it had before.
- HAC links a Discovery host to a TSSA asset by short host name (the IP may differ) and then shows the
  host as ENROLLED with a TSSA Asset Name. After the connector has collected the new ids, run
  **Evaluate now** on the Discovery connector in HAC.
- `MOCK_IDENTITIES=<path>` uses a different mapping file.
- **`missing_cves`** on an entry, as `{ "CVE-…": "<package>" }` or `["CVE-…"]`, makes that server
  report a patch for each CVE as missing, so HAC can map the vulnerability on that host to a
  remediation. If the server's catalog has no patch for a CVE (for example without
  `data/real-content.json`), a vendor-style advisory for the package is added to the catalog. Example:
  `rhel-db-02` is `vl-pun-domdv638` (Apex-Online, Red Hat 8), missing a php erratum for the PHP
  vulnerability CVE-2026-109618 / CVE-2026-109619 (QID 383102).
- A `data/state.json` renamed by the 30 Nov to 2 Dec version (fields `mock_name` and `orig_*`) is
  migrated on start, so the current mapping applies. The names it used before get new ids, and their
  old ids are listed as Decommissioned so HAC retires those assets.
- After a restart, let the connector collect again, run **Evaluate now** on the Discovery connector,
  then run a patch policy and **Sync** in HAC.

### Real patch content and CVEs (for HAC vulnerability automapping)

HAC maps scanner vulnerabilities to patches by CVE, so the catalogs are built from real vendor
advisories with their real CVE ids:

- `data/hac-vulnerabilities.json`: the CVEs HAC holds, from HAC's
  `POST /ui/api/v4/violations/search/vulnerabilities`.
- `node tools/fetch-real-content.js` writes `data/real-content.json`. It contains:
  - the vendor fix for each HAC CVE: MSRC KBs; legacy bulletins MS08-067 and MS13-098; third-party
    Windows apps (Java, Chrome, Edge, Firefox, Adobe Reader) at the fixed versions the scanner
    findings name; Red Hat RHSAs from the per-CVE API; Oracle ELSAs, which reuse the RHSA numbers;
    Ubuntu USNs for jammy;
  - recent advisories from the last 4 months: MSRC, Red Hat, Ubuntu, and SUSE CSAF for SLES 15 SP5.
- Restart the mock with `--reset` (or `POST /mock/reset` after a restart) to rebuild the catalogs.
  Patches that fix a HAC CVE are missing on about 80% of matching servers.
- Catalog updates no longer invent patches while the content is real.

`hac_unmatched` in `real-content.json` lists the HAC CVEs no OS catalog fixes. These include
network and protocol findings, appliances such as ESXi, FortiOS, IOS XE and NetScaler, and the
generic "Other" findings.

### When the connector calls something the mock doesn't implement

BMC does not publish the exact calls the HAC connector makes. The mock implements the documented
TSSA REST API (sessions, servers, groups, smart groups, catalogs, patches, every job type with
jobruns/events/results/abort/cancel/re-run, BLPackages, NSH scripts, templates, execution tasks)
plus the BLCLI SOAP services. If the connector asks for something else:

1. Open **API Inspector** and tick **Only not-implemented** to see the method, path, query,
   headers and body.
2. For REST, add a `route(...)` in `lib/rest.js`. For a BLCLI command, add an entry to
   `COMMANDS` in `lib/soap.js`. Restart the mock.

## REST API quick reference

Authenticate, then send the session ID in a `session-id` header. `Authorization: Bearer <id>` and
HTTP Basic are also accepted.

```bash
curl -k -X POST https://localhost:9843/rest/api/v1/sessions -H "Content-Type: application/json" -d "{\"user_name\":\"BLAdmin\",\"password\":\"password\",\"role_name\":\"BLAdmins\",\"authentication_type\":\"SRP\"}"
curl -k https://localhost:9843/rest/api/v1/patching-jobs -H "session-id: <id>"
curl -k -X PATCH https://localhost:9843/rest/api/v2/patching-jobs/<job_id> -H "session-id: <id>" -H "Content-Type: application/json" -d "{}"
curl -k https://localhost:9843/rest/api/v1/patching-jobs/<job_id>/jobruns/<run_id>/events -H "session-id: <id>"
curl -k https://localhost:9843/rest/api/v1/jobruns/<run_id>/log -H "session-id: <id>"
```

Lists are paginated with `page` and `size` and return `total_records` plus `links`. The full
endpoint list is at `/rest/apidocs` and on the console's **Settings** page.

**BLCLI SOAP:**
- `POST /services/LoginService` → `loginUsingUserCredential`
- `POST /services/AssumeRoleService` → `assumeRole`
- `POST /services/CLITunnelService` → `executeCommandByParamList`

Implemented commands include `Server listAllServers`, `Server listServersInGroup`,
`*Job getDBKeyByGroupAndName`, `Job execute`, `JobRun getLatestJobRunIdByJobKey`,
`JobRun getLogItemsByJobRunId`, `PatchCatalog executeCatalogUpdateJob`, and more.

## Layout

```
server.js        HTTP/HTTPS listeners, TLS cert generation, request inspector, console control API (/mock/*)
lib/seed.js      Seed data: servers, groups, depot, patch catalogs, jobs
lib/store.js     State, persistence (data/), sessions, settings
lib/engine.js    Job run simulator: timelines, log messages, results, side effects
lib/rest.js      TSSA REST API (/rest/api/v1|v2)
lib/soap.js      BLCLI SOAP web services
public/          Web console (vanilla JS)
test/smoke.js    End-to-end smoke test
```

## Local version and upstream (merged 2026-12-02)

This folder is based on the 5 Nov 2026 download (upstream commit `627ba0f`) plus local customizations.
Upstream (github.com/Cody-HelixOps/TSSAMockServer, `main` at `2fb4415`) replaced its code with a separate
line of development on 30 Nov (`2f3d571`) that lacks parts this setup uses (PUT /execution-tasks and
scheduled task runs for HAC "Execute now", group members, compliance remediate-async, several result
formats) and tracks renamed servers differently (`server_identity_ids`), which would rename the servers
in an existing `data/state.json`. So upstream was not copied over; these changes were ported instead:

| Upstream commit | Ported as |
|---|---|
| a95eec8 job notifications | `lib/notify.js`: payloads are an array of runs with `progressStatus: {id, name}`, which the connector's `Forward.handleResponse` parses (`notify_progress_string: true` in settings restores the string form) |
| a95eec8 lib/content.js | `lib/seed.js`: scripts Collect Logs, Set Service Startup Type; NSH jobs Clear Temp Files - Linux, Collect Logs - Linux, Disable Print Spooler, Check Certificate Expiry - All, Restart Service - Linux sshd; packages and deploy jobs 7-Zip 26.00, Google Chrome 143, Nginx 1.28, Zabbix Agent 2 7.4; local properties for the seeded packages; descriptions for seeded script parameters |
| ac774c6 catalog groups | `syncCatalogGroups`: smart group `<catalog> Servers` per patch catalog |
| ddcfb5b owner roles | `lib/rest.js` `ownerRoleOf`: server ACL / ROLE_CREATED from owner roles (Risk Owner in HAC); GET /roles lists them |
| b884c41 launcher | `start.js` stops an already running mock and starts this copy (`--keep` leaves it) |

The HAC Connector setup page (`lib/connector.js`) was added back on 4 Dec. Not ported: hosts-file callbacks (`2fb4415`), upstream's
server-name map (`config/server-names.json`, different Discovery hosts). The pre-merge copy is in
`../backup-before-upstream-merge-20261202-1233`.
