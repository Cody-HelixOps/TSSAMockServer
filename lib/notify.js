'use strict';
// Outbound job notifications, as a real TSSA app server sends them. HAC puts a callback URL in
// catalog schedules (and jobs) under notifications.notification_url; when the job runs, TSSA POSTs
// its progress there. The URL host is tssa.connector.bmc.com (newer docs: tssa.connector.helixops.ai),
// which a real TSSA server maps to the connector's IP in its hosts file. The mock instead rewrites
// that host to settings.connector_url, so no hosts-file entry is needed.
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

// progressStatus as the connector reads it: Forward.handleResponse (tssa-connector.jar) parses the body as
// a JSON array and reads each element's progressStatus as an object with a name field, so a plain string
// made it fail with 500 (ported from upstream a95eec8). settings.notify_progress_string: true sends the
// old string form.
const PROGRESS_ID = { RUNNING: 1, COMPLETE: 2, FAILED: 3 };
const progressValue = (name) => (store.settings.notify_progress_string ? name : { id: PROGRESS_ID[name], name });

// Callback targets for a run: catalog update jobs use the catalog's schedules. A job execute
// carries its own callback (the policy operation waiting on this run). Otherwise use the URL
// stored when the job was created.
function targetsFor(run) {
  if (run.parent_run_id) return [];
  const job = store.job(run.job_id);
  if (!job) return [];
  const list = job.type === 'CATALOG_UPDATE_JOB'
    ? (store.catalog(job.params.catalog_id)?.schedules || []).map((s) => s?.notifications?.notification_url)
    : [run.notifications?.notification_url || job.notifications?.notification_url];
  const seen = new Set();
  return list.filter((n) => n?.url && !seen.has(n.url) && seen.add(n.url));
}

// HAC /api/v2/policies/notify gets what a real TSSA 26.3 app server posts: Jackson's default ObjectMapper
// on a List<JobRunStatusNotification> (bladelogic_infra.jar, RESTJobEventListenerV90 and
// JobRunStatusNotificationImpl). The keys are the public getters. hasErrors(), isCancelled() and the other
// Boolean methods aren't bean getters, so Jackson leaves them out. The times are Java Date.toString().
// executionTaskId is the execution task HAC created (POST /execution-tasks), which HAC uses to find the
// operation. With a real TSSA, HAC answers 200 and an ad hoc operation turns Success without a Sync.
const JOB_TYPE = {
  PATCHING_JOB: { id: 205, name: 'Patching Job' }, NSH_SCRIPT_JOB: { id: 200, name: 'NSH Script Job' },
  DEPLOY_JOB: { id: 30, name: 'Deploy Job' }, BATCH_JOB: { id: 202, name: 'Batch Job' },
  COMPLIANCE_JOB: { id: 510, name: 'Compliance Job' }, FILE_DEPLOY_JOB: { id: 220, name: 'File Deploy Job' },
  SNAPSHOT_JOB: { id: 400, name: 'Snapshot Job' }, CATALOG_UPDATE_JOB: { id: 207, name: 'Patch Catalog Update Job' },
};
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// java.util.Date.toString() in UTC, e.g. "Wed Dec 02 17:09:45 UTC 2026".
function javaDate(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${DAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} UTC ${d.getUTCFullYear()}`;
}

// Real TSSA 26.3 (3885 appserver.log, run 4807): progressStatus is {name, id, description} with RUNNING id 2 and
// COMPLETE id 4, and a finished run is COMPLETE even when it failed. HAC reads the id: the mock's old
// COMPLETE with id 2 looked like RUNNING to HAC, which then never fetched the results by itself.
const PROGRESS = { RUNNING: { name: 'RUNNING', id: 2, description: 'Running' }, COMPLETE: { name: 'COMPLETE', id: 4, description: 'Completed' } };
// A patching job's own type and its analysis child's, as a real TSSA reports them (RPM values from run 4807;
// the Windows ids are the analysis job's 7001 and an assumed 7000 for the patching job).
const PATCH_JOB_TYPE = {
  WINDOWS: [{ id: 7000, name: 'Windows Patching Job' }, { id: 7001, name: 'Windows Patch Analysis Job' }],
  RPM: [{ id: 7015, name: 'RPM Linux Patching Job' }, { id: 7016, name: 'RPM Linux Patch Analysis Job' }],
};
function patchJobTypes(run) {
  const fam = store.catalog(store.job(run.job_id)?.params?.catalog_id)?.family;
  return !fam || fam === 'WINDOWS' ? PATCH_JOB_TYPE.WINDOWS : PATCH_JOB_TYPE.RPM;
}
// The patch analysis child run a real patching job starts (jobRunId 4808, jobId 1122 for run 4807). The ids
// are the same ones GET .../results reports as analysis.id and job_run_id (see analysisIds in rest.js).
function analysisRunIds(run) {
  if (!run.analysis_run_id) { run.analysis_run_id = store.nextId(); run.analysis_result_id = store.nextId(); }
  const job = store.job(run.job_id);
  if (job && !job.analysis_job_id) job.analysis_job_id = store.nextId();
  store.saveSoon();
  return { jobRunId: run.analysis_run_id, jobId: job?.analysis_job_id || run.job_id };
}

function policyNotifyPayload(run, statusName) {
  const done = statusName !== 'RUNNING' && statusName !== 'NOT_STARTED';
  const end = done ? (run.aborted_at || run.end_time) : null;
  const ps = store.settings.notify_progress_string ? (done ? 'COMPLETE' : 'RUNNING') : PROGRESS[done ? 'COMPLETE' : 'RUNNING'];
  const patching = run.job_type === 'PATCHING_JOB';
  const types = patching ? patchJobTypes(run) : null;
  const entry = (jobRunId, jobId, startMs, jobType) => ({
    jobRunId, jobId,
    scheduleId: run.schedule_id || run.id,
    executionTaskId: run.execution_task_id ?? null,
    executedByRole: { id: 1000010, name: run.role || 'BLAdmins' },
    executedByUser: { id: 2000100, name: run.executed_by || 'BLAdmin' },
    startTime: javaDate(startMs),
    endTime: end ? javaDate(end) : null,
    startTimeInEpoch: startMs,
    endTimeInEpoch: end || 0,
    sequenceId: null,
    cancelled: !!run.aborted_at,
    jobType,
    progressStatus: ps,
    reboot: false,
    reset: false,
    ...(store.settings.notify_extra || {}),
  });
  const list = [entry(run.id, run.job_id, run.start_time, patching ? types[0] : (JOB_TYPE[run.job_type] || { id: 0, name: run.job_type || '' }))];
  // A finished patching run is reported together with its analysis child run.
  if (patching && done) { const a = analysisRunIds(run); list.push(entry(a.jobRunId, a.jobId, run.start_time + 300, types[1])); }
  return list;
}

function callbackPath(url) {
  let s = String(url || '');
  try { s = decodeURIComponent(s); } catch { /* already decoded */ }
  return s;
}

function payloadFor(run, statusName, url = '') {
  // The callback URL is percent-encoded (.../forward?url=%2Fapi%2Fv2%2Fpolicies%2Fnotify...),
  // so the path is not visible until it is decoded.
  if (/policies\/notify/i.test(callbackPath(url))) return policyNotifyPayload(run, statusName);
  const job = store.job(run.job_id);
  const catalogId = job?.type === 'CATALOG_UPDATE_JOB' ? job.params.catalog_id : null;
  const ps = progressStatus(statusName);
  // An array of runs, as the connector's parser expects (see progressValue).
  return [{
    jobId: run.job_id,
    jobRunId: run.id,
    jobName: run.job_name,
    jobType: run.job_type,
    progressStatus: progressValue(ps),
    status: statusName,
    hadErrors: ps === 'FAILED',
    hadWarnings: statusName === 'COMPLETED_WITH_WARNINGS',
    ...(catalogId ? { catalogId } : {}),
    startTime: iso(run.start_time),
    ...(statusName !== 'RUNNING' ? { endTime: iso(run.aborted_at || run.end_time) } : {}),
    ...(store.settings.notify_extra || {}),
  }];
}

// tssa.connector.* -> settings.connector_url (scheme, host and port); path and query are kept.
function resolveUrl(url) {
  const u = new URL(url);
  const base = store.settings.connector_url;
  if (base && /^tssa\.connector\./i.test(u.hostname)) {
    const b = new URL(base);
    u.protocol = b.protocol; u.hostname = b.hostname; u.port = b.port;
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
    const r = await post(new URL(entry.sent_to), entry.payload, 30000);
    Object.assign(entry, { attempts: attempt, status: r.status, response: r.response ?? null, error: r.error ?? null, last_attempt: iso(Date.now()) });
    const ok = r.status >= 200 && r.status < 300;
    console.log(`Notify ${entry.event} run ${entry.run_id} -> ${entry.sent_to.split('?')[0]}: ${r.status || r.error}${ok ? '' : ` (attempt ${attempt}/${retries + 1})`}`);
    if (ok || attempt > retries || Date.now() + pauseMs > deadline) return;
    await new Promise((res) => setTimeout(res, pauseMs));
  }
}

function send(run, event, statusName, n, payload = payloadFor(run, statusName, n?.url)) {
  let sentTo;
  try { sentTo = resolveUrl(n.url).toString(); } catch { sentTo = n.url; }
  const entry = { id: ++seq, time: iso(Date.now()), event, run_id: run.id, job_id: run.job_id, job_name: run.job_name, url: n.url, sent_to: sentTo,
    payload, attempts: 0, status: null, response: null, error: null };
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

// A one-off callback that belongs to a job, not a run, such as the callback_url of a compliance remediation.
// No retries: HAC marks the operation CREATION_FAILED on a callback it can't read.
function sendJobCallback(job, url, payload) {
  return send({ id: null, job_id: job.id, job_name: job.name }, 'job-created', 'COMPLETED', { url, retry_count: 0 }, payload);
}

// Re-sends a logged notification with its original payload.
function resend(id) {
  const e = log.find((x) => x.id === Number(id));
  if (!e) return null;
  const run = store.run(e.run_id);
  if (!run) return null;
  const p0 = Array.isArray(e.payload) ? e.payload[0] : e.payload;
  return send(run, `${e.event.replace(/ \(resend\)$/, '')} (resend)`, p0?.status, { url: e.url, retry_count: 0 }, JSON.parse(JSON.stringify(e.payload)));
}

function init() { store.listeners.add(onEvent); }

module.exports = { init, log, resend, targetsFor, sendJobCallback };
