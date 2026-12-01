'use strict';
// In-memory TSSA state with JSON persistence, sessions and settings.
const fs = require('fs');
const path = require('path');
const { seed } = require('./seed');
const { ensureJobContent } = require('./content');
const { uuid } = require('./util');

const DATA_DIR = path.join(__dirname, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
// Optional map that gives mock servers other host names, e.g. hosts that BMC Helix Discovery
// already links to business services, so HAC shows the servers under those services:
//   { "<mock short name>": "<host name>" }  or  { "<mock short name>": { "name": "...", "ip_address": "..." } }
// The first file found wins: data/server-names.json, server-identities.json in the mock's folder,
// then config/server-names.json, which ships with the repo.
const ROOT_DIR = path.join(__dirname, '..');
const SERVER_NAME_FILES = [path.join(DATA_DIR, 'server-names.json'), path.join(ROOT_DIR, 'server-identities.json'),
  path.join(ROOT_DIR, 'config', 'server-names.json')];

// HAC keeps matching a TSSA asset by the first name it saw for that server id, so a renamed
// server must also get a new id. Each (mock server, host name) pair keeps its own id across
// restarts, and removing a mapping gives the server back its original name and id.
function applyServerNames(state) {
  const file = SERVER_NAME_FILES.find((f) => fs.existsSync(f));
  const names = (file && readJson(file, {})) || {};
  state.server_identity_ids = state.server_identity_ids || {};
  for (const s of state.servers || []) {
    s.mock_name = s.mock_name || s.short_name;
    s.orig_id = s.orig_id || s.id;
    s.orig_name = s.orig_name || (s.name.includes('.') && s.short_name === s.mock_name ? s.name : `${s.mock_name}.mock.lab`);
    s.orig_ip = s.orig_ip || s.ip_address;
    const raw = names[s.mock_name];
    const want = typeof raw === 'string' ? { name: raw } : raw && raw.name ? raw : null;
    let id = s.orig_id;
    if (want) {
      s.name = want.name;
      s.short_name = want.name.split('.')[0];
      s.ip_address = want.ip_address || s.orig_ip;
      const key = `${s.mock_name}|${want.name.toLowerCase()}`;
      if (!state.server_identity_ids[key]) {
        state.idSeq += 1 + Math.floor(Math.random() * 7);
        state.server_identity_ids[key] = state.idSeq;
      }
      id = state.server_identity_ids[key];
    } else {
      s.name = s.orig_name;
      s.short_name = s.mock_name;
      s.ip_address = s.orig_ip;
    }
    if (s.id !== id) remapServerId(state, s.id, id);
  }
}

// One smart group per patch catalog with the servers that catalog patches, so a HAC patch policy
// can target exactly those servers (e.g. "/Servers/Smart Groups/RHEL 9 x86_64 Patch Catalog Servers").
function ensureCatalogGroups(state) {
  for (const c of state.catalogs || []) {
    const name = `${c.name} Servers`;
    const path = `/Servers/Smart Groups/${name}`;
    const members = (state.servers || []).filter((s) => s.catalog_id === c.id && !s.decommissioned).map((s) => s.id);
    let g = (state.groups || []).find((x) => x.path === path);
    if (!g) {
      state.idSeq += 1 + Math.floor(Math.random() * 7);
      g = { id: state.idSeq, name, path, group_type: 'SMART', object_type: 'SERVER', criteria: `PATCH_CATALOG equals ${c.name}` };
      state.groups.push(g);
    }
    g.member_ids = members;
  }
}

// Moves everything that refers to a server id (missing patches, groups, job targets, job run
// targets and results) to a new id.
function remapServerId(state, from, to) {
  const swap = (ids) => (Array.isArray(ids) ? ids.map((x) => (Number(x) === from ? to : x)) : ids);
  const s = state.servers.find((x) => x.id === from);
  if (s) s.id = to;
  if (state.missing && from in state.missing) { state.missing[to] = state.missing[from]; delete state.missing[from]; }
  for (const g of state.groups || []) g.member_ids = swap(g.member_ids);
  for (const j of state.jobs || []) if (j.targets) j.targets.server_ids = swap(j.targets.server_ids);
  for (const r of state.runs || []) {
    r.target_ids = swap(r.target_ids);
    if (r.results && from in r.results) { r.results[to] = r.results[from]; delete r.results[from]; }
    for (const e of r.effects || []) if (e && e.server_id === from) e.server_id = to;
  }
}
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
  // Connector page (lib/connector.js): Helix URL, user name, install folder, hosts-file entry. No secrets.
  connector_setup: null,
  catalog_status: true,           // send the catalog update 'status' object; HAC's Add Catalog refuses catalogs without a passed one
  users: {
    BLAdmin: { password: 'password', roles: ['BLAdmins', 'RBACAdmins'] },
    HACService: { password: 'password', roles: ['BLAdmins'] },
    Liam: { password: 'password', roles: ['BLAdmins'] },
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
    applyServerNames(this.state);
    ensureCatalogGroups(this.state);
    ensureJobContent(this.state);
    // Sessions survive restarts; clients such as the HAC connector cache them.
    for (const s of readJson(SESSIONS_FILE, [])) if (s.expires > Date.now()) this.sessions.set(s.id, s);
    this.saveSoon();
  },

  reset() {
    this.state = seed();
    this.seeded = true;
    applyServerNames(this.state);
    ensureCatalogGroups(this.state);
    ensureJobContent(this.state);
    this.save();
    this.emit('reset');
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

module.exports = store;
