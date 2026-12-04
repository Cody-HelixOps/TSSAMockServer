'use strict';
// In-memory TSSA state with JSON persistence, sessions and settings.
const fs = require('fs');
const path = require('path');
const { seed, addAdhocJobs, syncOsVersionGroups, syncCatalogGroups } = require('./seed');
const { uuid } = require('./util');

const DATA_DIR = path.join(__dirname, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
// Optional: maps a mock server's original short name to a real host's name and IP (see README).
const IDENTITY_FILE = process.env.MOCK_IDENTITIES || path.join(__dirname, '..', 'server-identities.json');
const MAX_RUNS = 1000;

const DEFAULT_SETTINGS = {
  app_server_name: 'mock-tssa-appserver',
  tssa_version: '26.3.00.130',
  speed: 1,                 // job run speed multiplier (2 = twice as fast)
  failure_rate: 0.08,       // per-target random failure probability
  strict_auth: false,       // when true, passwords must match `users`
  session_lifetime_min: 600,
  server_fields: null,      // optional whitelist of server fields returned to TSSA clients
  // Job notifications (lib/notify.js): callbacks to tssa.connector.* go to connector_url instead.
  notifications_enabled: true,
  connector_url: 'https://localhost:8443',
  notify_running: true,     // also send progressStatus RUNNING when a run starts
  notify_extra: null,       // optional object merged into every notification payload
  update_on_schedule_save: true,  // run a catalog update when HAC saves a schedule with a callback URL
  catalog_status: true,           // send the catalog update 'status' object; HAC's Add Catalog refuses catalogs without a passed one
  users: {
    BLAdmin: { password: 'password', roles: ['BLAdmins', 'RBACAdmins'] },
    HACService: { password: 'password', roles: ['BLAdmins'] },
  },
};

const store = {
  state: null,
  settings: null,
  sessions: new Map(),   // session_id -> { user, role, roles, created, expires }
  listeners: new Set(),

  init({ reset = false } = {}) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const saved = readJson(SETTINGS_FILE, {});
    this.settings = { ...DEFAULT_SETTINGS, ...saved, users: { ...DEFAULT_SETTINGS.users, ...(saved.users || {}) } };
    this.state = (!reset && readJson(STATE_FILE, null)) || null;
    if (!this.state) {
      this.state = seed();
      this.seeded = true;
    }
    addAdhocJobs(this.state, () => this.nextId());
    this.applyIdentities();
    this.applyMissingCves();
    syncOsVersionGroups(this.state, () => this.nextId());
    syncCatalogGroups(this.state, () => this.nextId());
    // Sessions survive restarts; clients such as the HAC connector cache them.
    for (const s of readJson(SESSIONS_FILE, [])) if (s.expires > Date.now()) this.sessions.set(s.id, s);
    this.saveSoon();
  },

  reset() {
    this.state = seed();
    this.seeded = true;
    this.applyIdentities();
    this.applyMissingCves();
    syncOsVersionGroups(this.state, () => this.nextId());
    syncCatalogGroups(this.state, () => this.nextId());
    this.save();
    this.emit('reset');
  },

  // Gives servers listed in server-identities.json the name and IP of another host, and restores
  // the seeded identity of servers no longer listed. The seeded identity is kept in
  // `seed_identity`, which is never sent to clients.
  //
  // Each name gets its own server id. HAC keeps matching an asset by the name it first saw for
  // that id, so a server renamed under the same id loses its patch results and its Discovery link
  // in HAC. With a new id HAC creates a fresh asset under the new name. The id used for each name
  // is remembered in `ids_by_name`, so switching back to a name reuses its id; the seeded name
  // keeps the seeded id. Jobs, groups, runs and missing-patch state follow the id.
  applyIdentities() {
    const map = readJson(IDENTITY_FILE, {});
    let renamed = 0;
    const remap = new Map();
    for (const s of this.state.servers) {
      // State renamed by the 30 Nov - 2 Dec version keeps the seeded identity in mock_name/orig_*.
      if (!s.seed_identity && s.mock_name && s.orig_name) {
        s.seed_identity = { name: s.orig_name, short_name: s.mock_name, ip_address: s.orig_ip || s.ip_address, id: s.orig_id ?? s.id };
        s.ids_by_name = { ...(s.ids_by_name || {}), [s.name]: s.id };
      }
      delete s.mock_name; delete s.orig_name; delete s.orig_ip; delete s.orig_id;
      const orig = s.seed_identity || { name: s.name, short_name: s.short_name, ip_address: s.ip_address, id: s.id };
      if (orig.id == null) orig.id = s.id; // identities applied before ids followed names
      const m = map[orig.short_name];
      const want = m && m.name
        ? { name: m.name, short_name: m.name.split('.')[0], ip_address: m.ip_address || orig.ip_address }
        : { name: orig.name, short_name: orig.short_name, ip_address: orig.ip_address };
      if (s.name !== want.name || s.short_name !== want.short_name || s.ip_address !== want.ip_address) {
        Object.assign(s, want);
        renamed++;
      }
      const ids = s.ids_by_name || {};
      ids[orig.name] = orig.id;
      if (!ids[want.name]) ids[want.name] = this.nextId();
      if (s.id !== ids[want.name]) { remap.set(s.id, ids[want.name]); s.id = ids[want.name]; }
      s.ids_by_name = ids;
      if (m && m.name) s.seed_identity = orig; else delete s.seed_identity;
    }
    if (remap.size) this.remapServerIds(remap);
    if (renamed || remap.size) console.log(`Server identities: ${renamed} server(s) renamed, ${remap.size} server id(s) changed, from ${path.basename(IDENTITY_FILE)}`);
    return renamed;
  },

  // server-identities.json entries can list `missing_cves`, as an array of CVE ids or as
  // { "<CVE>": "<package>" }. The server then reports a patch for each of those CVEs as missing, so
  // HAC can map a scanner vulnerability on that host to a remediation. When the server's catalog has
  // no patch for a CVE (for example without data/real-content.json), a vendor-style advisory for the
  // named package is added to the catalog. Runs on every start; already-present patches are reused.
  applyMissingCves() {
    const map = readJson(IDENTITY_FILE, {});
    const st = this.state;
    let added = 0;
    for (const s of st.servers) {
      const key = (s.seed_identity || s).short_name;
      const want = map[key]?.missing_cves;
      if (!want) continue;
      const byCve = Array.isArray(want) ? Object.fromEntries(want.map((c) => [c, null])) : want;
      const cat = st.catalogs.find((c) => c.id === s.catalog_id);
      if (!cat) continue;
      const own = st.patches.filter((p) => p.catalog_id === cat.id);
      const need = new Map();   // package -> CVEs without a patch in this catalog
      for (const [cve, pkg] of Object.entries(byCve)) {
        if (own.some((p) => (p.cves || []).includes(cve))) continue;
        const k = pkg || 'security';
        need.set(k, [...(need.get(k) || []), cve]);
      }
      for (const [pkg, cves] of need) {
        const p = makeAdvisory(cat, pkg, cves, () => this.nextId());
        st.patches.push(p);
        cat.patch_ids.push(p.id);
        for (const c of cat.containers || []) {
          if (c.criteria === 'ALL' || /Critical/.test(c.name) || /^Monthly/.test(c.name)) c.patch_ids.push(p.id);
        }
        own.push(p);
        added++;
      }
      const missing = new Set(st.missing[s.id] || []);
      const before = missing.size;
      for (const cve of Object.keys(byCve)) {
        if (![...missing].some((id) => (this.patch(id)?.cves || []).includes(cve))) {
          const fix = own.find((p) => (p.cves || []).includes(cve) && !p.superseded);
          if (fix) missing.add(fix.id);
        }
      }
      if (missing.size !== before) { st.missing[s.id] = [...missing]; added++; }
    }
    if (added) console.log(`Server identities: added ${added} missing patch(es) for missing_cves in ${path.basename(IDENTITY_FILE)}`);
  },

  // Server ids a server no longer uses (from ids_by_name), as decommissioned copies of it under the name
  // that id had. HAC still holds an asset for each of them, which shows the server's current name, so
  // without this every renamed server appears twice in HAC. Listing them as Decommissioned retires them.
  retiredServers() {
    const out = [];
    for (const s of this.state.servers) {
      for (const [name, id] of Object.entries(s.ids_by_name || {})) {
        if (id === s.id) continue;
        out.push({ ...s, id, name, short_name: name.split('.')[0], decommissioned: true, retired_for: s.id });
      }
    }
    return out;
  },

  // Moves every reference to a server id (groups, job targets, runs, missing patches) to its new id.
  remapServerIds(remap) {
    const st = this.state;
    const mapId = (id) => (remap.has(id) ? remap.get(id) : id);
    const mapKeys = (obj) => {
      if (!obj || typeof obj !== 'object') return obj;
      const out = {};
      for (const [k, v] of Object.entries(obj)) out[remap.has(Number(k)) ? remap.get(Number(k)) : k] = v;
      return out;
    };
    for (const g of st.groups) if (Array.isArray(g.member_ids)) g.member_ids = g.member_ids.map(mapId);
    for (const j of st.jobs) if (Array.isArray(j.targets?.server_ids)) j.targets.server_ids = j.targets.server_ids.map(mapId);
    for (const r of st.runs) {
      if (Array.isArray(r.target_ids)) r.target_ids = r.target_ids.map(mapId);
      if (r.results) r.results = mapKeys(r.results);
    }
    if (st.missing) st.missing = mapKeys(st.missing);
  },

  nextId() {
    this.state.idSeq += 1 + Math.floor(Math.random() * 7);
    return this.state.idSeq;
  },

  saveSoon() {
    clearTimeout(this._t);
    this._t = setTimeout(() => this.save(), 1500);
  },

  save() {
    clearTimeout(this._t);
    const s = this.state;
    if (s.runs.length > MAX_RUNS) s.runs.splice(0, s.runs.length - MAX_RUNS);
    writeJson(STATE_FILE, s);
    writeJson(SETTINGS_FILE, this.settings);
    writeJson(SESSIONS_FILE, [...this.sessions.values()]);
  },

  updateSettings(patch) {
    for (const k of Object.keys(DEFAULT_SETTINGS)) if (k in patch) this.settings[k] = patch[k];
    this.settings.speed = Math.max(0.1, Math.min(100, Number(this.settings.speed) || 1));
    this.settings.failure_rate = Math.max(0, Math.min(1, Number(this.settings.failure_rate) || 0));
    this.save();
  },

  emit(evt, data) { for (const l of this.listeners) l(evt, data); },

  // --- sessions ----------------------------------------------------------
  login(user, password, role, authType) {
    const u = this.settings.users[user];
    // RSSO logins carry an SSO token, not a password; the mock accepts them for configured users.
    const rsso = String(authType || '').toUpperCase() === 'RSSO';
    if (this.settings.strict_auth && rsso && !u) return { error: `Authentication failed: unknown RSSO user ${user}` };
    if (this.settings.strict_auth && !rsso) {
      if (!u || u.password !== password) return { error: 'Authentication failed: invalid user name or password' };
    }
    const roles = u ? u.roles : ['BLAdmins'];
    const chosen = role || roles[0];
    if (this.settings.strict_auth && !roles.includes(chosen)) return { error: `User ${user} is not a member of role ${chosen}` };
    const now = Date.now();
    const sess = { id: uuid(), user, role: chosen, roles, created: now, expires: now + this.settings.session_lifetime_min * 60000 };
    this.sessions.set(sess.id, sess);
    this.saveSoon();
    return { session: sess };
  },

  getSession(id) {
    if (!id) return null;
    let s = this.sessions.get(id);
    // Without strict auth, adopt session ids the mock never issued (cached by a client before a
    // restart, or from the real TSSA server) instead of failing with 401.
    if (!s && !this.settings.strict_auth && /^[\w-]{16,}$/.test(id)) {
      const now = Date.now();
      s = { id, user: 'BLAdmin', role: 'BLAdmins', roles: this.settings.users.BLAdmin?.roles || ['BLAdmins'], created: now, expires: now + this.settings.session_lifetime_min * 60000, adopted: true };
      this.sessions.set(id, s);
      this.saveSoon();
      console.log(`Adopted unknown session ${id.slice(0, 8)}... as BLAdmin (strict_auth is off)`);
    }
    if (!s) return null;
    if (s.expires < Date.now()) { this.sessions.delete(id); return null; }
    return s;
  },

  // --- lookups -----------------------------------------------------------
  server(idOrName) {
    const s = this.state.servers;
    const n = Number(idOrName);
    return s.find((x) => x.id === n) || s.find((x) => x.name === idOrName || x.short_name === idOrName);
  },
  group(idOrPath) {
    const n = Number(idOrPath);
    return this.state.groups.find((g) => g.id === n || g.path === idOrPath || g.name === idOrPath);
  },
  job(id) { return this.state.jobs.find((j) => j.id === Number(id)); },
  jobByPath(groupPath, name) { return this.state.jobs.find((j) => j.name === name && (!groupPath || j.group_path === groupPath)); },
  run(id) { return this.state.runs.find((r) => r.id === Number(id)); },
  catalog(id) { return this.state.catalogs.find((c) => c.id === Number(id) || c.name === id); },
  patch(id) { return this.state.patches.find((p) => p.id === Number(id)); },
  script(id) { return this.state.scripts.find((x) => x.id === Number(id) || x.name === id); },
  blpackage(id) { return this.state.blpackages.find((x) => x.id === Number(id) || x.name === id); },
  template(id) { return this.state.templates.find((x) => x.id === Number(id)); },

  // Expand a job's server + group targets into server objects.
  resolveTargets(targets) {
    const ids = new Set(targets?.server_ids || []);
    for (const gid of targets?.group_ids || []) {
      const g = this.group(gid);
      if (g) g.member_ids.forEach((m) => ids.add(m));
    }
    return [...ids].map((id) => this.server(id)).filter((s) => s && !s.decommissioned);
  },

  // Accept the many shapes a client may send for targets.
  parseTargets(body) {
    if (!body || typeof body !== 'object') return null;
    const t = body.targets || body.target || body;
    const out = { server_ids: [], group_ids: [] };
    const addServer = (v) => {
      const s = this.server(typeof v === 'object' ? (v.id ?? v.name ?? v.server_name) : v);
      if (s) out.server_ids.push(s.id);
    };
    const addGroup = (v) => {
      const g = this.group(typeof v === 'object' ? (v.id ?? v.path ?? v.name) : v);
      if (g) out.group_ids.push(g.id);
    };
    for (const k of ['servers', 'server_ids', 'server_names', 'serverIds', 'target_servers']) (Array.isArray(t[k]) ? t[k] : []).forEach(addServer);
    for (const k of ['groups', 'group_ids', 'server_groups', 'smart_groups', 'smart_group_ids']) (Array.isArray(t[k]) ? t[k] : []).forEach(addGroup);
    return out.server_ids.length || out.group_ids.length ? out : null;
  },
};

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJson(file, obj) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, file);
}


// A vendor-style advisory for one package fixing the given CVEs, in the catalog's own naming.
function makeAdvisory(cat, pkg, cves, nextId) {
  const n = 87000 + (cves.join('').split('').reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 900, 0));
  const fam = cat.family || '';
  const tag = fam === 'RHEL9' ? 'el9_6' : fam === 'RHEL8' || fam === 'OL8' ? 'el8_10' : fam === 'SLES' ? 'sle15sp5' : 'ubuntu22.04';
  const name = fam === 'WINDOWS' ? `KB${5070000 + n}` : fam === 'OL8' ? `ELSA-2026-${n}` : fam === 'UBUNTU' ? `USN-${n - 78000}-1`
    : fam === 'SLES' ? `SUSE-SU-2026:${n - 82000}-1` : `RHSA-2026:${n}`;
  const isWin = fam === 'WINDOWS';
  return {
    id: nextId(), catalog_id: cat.id, os: isWin ? 'WINDOWS' : 'LINUX', name, bulletin_id: name, product: pkg,
    title: isWin ? `Security update for ${pkg} (${name})` : `Important: ${pkg} security update`,
    severity: 'Important', classification: isWin ? 'Security Updates' : 'Security Advisory',
    release_date: Date.parse('2026-10-21T00:00:00Z'), size: 12 * 1048576 + 345678, reboot_required: false,
    cves: [...cves].sort(),
    packages: [isWin ? `${pkg.toLowerCase()}-${name.toLowerCase()}-x64.msu` : fam === 'UBUNTU' ? `${pkg}_8.1.2-1ubuntu2.29_amd64.deb` : `${pkg}-8.2.35-1.${tag}.x86_64.rpm`],
    superseded: false, hac_target: true, source: null,
  };
}

module.exports = store;
