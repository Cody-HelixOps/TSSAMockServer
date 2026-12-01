#!/usr/bin/env node
'use strict';
// Smoke test against a running mock: node test/smoke.js [https://host:9843]
const https = require('https');

const BASE = process.argv[2] || 'https://localhost:9843';
const agent = new https.Agent({ rejectUnauthorized: false });
let failures = 0;

function req(method, path, { body, headers = {}, raw } = {}) {
  return new Promise((resolve, reject) => {
    const data = raw ?? (body !== undefined ? JSON.stringify(body) : undefined);
    const r = https.request(`${BASE}${path}`, { method, agent, headers: { accept: 'application/json', ...(data && !raw ? { 'Content-Type': 'application/json' } : {}), ...headers } }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(buf); } catch { /* text */ }
        resolve({ status: res.statusCode, headers: res.headers, json, text: buf });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

function check(name, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? `  (${extra})` : ''}`);
  if (!cond) failures++;
}

const soap = (body, sid = '') => `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Header>${sid ? `<sessionId>${sid}</sessionId>` : ''}</soapenv:Header><soapenv:Body>${body}</soapenv:Body></soapenv:Envelope>`;
const cli = (ns, cmd, args, sid) => req('POST', '/services/CLITunnelService', { raw: soap(`<executeCommandByParamList><nameSpace>${ns}</nameSpace><commandName>${cmd}</commandName>${args.map((a) => `<commandArguments>${a}</commandArguments>`).join('')}</executeCommandByParamList>`, sid), headers: { 'Content-Type': 'text/xml' } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const unauth = await req('GET', '/rest/api/v1/servers');
  check('REST rejects missing session', unauth.status === 401);

  const login = await req('POST', '/rest/api/v1/sessions', { body: { user_name: 'BLAdmin', password: process.env.MOCK_PASSWORD || 'password', role_name: 'BLAdmins', authentication_type: 'SRP' } });
  check('POST /sessions', login.status === 200 && login.json.session_id, login.json?.session_id);
  const H = { headers: { 'session-id': login.json.session_id } };

  const servers = await req('GET', '/rest/api/v1/servers', H);
  check('GET /servers (server_list)', servers.json?.server_list?.length > 0, `${servers.json?.total_records} servers`);
  const catalogs = await req('GET', '/rest/api/v1/catalogs', H);
  check('GET /catalogs (Windows + Linux)', catalogs.json?.catalogs.some((c) => c.os_type === 'Windows') && catalogs.json?.catalogs.some((c) => c.os_type !== 'Windows'));
  check('GET /catalogs uses TSSA links array', Array.isArray(catalogs.json?.links) && catalogs.json.links.some((l) => l.rel === 'self'));
  const cid = catalogs.json.catalogs[0].id;
  const detail = await req('GET', `/rest/api/v1/catalogs/${cid}`, H);
  check('GET /catalogs/{id} has schedules array (HAC Add Catalog needs it)', Array.isArray(detail.json?.schedules));
  const sched = await req('PUT', '/rest/api/v1/catalogs/999999/schedules', { ...H, body: { schedules: [] } });
  check('PUT /catalogs/{id}/schedules accepts clears for unknown ids', sched.status === 200);
  const info = await req('GET', '/rest/actuator/info');
  check('GET /rest/actuator/info', info.status === 200 && !!info.json?.version?.version);
  const winSrv = await req('GET', '/rest/api/v1/servers?device_type=server&device_state=Enrolled&page=0&size=1000&additional_detail=true&os_name=Windows', H);
  check('GET /servers honours os_name', winSrv.json?.server_list.length > 0 && winSrv.json.server_list.every((s) => s.os.name === 'Windows' && s.properties));
  const patches = await req('GET', `/rest/api/v2/catalogs/${cid}/patches?size=5`, H);
  check('GET /v2/catalogs/{id}/patches (hotfix items)', patches.json?.patches.length === 5 && !!patches.json.patches[0].hotfix);
  const scripts = await req('GET', '/rest/api/v1/nshscripts', H);
  check('GET /nshscripts', scripts.json?.nsh_scripts.length > 0);
  for (const type of ['NSHSCRIPT', 'BLPACKAGE', 'MSI_WINDOWS_INSTALLABLE', 'RPM_INSTALLABLE']) {
    const ds = await req('POST', `/rest/api/v1/depots/search?size=10&page=0&type=${type}`, { ...H, body: {} });
    check(`POST /depots/search type=${type} (HAC content picker)`, ds.json?.depot_object_list?.length > 0 && !!ds.json.depot_object_list[0].depot_object?.save_in, `${ds.json?.total_records} items`);
  }
  const pkgs = await req('GET', '/rest/api/v1/blpackages', H);
  check('GET /blpackages', pkgs.json?.blpackages.length > 0);

  const jobs = await req('GET', '/rest/api/v1/nshscript-jobs?name=Disk Usage - Linux', H);
  const job0 = jobs.json?.nshscript_job_list?.[0];
  const job = job0 && { ...job0, id: job0.id?.job_id ?? job0.id };
  check('nshscript-jobs real format', !!job0?.nshscript && Array.isArray(job0.parameters), job0?.parameters?.map((p) => p.name).join(','));
  check('GET /nshscript-jobs filter', !!job, job?.name);
  const run = await req('PATCH', `/rest/api/v1/nshscript-jobs/${job.id}`, { ...H, body: {} });
  check('PATCH /nshscript-jobs/{id} executes', run.status === 202 && run.json.status === 'RUNNING', `run ${run.json?.job_run_id}`);
  await sleep(1500);
  const ev = await req('GET', `/rest/api/v1/nshscript-jobs/${job.id}/jobruns/${run.json.job_run_id}/events`, H);
  check('GET jobruns/{rid}/events streams log', ev.json?.events.length > 0, `${ev.json?.events.length} events so far`);

  const create = await req('POST', '/rest/api/v1/patching-jobs', { ...H, body: { name: `Smoke Patch Job ${Date.now()}`, catalog_id: cid, targets: { server_names: [winSrv.json.server_list[0].name] } } });
  check('POST /patching-jobs creates job', create.status === 201, create.json?.name);
  const del = await req('DELETE', `/rest/api/v1/patching-jobs/${create.json.id?.job_id ?? create.json.id}`, H);
  check('DELETE /patching-jobs/{id}', del.status === 200);

  // Abort on the last catalog (SUSE) so the catalogs HAC imports keep a passed latest update.
  const cu = await req('PATCH', `/rest/api/v1/catalogs/${catalogs.json.catalogs[catalogs.json.catalogs.length - 1].id}`, { ...H, body: {} });
  check('PATCH /catalogs/{id} starts catalog update', cu.status === 202);
  const ab = await req('PATCH', `/rest/api/v1/catalog-update-jobs/${cu.json.job_id}/jobruns/${cu.json.job_run_id}/abort`, H);
  check('PATCH .../abort', ab.json?.status === 'ABORTED');

  // Every call a real HAC made against a real TSSA 26.3 REST server (restapi_default.log).
  const firstRun = async (slug, pick = () => true) => {
    const body = (await req('GET', `/rest/api/v1/${slug}?size=200`, H)).json;
    for (const j of body[Object.keys(body).find((k) => k.endsWith('_job_list'))] || []) {
      const id = j.id?.job_id ?? j.id;
      const r = ((await req('GET', `/rest/api/v1/${slug}/${id}/jobruns`, H)).json.job_runs || []).find(pick);
      if (r) return [id, r.id ?? r.job_run_id];
    }
    return [];
  };
  const [pj, pr] = await firstRun('patching-jobs', (r) => /COMPLETED/.test(r.status));
  const [cj, cr] = await firstRun('compliance-jobs', (r) => /COMPLETED/.test(r.status));
  const nj0 = (await req('GET', '/rest/api/v1/nshscript-jobs', H)).json.nshscript_job_list[0];
  const nj = { ...nj0, id: nj0.id.job_id };
  const sid0 = servers.json.server_list[0].id;
  const logCalls = [
    ['GET /sessions', '/rest/api/v1/sessions', (j) => !!j.session_id],
    ['GET /servers/{id}', `/rest/api/v1/servers/${sid0}`, (j) => j.server.id === sid0 && !!j.properties],
    ['GET /catalogs?page=0&size=1000', '/rest/api/v1/catalogs?page=0&size=1000', (j) => j.catalogs.length > 0],
    ['GET /catalogs/{id}/containers', `/rest/api/v1/catalogs/${cid}/containers`, (j) => j.patch_containers.length > 0 && !!j.patch_containers[0].bulletin],
    ['GET patching-jobs results', `/rest/api/v1/patching-jobs/${pj}/jobruns/${pr}/results`, (j) => j.results.length > 0],
    ['GET patching-jobs results/analysis (patch rows)', `/rest/api/v1/patching-jobs/${pj}/jobruns/${pr}/results/analysis`, (j) => Array.isArray(j.analysis_results) && j.total_records >= 0],
    ['GET patching-jobs results/analysis/servers/ (trailing slash)', `/rest/api/v1/patching-jobs/${pj}/jobruns/${pr}/results/analysis/servers/`, (j) => j.servers.length > 0],
    ['GET compliance-jobs results/servers/ (trailing slash)', `/rest/api/v1/compliance-jobs/${cj}/jobruns/${cr}/results/servers/`, (j) => j.servers.length > 0],
    ['GET compliance-jobs results/rules (rule rows)', `/rest/api/v1/compliance-jobs/${cj}/jobruns/${cr}/results/rules`, (j) => j.rules.length > 0 && !!j.rules[0].rule_name],
    ['GET /nshscript-jobs/{id}', `/rest/api/v1/nshscript-jobs/${nj.id}`, (j) => j.id?.job_id === nj.id],
  ];
  for (const [name, path, ok] of logCalls) {
    const r = await req('GET', path, H);
    let pass = false;
    try { pass = r.status === 200 && ok(r.json); } catch { /* shape mismatch */ }
    check(name, pass, r.status === 200 ? '' : `HTTP ${r.status}`);
  }

  const lg = await req('POST', '/services/LoginService', { raw: soap('<loginUsingUserCredential><userName>BLAdmin</userName><password>password</password><authenticationType>SRP</authenticationType></loginUsingUserCredential>'), headers: { 'Content-Type': 'text/xml' } });
  const sid = (lg.text.match(/returnSessionId>([^<]+)</) || [])[1];
  check('SOAP LoginService', !!sid);
  const ar = await req('POST', '/services/AssumeRoleService', { raw: soap('<assumeRole><roleName>BLAdmins</roleName></assumeRole>', sid), headers: { 'Content-Type': 'text/xml' } });
  check('SOAP AssumeRoleService', ar.status === 200);
  const ls = await cli('Server', 'listAllServers', [], sid);
  check('BLCLI Server listAllServers', ls.text.includes(servers.json.server_list[0].name));
  const key = await cli('NSHScriptJob', 'getDBKeyByGroupAndName', ['/Workspace/Jobs/Operations', 'Get Disk Usage - Linux'], sid);
  const dbkey = (key.text.match(/returnValue[^>]*>([^<]+)</) || [])[1];
  check('BLCLI NSHScriptJob getDBKeyByGroupAndName', /SJobModelKeyImpl/.test(dbkey || ''), dbkey);
  const ex = await cli('Job', 'execute', [dbkey], sid);
  check('BLCLI Job execute', /SJobRunKeyImpl/.test(ex.text));

  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
