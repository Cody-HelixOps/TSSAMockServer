# Mock TSSA – TrueSight Server Automation emulator for Helix Automation Console

> Unofficial test tool. It isn't made, endorsed or supported by BMC. It holds only fake servers and
> fake data. While the tunnel is on, its address is public and it uses default credentials, so keep
> it to test use.

A self-contained, zero-dependency Node.js service that pretends to be a TrueSight Server
Automation (TSSA) 26.3 application server. Point the HAC **Server Automation Connector**
(`tssa-connector`) at it and you get servers, Windows/Linux patch catalogs, NSH scripts,
BLPackages, jobs and job runs with realistic, streaming job logs, without a real TSSA install.

## Quick start

You need [Node.js 18 or later](https://nodejs.org).

- **Windows:** double-click `start-windows.bat`.
- **macOS:** Control-click `start-macos.command` and choose **Open**, or run `bash start-macos.command`
  in Terminal.
- **Any system:** run `node start.js`. Add `--no-tunnel` to stay local, or `--no-browser` to skip
  opening the console.

If a mock is already running (for example an older copy), the launcher stops it and starts this copy
instead. The Cloudflare tunnel keeps running, so the Host Name in HAC stays the same. Add `--keep` to
leave the running mock as it is.

The first run downloads `cloudflared` into `bin/`, starts the mock and opens `http://localhost:9842`.
The window shows the Host Name to enter in HAC. Press Ctrl+C there to stop the mock (the tunnel keeps
running so the next start reuses its URL; `node server.js --stop-tunnel` stops it). Default sign-in:
`BLAdmin`, role `BLAdmins`, password `password`.

The [project site](https://cody-helixops.github.io/TSSAMockServer/) has a walkthrough.

**Connecting a HAC tenant?** Follow [INSTALL.md](INSTALL.md), a step-by-step guide from a clean
Windows machine to HAC importing the mock's servers and catalogs. The console's **HAC Connector**
page (`http://localhost:9842/#connector`, Windows, from the mock's own machine only) does the
connector part in one click: it installs Java if needed, adds the hosts-file entry, configures the
HAC connector, and downloads and starts it.

## About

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
  - 9 NSH scripts that produce real-looking output (df, Get-PSDrive, health checks, chrony,
    w32tm, and others).
  - 7 BLPackages, software packages (MSI/RPM), depot files, and 4 compliance templates.
- **28 jobs.**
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

Requires Node.js 18 or later. There are no npm dependencies. The launchers in **Quick start** are
the easiest way. To run the server directly instead (it uses `cloudflared` from `bin/` or PATH):

```bash
node server.js
```

Then open `http://localhost:9842/`, or `https://<host>:9843/` and accept the self-signed
certificate.

On Windows, `start-mock.ps1` starts it in the background instead of in a window. It starts the mock (hidden, logging to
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
| `Liam` | `BLAdmins` | `password` |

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
5. **Fill in the connector in HAC.** Go to **Configuration → Connectors → Server Automation
   Connector → Edit**:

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

6. **Watch it connect.** Open the console's **API Inspector**. Every call the connector makes
   shows up there.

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
- When a catalog update or a job run starts and finishes, the mock POSTs the job run as TSSA's REST
  API describes it (the `TSSAJobRun` model in the connector's `bsa-connector-common` library):
  `{object_type: {id, name}, job_run: {job_run_id}, job: {job_id, job_version}, start_time, end_time,
  has_errors, has_warnings, is_cancelled, is_reset, progress_status: RUNNING|COMPLETE|FAILED, is_reboot}`.
  The connector passes the body to HAC's `/api/v2/policies/notify` unchanged. Earlier formats are
  kept: set `notify_format` to `"array"` or `"object"`, or open a callback on the Callbacks page and
  use **Resend as** to try one. Jobs pick
  up a callback URL from `notifications.notification_url` in their create or execute body.
- Like a real TSSA server, it posts to the callback's own host, `tssa.connector.bmc.com` or
  `tssa.connector.helixops.ai` depending on the HAC version, so the hosts file on the mock's machine
  must map **both** names to the machine running the connector:

  ```
  <connector machine IP>  tssa.connector.bmc.com tssa.connector.helixops.ai
  ```

  The HAC Connector page writes this line (with 127.0.0.1 when the connector runs on the same
  machine). The port comes from the `connector_url` setting, which Set up keeps in step with the
  connector's `server.port` (443 or 8443). If the name doesn't resolve or answer, the mock falls
  back to `connector_url` itself. Set `connector_route` to `"direct"` to always use `connector_url`.
- It retries as the URL's `retry_count` and `retry_pause` ask.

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

### Services at risk and risk owners

HAC takes **business services** from its Discovery connector, not from TSSA. Three links have to
exist before the Patch dashboard's Top 10 Services at Risk shows anything:

1. Service to host: the Discovery service model lists the host.
2. Host to TSSA asset: HAC links a discovered host to a TSSA managed asset by short host name. Case
   and domain don't matter, and the IP doesn't have to match. A linked host shows as `ENROLLED`
   with a TSSA Asset Name on Assets > Discovered Assets.
3. Asset to patches: a patch policy run and Sync create missing-patch records on the asset.

`config/server-names.json` gives the mock servers the names of Discovery hosts that belong to the
demo tenant's Apex services. To use other hosts, put your own map in `data/server-names.json` (or
`server-identities.json` in the mock's folder), which wins over the one in `config/`. An entry is
either a host name or `{ "name": ..., "ip_address": ... }`:

```json
{
  "win-web-01": "<discovered host>",
  "rhel-web-01": { "name": "<discovered host>", "ip_address": "10.1.2.3" }
}
```

HAC keeps matching a TSSA asset by the first name it saw for that server id, so a renamed server
also gets a **new server id**. Its missing patches, groups, job targets and run history move with
it. Each mock server and host name pair keeps its own id across restarts, and removing an entry
gives the server back its `*.mock.lab` name and original id. Don't switch a server back and forth
between names.

After changing the map:

1. Restart the mock and let the TSSA connector collect (or run it now from Configuration >
   Connectors). Managed Assets shows new assets under the new names. The old ones stay for a while
   with 0 missing patches; they're leftovers.
2. On the Discovery connector, choose Action > Evaluate now.
3. Run the patch policies and Sync. Windows and Linux need their own policies, and a policy that
   targets individual assets needs them selected again. The HAC Connector page's **Create and run
   patch policies** button does this: one policy per catalog, each targeting that catalog's smart group.
4. Check that Discovered Assets shows a TSSA Asset Name, Managed Assets shows missing patches, and
   the dashboard lists the services. Set the failure rate to 0 on the console's Settings page while
   testing (by default 8% of targets fail), and note that `win-app-03` always fails (its agent is
   down on purpose).

The mock server names are listed on the console's Servers page. In HAC, the hosts behind each
service appear under Dashboard > Vulnerability > Top 10 Services at Risk > Impacted Assets.

The **risk owner** is the role that owns the server: its ACL role and `ROLE_CREATED`. The mock
spreads servers over Engineering, Database Mgmt., Servers, Network Management and Administrator. Set
an `OWNER_ROLE` server property to choose another role for a server.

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
start.js              Launcher: downloads cloudflared if needed, starts the mock, opens the console
start-windows.bat     Windows launcher (double-click); runs start.js
start-macos.command   macOS launcher (Control-click → Open); runs start.js
start-mock.ps1        Windows: starts the mock in the background, new tunnel, connector host update
server.js             HTTP/HTTPS listeners, TLS cert generation, request inspector, console control API (/mock/*)
lib/seed.js           Seed data: servers, groups, depot, patch catalogs, jobs
lib/store.js          State, persistence (data/), sessions, settings
lib/engine.js         Job run simulator: timelines, log messages, results, side effects
lib/rest.js           TSSA REST API (/rest/api/v1|v2)
lib/soap.js           BLCLI SOAP web services
lib/notify.js         Job callbacks to HAC's notification URLs
lib/connector.js      HAC Connector page: Java, hosts file, HAC sign-in, connector download and start,
                      catalogs and patch policies in HAC
public/               Web console (vanilla JS)
tools/                capture-real-tssa.ps1, fetch-real-content.js
test/smoke.js         End-to-end smoke test
INSTALL.md            Step-by-step setup with a HAC tenant
```
