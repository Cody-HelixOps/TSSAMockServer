'use strict';
// Outbound job notifications, as a real TSSA app server sends them. HAC puts a callback URL in
// catalog schedules (and jobs) under notifications.notification_url; when the job runs, TSSA POSTs
// its progress there. The URL host is tssa.connector.bmc.com (newer docs: tssa.connector.helixops.ai),
// which a real TSSA server maps to the connector's IP in its hosts file. The mock does the same, and
// falls back to settings.connector_url when that name doesn't resolve (see resolveUrl).
const http = require('http');
const https = require('https');
const store = require('./store');
const { iso } = require('./util');

const LOG_MAX = 200;
const log = [];   // newest last: { id, time, event, run_id, job_id, url, sent_to, payload, attempts, status, response, error }
let seq = 0;

// The connector's Forward endpoint reads jobId and progressStatus (RUNNING | COMPLETE | FAILED).
function progressStatus(runStatus) {
  if (runStatus === 'RUNNING' || runStatus === 'NOT_STARTED') return 'RUNNING';
  if (runStatus === 'COMPLETED' || runStatus === 'COMPLETED_WITH_WARNINGS') return 'COMPLETE';
  return 'FAILED';
}

// Callback targets for a run: catalog update jobs use the catalog's schedules, other jobs the
// notifications given when the job was created or executed.
function targetsFor(run) {
  if (run.parent_run_id) return [];
  const job = store.job(run.job_id);
  if (!job) return [];
  const list = job.type === 'CATALOG_UPDATE_JOB'
    ? (store.catalog(job.params.catalog_id)?.schedules || []).map((s) => s?.notifications?.notification_url)
    : [job.notifications?.notification_url, run.notifications?.notification_url];
  const seen = new Set();
  return list.filter((n) => n?.url && !seen.has(n.url) && seen.add(n.url));
}

// TSSA's job notification body. HAC parses it with the job-run model in bsa-connector-common
// (com.bmc.dem.bsaplugin.model.deploy.TSSAJobRun), the same shape TSSA's REST API uses for a job run:
// { object_type: {id, name}, job_run: {job_run_id}, job: {job_id, job_version}, start_time, end_time,
//   has_errors, has_warnings, is_cancelled, is_reset, progress_status, is_reboot }.
// The connector passes the body to HAC's /api/v2/policies/notify unchanged. Earlier guesses are kept
// as settings.notify_format values: "array" ([{jobId, progressStatus:{name}}], what the connector's
// unused handleResponse reads) and "object" (the same item, flat). Both get HTTP 500 from HAC.
const JOB_OBJECT_TYPE = { PATCHING_JOB: { id: 5022, name: 'Patching Job' }, NSH_SCRIPT_JOB: { id: 111, name: 'NSH Script Job' }, DEPLOY_JOB: { id: 30, name: 'Deploy Job' },
  COMPLIANCE_JOB: { id: 5009, name: 'Compliance Job' }, BATCH_JOB: { id: 200, name: 'Batch Job' }, FILE_DEPLOY_JOB: { id: 40, name: 'File Deploy Job' },
  CATALOG_UPDATE_JOB: { id: 5023, name: 'Patch Catalog Update Job' }, SNAPSHOT_JOB: { id: 13, name: 'Snapshot Job' }, AUDIT_JOB: { id: 12, name: 'Audit Job' } };
const NOTIFY_FORMATS = ['jobrun', 'array', 'object'];

// The real TSSA job-run fields for a run in a given status (RUNNING, COMPLETED, FAILED, ...).
function jobRunReal(run, statusName) {
  const ps = progressStatus(statusName);
  const done = ps !== 'RUNNING';
  return {
    object_type: JOB_OBJECT_TYPE[run.job_type] || { id: 0, name: run.job_type },
    job_run: { job_run_id: run.id },
    job: { job_id: run.job_id, job_version: 1 },
    start_time: iso(run.start_time),
    end_time: done ? iso(run.aborted_at || run.end_time) : null,
    has_errors: /FAILED|ERRORS/.test(statusName || ''),
    has_warnings: statusName === 'COMPLETED_WITH_WARNINGS',
    is_cancelled: /ABORT|CANCEL/.test(statusName || ''),
    is_reset: false,
    progress_status: ps,
    is_reboot: false,
  };
}

const PROGRESS_ID = { RUNNING: 1, COMPLETE: 2, FAILED: 3 };
function payloadFor(run, statusName, format = store.settings.notify_format) {
  if (!NOTIFY_FORMATS.includes(format)) format = 'jobrun';
  if (format === 'jobrun') return { ...jobRunReal(run, statusName), ...(store.settings.notify_extra || {}) };
  const job = store.job(run.job_id);
  const catalogId = job?.type === 'CATALOG_UPDATE_JOB' ? job.params.catalog_id : job?.params?.catalog_id;
  const ps = progressStatus(statusName);
  const item = {
    jobId: run.job_id,
    jobRunId: run.id,
    jobName: run.job_name,
    jobType: run.job_type,
    progressStatus: format === 'object' ? ps : { id: PROGRESS_ID[ps], name: ps },
    status: statusName,
    hadErrors: ps === 'FAILED',
    hadWarnings: statusName === 'COMPLETED_WITH_WARNINGS',
    ...(catalogId ? { catalogId } : {}),
    startTime: iso(run.start_time),
    ...(statusName !== 'RUNNING' ? { endTime: iso(run.aborted_at || run.end_time) } : {}),
    ...(store.settings.notify_extra || {}),
  };
  return format === 'object' ? item : [item];
}

// Where a callback goes. Like a real TSSA server, the mock posts to the callback's own host name
// (tssa.connector.bmc.com or tssa.connector.helixops.ai, whichever HAC's version uses), which the
// hosts file maps to the machine running the connector. Only the port comes from connector_url
// (connector packages listen on 443 or 8443). If that name doesn't resolve or answer, it falls back
// to connector_url itself (default https://localhost:<port>). Set connector_route: "direct" to
// always use connector_url.
const isConnectorHost = (h) => /^tssa\.connector\./i.test(h);
function resolveUrl(url, { direct = store.settings.connector_route === 'direct' } = {}) {
  const u = new URL(url);
  const base = store.settings.connector_url;
  if (base && isConnectorHost(u.hostname)) {
    const b = new URL(base);
    u.protocol = b.protocol; u.port = b.port;
    if (direct) u.hostname = b.hostname;
  }
  return u;
}

function post(u, body, timeoutMs) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const lib = u.protocol === 'http:' ? http : https;
    const req = lib.request(u, {
      method: 'POST', rejectUnauthorized: false, timeout: timeoutMs,   // the connector uses a self-signed certificate
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'Content-Length': Buffer.byteLength(data) },
    }, (res) => {
      let text = '';
      res.on('data', (c) => { if (text.length < 4000) text += c; });
      res.on('end', () => resolve({ status: res.statusCode, response: text }));
    });
    req.on('timeout', () => req.destroy(new Error(`timed out after ${timeoutMs} ms`)));
    req.on('error', (e) => resolve({ status: 0, error: e.message }));
    req.end(data);
  });
}

// Sends one notification, retrying as the notification_url asks (retry_count, retry_pause s, retry_timeout s).
async function deliver(entry, n) {
  const retries = Math.min(Math.max(Number(n.retry_count ?? 3), 0), 10);
  const pauseMs = Math.max(Number(n.retry_pause ?? 20), 1) * 1000;
  const deadline = Date.now() + Math.max(Number(n.retry_timeout ?? 300), 5) * 1000;
  for (let attempt = 1; ; attempt++) {
    let r = await post(new URL(entry.sent_to), entry.payload, 30000);
    // The connector host name doesn't resolve or answer here: use connector_url directly from now on.
    if (r.status === 0 && /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH/.test(r.error || '') && isConnectorHost(new URL(entry.sent_to).hostname)) {
      const direct = resolveUrl(entry.url, { direct: true }).toString();
      if (direct !== entry.sent_to) {
        console.log(`Notify: ${new URL(entry.sent_to).host} failed (${r.error}); sending to ${new URL(direct).host} instead. Check the hosts file entry for the connector.`);
        entry.fallback_from = entry.sent_to;
        entry.sent_to = direct;
        r = await post(new URL(entry.sent_to), entry.payload, 30000);
      }
    }
    Object.assign(entry, { attempts: attempt, status: r.status, response: r.response ?? null, error: r.error ?? null, last_attempt: iso(Date.now()) });
    const ok = r.status >= 200 && r.status < 300;
    console.log(`Notify ${entry.event} run ${entry.run_id} -> ${entry.sent_to.split('?')[0]}: ${r.status || r.error}${ok ? '' : ` (attempt ${attempt}/${retries + 1})`}`);
    if (ok || attempt > retries || Date.now() + pauseMs > deadline) return;
    await new Promise((res) => setTimeout(res, pauseMs));
  }
}

function send(run, event, statusName, n, payload = payloadFor(run, statusName), format = store.settings.notify_format || 'jobrun') {
  let sentTo;
  try { sentTo = resolveUrl(n.url).toString(); } catch { sentTo = n.url; }
  const entry = { id: ++seq, time: iso(Date.now()), event, run_id: run.id, job_id: run.job_id, job_name: run.job_name, url: n.url, sent_to: sentTo,
    status_name: statusName, format, payload, attempts: 0, status: null, response: null, error: null };
  log.push(entry);
  if (log.length > LOG_MAX) log.splice(0, log.length - LOG_MAX);
  deliver(entry, n);
  return entry;
}

function onEvent(evt, run) {
  if (store.settings.notifications_enabled === false) return;
  if (evt === 'run-started' && !store.settings.notify_running) return;
  if (evt !== 'run-started' && evt !== 'run-finished') return;
  // History seeded at startup happened in the past; only notify for runs happening now.
  if (evt === 'run-finished' && (run.aborted_at || run.end_time) < Date.now() - 60000) return;
  if (evt === 'run-started' && run.start_time < Date.now() - 60000) return;
  const statusName = evt === 'run-started' ? 'RUNNING' : run.abort_status || run.final_status;
  for (const n of targetsFor(run)) send(run, evt, statusName, n);
}

// Re-sends a logged notification: with its original payload, or rebuilt in another format
// (jobrun, array or object) to try what HAC accepts.
function resend(id, format) {
  const e = log.find((x) => x.id === Number(id));
  if (!e) return null;
  const run = store.run(e.run_id);
  if (!run) return null;
  const event = `${e.event.replace(/ \(resend.*\)$/, '')} (resend${format ? ` as ${format}` : ''})`;
  if (format && NOTIFY_FORMATS.includes(format)) return send(run, event, e.status_name, { url: e.url, retry_count: 0 }, payloadFor(run, e.status_name, format), format);
  return send(run, event, e.status_name, { url: e.url, retry_count: 0 }, JSON.parse(JSON.stringify(e.payload)), e.format);
}

function init() { store.listeners.add(onEvent); }

module.exports = { init, log, resend, targetsFor, jobRunReal, NOTIFY_FORMATS };
