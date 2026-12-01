# Installing Mock TSSA for Helix Automation Console

This guide sets up the mock TSSA server on a Windows machine and connects a Helix Automation
Console (HAC) tenant to it through the on-prem Server Automation connector. When you finish, HAC
imports the mock's 24 servers and its patch catalogs. The catalogs hold real vendor advisories
and CVEs, so HAC can automap scanner vulnerabilities to patches.

```
HAC (SaaS) ──work requests──▶ tssa-connector (your machine, Java)
                                   │ HTTPS :443
                                   ▼
                     https://<random>.trycloudflare.com  (Cloudflare quick tunnel)
                                   │
                                   ▼
                     mock TSSA  https://localhost:9843  (Node.js)
```

The connector and the mock can run on the same machine; this guide assumes they do.

## 1. Prerequisites

| Need | Why | Check |
|---|---|---|
| Windows 10/11 or Windows Server | `start-mock.ps1`, the HAC Connector page and the connector's `run.bat` are Windows-only | – |
| Node.js 18 or later | Runs the mock (no npm packages needed) | `node --version` |
| Git for Windows | Its bundled `openssl.exe` creates the mock's TLS certificate on first start | `where openssl` or `C:\Program Files\Git\usr\bin\openssl.exe` |
| AdoptOpenJDK / Eclipse Temurin 17, 21 or 25 | Runs the connector. The HAC Connector page installs Temurin 21 if none is found | `java -version` |
| Outbound internet on TCP 443 and UDP/TCP 7844 | The Cloudflare tunnel, and the connector's link to HAC | – |
| A HAC tenant you can change, and admin rights in it | You add or edit the Server Automation connector | – |

> ⚠️ **Use a sandbox or demo tenant.** BMC warns that pointing a TSSA connector at a different
> application server duplicates asset data in HAC. The mock's `*.mock.lab` servers, patches and jobs
> are added alongside whatever a real TSSA already sent. Write down the connector's current settings
> before you change them.

## 2. Get the code

```bash
git clone https://github.com/Cody-HelixOps/TSSAMockServer.git
```

Or download the ZIP from the GitHub page and extract it, for example to `C:\Projects\TSSAMockServer`.

Everything the mock creates at run time stays out of git: `data\` (state, sessions, tunnel, logs and
the patch content), `certs\` (the TLS key), `bin\` (`cloudflared`) and `connector\` (the downloaded
connector package).

## 3. Start the mock

The first time, double-click `start-windows.bat` (or run `node start.js`). It downloads `cloudflared`
into `bin\`, starts the mock and opens the console. The window shows the Host Name to enter in HAC.

After that, `start-mock.ps1` starts it in the background instead:

```powershell
powershell -ExecutionPolicy Bypass -File .\start-mock.ps1
```

The script:

1. Starts the mock hidden in the background, logging to `data\mock-console.log`.
2. Starts the Cloudflare tunnel and waits until it connects.
3. Checks that the public URL reaches the mock.
4. Opens the web console at `http://localhost:9842/`.
5. Prints the tunnel host and copies it to the clipboard.

Output ends like this:

```
Mock TSSA console : http://localhost:9842/
Cloudflare URL    : https://carl-mil-influences-expenses.trycloudflare.com
HAC connector     : Host Name = carl-mil-influences-expenses.trycloudflare.com, Application Port = 443
```

Check it works:

```powershell
node test\smoke.js https://localhost:9843
```

It should end with `All checks passed`.

**Built-in users** (all with password `password`): `BLAdmin` (BLAdmins, RBACAdmins), `HACService`
and `Liam` (BLAdmins). The tunnel makes the mock reachable from the internet, so for anything
longer-lived turn on **Settings → Strict authentication** in the console and set a real password.

## 4. Install the connector

### The quick way: the console's HAC Connector page

Open **http://localhost:9842/#connector** in a browser on the mock's machine. The page only works
from this machine's own browser at `localhost`; requests through the tunnel are refused. Enter the
Helix URL and your Helix sign-in (user name and password, or an access key), check the install
folder, and click **Set up and start connector**. It runs these steps, logging each one:

1. **Java.** Looks for an AdoptOpenJDK / Eclipse Temurin runtime, version 17, 21 or 25. AdoptOpenJDK
   is now Eclipse Adoptium, whose builds are called Temurin. If none is installed, it installs
   `EclipseAdoptium.Temurin.21.JRE` with winget, which accepts the Temurin license. The connector
   is started with that runtime, whatever `java` comes first on PATH.
2. **Hosts file.** Adds `127.0.0.1 tssa.connector.bmc.com tssa.connector.helixops.ai`. The mock
   sends job results to these connector callback host names, as a real TSSA server does; HAC
   versions differ in which name they use, so both are always mapped. If the connector runs on
   another machine, put that machine's IP address in the form's hosts IP field. Windows asks for administrator approval. Only the line marked
   `# mock-tssa connector` is ever changed.
3. **HAC sign-in.** Credentials stay in the mock's memory and are never written to disk.
4. **HAC connector.** Finds the tenant's Server Automation connector, or creates it. Sets its TSSA
   host to the tunnel, port 443, `BLAdmin`/`BLAdmins`, SRP. This is the same as Edit → Update.
5. **Package.** Downloads the connector package into the install folder (default
   `mock-tssa\connector`), writes `host=`, `port=443` and `protocol=https`, stops any other copy
   running on this machine (copies share HAC's worker id), and starts it.
6. **Catalogs.** Adds each mock catalog that HAC doesn't have yet (Add Catalog with the schedule
   skipped) and waits until HAC shows it Complete. It first waits a few minutes, if needed, for HAC
   to reach the mock through the new connector.
7. **Patch policies.** Creates a patch policy named `Mock TSSA - <catalog>` for each catalog that has
   none, targeting the smart group `/Servers/Smart Groups/<catalog> Servers`. Windows policies cover
   security patches. It then runs each policy, waits for it to finish (up to 15 minutes) and syncs
   the results, which creates HAC's missing-patch records.

Untick **Then add the mock catalogs…** to stop after step 5. While you're signed in, the **Add
catalogs to HAC** and **Create and run patch policies** buttons run steps 6 and 7 on their own, for
example after a server rename. Existing policies for a catalog are reused, not changed.

If HAC reports the connector running on another machine, Set up stops and says so. Stop that copy,
or tick **Take over from another machine**.

The page also shows Start, Stop and Restart buttons, and the connector's log (INFO and above, with
credentials masked). When the tunnel URL changes, click **Point at current tunnel**. It updates HAC
(while you are signed in) and `application.properties`, then restarts the connector.

### The manual way

1. In HAC, go to **Configuration → Connectors** and add a **Server Automation Connector**
   (`tssa-connector`). Download its on-prem package. The package's
   `config\application.properties` already contains the tenant's `workerID` and `siteID`.
2. Extract the package, for example to `C:\connectors\mock-tssa-connector`.
3. In `config\application.properties`, set the TSSA host to the tunnel host from step 3:

   ```properties
   host=carl-mil-influences-expenses.trycloudflare.com
   port=443
   protocol=https
   ```

   `start-mock.ps1 -ConnectorDir <folder>` writes `host=` for you (see step 8).
4. Start the connector from its folder:

   ```powershell
   .\run.bat
   ```

   Its log is `logs\tssa_connector.log`. That log contains auth headers and tokens, so don't share it.

## 5. Point the HAC connector at the mock

In HAC, edit the Server Automation Connector:

| HAC field | Value |
|---|---|
| Truesight Server Automation Host Name | the tunnel host, e.g. `carl-mil-influences-expenses.trycloudflare.com`. No `https://`, and **no leading or trailing space** |
| Truesight Server Automation Application Port | `443` |
| Truesight Server Automation Role Name | `BLAdmins` |
| Truesight Server Automation Version | `26.3.00.130` |
| User Name / Password | `BLAdmin` / `password` (or what you set with Strict authentication) |
| Role | `BLAdmins` |
| Authentication Method | Secure Remote Password |
| Collection Mode | 5 minutes or more |

Click **Update**. The connector takes its TSSA host and port from this HAC configuration, so you
must click Update after every host change, even if `application.properties` is already right.

Cloudflare serves a publicly trusted certificate, so the connector needs no truststore import.

## 6. Check that HAC imports the servers

- Open the mock console's **API Inspector**. You should see `POST /rest/api/v1/sessions`,
  `GET /rest/actuator/info`, then the server lists.
- A collection cycle lists Windows servers, then Linux servers one vendor at a time
  (`os_vendor=Red Hat`, `Oracle`, `Ubuntu`, `SuSE`, ...), and fetches each server with
  `GET /rest/api/v1/servers/{id}`.
- After the first cycle finishes (a few minutes), the 24 `*.mock.lab` servers appear in HAC's assets.

## 7. Add patch catalogs

In HAC, go to **Configuration → Catalogs** (Manage Catalogs), click **Add Catalog**, and pick the
mock catalogs you want:

| Mock catalog | OS |
|---|---|
| Windows Patch Catalog | Windows |
| RHEL 9 x86_64 Patch Catalog / RHEL 8 x86_64 Patch Catalog | Red Hat |
| Oracle Linux 8 x86_64 Patch Catalog | Oracle Linux |
| Ubuntu 22.04 Patch Catalog | Ubuntu |
| SUSE 15 SP5 Patch Catalog | SUSE |

- **You can skip the schedule.** HAC imports a catalog when its latest catalog update passed. The
  catalog shows **In Progress** for about 15 seconds while HAC pulls containers and patches, then
  **Complete**. Refresh the page if it still says In Progress.
- If HAC says the catalog update was **not successful**, start a new update in the mock console, or
  run `curl -X POST http://localhost:9842/mock/catalogs/<id>/update`, then add the catalog again.

### Real CVEs for vulnerability automapping

HAC maps scanner vulnerabilities to patches by CVE. When `data\real-content.json` exists, the
catalogs are built from it. It holds real vendor advisories (Microsoft KBs, RHSA, ELSA, USN and
SUSE-SU) with their real CVE ids. When `data\hac-vulnerabilities.json` also exists, it includes the
fix for each CVE in it. Neither file is in git, because they come from your tenant; without them the
mock uses made-up content.

To build them for your HAC tenant's vulnerabilities:

1. Export the tenant's CVEs into `data\hac-vulnerabilities.json`, as
   `{"columns": ["cve", "category", "name", "impacted_targets", "state"], "rows": [["CVE-2023-4911", "GNU C Library", "Looney Tunables", 20, "UNMAPPED"], ...]}`.
   The source is HAC's
   `POST /automation-console/ui/api/v4/violations/search/vulnerabilities?page=0&size=500`, which
   returns each vulnerability's `cve_ids`. You can skip this step to get only recent advisories.
2. Fetch the vendor data (this needs internet access and takes a few minutes):

   ```powershell
   node tools\fetch-real-content.js
   ```

   It prints how many of the tenant's CVEs got a real vendor fix. `hac_unmatched` in the output
   file lists the rest, which are mostly network findings and appliances with no OS patch.
3. Rebuild the mock's data. This resets servers, jobs and run history, and changes the Linux
   catalog ids:

   ```powershell
   Get-NetTCPConnection -LocalPort 9842 -State Listen | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }
   Start-Process -WindowStyle Hidden cmd -ArgumentList '/c node server.js --reset >> data\mock-console.log 2>&1'
   ```

4. Delete the old catalogs in HAC and add them again, so HAC pulls the new patches.

## 8. Day-to-day

| Task | Command |
|---|---|
| Start (or check) the mock | `.\start-mock.ps1` |
| New tunnel URL after it stops working | `.\start-mock.ps1 -NewTunnel -ConnectorDir C:\connectors\mock-tssa-connector`, then restart the connector and put the new host in HAC (step 5) |
| Stop the tunnel | `node server.js --stop-tunnel` |
| Reset all mock data | `node server.js --reset`, or **Settings → Reset all data** |
| Smoke test | `node test\smoke.js https://localhost:9843` |

A quick tunnel's host name changes every time the tunnel restarts. For a fixed host name, create a
named tunnel in Cloudflare Zero Trust that points at `https://localhost:9843` with *No TLS Verify*.
Then start the mock with `MOCK_TUNNEL_TOKEN=<token>` and `MOCK_TUNNEL_HOSTNAME=<host>` (see
`README.md`).

To switch HAC back to a real TSSA, edit the connector, restore the original Host Name and Port, and
click **Update**.

## 9. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Tunnel URL returns 530 or "Tunnel not found", or the host doesn't resolve | Cloudflare dropped the quick tunnel. This happens after a VPN blocks UDP 7844, or after the tunnel sits idle for days. Run `.\start-mock.ps1 -NewTunnel -ConnectorDir ...`, restart the connector, update the Host Name in HAC and click **Update**. |
| HAC shows "Request failed" or "Login to TSSA Connector failed" | Usually a space before or after the Host Name in HAC. The connector log shows `https:// host…`. Remove the space and click **Update**. |
| Connector log: "Worker is not enabled" or `UnknownHostException` | The connector hasn't received its configuration from HAC. Click **Update** on the connector in HAC. |
| HAC's Patch and Compliance tabs disappear | The connector can't reach the mock, which is usually the tunnel (first row). |
| Servers never appear | Check the API Inspector. If a cycle stops after the first server list, the mock's response format is wrong. Compare it with a real server using `tools\capture-real-tssa.ps1`. |
| Catalog "update is not successful in TrueSight Server Automation" | The catalog's latest update failed. The mock fails some runs at random (Settings → failure rate). Start a new update and add the catalog again. |
| Catalog stuck at In Progress, or **Sync** returns Internal Server Error | HAC's import of the catalog failed. Sync only re-reads HAC's own copy, so it can't fix it. Delete the catalog in HAC and add it again. If the UI won't delete it, call `DELETE /automation-console/ui/api/v2/catalogs/{id}` from a signed-in HAC browser session, sending the `X-XSRF-TOKEN` header from the `XSRF-TOKEN` cookie. |
| Job callbacks: HAC answers 500 or UNAUTHORIZED on `/api/v2/catalogs/notify` | This is a HAC-side failure, and catalogs import without callbacks. The **Callbacks** page in the console shows each attempt. |
| `PKIX path building failed` in the connector log | Only happens when you connect directly to `https://<host>:9843` instead of through the tunnel. Import `certs\mock-tssa.crt` into the connector's JRE truststore (see `README.md`). |

## Capturing formats from a real TSSA server

`tools\capture-real-tssa.ps1` saves the responses HAC reads from a real TSSA 26.3 server, so you
can compare them with the mock. It is read-only: it logs in, makes GET calls, then logs out. It
removes session ids from the saved files.

```powershell
powershell -ExecutionPolicy Bypass -File .\tools\capture-real-tssa.ps1 -TssaHost <tssa-host> -User BLAdmin -CatalogIds <catalog-id> -OutDir C:\Projects\tssa-capture
```

The files contain the real server's host names and IP addresses. Review them before sharing.
