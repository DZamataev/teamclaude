import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

export const DEPLOYMENT_OWNER = 'teamclaude-git-deploy-v1';
export const SERVICE_LABEL = 'com.karpeleslab.teamclaude';
export const UNIT_NAME = 'teamclaude.service';
// The service's graceful stop is the configured drain plus a token barrier and
// final flush; this bounds systemd's wait. The deploy command waits longer, so
// it learns the job's outcome instead of racing it.
export const SYSTEMD_STOP_TIMEOUT_SECONDS = 75;
export const SYSTEMD_COMMAND_TIMEOUT_MS = (SYSTEMD_STOP_TIMEOUT_SECONDS + 45) * 1_000;
const SYSTEMD_SETTLE_TIMEOUT_MS = 60_000;
const SYSTEMD_SETTLE_POLL_MS = 500;
const SYSTEMD_SETTLE_ATTEMPTS = SYSTEMD_SETTLE_TIMEOUT_MS / SYSTEMD_SETTLE_POLL_MS;

// A stop/restart whose final state could not be established. The links must not
// be rolled back on this: the original job may still complete.
export class ServiceStateUnknownError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'ServiceStateUnknownError';
    this.code = 'SERVICE_STATE_UNKNOWN';
  }
}

/**
 * @param {string} command
 * @param {string[]} argv
 * @param {any} [options]
 */
function defaultRun(command, argv, { stdio = 'pipe', timeoutMs = 30_000 } = {}) {
  const result = spawnSync(command, argv, { encoding: 'utf8', stdio, timeout: timeoutMs });
  return {
    code: result.status ?? 1,
    stdout: result.stdout || '',
    stderr: result.stderr || result.error?.message || '',
    timedOut: /** @type {any} */ (result.error)?.code === 'ETIMEDOUT',
  };
}

/** @param {unknown} value */
function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** @param {string} nodePath */
function servicePath(nodePath) {
  return [...new Set([
    dirname(nodePath), '/usr/local/bin', '/opt/homebrew/bin',
    '/usr/bin', '/bin', '/usr/sbin', '/sbin',
  ])].join(':');
}

export function isDeploymentOwnedDefinition(text = '') {
  return text.includes(`TeamClaude-Owner: ${DEPLOYMENT_OWNER}`)
    || new RegExp(`<key>TeamClaudeOwner</key>\\s*<string>${DEPLOYMENT_OWNER}</string>`).test(text);
}

/** @param {{ layout: any, nodePath: string }} options */
export function renderSystemdService({ layout, nodePath }) {
  return `# TeamClaude-Owner: ${DEPLOYMENT_OWNER}
[Unit]
Description=TeamClaude multi-account Claude proxy from Git
Documentation=https://github.com/KarpelesLab/teamclaude
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${layout.current}
ExecStart=${nodePath} ${join(layout.current, 'src', 'index.js')} server --headless
Restart=always
RestartSec=5
TimeoutStopSec=${SYSTEMD_STOP_TIMEOUT_SECONDS}
Environment=PATH=${servicePath(nodePath)}
Environment=TEAMCLAUDE_CONFIG=${layout.configPath}
Environment=TEAMCLAUDE_DISABLE_AUTOUPDATE=1

[Install]
WantedBy=multi-user.target
`;
}

/** @param {{ layout: any, nodePath: string }} options */
export function renderLaunchAgent({ layout, nodePath }) {
  const args = [nodePath, join(layout.current, 'src', 'index.js'), 'server', '--headless'];
  const env = {
    PATH: servicePath(nodePath),
    TEAMCLAUDE_CONFIG: layout.configPath,
    TEAMCLAUDE_DISABLE_AUTOUPDATE: '1',
  };
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${SERVICE_LABEL}</string>
  <key>TeamClaudeOwner</key>
  <string>${DEPLOYMENT_OWNER}</string>
  <key>ProgramArguments</key>
  <array>
${args.map(arg => `    <string>${xmlEscape(arg)}</string>`).join('\n')}
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(layout.current)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>${xmlEscape(layout.logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(layout.logFile)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env).map(([key, value]) => `    <key>${key}</key>\n    <string>${xmlEscape(value)}</string>`).join('\n')}
  </dict>
</dict>
</plist>
`;
}

/** @param {Date} date */
function timestamp(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/** @param {string|Buffer} contents */
function sha256(contents) {
  return createHash('sha256').update(contents).digest('hex');
}

/**
 * @param {string} parent
 * @param {string} child
 */
function below(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  return rel !== '' && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
}

/** @param {any} [options] */
export function createDeployServiceAdapter({
  layout,
  run = defaultRun,
  fs = fsPromises,
  uid = process.getuid?.() ?? 0,
  now = () => new Date(),
  sleep = (/** @type {number} */ milliseconds) => new Promise(resolve => setTimeout(resolve, milliseconds)),
} = {}) {
  if (!layout) throw new Error('A deployment layout is required');
  const domain = `gui/${uid}`;
  const serviceTarget = `${domain}/${SERVICE_LABEL}`;

  const checked = (/** @type {string} */ command, /** @type {string[]} */ argv, /** @type {any} */ options = {}) => {
    const result = run(command, argv, options);
    if (result.code !== 0) {
      const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`;
      throw new Error(`${command} ${argv.join(' ')} failed (${result.code}): ${detail}`);
    }
    return result;
  };

  /** @param {string} output */
  function parseSystemdShow(output) {
    /** @type {Record<string, string>} */
    const values = {};
    for (const line of output.split('\n')) {
      const separator = line.indexOf('=');
      if (separator > 0) values[line.slice(0, separator)] = line.slice(separator + 1);
    }
    return values;
  }

  /**
   * A timed-out `systemctl stop`/`restart` leaves the job running. Follow it to
   * completion instead of reporting failure while systemd is still acting.
   * `Restart=always` can sample `activating/auto-restart` with no queued job
   * between attempts, which is not a final state.
   * @param {string[]} argv
   * @param {(state: Record<string, string>) => 'healthy' | 'failed' | 'pending'} classify
   */
  async function settleSystemdJob(argv, classify) {
    const result = run('systemctl', argv, { timeoutMs: SYSTEMD_COMMAND_TIMEOUT_MS });
    if (result.code === 0) return result;
    if (!result.timedOut) {
      const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`;
      throw new Error(`systemctl ${argv.join(' ')} failed (${result.code}): ${detail}`);
    }
    const deadline = Date.now() + SYSTEMD_SETTLE_TIMEOUT_MS;
    /** @type {Record<string, string>} */
    let state = {};
    for (let attempt = 0; attempt < SYSTEMD_SETTLE_ATTEMPTS && Date.now() < deadline; attempt += 1) {
      const shown = run('systemctl', ['show', '-p', 'ActiveState,SubState,Job', UNIT_NAME], { timeoutMs: 5_000 });
      if (shown.code === 0) {
        state = parseSystemdShow(shown.stdout);
        if (!state.Job) {
          const outcome = classify(state);
          if (outcome === 'healthy') return result;
          if (outcome === 'failed') {
            throw new Error(
              `systemctl ${argv[0]} ${UNIT_NAME} failed; final state ${state.ActiveState || 'unknown'}/${state.SubState || 'unknown'}`,
            );
          }
        }
      }
      await sleep(SYSTEMD_SETTLE_POLL_MS);
    }
    const last = state.ActiveState
      ? `last ${state.ActiveState}/${state.SubState || 'unknown'}${state.Job ? ', job pending' : ''}`
      : 'no successful status probe';
    throw new ServiceStateUnknownError(
      `systemctl ${argv[0]} ${UNIT_NAME}: state unknown after 60s (${last})`,
    );
  }

  /** @param {Record<string, string>} state @returns {'healthy' | 'failed' | 'pending'} */
  function stopState(state) {
    if (state.ActiveState === 'inactive' || state.ActiveState === 'failed') return 'healthy';
    // A stop that finished with the unit running again is a known failure.
    if (state.ActiveState === 'active') return 'failed';
    return 'pending';
  }

  /** @param {Record<string, string>} state @returns {'healthy' | 'failed' | 'pending'} */
  function restartState(state) {
    if (state.ActiveState === 'active' && state.SubState === 'running') return 'healthy';
    if (state.ActiveState === 'failed' || state.ActiveState === 'inactive') return 'failed';
    return 'pending';
  }

  /** @param {string} path */
  async function exists(path) {
    try {
      await fs.lstat(path);
      return true;
    } catch (/** @type {any} */ error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  }

  async function readRegularDefinition() {
    const before = await fs.lstat(layout.serviceFile);
    if (!before.isFile() || before.isSymbolicLink()) {
      throw new Error(`Service definition must be a regular file, not a symbolic link: ${layout.serviceFile}`);
    }
    const contents = await fs.readFile(layout.serviceFile, 'utf8');
    const after = await fs.lstat(layout.serviceFile);
    if (!after.isFile() || after.isSymbolicLink() || before.dev !== after.dev || before.ino !== after.ino) {
      throw new Error(`Service definition changed during inspection: ${layout.serviceFile}`);
    }
    return contents;
  }

  /**
   * @param {string} path
   * @param {string} contents
   * @param {number} [mode]
   */
  async function atomicWrite(path, contents, mode = 0o644) {
    await fs.mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.next-${process.pid}-${randomUUID()}`;
    try {
      await fs.writeFile(temporary, contents, { mode, flag: 'wx' });
      await fs.rename(temporary, path);
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
  }

  /** @param {string} contents */
  async function validateDefinition(contents) {
    const directory = await fs.mkdtemp(join(tmpdir(), 'teamclaude-service-'));
    const file = join(directory, layout.kind === 'systemd' ? UNIT_NAME : `${SERVICE_LABEL}.plist`);
    try {
      await fs.writeFile(file, contents, { mode: 0o600 });
      if (layout.kind === 'systemd') checked('systemd-analyze', ['verify', file]);
      else checked('plutil', ['-lint', file]);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  }

  async function status() {
    const installed = await exists(layout.serviceFile);
    if (layout.kind === 'systemd') {
      const enabledResult = run('systemctl', ['is-enabled', UNIT_NAME]);
      const activeResult = run('systemctl', ['is-active', UNIT_NAME]);
      const detail = activeResult.stdout.trim() || activeResult.stderr.trim() || 'inactive';
      return {
        kind: 'systemd',
        installed,
        enabled: enabledResult.code === 0 && enabledResult.stdout.trim() === 'enabled',
        running: activeResult.code === 0 && activeResult.stdout.trim() === 'active',
        detail,
      };
    }
    const result = run('launchctl', ['print', serviceTarget]);
    const pid = /\bpid = (\d+)/.exec(result.stdout)?.[1] || null;
    return {
      kind: 'launchd',
      installed,
      enabled: installed,
      running: result.code === 0 && !!pid,
      ...(pid ? { pid } : {}),
      detail: result.code === 0 ? 'loaded' : 'not loaded',
    };
  }

  async function backupExisting() {
    if (!await exists(layout.serviceFile)) return null;
    const contents = await readRegularDefinition();
    const state = await status();
    const base = join(layout.backups, timestamp(now()));
    let directory = base;
    let suffix = 1;
    while (await exists(directory)) directory = `${base}-${suffix++}`;
    const backupPath = join(directory, layout.kind === 'systemd' ? UNIT_NAME : `${SERVICE_LABEL}.plist`);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.writeFile(backupPath, contents, { mode: 0o600, flag: 'wx' });
    const mentionsDeployRoot = [layout.root, layout.repo, layout.current, layout.releases]
      .filter(Boolean).some(path => contents.includes(path));
    const looksNpmBacked = /(?:node_modules\/@karpeleslab\/teamclaude|\/bin\/teamclaude)\b/.test(contents);
    return {
      source: layout.serviceFile,
      backupPath,
      contents,
      sha256: sha256(contents),
      wasRunning: state.running,
      restoreOnUninstall: looksNpmBacked && !mentionsDeployRoot,
    };
  }

  /** @param {any} backup */
  async function validateBackup(backup) {
    if (!backup) return null;
    if (backup.source !== layout.serviceFile || !below(layout.backups, backup.backupPath)) {
      throw new Error('Service backup path or source is outside the deployment layout');
    }
    const stat = await fs.lstat(backup.backupPath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Service backup must be a regular file');
    const contents = await fs.readFile(backup.backupPath, 'utf8');
    if (sha256(contents) !== backup.sha256) throw new Error('Service backup SHA-256 does not match metadata');
    return { ...backup, contents };
  }

  async function stop() {
    if (layout.kind === 'systemd') {
      await settleSystemdJob(['stop', UNIT_NAME], stopState);
      return;
    }
    const result = run('launchctl', ['bootout', serviceTarget]);
    if (result.code !== 0 && !/could not find|no such process|not loaded/i.test(result.stderr)) {
      const detail = result.stderr.trim() || `exit ${result.code}`;
      throw new Error(`launchctl bootout failed (${result.code}): ${detail}`);
    }
  }

  /** @param {string} contents */
  async function install(contents) {
    if (!isDeploymentOwnedDefinition(contents)) throw new Error('Refusing to install an unowned deployment service definition');
    await atomicWrite(layout.serviceFile, contents, 0o644);
    if (layout.kind === 'systemd') {
      checked('systemctl', ['daemon-reload']);
      checked('systemctl', ['enable', UNIT_NAME]);
    }
  }

  async function start() {
    if (layout.kind === 'systemd') checked('systemctl', ['start', UNIT_NAME]);
    else checked('launchctl', ['bootstrap', domain, layout.serviceFile]);
  }

  async function restart() {
    if (layout.kind === 'systemd') {
      await settleSystemdJob(['restart', UNIT_NAME], restartState);
      return;
    }
    checked('launchctl', ['kickstart', '-k', serviceTarget]);
  }

  /**
   * `{ ok: false }` is unreadable; otherwise `pid` is the unit's MainPID, with
   * zero meaning no process. Callers must not read zero as a fresh process.
   * @returns {Promise<{ ok: false } | { ok: true, pid: number }>}
   */
  async function mainPid() {
    if (layout.kind !== 'systemd') return { ok: true, pid: 0 };
    const result = run('systemctl', ['show', '-p', 'MainPID', '--value', UNIT_NAME], { timeoutMs: 3_000 });
    if (result.code !== 0) return { ok: false };
    const pid = Number(result.stdout.trim());
    if (!Number.isInteger(pid) || pid < 0) return { ok: false };
    return { ok: true, pid };
  }

  async function removeOwnedDefinition() {
    if (!await exists(layout.serviceFile)) return { removed: false };
    const contents = await readRegularDefinition();
    if (!isDeploymentOwnedDefinition(contents)) {
      throw new Error(`Service definition is not deployment-owned: ${layout.serviceFile}`);
    }
    if (layout.kind === 'systemd') checked('systemctl', ['disable', UNIT_NAME]);
    await fs.rm(layout.serviceFile);
    if (layout.kind === 'systemd') checked('systemctl', ['daemon-reload']);
    return { removed: true };
  }

  /** @param {any} backup */
  async function restore(backup) {
    if (!backup) {
      if (await exists(layout.serviceFile)) await fs.rm(layout.serviceFile);
      if (layout.kind === 'systemd') checked('systemctl', ['daemon-reload']);
      return { restored: false };
    }
    const valid = backup.contents && sha256(backup.contents) === backup.sha256
      ? backup
      : await validateBackup(backup);
    await atomicWrite(valid.source, valid.contents, 0o644);
    if (layout.kind === 'systemd') checked('systemctl', ['daemon-reload']);
    if (valid.wasRunning) {
      if (layout.kind === 'systemd') checked('systemctl', ['start', UNIT_NAME]);
      else checked('launchctl', ['bootstrap', domain, valid.source]);
    }
    return { restored: true, running: valid.wasRunning };
  }

  function logs({ lines = 100, follow = true } = {}) {
    const args = layout.kind === 'systemd'
      ? ['--unit', UNIT_NAME, '--lines', String(lines), follow ? '--follow' : '--no-pager']
      : ['-n', String(lines), ...(follow ? ['-f'] : []), layout.logFile];
    const command = layout.kind === 'systemd' ? 'journalctl' : 'tail';
    const result = run(command, args, { stdio: 'inherit' });
    return { code: result.code };
  }

  return {
    validateDefinition,
    backupExisting,
    validateBackup,
    stop,
    install,
    removeOwnedDefinition,
    restore,
    start,
    restart,
    status,
    logs,
    mainPid,
  };
}
