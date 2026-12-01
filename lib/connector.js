'use strict';
// Sets up the HAC Server Automation connector (tssa-connector) on this machine and points it at the
// mock, from the console's Connector page. Only requests from this machine's own browser get here
// (see allowed()): the console is also reachable from the internet through the Cloudflare tunnel.
//
// The Helix calls are ported from helix-tsa-connector-setup/helix_client.py: sign in through Helix
// SSO (login form) or with an access key, find or create the connector, update its configuration,
// download its package. Helix credentials and the Helix session stay in memory only.
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const http = require('http');
const { execFile, spawn } = require('child_process');
const store = require('./store');
const { iso } = require('./util');

const ROOT = path.join(__dirname, '..');
const STATE_FILE = path.join(ROOT, 'data', 'connector.json');
const DOWNLOAD_DIR = path.join(ROOT, 'data', 'connector-download');
const DEFAULT_DIR = path.join(ROOT, 'connector');
const WIN = process.platform === 'win32';
const SYSROOT = process.env.SystemRoot || 'C:\\Windows';
const HOSTS_FILE = WIN ? path.join(SYSROOT, 'System32', 'drivers', 'etc', 'hosts') : '/etc/hosts';
const HOSTS_MARK = '# mock-tssa connector';
// HAC's callback URLs use tssa.connector.bmc.com; BMC's docs name tssa.connector.helixops.ai.
const DEFAULT_HOST_NAMES = ['tssa.connector.bmc.com', 'tssa.connector.helixops.ai'];
// AdoptOpenJDK became Eclipse Adoptium (Temurin builds). LTS lines the connector supports.
const JAVA_LTS = [25, 21, 17];
const JAVA_WINGET_ID = 'EclipseAdoptium.Temurin.21.JRE';
const CONNECTOR_TYPE = 'tssa-connector';
const SEARCH_BODY = { filter: "not contains(definitionTags,'services:secure') ", period: '$LATEST' };
const DEFINITIONS_BODY = { period: '$LATEST', filter: 'not definitionTags like "%services:secure%"' };
// Connector settings this page manages in HAC (the same fields as Edit Connector).
const MANAGED_KEYS = ['host', 'port', 'protocol', 'adminRole', 'authType', 'version', 'app.serviceaccount.username', 'app.serviceaccount.password', 'app.serviceaccount.role'];

let tunnelInfo = () => ({});
let helix = null; // signed-in HelixSession
const op = { name: null, running: false, ok: null, started: null, ended: null, logs: [] };

// --- local-only guard --------------------------------------------------------------
// cloudflared connects from 127.0.0.1 too, so loopback alone is not enough: also refuse anything with
// Cloudflare headers, a Host other than localhost (DNS rebinding), or without the console's header
// (a custom header other web pages can't send cross-origin).
function allowed(req) {
  const a = req.socket.remoteAddress || '';
  const loopback = a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
  const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
  const viaCloudflare = Object.keys(req.headers).some((h) => h.startsWith('cf-'));
  return loopback && !viaCloudflare && ['localhost', '127.0.0.1', '[::1]'].includes(host) && req.headers['x-mock-ui'] === '1';
}

// --- small helpers ---------------------------------------------------------------------
const run = (file, args, opts = {}) => new Promise((resolve) => {
  execFile(file, args, { windowsHide: true, timeout: 120000, maxBuffer: 16 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
    resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || ''), error: err });
  });
});
const ps = (script, opts) => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], opts);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readState = () => { try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return {}; } };
const writeState = (patch) => { const s = { ...readState(), ...patch }; fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true }); fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 1)); return s; };
// Both callback names are always mapped: HAC versions differ in which one their callback URLs use.
const setup = () => {
  const s = { helix_url: '', username: '', install_dir: DEFAULT_DIR, hosts_ip: '127.0.0.1', ...(store.settings.connector_setup || {}) };
  return { ...s, hosts_names: [...new Set([...DEFAULT_HOST_NAMES, ...(s.hosts_names || [])].map((n) => n.toLowerCase()))] };
};
const unescapeHtml = (s) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)));

class HelixError extends Error {}

// --- Helix session (port of helix_client.HelixSession) ---------------------------------------
class CookieJar {
  constructor() { this.cookies = []; }
  store(url, setCookies) {
    const host = new URL(url).hostname;
    for (const line of setCookies || []) {
      const [pair, ...attrs] = line.split(';');
      const i = pair.indexOf('=');
      if (i < 1) continue;
      const c = { name: pair.slice(0, i).trim(), value: pair.slice(i + 1).trim(), domain: host, hostOnly: true, expired: false };
      for (const a of attrs) {
        const [k, v = ''] = a.split('=').map((x) => x.trim());
        if (/^domain$/i.test(k) && v) { c.domain = v.replace(/^\./, '').toLowerCase(); c.hostOnly = false; }
        if (/^max-age$/i.test(k) && Number(v) <= 0) c.expired = true;
        if (/^expires$/i.test(k) && Date.parse(v) < Date.now()) c.expired = true;
      }
      this.cookies = this.cookies.filter((x) => !(x.name === c.name && x.domain === c.domain));
      if (!c.expired) this.cookies.push(c);
    }
  }
  set(host, name, value) { this.store(`https://${host}/`, [`${name}=${value}`]); }
  matches(c, host) { return c.hostOnly ? host === c.domain : host === c.domain || host.endsWith(`.${c.domain}`); }
  header(url) { const host = new URL(url).hostname; return this.cookies.filter((c) => this.matches(c, host)).map((c) => `${c.name}=${c.value}`).join('; '); }
  get(name, host) { return this.cookies.find((c) => c.name === name && this.matches(c, host))?.value || ''; }
}

function pageTitle(body) { return (body.match(/<title>([^<]+)/i) || [])[1]?.trim() || ''; }
function parseForm(html) {
  const fields = {};
  for (const tag of html.match(/<input[^>]*>/gi) || []) {
    const name = (tag.match(/name=["']([^"']+)/) || [])[1];
    const value = (tag.match(/value=["']([^"']*)/) || [])[1];
    if (name) fields[name] = unescapeHtml(value || '');
  }
  return [(html.match(/<form[^>]*action=["']([^"']*)/i) || [])[1] || '', fields];
}

class HelixSession {
  constructor(baseUrl, log) {
    let u = String(baseUrl || '').trim();
    if (!u) throw new HelixError('Helix URL is required.');
    if (!/^https?:\/\//i.test(u)) u = `https://${u}`;
    const parsed = new URL(u);
    this.base = `${parsed.protocol}//${parsed.host}`;
    this.host = parsed.hostname;
    this.jar = new CookieJar();
    this.jwt = null;
    this.user = null;
    this.log = log;
    this.securityGroup = 'Administrator';
  }

  url(p) { return p.startsWith('http') ? p : new URL(p.replace(/^\//, ''), `${this.base}/`).href; }

  // Like urllib's opener: follows redirects (POST becomes GET on 301/302/303) and keeps cookies.
  async request(url, { method, headers = {}, form, json, timeout = 90000, binary = false } = {}) {
    let body = null;
    const h = { 'User-Agent': 'MockTSSA-ConnectorSetup/1.0', ...headers };
    if (json !== undefined) { body = Buffer.from(JSON.stringify(json)); h['Content-Type'] = h['Content-Type'] || 'application/json'; }
    else if (form) { body = Buffer.from(new URLSearchParams(form).toString()); h['Content-Type'] = 'application/x-www-form-urlencoded'; }
    let m = method || (body ? 'POST' : 'GET');
    for (let hop = 0; hop < 20; hop++) {
      const res = await new Promise((resolve, reject) => {
        const u = new URL(url);
        const lib = u.protocol === 'http:' ? http : https;
        const req = lib.request(u, { method: m, headers: { ...h, Cookie: this.jar.header(url), ...(body ? { 'Content-Length': body.length } : {}) } }, (r) => {
          const chunks = [];
          r.on('data', (c) => chunks.push(c));
          r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, buf: Buffer.concat(chunks) }));
        });
        req.setTimeout(timeout, () => req.destroy(new Error(`timeout after ${timeout / 1000}s: ${url}`)));
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
      });
      this.jar.store(url, res.headers['set-cookie']);
      if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
        url = new URL(res.headers.location, url).href;
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && m === 'POST')) { m = 'GET'; body = null; delete h['Content-Type']; }
        continue;
      }
      return { ...res, url, text: binary ? '' : res.buf.toString('utf8') };
    }
    throw new HelixError(`Too many redirects for ${url}`);
  }

  apiHeaders(extra = {}) {
    return { Accept: 'application/json', 'X-SECURITY-GROUP': this.securityGroup, 'X-XSRF-TOKEN': decodeURIComponent(this.jar.get('XSRF-TOKEN', this.host)), ...extra };
  }

  async followRsso(start, username, password) {
    let r = await this.request(start);
    let body = r.text;
    let url = r.url;
    for (let i = 0; i < 18; i++) {
      if (pageTitle(body) === 'Hash Handler' || body.includes('hashHandlerForm')) {
        const [action, fields] = parseForm(body);
        const post = new URL(action || '/rsso/start', url).href;
        r = await this.request(post, { form: fields }); body = r.text; url = r.url;
        continue;
      }
      if (body.includes('login_form')) {
        if (!username || !password) throw new HelixError('Helix SSO asked for a username and password. Enter Helix credentials, or an access key and secret.');
        const [action, fields] = parseForm(body);
        fields['user-name'] = username;
        fields.password = password;
        const post = new URL((action || '/rsso/start').replace('?null', ''), url).href;
        this.log('Submitting Helix SSO login.');
        r = await this.request(post, { form: fields }); body = r.text; url = r.url;
        if (body.includes('login_form') && body.toLowerCase().includes('login-error')) throw new HelixError('Helix SSO rejected the username or password.');
        continue;
      }
      return url;
    }
    throw new HelixError('Helix SSO did not finish signing in.');
  }

  async loginPassword(username, password) {
    this.log(`Opening ${this.base}`);
    await this.followRsso(`${this.base}/`, username, password);
    this.log('Signed in through Helix SSO.');
    await this.openAutomationConsole(username, password);
  }

  async loginAccessKey(accessKey, secretKey) {
    this.log('Signing in with a Helix access key.');
    const r = await this.request(this.url('/ims/api/v1/access_keys/login'), { json: { access_key: accessKey, access_secret_key: secretKey } });
    if (r.status < 200 || r.status >= 300) throw new HelixError(`Access key login failed (${r.status}). ${r.text.slice(0, 300)}`);
    const payload = JSON.parse(r.text || '{}');
    const token = payload.json_web_token || payload.jsonWebToken;
    if (!token) throw new HelixError('Access key login succeeded but returned no JWT.');
    this.jar.set(this.host, 'helix_jwt_token', token);
    this.jwt = token;
    await this.openAutomationConsole();
  }

  async openAutomationConsole(username, password) {
    this.log('Opening Automation Console.');
    await this.followRsso(this.url('/automation-console/'), username, password);
    const t = await this.request(this.url('/automation-console/ui/api/token'));
    if (t.headers.helix_jwt_token) this.jwt = t.headers.helix_jwt_token;
    const s = await this.request(this.url('/automation-console/ui/api/v1/sessions'), { headers: this.apiHeaders() });
    if (s.status !== 200) throw new HelixError('Could not open an Automation Console session. Check the Helix URL and credentials.');
    try { this.user = JSON.parse(s.text || '{}').user?.name || null; } catch { /* not JSON */ }
    this.log(`Automation Console session ready (${this.user || 'signed in'}).`);
  }

  async searchConnectors() {
    const r = await this.request(this.url('/automation-console/ui/api/v1/connectors/search'), { json: SEARCH_BODY, headers: this.apiHeaders() });
    if (r.status !== 200) throw new HelixError(`Connector search failed (${r.status}). ${r.text.slice(0, 300)}`);
    return (JSON.parse(r.text || '{}').data || []).map((x) => ({ id: String(x.id || ''), name: String(x.name || ''), type: String(x.type || ''), state: x.state || null, host_name: x.hostName || null }));
  }

  async findTssaConnector() { return (await this.searchConnectors()).find((c) => c.type === CONNECTOR_TYPE) || null; }

  // Helix's UI BFF can 500 on create if connector definitions were never loaded in the session.
  async definition() {
    const r = await this.request(this.url('/automation-console/ui/api/v1/connectordefinitions/search'), { json: DEFINITIONS_BODY, headers: this.apiHeaders() });
    if (r.status !== 200) return null;
    const p = JSON.parse(r.text || '{}');
    return (p.data || p.items || []).find((d) => d && (d.type === CONNECTOR_TYPE || d.connectorType === CONNECTOR_TYPE)) || null;
  }

  async getConfigurations(id) {
    const r = await this.request(this.url(`/automation-console/ui/api/v1/connectors/${id}/getConfigurations`), { headers: this.apiHeaders() });
    if (r.status !== 200) throw new HelixError(`Could not read the connector configuration (${r.status}).`);
    return JSON.parse(r.text || '[]');
  }

  // Sends only the managed keys that differ (port of update_tssa_connector_from_template).
  async updateConnector(id, values) {
    const items = await this.getConfigurations(id);
    const before = Object.fromEntries(items.filter((x) => x.key).map((x) => [x.key, x.value]));
    const addItems = MANAGED_KEYS.filter((k) => k in before && k in values && String(before[k] ?? '') !== String(values[k])).map((k) => ({ key: k, value: values[k] }));
    if (!addItems.length) { this.log('HAC connector settings already point at the mock.'); return false; }
    this.log(`Updating the HAC connector settings (${addItems.map((x) => x.key).join(', ')}).`);
    const r = await this.request(this.url(`/automation-console/ui/api/v1/connectors/${id}/updateConfigurations`), { json: { addItems }, headers: this.apiHeaders() });
    if (r.status >= 400) throw new HelixError(`Could not update the Server Automation connector (${r.status}). ${r.text.slice(0, 400)}`);
    return true;
  }

  async createConnector(values) {
    const def = await this.definition();
    let params = values;
    if (def?.configParams?.length) {
      params = {};
      for (const item of def.configParams) {
        if (!item.key) continue;
        let v = item.key in values ? values[item.key] : item.value;
        if ((v === null || v === undefined || v === '') && 'defaultValue' in item && !Array.isArray(item.defaultValue)) v = item.defaultValue;
        if (v === null && ['String', 'Password'].includes(item.type)) v = '';
        params[item.key] = v;
      }
      for (const k of ['app.serviceaccount.password', 'server.ssl.key-store-password']) params[k] = values[k];
    }
    const name = def?.name || 'Server Automation Connector';
    this.log(`Creating the Server Automation connector (${params.host}:${params.port}).`);
    const r = await this.request(this.url('/automation-console/ui/api/v1/connectors'), { json: { connectorType: CONNECTOR_TYPE, name, isHosted: false, connectorConfigParams: params }, headers: this.apiHeaders() });
    if (r.status >= 400 && !/already exists/i.test(r.text)) throw new HelixError(`Could not create the connector (${r.status}). ${r.text.slice(0, 400)}`);
    const c = await this.findTssaConnector();
    if (!c) throw new HelixError('Create appeared to succeed but HAC does not list the connector.');
    this.log(`Created connector ${c.id}.`);
    return c;
  }

  // --- Automation Console UI API (catalogs, patch policies) -----------------------------------------
  async api(method, p, json) {
    const r = await this.request(this.url(`/automation-console/ui/api/${p}`), { method, json, headers: this.apiHeaders() });
    let body = null;
    try { body = r.text ? JSON.parse(r.text) : null; } catch { body = r.text; }
    if (r.status >= 400) {
      // HAC puts the useful part in errors[] and only "BAD_REQUEST" in message.
      const msg = (Array.isArray(body?.errors) && body.errors.length ? body.errors.join('; ') : null)
        || body?.errorMessage || body?.message || (typeof body === 'string' ? body : JSON.stringify(body));
      throw new HelixError(`${method} ${p} failed (${r.status}): ${String(msg).slice(0, 300)}`);
    }
    return body;
  }

  // Catalogs the connector reads from TSSA (the "Select Catalog" list in Add Catalog).
  async tssaCatalogs() { return (await this.api('GET', 'v1/catalogs/tssa'))?.catalogs || []; }
  async hacCatalogs() { return (await this.api('GET', 'v2/catalogs')) || []; }
  // Add Catalog with "Skip schedule": HAC reads the catalog's update status from TSSA.
  async addCatalog(id) { return this.api('POST', 'v2/catalogs', { id }); }
  async refreshCatalog(id) { return this.api('POST', `v2/catalogs/${id}/refresh`, {}); }

  async patchPolicies() {
    const q = `filter=${encodeURIComponent('policy_type = "scan"')}&page=0&size=500`;
    return (await this.api('GET', `v2/policies/patch-policies?${q}`))?.data || [];
  }
  async createPatchPolicy(body) { return this.api('POST', 'v2/policies/patch-policies', body); }
  async deletePatchPolicy(id) { return this.api('DELETE', `v2/policies/patch-policies/${id}`); }
  async runPatchPolicy(id) { return this.api('POST', `v2/policies/patch-policies/${id}/jobruns`, {}); }
  async syncPatchPolicy(id) { return this.api('POST', `v2/policies/patch-policies/${id}/sync`, {}); }

  async download(id) {
    this.log('Downloading the connector package.');
    const r = await this.request(this.url(`/automation-console/ui/api/v1/connectors/${id}/download`), { headers: this.apiHeaders({ Accept: 'application/zip,*/*' }), timeout: 300000, binary: true });
    if (r.status !== 200 || r.buf.slice(0, 2).toString() !== 'PK') throw new HelixError(`Connector download failed (${r.status}). ${r.buf.slice(0, 200).toString()}`);
    const cd = r.headers['content-disposition'] || '';
    const name = decodeURIComponent((cd.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i) || [])[1] || 'Server Automation Connector.zip');
    this.log(`Downloaded ${name} (${r.buf.length.toLocaleString()} bytes).`);
    return { buf: r.buf, name };
  }
}

// Values the mock wants in HAC's connector configuration.
function connectorValues(host) {
  return {
    host, port: '443', protocol: 'https', adminRole: 'BLAdmins', authType: 'SRP', version: store.settings.tssa_version,
    'app.serviceaccount.username': 'BLAdmin', 'app.serviceaccount.password': store.settings.users?.BLAdmin?.password || 'password',
    'app.serviceaccount.role': 'BLAdmins', type: 'TSSA', 'app.schedule': 600000, 'app.rsso.enabled': true, 'app.properties.tag': '',
    'app.single.connector.attrribute': 'app.automationconsole.connector', 'app.automationconsole.connector': true,
    'config.ondemandEnabled': false, 'config.scheduledEnabled': true, 'app.connector.collectionMode': 'scheduled', 'server.ssl.key-store-password': 'password',
  };
}

// --- Java ------------------------------------------------------------------------------------------
let javaCache = null;
async function javaCandidates() {
  const found = new Set();
  const add = (dir) => { if (dir) { const exe = path.join(dir.replace(/[\\/]+$/, ''), 'bin', WIN ? 'java.exe' : 'java'); if (fs.existsSync(exe)) found.add(exe); } };
  if (WIN) {
    for (const key of ['HKLM\\SOFTWARE\\Eclipse Adoptium', 'HKLM\\SOFTWARE\\AdoptOpenJDK', 'HKLM\\SOFTWARE\\Eclipse Foundation', 'HKCU\\SOFTWARE\\Eclipse Adoptium']) {
      const r = await run('reg.exe', ['query', key, '/s', '/v', 'Path']);
      for (const m of r.stdout.matchAll(/\s+Path\s+REG_SZ\s+(.+)/g)) add(m[1].trim());
    }
    for (const base of ['C:\\Program Files\\Eclipse Adoptium', 'C:\\Program Files\\AdoptOpenJDK', 'C:\\Program Files\\Temurin', 'C:\\Program Files\\Eclipse Foundation']) {
      try { for (const d of fs.readdirSync(base)) add(path.join(base, d)); } catch { /* not installed */ }
    }
    const w = await run('where.exe', ['java']);
    w.stdout.split(/\r?\n/).filter(Boolean).forEach((p) => found.add(p.trim()));
  }
  add(process.env.JAVA_HOME);
  return [...found];
}

async function inspectJava(exe) {
  const r = await run(exe, ['-version'], { timeout: 20000 });
  const out = `${r.stderr}\n${r.stdout}`;
  const v = (out.match(/version "([^"]+)"/) || [])[1] || '';
  const major = v.startsWith('1.') ? Number(v.split('.')[1]) : Number(v.split(/[.+-]/)[0]);
  const vendor = /Temurin/i.test(out) ? 'Eclipse Temurin' : /AdoptOpenJDK/i.test(out) ? 'AdoptOpenJDK' : /Adoptium/i.test(out) ? 'Eclipse Adoptium' : ((out.match(/^(.*Runtime Environment)/m) || [])[1] || 'other').trim();
  const adopt = /Temurin|AdoptOpenJDK|Adoptium/i.test(vendor);
  return { path: exe, version: v, major, vendor, ok: adopt && JAVA_LTS.includes(major) };
}

async function findJava(force = false) {
  if (javaCache && !force && Date.now() - javaCache.at < 60000) return javaCache;
  const all = [];
  for (const exe of await javaCandidates()) { try { all.push(await inspectJava(exe)); } catch { /* skip */ } }
  const usable = all.filter((j) => j.ok).sort((a, b) => b.major - a.major);
  javaCache = { at: Date.now(), best: usable[0] || null, all };
  return javaCache;
}

async function installJava(log) {
  if (!WIN) throw new Error('Automatic Java install is only implemented for Windows (winget).');
  log(`Installing ${JAVA_WINGET_ID} with winget. This accepts the Eclipse Temurin license (GPLv2 with Classpath Exception); Windows may ask for administrator approval.`);
  await streamProcess('winget.exe', ['install', '--id', JAVA_WINGET_ID, '-e', '--silent', '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity'], log);
  const j = await findJava(true);
  if (!j.best) throw new Error('winget finished but no AdoptOpenJDK/Temurin 17, 21 or 25 runtime was found.');
  log(`Java ready: ${j.best.vendor} ${j.best.version} (${j.best.path}).`);
  return j.best;
}

function streamProcess(file, args, log, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { windowsHide: true, ...opts });
    const onData = (d) => String(d).split(/[\r\n]+/).map((l) => l.replace(/[^\x20-\x7e]/g, '').trim()).filter((l) => l.length > 2 && !/^[-\\|/ █▒]+$/.test(l)).forEach((l) => log(`  ${l}`));
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${path.basename(file)} exited with code ${code}`))));
  });
}

// --- hosts file -------------------------------------------------------------------------------------
function hostsStatus() {
  const { hosts_ip: ip, hosts_names: names } = setup();
  let text = '';
  try { text = fs.readFileSync(HOSTS_FILE, 'utf8'); } catch (e) { return { file: HOSTS_FILE, error: e.message, names: names.map((n) => ({ name: n, ip: null, ok: false })) }; }
  const map = {};
  for (const line of text.split(/\r?\n/)) {
    const clean = line.replace(/#.*$/, '').trim();
    if (!clean) continue;
    const [addr, ...hosts] = clean.split(/\s+/);
    for (const h of hosts) if (!(h.toLowerCase() in map)) map[h.toLowerCase()] = addr; // the first entry wins
  }
  const rows = names.map((n) => ({ name: n, ip: map[n.toLowerCase()] || null, ok: map[n.toLowerCase()] === ip }));
  return { file: HOSTS_FILE, ip, names: rows, ok: rows.every((r) => r.ok), line: `${ip} ${names.join(' ')}  ${HOSTS_MARK}` };
}

// Writing the hosts file needs administrator rights, so this asks Windows for them (a UAC prompt the
// user answers). Only lines this page added (marked HOSTS_MARK) are replaced.
async function writeHosts(log) {
  if (!WIN) throw new Error('Writing the hosts file is only implemented for Windows.');
  const { hosts_ip: ip, hosts_names: names } = setup();
  if (!/^[0-9.:a-fA-F]+$/.test(ip) || !names.every((n) => /^[a-z0-9.-]+$/i.test(n))) throw new Error('Invalid hosts-file IP or host name.');
  const other = hostsStatus().names.filter((r) => r.ip && r.ip !== ip);
  if (other.length) log(`WARNING: the hosts file already maps ${other.map((r) => `${r.name} to ${r.ip}`).join(', ')}. That earlier line wins; edit it by hand.`);
  const line = `${ip} ${names.join(' ')}  ${HOSTS_MARK}`;
  const inner = `$f='${HOSTS_FILE}'; $l=@(Get-Content -LiteralPath $f | Where-Object { $_ -notlike '*${HOSTS_MARK}*' }); $l += '${line}'; Set-Content -LiteralPath $f -Value $l -Encoding ascii; ipconfig /flushdns | Out-Null`;
  const enc = Buffer.from(inner, 'utf16le').toString('base64');
  log(`Adding "${line}" to ${HOSTS_FILE}. Windows will ask for administrator approval.`);
  const r = await ps(`try { $p = Start-Process -FilePath powershell.exe -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','${enc}'; exit $p.ExitCode } catch { Write-Output $_.Exception.Message; exit 1223 }`, { timeout: 300000 });
  if (r.code !== 0) throw new Error(r.code === 1223 || /cancel/i.test(r.stdout) ? 'Administrator approval was declined, so the hosts file was not changed.' : `Could not write the hosts file (exit ${r.code}). ${r.stdout.trim()}`);
  const st = hostsStatus();
  if (!st.ok) throw new Error('The hosts file was written but the entry does not resolve as expected; check it by hand.');
  log('Hosts file updated.');
}

// --- connector process ------------------------------------------------------------------------------
const isConnectorDir = (dir) => !!dir && fs.existsSync(path.join(dir, 'lib', 'tssa-connector.jar'));

let procCache = { at: 0, list: [] };
async function connectorProcesses(force = false) {
  if (!WIN) return [];
  if (!force && Date.now() - procCache.at < 4000) return procCache.list;
  const r = await ps("Get-CimInstance Win32_Process -Filter \"Name='java.exe' or Name='javaw.exe'\" | Where-Object { $_.CommandLine -match 'tssa-connector\\.jar' } | Select-Object ProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress");
  let list = [];
  try { list = [].concat(JSON.parse(r.stdout.trim() || '[]')).map((p) => ({ pid: p.ProcessId, java: p.ExecutablePath, command: p.CommandLine })); } catch { /* none */ }
  // Which folder each one runs from (the jar path in its command line).
  for (const p of list) {
    const m = String(p.command || '').match(/-jar\s+"?([^"]*?)[\\/]lib[\\/]tssa-connector\.jar/i);
    p.dir = m ? m[1].replace(/^"|"$/g, '') : null;
  }
  procCache = { at: Date.now(), list };
  return list;
}

// The process listening on a local TCP port, if any.
async function portOwner(port) {
  if (!WIN) return null;
  const r = await ps(`$c = Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; if ($c) { $p = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue; @{ pid = $c.OwningProcess; name = if ($p) { $p.ProcessName } else { 'unknown' } } | ConvertTo-Json -Compress }`);
  try { const o = JSON.parse(r.stdout.trim() || 'null'); return o && o.pid ? o : null; } catch { return null; }
}

async function stopProcess(pid, log) {
  log(`Stopping connector process ${pid}.`);
  await run('taskkill.exe', ['/PID', String(pid), '/T', '/F']);
  for (let i = 0; i < 20 && (await connectorProcesses(true)).some((p) => p.pid === pid); i++) await sleep(500);
}

async function stopAll(log) {
  for (const p of await connectorProcesses(true)) await stopProcess(p.pid, log);
}

function writeProperties(dir, host, log) {
  const file = path.join(dir, 'config', 'application.properties');
  let text = fs.readFileSync(file, 'utf8');
  for (const [k, v] of [['host', host], ['port', '443'], ['protocol', 'https']]) {
    const re = new RegExp(`^${k}=.*$`, 'm');
    text = re.test(text) ? text.replace(re, `${k}=${v}`) : `${text.replace(/\s*$/, '')}\n${k}=${v}\n`;
  }
  fs.writeFileSync(file, text);
  log(`Set host=${host}, port=443, protocol=https in ${path.relative(ROOT, file)}.`);
}

async function startConnector(dir, java, log) {
  if (!isConnectorDir(dir)) throw new Error(`No connector installed in ${dir}. Run Set up first.`);
  const all = await connectorProcesses(true);
  const running = all.filter((p) => p.dir && path.resolve(p.dir) === path.resolve(dir));
  if (running.length) { log(`Connector is already running (pid ${running[0].pid}).`); return running[0].pid; }
  // Every copy shares HAC's worker id and the same port, e.g. one left running from an older
  // download folder. Stop them, then make sure nothing else holds the port.
  for (const p of all) { log(`Another copy is running from ${p.dir || 'another folder'}.`); await stopProcess(p.pid, log); }
  const port = (fs.readFileSync(path.join(dir, 'config', 'application.properties'), 'utf8').match(/^server\.port=(\d+)/m) || [])[1] || '8443';
  const holder = await portOwner(port);
  if (holder) throw new Error(`Port ${port} is already in use by ${holder.name} (pid ${holder.pid}), so the connector can't start. Stop that program, or change server.port in ${path.join(dir, 'config', 'application.properties')} (the mock's callbacks follow it on the next Set up).`);
  // run.bat uses the first java on PATH; start the jar with the chosen Adoptium runtime instead.
  const javaHome = path.dirname(path.dirname(java.path));
  const out = fs.openSync(path.join(dir, 'connector-console.log'), 'a');
  const child = spawn(java.path, ['-jar', path.join(dir, 'lib', 'tssa-connector.jar'), '--spring.config.location=file:.\\config\\application.properties'], {
    cwd: dir, detached: true, windowsHide: true, stdio: ['ignore', out, out],
    env: { ...process.env, JAVA_HOME: javaHome, PATH: `${path.join(javaHome, 'bin')}${path.delimiter}${process.env.PATH}` },
  });
  child.unref();
  fs.closeSync(out);
  writeState({ dir, pid: child.pid, java: java.path, started: iso(Date.now()) });
  log(`Started the connector with ${java.vendor} ${java.version} (pid ${child.pid}).`);
  // Wait until its log shows it polling HAC's work manager, or it exits.
  const logFile = path.join(dir, 'logs', 'tssa_connector.log');
  const t0 = Date.now();
  while (Date.now() - t0 < 90000) {
    await sleep(3000);
    if (!(await connectorProcesses(true)).some((p) => p.pid === child.pid)) {
      const tail = readTail(path.join(dir, 'connector-console.log'), 20000) + readTail(logFile, 20000);
      const holder = /webServerStartStop|already in use|BindException/i.test(tail) ? await portOwner(port) : null;
      throw new Error(`The connector exited${/webServerStartStop|already in use|BindException/i.test(tail) ? ` because port ${port} is in use${holder ? ` by ${holder.name} (pid ${holder.pid})` : ''}` : ''}. See ${path.join(dir, 'connector-console.log')}.`);
    }
    const tail = readTail(logFile, 20000);
    if (/requests from workmanager|Started \w+ in [\d.]+ seconds/i.test(tail)) { log('Connector is up and polling HAC.'); return child.pid; }
  }
  log('Connector is running; it has not reported in yet (check its log below).');
  return child.pid;
}

function readTail(file, bytes) {
  try {
    const st = fs.statSync(file);
    const fd = fs.openSync(file, 'r');
    const len = Math.min(bytes, st.size);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, st.size - len);
    fs.closeSync(fd);
    return buf.toString('utf8');
  } catch { return ''; }
}

// The connector log carries auth headers and tokens at DEBUG level: show only INFO/WARN/ERROR
// lines, without HTTP wire traffic, and mask anything that looks like a credential.
function connectorLog(dir, lines = 60) {
  const text = readTail(path.join(dir, 'logs', 'tssa_connector.log'), 400000);
  return text.split(/\r?\n/)
    .filter((l) => /\s(INFO|WARN|ERROR)\s/.test(l) && !/org\.apache\.http/.test(l))
    .map((l) => l
      .replace(/eyJ[\w-]{8,}\.[\w-]+\.[\w-]*/g, '***')
      .replace(/((?:authorization|bearer|token|password|passwd|secret|cookie|session[-_]?id|ck)["']?\s*[:=]\s*["']?)[^\s"',;&]+/gi, '$1***')
      .slice(0, 400))
    .slice(-lines);
}

// --- operations --------------------------------------------------------------------------------------
function startOp(name, fn) {
  if (op.running) { const e = new Error(`"${op.name}" is still running.`); e.status = 409; throw e; }
  Object.assign(op, { name, running: true, ok: null, started: iso(Date.now()), ended: null, logs: [] });
  const log = (m) => { op.logs.push(`${new Date().toTimeString().slice(0, 8)} ${m}`); if (op.logs.length > 500) op.logs.shift(); };
  (async () => {
    try { await fn(log); op.ok = true; log('Done.'); } catch (e) { op.ok = false; log(`ERROR: ${e.message}`); }
    finally { op.running = false; op.ended = iso(Date.now()); procCache.at = 0; }
  })();
}

async function ensureJava(log) {
  const j = await findJava(true);
  if (j.best) { log(`Java: ${j.best.vendor} ${j.best.version} (${j.best.path}).`); return j.best; }
  log('No AdoptOpenJDK/Temurin 17, 21 or 25 runtime found.');
  return installJava(log);
}

async function signIn(body, log) {
  const s = setup();
  const url = body.helix_url || s.helix_url;
  const session = new HelixSession(url, log);
  if (body.access_key && body.secret_key) await session.loginAccessKey(body.access_key.trim(), body.secret_key);
  else if (body.username && body.password) await session.loginPassword(body.username.trim(), body.password);
  else throw new HelixError('Enter a Helix username and password, or an access key and secret.');
  helix = session;
  // Remember the URL and user name (never the password or secret).
  store.updateSettings({ connector_setup: { ...s, helix_url: session.base, username: (body.username || '').trim() } });
  return session;
}

function tunnelHost() {
  const t = tunnelInfo();
  if (!t?.host || t.status !== 'connected') throw new Error('The Cloudflare tunnel is not connected yet, so there is no host for HAC to use. Start it with start-mock.ps1.');
  return t.host;
}

// Download → extract → point at the mock → start. Replaces the folder only if it holds a connector.
async function installPackage(session, connector, dir, java, log) {
  const { buf, name } = await session.download(connector.id);
  fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
  const zip = path.join(DOWNLOAD_DIR, name.replace(/[\\/:*?"<>|]/g, '_'));
  fs.writeFileSync(zip, buf);
  if (fs.existsSync(dir) && fs.readdirSync(dir).length && !isConnectorDir(dir)) throw new Error(`${dir} is not empty and is not a connector install. Choose another folder.`);
  // Every copy of this connector shares HAC's worker id, so only one may run.
  await stopAll(log);
  if (fs.existsSync(dir)) { log(`Replacing ${dir}.`); fs.rmSync(dir, { recursive: true, force: true }); }
  fs.mkdirSync(dir, { recursive: true });
  const tar = WIN ? path.join(SYSROOT, 'System32', 'tar.exe') : 'tar';
  let r = await run(tar, ['-xf', zip, '-C', dir]);
  if (r.code !== 0 && WIN) r = await ps(`Expand-Archive -LiteralPath '${zip}' -DestinationPath '${dir}' -Force`);
  if (r.code !== 0) throw new Error(`Could not extract ${zip}. ${r.stderr || r.stdout}`);
  // Some packages wrap everything in one top-level folder.
  let root = dir;
  if (!isConnectorDir(root)) {
    const sub = fs.readdirSync(dir).map((d) => path.join(dir, d)).find(isConnectorDir);
    if (!sub) throw new Error('The package has no lib\\tssa-connector.jar.');
    root = sub;
  }
  log(`Extracted to ${root}.`);
  writeProperties(root, tunnelHost(), log);
  // Job callbacks go to the connector's /forward endpoint; packages differ in its port (8443, 443).
  const sp = (fs.readFileSync(path.join(root, 'config', 'application.properties'), 'utf8').match(/^server\.port=(\d+)/m) || [])[1] || '8443';
  if (store.settings.connector_url !== `https://localhost:${sp}`) {
    store.updateSettings({ connector_url: `https://localhost:${sp}` });
    log(`Mock callbacks now go to the connector at https://localhost:${sp}.`);
  }
  await startConnector(root, java, log);
  writeState({ dir: root, hac: { id: connector.id, name: connector.name }, helix_url: session.base });
}

const POLICY_PREFIX = 'Mock TSSA - ';

function needHelix() {
  if (!helix) throw new Error('Sign in to HAC first.');
  return helix;
}

// Adds every mock catalog that HAC doesn't have yet and waits until HAC shows each one Complete.
async function onboardCatalogs(session, log) {
  // Catalogs that belong to this mock (by id, or by name in case HAC reads another mock copy).
  const ids0 = new Set(store.state.catalogs.map((c) => c.id));
  const names0 = new Set(store.state.catalogs.map((c) => c.name));
  const mine = { has: (id, name) => ids0.has(id) || names0.has(name) };
  // Right after the connector starts, HAC can't reach TSSA through it yet: retry for a few minutes.
  let tssa = [];
  for (let i = 0; i < 18; i++) {
    try { tssa = (await session.tssaCatalogs()).filter((c) => mine.has(Number(c.id), c.name)); } catch (e) { if (i === 0) log(`Waiting for HAC to reach the mock through the connector (${e.message}).`); }
    if (tssa.length) break;
    await sleep(10000);
  }
  if (!tssa.length) throw new Error('HAC lists no catalogs from the mock. Check that the Server Automation connector is running and pointed at the mock.');
  let hac = await session.hacCatalogs();
  for (const c of tssa) {
    if (hac.some((h) => Number(h.id) === Number(c.id))) { log(`Catalog already in HAC: ${c.name}.`); continue; }
    // HAC refuses a second catalog with the same name (400), e.g. one left from an earlier mock copy.
    const clash = hac.find((h) => h.name === c.name);
    if (clash) { log(`WARNING: HAC already has "${c.name}" as catalog ${clash.id} (${clash.status || 'unknown status'}), not this mock's ${c.id}. Delete it in HAC (Configuration > Catalogs) and its patch policies, then add catalogs again.`); continue; }
    log(`Adding catalog ${c.name} (${c.id}).`);
    try { await session.addCatalog(Number(c.id)); } catch (e) { log(`WARNING: ${e.message}`); }
  }
  // The mock reports a finished catalog update about 15 seconds after HAC asks.
  const ids = tssa.map((c) => Number(c.id));
  let refreshed = false;
  for (let i = 0; i < 24; i++) {
    hac = await session.hacCatalogs();
    const pending = hac.filter((h) => ids.includes(Number(h.id)) && h.status !== 'Complete');
    if (!pending.length) break;
    if (i === 12 && !refreshed) {
      refreshed = true;
      for (const h of pending) { log(`Syncing catalog ${h.name} (still ${h.status || 'pending'}).`); try { await session.refreshCatalog(h.id); } catch (e) { log(`WARNING: ${e.message}`); } }
    }
    await sleep(10000);
  }
  const done = hac.filter((h) => ids.includes(Number(h.id)));
  for (const h of done) log(`${h.name}: ${h.status || 'unknown'}.`);
  return done;
}

function policyBody(cat) {
  const win = /windows/i.test(cat.os_type || '');
  return {
    policy_id: null,
    policy_name: `${POLICY_PREFIX}${cat.name}`,
    os_type: cat.os_type,
    os_vendor: cat.os_vendor,
    catalog_id: Number(cat.id),
    is_enabled: true,
    last_update: null,
    status: '',
    filters: win
      ? { mode: 'update', group: { security_patches: true, security_tools: false, non_security_patches: false, exclude_service_packs: false }, list: { patch_group_list: { exclude: [] } } }
      : { mode: 'update', group: null, list: { patch_group_list: { include: [] } } },
    // ensureCatalogGroups() in store.js keeps one smart group per catalog.
    asset_options: { asset_groups: [`/Servers/Smart Groups/${cat.name} Servers`], assets: null },
    schedules: [{ daily: { time: '03:00' }, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/New_York' }],
  };
}

// One patch policy per onboarded mock catalog (made here unless one exists), then run each policy,
// wait for it to finish and sync its results, which creates HAC's missing-patch records.
async function runPolicies(session, log, { create = true, replaceStale = false } = {}) {
  const cats = (await onboardCatalogs(session, log)).filter((c) => c.status === 'Complete');
  if (!cats.length) throw new Error('No mock catalog is Complete in HAC yet, so there is nothing to make a policy for.');
  let policies = await session.patchPolicies();
  if (create) {
    for (const c of cats) {
      if (policies.some((p) => Number(p.catalog_id) === Number(c.id))) continue;
      log(`Creating patch policy "${POLICY_PREFIX}${c.name}".`);
      try { await session.createPatchPolicy(policyBody(c)); } catch (e) { log(`WARNING: ${e.message}`); }
    }
    policies = await session.patchPolicies();
  }
  const mine = policies.filter((p) => cats.some((c) => Number(c.id) === Number(p.catalog_id)) && p.is_enabled !== false);
  if (!mine.length) throw new Error('HAC has no enabled patch policy for the mock catalogs.');
  const before = Object.fromEntries(mine.map((p) => [p.policy_id, p.last_update || 0]));
  for (const p of mine) {
    log(`Running patch policy "${p.policy_name}".`);
    try { await session.runPatchPolicy(p.policy_id); continue; } catch (e) { log(`WARNING: ${e.message}`); delete before[p.policy_id]; if (!/Job with id \d+ not found/i.test(e.message)) continue; }
    // The policy's TSSA job lives in an earlier copy of the mock (its state was reset or replaced).
    const cat = cats.find((c) => Number(c.id) === Number(p.catalog_id));
    if (!replaceStale || !cat) { log(`"${p.policy_name}" points at a TSSA job this mock doesn't have. Tick "Replace patch policies whose TSSA job is gone" to replace it, or delete and recreate it in HAC.`); continue; }
    try {
      log(`Replacing "${p.policy_name}" with "${POLICY_PREFIX}${cat.name}".`);
      // HAC won't delete a policy that remediation operations use; then add a new one beside it.
      try { await session.deletePatchPolicy(p.policy_id); } catch (e3) { log(`Keeping "${p.policy_name}" (${e3.message.replace(/^.*?failed \(\d+\): /, '')}). Adding a new policy beside it.`); }
      await session.createPatchPolicy(policyBody(cat));
      const np = (await session.patchPolicies()).find((x) => x.policy_name === `${POLICY_PREFIX}${cat.name}`);
      if (np) { before[np.policy_id] = np.last_update || 0; mine.push(np); log(`Running patch policy "${np.policy_name}".`); await session.runPatchPolicy(np.policy_id); }
    } catch (e2) { log(`WARNING: ${e2.message}`); }
  }
  // Wait until each run has finished (HAC updates last_update and leaves the running states).
  const running = (s) => /progress|running|pending|queued|executing|started/i.test(s || '');
  let left = Object.keys(before);
  for (let i = 0; i < 90 && left.length; i++) {
    await sleep(10000);
    const now = await session.patchPolicies();
    left = left.filter((id) => {
      const p = now.find((x) => x.policy_id === id);
      return !p || running(p.status) || (p.last_update || 0) <= before[id];
    });
    if (i % 6 === 5 && left.length) log(`Waiting for ${left.length} policy run(s) to finish.`);
  }
  if (left.length) log(`WARNING: ${left.length} policy run(s) still not finished after 15 minutes; syncing anyway.`);
  for (const p of mine) {
    if (!(p.policy_id in before)) continue;
    log(`Syncing results of "${p.policy_name}".`);
    try { await session.syncPatchPolicy(p.policy_id); } catch (e) { log(`WARNING: ${e.message}`); }
  }
  const final = await session.patchPolicies();
  for (const p of mine) log(`${p.policy_name}: ${final.find((x) => x.policy_id === p.policy_id)?.status || 'unknown'}.`);
}

const ops = {
  catalogs: () => startOp('Add catalogs to HAC', (log) => onboardCatalogs(needHelix(), log)),
  policies: (body) => startOp('Create and run patch policies', (log) => runPolicies(needHelix(), log, { replaceStale: !!body.replace_stale })),
  setup: (body) => startOp('Set up connector', async (log) => {
    const s = setup();
    const dir = path.resolve(body.install_dir || s.install_dir || DEFAULT_DIR);
    store.updateSettings({ connector_setup: { ...s, install_dir: dir, ...(body.hosts_ip ? { hosts_ip: body.hosts_ip.trim() } : {}), ...(Array.isArray(body.hosts_names) ? { hosts_names: body.hosts_names } : {}) } });
    log('1/7 Checking Java.');
    const java = await ensureJava(log);
    log('2/7 Checking the hosts-file entry for the connector callback host.');
    if (hostsStatus().ok) log('Hosts file already has the entry.');
    else { try { await writeHosts(log); } catch (e) { log(`WARNING: ${e.message} Continuing; the mock sends callbacks to the connector directly.`); } }
    const host = tunnelHost();
    log('3/7 Signing in to HAC.');
    const session = (body.username || body.access_key) ? await signIn(body, log) : helix;
    if (!session) throw new Error('Sign in to HAC first.');
    log('4/7 Pointing the HAC Server Automation connector at the mock.');
    let c = await session.findTssaConnector();
    // A copy running on another machine shares the worker id; two copies compete for HAC's work.
    const elsewhere = c?.host_name && c.host_name.split('.')[0].toLowerCase() !== os.hostname().toLowerCase();
    if (elsewhere && !body.take_over) throw new Error(`HAC reports this connector on ${c.host_name} (${c.state || 'state unknown'}). Stop it there first, or tick "Take over from another machine".`);
    if (elsewhere) log(`WARNING: taking over from ${c.host_name}. Stop the connector there so only one copy runs.`);
    if (c) { log(`Found ${c.name} (${c.id}, ${c.state || 'unknown state'}${c.host_name ? `, on ${c.host_name}` : ''}).`); await session.updateConnector(c.id, connectorValues(host)); }
    else c = await session.createConnector(connectorValues(host));
    log('5/7 Downloading, installing and starting the connector.');
    await installPackage(session, c, dir, java, log);
    if (body.onboard === false) { log('Skipping catalogs and patch policies (unticked).'); return; }
    log('6/7 Adding the mock catalogs to HAC.');
    log('7/7 Creating, running and syncing a patch policy per catalog.');
    await runPolicies(session, log, { replaceStale: !!body.replace_stale });
  }),
  signin: (body) => startOp('Sign in to HAC', (log) => signIn(body, log)),
  java: () => startOp('Install Java', async (log) => { const j = await findJava(true); if (j.best) log(`Already installed: ${j.best.vendor} ${j.best.version}.`); else await installJava(log); }),
  hosts: () => startOp('Add hosts-file entry', writeHosts),
  start: () => startOp('Start connector', async (log) => startConnector(readState().dir || setup().install_dir, await ensureJava(log), log)),
  stop: () => startOp('Stop connector', stopAll),
  restart: () => startOp('Restart connector', async (log) => { await stopAll(log); await startConnector(readState().dir || setup().install_dir, await ensureJava(log), log); }),
  // After the tunnel URL changes: new host in HAC and application.properties, then restart.
  retarget: () => startOp('Point connector at the current tunnel', async (log) => {
    const host = tunnelHost();
    const dir = readState().dir || setup().install_dir;
    if (helix) {
      const c = await helix.findTssaConnector();
      if (c) await helix.updateConnector(c.id, connectorValues(host));
    } else log('WARNING: not signed in to HAC, so only the local connector config is updated. Sign in to update HAC too.');
    writeProperties(dir, host, log);
    await stopAll(log);
    await startConnector(dir, await ensureJava(log), log);
  }),
};

async function status() {
  const s = setup();
  const state = readState();
  const dir = state.dir || s.install_dir;
  const [java, procs] = await Promise.all([findJava(), connectorProcesses()]);
  const t = tunnelInfo();
  let props = null;
  try { props = (fs.readFileSync(path.join(dir, 'config', 'application.properties'), 'utf8').match(/^host=(.*)$/m) || [])[1]?.trim() || null; } catch { /* not installed */ }
  return {
    setup: { helix_url: s.helix_url, username: s.username, install_dir: s.install_dir, hosts_ip: s.hosts_ip, hosts_names: s.hosts_names, default_dir: DEFAULT_DIR },
    java: { best: java.best, all: java.all, required: `AdoptOpenJDK / Eclipse Temurin ${JAVA_LTS.slice().reverse().join(', ')}`, winget_id: JAVA_WINGET_ID },
    hosts: hostsStatus(),
    tunnel: { host: t.host || null, status: t.status || null },
    helix: { signed_in: !!helix, url: helix?.base || null, user: helix?.user || null },
    connector: {
      dir, installed: isConnectorDir(dir), host: props, host_matches_tunnel: !!props && props === t.host, hac: state.hac || null,
      processes: procs.map((p) => ({ pid: p.pid, dir: p.dir, java: p.java, ours: !!p.dir && path.resolve(p.dir) === path.resolve(dir) })),
      log: isConnectorDir(dir) ? connectorLog(dir) : [],
    },
    op,
  };
}

// --- routes -------------------------------------------------------------------------------------------
async function handle(req) {
  if (!req.path.startsWith('/mock/connector')) return null;
  if (!allowed(req)) return { status: 403, body: { error: 'The connector setup is only available from this machine (http://localhost:9842/).' }, quiet: true };
  const p = req.path.replace(/^\/mock\/connector\/?/, '');
  try {
    if (req.method === 'GET' && (p === '' || p === 'status')) return { status: 200, body: await status() };
    if (req.method === 'POST' && ops[p]) { ops[p](req.body || {}); return { status: 202, body: { started: op.name } }; }
    if (req.method === 'POST' && p === 'signout') { helix = null; return { status: 200, body: { signed_out: true } }; }
    return { status: 404, body: { error: 'unknown connector endpoint' } };
  } catch (e) {
    return { status: e.status || 500, body: { error: e.message } };
  }
}

function init({ tunnel }) { tunnelInfo = tunnel; }

module.exports = { init, handle, allowed };
