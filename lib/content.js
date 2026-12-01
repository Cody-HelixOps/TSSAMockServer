'use strict';
// Extra NSH scripts, BLPackages and jobs, with parameters, so HAC's Operations > Adhoc Job
// Selections has NSH Script and Deploy jobs to pick from. ensureJobContent() runs on every start
// and only adds what is missing (by name), so existing data keeps its ids and history.

// A parameter as HAC shows it under "Configure Script Parameter": name, description, value.
const P = (name, description, value, required = true) => ({ name, description, default_value: value, value, is_required: required, type: 'STRING' });

const SCRIPT_PARAMS = {
  health: [P('MIN_FREE_GB', 'Minimum free disk space in GB', '5')],
  restart: [P('SERVICE_NAME', 'Service to restart, e.g. W3SVC, sshd', 'W3SVC'), P('WAIT_SECONDS', 'Seconds to wait for the service to come back', '30', false)],
  disk: [P('WARN_PERCENT', 'Warn when a file system is fuller than this percentage', '85', false)],
  inventory: [P('OUTPUT_FORMAT', 'Report format: text or csv', 'text', false)],
  postval: [P('SERVICES', 'Comma-separated services that must be running', 'W3SVC,sshd')],
  reboot: [P('REBOOT_IF_PENDING', 'Reboot when a reboot is pending', 'false')],
};

const NEW_SCRIPTS = [
  { key: 'cleantemp', name: 'Clear Temp Files', platforms: ['WINDOWS', 'LINUX'], description: 'Deletes old files from temp folders',
    params: [P('MAX_AGE_DAYS', 'Delete files older than this many days', '7'), P('PATHS', 'Folders to clean', 'C:\\Windows\\Temp;/tmp;/var/tmp')],
    content: '#!/bin/nsh\nMAX_AGE_DAYS=$1\nPATHS=$2\necho "Removing files older than $MAX_AGE_DAYS days from $PATHS on $(hostname)"\n' },
  { key: 'collectlogs', name: 'Collect Logs', platforms: ['WINDOWS', 'LINUX'], description: 'Zips recent logs and copies them to a share',
    params: [P('LOG_PATH', 'Folder with the logs', '/var/log'), P('DAYS', 'Collect logs from the last N days', '3'), P('UPLOAD_SHARE', 'Where to copy the archive', '\\\\fileserver\\logs', false)],
    content: '#!/bin/nsh\necho "Collecting logs from $1 (last $2 days) on $(hostname)"\n' },
  { key: 'svcstartup', name: 'Set Service Startup Type', platforms: ['WINDOWS'], description: 'Sets a Windows service startup type',
    params: [P('SERVICE_NAME', 'Service name', 'Spooler'), P('STARTUP_TYPE', 'Automatic, Manual or Disabled', 'Disabled')],
    content: '#!/bin/nsh\nnexec -e powershell -Command "Set-Service -Name $1 -StartupType $2"\n' },
  { key: 'certcheck', name: 'Check Certificate Expiry', platforms: ['WINDOWS', 'LINUX'], description: 'Lists certificates that expire soon',
    params: [P('DAYS', 'Warn about certificates expiring within N days', '30')],
    content: '#!/bin/nsh\necho "Certificates expiring within $1 days on $(hostname)"\n' },
];

const PACKAGE_PARAMS = {
  'Splunk Universal Forwarder 9.3': [P('DEPLOYMENT_SERVER', 'Splunk deployment server host:port', 'splunk-ds.example.com:8089'), P('INSTALL_DIR', 'Installation folder', 'C:\\Program Files\\SplunkUniversalForwarder')],
  'CrowdStrike Falcon Sensor 7.18': [P('CUSTOMER_ID', 'Falcon customer ID (CID)', '0000000000000000-00'), P('PROXY', 'Proxy host:port, if any', '', false)],
  'SSH Hardening (sshd_config)': [P('PERMIT_ROOT_LOGIN', 'PermitRootLogin value', 'no'), P('PASSWORD_AUTH', 'PasswordAuthentication value', 'no')],
  'IIS Baseline Hardening': [P('DISABLE_TLS10', 'Disable TLS 1.0', 'true'), P('DISABLE_TLS11', 'Disable TLS 1.1', 'true')],
  'Java JDK 21.0.5': [P('INSTALL_DIR', 'Installation folder', 'C:\\Program Files\\Java\\jdk-21'), P('SET_JAVA_HOME', 'Set JAVA_HOME', 'true')],
  'Apache Tomcat 10.1 Config': [P('HTTP_PORT', 'HTTP connector port', '8080'), P('SHUTDOWN_PORT', 'Shutdown port', '8005')],
};

const NEW_PACKAGES = [
  { name: 'Notepad++ 8.9.9.1', platforms: ['WINDOWS'], items: [['SOFTWARE', 'npp.8.9.9.1.Installer.x64.exe', 'INSTALL']],
    params: [P('INSTALL_DIR', 'Installation folder', 'C:\\Program Files\\Notepad++'), P('INSTALL_LANGUAGE', 'Installer and UI language code, e.g. en, de, fr', 'en'), P('DESKTOP_SHORTCUT', 'Create a desktop shortcut', 'false')] },
  { name: '7-Zip 26.00', platforms: ['WINDOWS'], items: [['SOFTWARE', '7z2600-x64.msi', 'INSTALL']],
    params: [P('INSTALL_DIR', 'Installation folder', 'C:\\Program Files\\7-Zip'), P('ASSOCIATE_FILES', 'Associate archive file types', 'true')] },
  { name: 'Google Chrome 143', platforms: ['WINDOWS'], items: [['SOFTWARE', 'googlechromestandaloneenterprise64.msi', 'INSTALL']],
    params: [P('CHANNEL', 'Release channel: stable or extended', 'stable'), P('DISABLE_AUTO_UPDATE', 'Turn off Google Update', 'false')] },
  { name: 'Nginx 1.28', platforms: ['LINUX'], items: [['SOFTWARE', 'nginx-1.28.0-1.el9.ngx.x86_64.rpm', 'INSTALL'], ['FILE', '/etc/nginx/nginx.conf', 'REPLACE'], ['SERVICE', 'nginx', 'RESTART']],
    params: [P('LISTEN_PORT', 'Port nginx listens on', '80'), P('WORKER_PROCESSES', 'worker_processes value', 'auto')] },
  { name: 'Zabbix Agent 2 7.4', platforms: ['WINDOWS', 'LINUX'], items: [['SOFTWARE', 'zabbix_agent2-7.4.0-windows-amd64-openssl.msi / zabbix-agent2-7.4.0.el9.x86_64.rpm', 'INSTALL'], ['SERVICE', 'Zabbix Agent 2', 'START']],
    params: [P('SERVER', 'Zabbix server or proxy', 'zabbix.example.com'), P('HOSTNAME_ITEM', 'Host name the agent reports', 'system.hostname', false)] },
];

// [job name, script key or package name, group name, argument values]
const NEW_NSH_JOBS = [
  ['Clear Temp Files - Windows', 'cleantemp', 'All Windows Servers', ['7', 'C:\\Windows\\Temp']],
  ['Clear Temp Files - Linux', 'cleantemp', 'All Linux Servers', ['7', '/tmp;/var/tmp']],
  ['Collect Logs - Linux', 'collectlogs', 'All Linux Servers', ['/var/log', '3', '']],
  ['Disable Print Spooler', 'svcstartup', 'All Windows Servers', ['Spooler', 'Disabled']],
  ['Check Certificate Expiry - All', 'certcheck', 'Production', ['30']],
  ['Collect System Inventory - All', 'inventory', 'Production', ['text']],
  ['Restart Service - Linux sshd', 'restart', 'All Linux Servers', ['sshd', '30']],
];
const NEW_DEPLOY_JOBS = [
  ['Deploy Notepad++ 8.9.9.1', 'Notepad++ 8.9.9.1', 'All Windows Servers'],
  ['Deploy 7-Zip 26.00', '7-Zip 26.00', 'All Windows Servers'],
  ['Deploy Google Chrome 143', 'Google Chrome 143', 'All Windows Servers'],
  ['Deploy CrowdStrike Falcon Sensor', 'CrowdStrike Falcon Sensor 7.18', 'Production'],
  ['Deploy Java JDK 21.0.5', 'Java JDK 21.0.5', 'All Windows Servers'],
  ['Deploy Nginx 1.28', 'Nginx 1.28', 'All Linux Servers'],
  ['Deploy Zabbix Agent 2', 'Zabbix Agent 2 7.4', 'Production'],
  ['Deploy Tomcat 10.1 Config', 'Apache Tomcat 10.1 Config', 'All Linux Servers'],
];

const valuesOf = (params) => (params || []).map((p) => p.value);

function ensureJobContent(state) {
  const now = Date.now();
  const day = 86400000;
  const next = () => { state.idSeq += 1 + Math.floor(Math.random() * 7); return state.idSeq; };
  const grp = (n) => (state.groups || []).find((g) => g.name === n);
  let changed = false;

  for (const s of state.scripts || []) {
    const want = SCRIPT_PARAMS[s.key];
    // Old seeds stored [{ name, default }]; give them descriptions and values.
    if (want && !(s.parameters || []).every((p) => p.description)) { s.parameters = want; changed = true; }
  }
  for (const sc of NEW_SCRIPTS) {
    if ((state.scripts || []).some((x) => x.key === sc.key)) continue;
    state.scripts.push({ id: next(), key: sc.key, name: sc.name, group_path: '/Depot/Scripts/Operations', description: sc.description,
      script_type: 'NSH_SCRIPT_TYPE_RUN_SCRIPT_ONCE_PER_TARGET', platforms: sc.platforms, parameters: sc.params,
      content: sc.content, version: 1, date_created: now - 30 * day, created_by: 'BLAdmin' });
    changed = true;
  }
  for (const b of state.blpackages || []) {
    if (PACKAGE_PARAMS[b.name] && !b.parameters) { b.parameters = PACKAGE_PARAMS[b.name]; changed = true; }
  }
  for (const p of NEW_PACKAGES) {
    if ((state.blpackages || []).some((x) => x.name === p.name)) continue;
    state.blpackages.push({ id: next(), name: p.name, group_path: '/Depot/Packages', description: `${p.name} (BLPackage)`, platforms: p.platforms,
      items: p.items.map(([type, path, action], i) => ({ id: i + 1, type, path, action })), parameters: p.params, version: 1,
      date_created: now - 20 * day, created_by: 'BLAdmin' });
    changed = true;
  }

  const addJob = (j) => {
    if (state.jobs.some((x) => x.name === j.name)) return;
    state.jobs.push({ id: next(), description: '', created_by: 'BLAdmin', date_created: now - 10 * day, last_modified: now - 10 * day, schedules: [], ...j });
    changed = true;
  };
  for (const [name, key, group, args] of NEW_NSH_JOBS) {
    const sc = state.scripts.find((x) => x.key === key);
    if (!sc) continue;
    addJob({ name, type: 'NSH_SCRIPT_JOB', group_path: '/Workspace/Jobs/Operations', description: `Runs NSH script '${sc.name}'`,
      targets: { server_ids: [], group_ids: grp(group) ? [grp(group).id] : [] }, params: { script_id: sc.id, arguments: args } });
  }
  for (const [name, pkg, group] of NEW_DEPLOY_JOBS) {
    const b = state.blpackages.find((x) => x.name === pkg);
    if (!b) continue;
    addJob({ name, type: 'DEPLOY_JOB', group_path: '/Workspace/Jobs/Deploy', description: `Deploys BLPackage '${b.name}'`,
      targets: { server_ids: [], group_ids: grp(group) ? [grp(group).id] : [] },
      params: { package_id: b.id, phases: ['SIMULATE', 'STAGE', 'COMMIT'], properties: valuesOf(b.parameters) } });
  }
  return changed;
}

module.exports = { ensureJobContent };
