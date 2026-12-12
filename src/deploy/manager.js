import { spawnSync } from 'node:child_process';
import { existsSync as defaultExistsSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { loadConfig as defaultLoadConfig } from '../config.js';
import {
  DEPLOYMENT_SCHEMA_VERSION,
  assertSafeRootRemoval as defaultAssertSafeRootRemoval,
  assertMutationAllowed,
  readDeployment as defaultReadDeployment,
  validateInstallConfig,
  writeDeployment as defaultWriteDeployment,
} from './layout.js';
import { createGitReleaseStore, validateRemoteUrl, validateRequestedRef } from './git-releases.js';
import {
  ServiceStateUnknownError,
  createDeployServiceAdapter,
  isDeploymentOwnedDefinition,
  renderLaunchAgent,
  renderSystemdService,
} from './service.js';
import {
  chooseLauncherPath as defaultChooseLauncherPath,
  discoverBootstrap as defaultDiscoverBootstrap,
  handoffLauncher as defaultHandoffLauncher,
  LAUNCHER_OWNER,
  removeOwnedLauncher as defaultRemoveOwnedLauncher,
  resolveNpmRestore as defaultResolveNpmRestore,
  restoreGlobalNpm as defaultRestoreGlobalNpm,
} from './launcher.js';

export const TEST_TIMEOUT_MS = 120_000;
// The whole candidate suite, not one test. `node --test` is run serially below,
// so this has to cover every file end to end on the machine being deployed to —
// which is typically the smallest host in the fleet. The old budget was one
// test's timeout plus 30s, and a suite that legitimately runs longer than that
// was killed part way, surfacing as a score of files failing with "Promise
// resolution is still pending but the event loop has already resolved" while
// the failure count stayed at zero: a torn-down runner, not a broken release.
export const SUITE_TIMEOUT_MS = 30 * 60_000;
export const HEALTH_ATTEMPTS = 20;
export const HEALTH_INTERVAL_MS = 1_000;
const HEALTH_DEADLINE_MS = 45_000;
const HEALTH_PROBE_TIMEOUT_MS = 5_000;
// The calibrated cap for the candidate suite. These are the values measured on
// the production-shaped host; a deploy can override either one for its own run
// through the environment variables below without editing the release.
export const CANDIDATE_MEMORY_MAX = '800M';
export const CANDIDATE_SWAP_MAX = '512M';
export const CANDIDATE_CPU_WEIGHT = 20;
export const CANDIDATE_OOM_SCORE_ADJ = 500;
export const CANDIDATE_NICE = 19;
const CANDIDATE_LIMIT = /^\d+[KMG]?$/;
const CANDIDATE_MEMORY_MAX_ENV = 'TEAMCLAUDE_DEPLOY_TEST_MEMORY_MAX';
const CANDIDATE_SWAP_MAX_ENV = 'TEAMCLAUDE_DEPLOY_TEST_SWAP_MAX';

/**
 * @param {string} command
 * @param {string[]} argv
 * @param {any} [options]
 */
function defaultRun(command, argv, { cwd, timeoutMs = 30_000, stdio = 'pipe', env, killSignal } = {}) {
  const result = spawnSync(command, argv, { cwd, encoding: 'utf8', timeout: timeoutMs, stdio, env, killSignal });
  return {
    code: result.status ?? 1,
    stdout: result.stdout || '',
    stderr: result.stderr || result.error?.message || '',
    // spawnSync only kills its direct child; the caller uses this to take down
    // a systemd scope whose processes outlive it.
    timedOut: /** @type {any} */ (result.error)?.code === 'ETIMEDOUT',
  };
}

/** @param {any} result */
function commandFailed(result) {
  return !result || (result.code ?? result.status) !== 0;
}

/**
 * The status payload the proxy writes for a healthy server. The exit code of
 * the `status` CLI is not enough: a JSON 401 renders as an empty display and
 * still exits 0.
 * @param {any} payload
 */
function isReadyStatus(payload) {
  return Boolean(payload) && typeof payload === 'object'
    && Array.isArray(payload.accounts)
    && Boolean(payload.server) && typeof payload.server === 'object'
    && Number.isInteger(payload.server.pid);
}

/**
 * The credential the status endpoint needs: the shared key when set, otherwise
 * the first usable full-scope client key. Never logged.
 * @param {any} proxy
 * @returns {string | null}
 */
function deployStatusKey(proxy) {
  if (typeof proxy?.apiKey === 'string' && proxy.apiKey) return proxy.apiKey;
  const entries = Array.isArray(proxy?.clientKeys) ? proxy.clientKeys : [];
  for (const entry of entries) {
    if (typeof entry?.name !== 'string' || !entry.name.trim()) continue;
    if (typeof entry.key !== 'string' || !entry.key) continue;
    // Absent scope is full, the same reading the server's auth gate uses.
    if (entry.scope === undefined || entry.scope === 'full') return entry.key;
  }
  return null;
}

/**
 * @param {any} config
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<number | null>} the `server.pid` of a healthy payload
 */
async function probeProxyHealth(config, fetchImpl = fetch) {
  const proxy = config?.proxy;
  const port = Number(proxy?.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  // Dial where the unit binds. A wildcard is not an address; loopback is.
  const configured = typeof proxy?.host === 'string' && proxy.host ? proxy.host : '127.0.0.1';
  const host = configured === '0.0.0.0' || configured === '::' ? '127.0.0.1' : configured;
  const authority = host.includes(':') ? `[${host}]` : host;
  const key = deployStatusKey(proxy);
  /** @type {Record<string, string>} */
  const headers = {};
  if (key) headers['x-api-key'] = key;
  try {
    const response = await fetchImpl(`http://${authority}:${port}/teamclaude/status`, {
      headers,
      // The readiness answer must come from the listener we configured, not
      // a redirect to another host.
      redirect: 'error',
      signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const payload = await response.json();
    return isReadyStatus(payload) ? payload.server.pid : null;
  } catch {
    return null;
  }
}

/** @param {any} error */
function isUnknownServiceState(error) {
  return error?.code === 'SERVICE_STATE_UNKNOWN';
}

/**
 * An unknown systemd state must not start a rollback: the original job may
 * still complete, and changing the links under it would make it worse.
 * @param {any} error
 */
function unknownStateFailure(error) {
  return new Error(
    `${error.message}. The release links were left as they are (not rolled back automatically). ` +
    'Check the service with `systemctl status teamclaude`, then either run `systemctl restart teamclaude` or ' +
    'restore the previous links and restart as described in docs/deployment.md.',
    { cause: error },
  );
}

/**
 * @param {string} parent
 * @param {string} child
 */
function below(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel));
}

/** @param {any} backup */
function publicBackup(backup) {
  if (!backup) return null;
  const { source, backupPath, sha256, wasRunning, restoreOnUninstall } = backup;
  return { source, backupPath, sha256, wasRunning, restoreOnUninstall };
}

/** @param {{ layout: any, nodePath: string }} options */
function defaultRenderService({ layout, nodePath }) {
  return layout.kind === 'systemd'
    ? renderSystemdService({ layout, nodePath })
    : renderLaunchAgent({ layout, nodePath });
}

/** @param {any} [dependencies] */
export function createDeployManager(dependencies = {}) {
  const layout = dependencies.layout;
  if (!layout) throw new Error('A deployment layout is required');
  const run = dependencies.run || defaultRun;
  const store = dependencies.store || createGitReleaseStore({ layout, run });
  const service = dependencies.service || createDeployServiceAdapter({ layout, run });
  const loadConfig = dependencies.loadConfig || defaultLoadConfig;
  const readDeployment = dependencies.readDeployment || defaultReadDeployment;
  const writeDeployment = dependencies.writeDeployment || defaultWriteDeployment;
  const discoverBootstrap = dependencies.discoverBootstrap || defaultDiscoverBootstrap;
  const chooseLauncherPath = dependencies.chooseLauncherPath || defaultChooseLauncherPath;
  const handoffLauncher = dependencies.handoffLauncher || defaultHandoffLauncher;
  const fs = dependencies.fs || fsPromises;
  const validateUninstallLayout = dependencies.validateUninstallLayout || defaultAssertSafeRootRemoval;
  const assertSafeRootRemoval = dependencies.assertSafeRootRemoval || defaultAssertSafeRootRemoval;
  const readServiceDefinition = dependencies.readServiceDefinition || (async () => {
    const before = await fs.lstat(layout.serviceFile);
    if (!before.isFile() || before.isSymbolicLink()) {
      throw new Error(`Service definition must be a regular file: ${layout.serviceFile}`);
    }
    const contents = await fs.readFile(layout.serviceFile, 'utf8');
    const after = await fs.lstat(layout.serviceFile);
    if (!after.isFile() || after.isSymbolicLink() || before.dev !== after.dev || before.ino !== after.ino) {
      throw new Error(`Service definition changed during inspection: ${layout.serviceFile}`);
    }
    return contents;
  });
  const resolveNpmRestore = dependencies.resolveNpmRestore || defaultResolveNpmRestore;
  const restoreGlobalNpm = dependencies.restoreGlobalNpm || defaultRestoreGlobalNpm;
  const removeOwnedLauncher = dependencies.removeOwnedLauncher || defaultRemoveOwnedLauncher;
  const removeDeploymentRoot = dependencies.removeDeploymentRoot
    || (() => fs.rm(layout.root, { recursive: true, force: false }));
  const verifyRestoredCommand = dependencies.verifyRestoredCommand || (async (/** @type {any} */ resolved) => {
    const result = run(resolved.nodePath, [resolved.commandPath, 'version']);
    if (commandFailed(result)) throw new Error(`Restored command failed verification: ${resolved.commandPath} version`);
  });
  const validateLauncher = dependencies.validateLauncher || (async (/** @type {string} */ path) => {
    try {
      const stat = await fs.lstat(path);
      if (stat.isSymbolicLink()) return { exists: true, owned: false, symlink: true };
      if (!stat.isFile()) return { exists: true, owned: false, symlink: false };
      const contents = await fs.readFile(path, 'utf8');
      return { exists: true, owned: contents.includes(`TeamClaude-Owner: ${LAUNCHER_OWNER}`), symlink: false };
    } catch (/** @type {any} */ error) {
      if (error.code === 'ENOENT') return { exists: false, owned: false, symlink: false };
      throw error;
    }
  });
  const stageLauncher = dependencies.stageLauncher || (async (/** @type {string} */ launcherPath) => {
    const directory = await fs.mkdtemp(join(tmpdir(), 'teamclaude-uninstall-'));
    const path = join(directory, 'teamclaude');
    await fs.copyFile(launcherPath, path);
    await fs.chmod(path, 0o700);
    return { path };
  });
  const restoreStagedLauncher = dependencies.restoreStagedLauncher || (async (/** @type {{ path: string }} */ staged, /** @type {string} */ launcherPath) => {
    await fs.mkdir(dirname(launcherPath), { recursive: true, mode: 0o755 });
    await fs.copyFile(staged.path, launcherPath);
    await fs.chmod(launcherPath, 0o755);
  });
  const cleanupStagedLauncher = dependencies.cleanupStagedLauncher || (async (/** @type {any} */ staged) => {
    if (staged?.path) await fs.rm(dirname(staged.path), { recursive: true, force: true });
  });
  const renderService = dependencies.renderService || defaultRenderService;
  const sleep = dependencies.sleep || ((/** @type {number} */ milliseconds) => new Promise(resolvePromise => setTimeout(resolvePromise, milliseconds)));
  const now = dependencies.now || (() => new Date());
  const onStage = dependencies.onStage || (() => {});
  const uid = dependencies.uid ?? process.getuid?.();
  const processEnv = dependencies.processEnv || process.env;
  const exists = dependencies.existsSync || defaultExistsSync;
  const candidateBaseDir = dependencies.candidateBaseDir
    || (layout.platform === 'darwin' ? tmpdir() : '/var/tmp');
  const warn = dependencies.warn || ((/** @type {string} */ message) => console.warn(message));
  const log = dependencies.log || ((/** @type {string} */ message) => console.log(message));

  /** @param {string} name */
  function commandOnPath(name) {
    const pathValue = processEnv.PATH || '';
    return pathValue.split(':').some((/** @type {string} */ directory) => (
      directory !== '' && exists(join(directory, name))
    ));
  }

  /**
   * @param {string} variable
   * @param {string} fallback
   * @param {{ allowZero?: boolean }} [options]
   */
  function candidateLimit(variable, fallback, { allowZero = false } = {}) {
    const value = processEnv[variable];
    if (value === undefined || value === '') return fallback;
    // MemoryMax=0 is rejected by systemd 249; zero is meaningful only for swap.
    if (!CANDIDATE_LIMIT.test(value) || (!allowZero && /^0+[KMG]?$/.test(value))) {
      warn(`teamclaude deploy: ignoring invalid ${variable}=${value}; using ${fallback}`);
      return fallback;
    }
    return value;
  }

  // A root Linux host with a working system manager can put the whole test tree
  // in one capped cgroup; without that, the best we can do is deprioritise it.
  function candidateManager() {
    if (layout.platform !== 'linux' || uid !== 0) return null;
    if (!exists('/run/systemd/system')) return null;
    const result = run('systemctl', ['is-system-running'], { timeoutMs: 5_000, env: processEnv });
    const state = String(result?.stdout ?? '').trim();
    return state === 'running' || state === 'degraded' ? state : null;
  }

  /** @param {{ path: string }} target */
  function candidateTestArgv(target) {
    const argv = ['--test', '--test-concurrency=1', `--test-timeout=${TEST_TIMEOUT_MS}`];
    if (exists(join(target.path, 'test-helpers', 'isolate-env.js'))) {
      argv.push('--import', './test-helpers/isolate-env.js');
    }
    return argv;
  }

  /**
   * The environment is built, not inherited: a candidate suite must not see the
   * deploy process's NODE_OPTIONS or its real HOME/config, or it can write to the
   * live installation's state while that installation is still serving.
   * @param {string} home
   * @returns {Record<string, string>}
   */
  function candidateEnv(home) {
    return {
      PATH: processEnv.PATH || '/usr/local/bin:/usr/bin:/bin',
      LANG: processEnv.LANG || 'C',
      LC_ALL: processEnv.LC_ALL || 'C',
      HOME: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
      XDG_STATE_HOME: join(home, '.local', 'state'),
      XDG_CACHE_HOME: join(home, '.cache'),
      TMPDIR: home,
    };
  }

  /** @param {string} output @returns {Record<string, string>} */
  function parseSystemdState(output) {
    /** @type {Record<string, string>} */
    const values = {};
    for (const line of output.split('\n')) {
      const separator = line.indexOf('=');
      if (separator > 0) values[line.slice(0, separator)] = line.slice(separator + 1);
    }
    return values;
  }

  /**
   * A scope is not a child of systemd-run, so a timeout or an early runner
   * death has to stop it through the manager. A missing scope answers with
   * `inactive` and no job; a failed probe says nothing and is retried. The kill
   * is retried on every round while the scope still exists.
   * @param {string} unit
   * @returns {Promise<{ verified: boolean, detail: string }>}
   */
  async function stopCandidateScope(unit) {
    const deadline = Date.now() + 15_000;
    /** @type {Record<string, string>} */
    let state = {};
    let lastError = '';
    for (let attempt = 0; attempt < 15 && Date.now() < deadline; attempt += 1) {
      const shown = run('systemctl', ['show', '-p', 'ActiveState,SubState,Job', unit], { timeoutMs: 2_000 });
      if (shown.code === 0) {
        state = parseSystemdState(String(shown.stdout ?? ''));
        const gone = !state.Job
          && (state.ActiveState === undefined || state.ActiveState === ''
            || state.ActiveState === 'inactive' || state.ActiveState === 'failed');
        if (gone) return { verified: true, detail: 'inactive' };
      } else {
        lastError = String(shown.stderr || shown.stdout || `exit ${shown.code}`).trim();
      }
      const killed = run('systemctl', ['kill', '--signal=KILL', unit], { timeoutMs: 10_000 });
      if (killed.code !== 0) {
        lastError = String(killed.stderr || killed.stdout || `exit ${killed.code}`).trim();
      }
      if (attempt < 14 && Date.now() < deadline) await sleep(1_000);
    }
    const detail = state.ActiveState
      ? `${state.ActiveState}/${state.SubState || 'unknown'}${state.Job ? ', job pending' : ''}`
      : (lastError || 'no successful status probe');
    return { verified: false, detail };
  }

  const runCandidateTests = dependencies.runCandidateTests || (async (/** @type {{ path: string }} */ candidate, /** @type {string} */ nodePath) => {
    // Serially. `node --test` defaults to one worker per core and each worker is
    // a full node process; on a small VPS running the live proxy that overcommits
    // memory and the OOM killer starts choosing victims — including, observed on
    // a 1GB host, the teamclaude service this deploy is supposed to be updating
    // safely. A deploy must not be able to take down the thing it is deploying,
    // so the verification step gives up wall-clock time to stay within the
    // machine it runs on.
    // mkdtemp owns the directory exclusively: a timestamp alone would let two
    // runs, or a leftover directory, share one home.
    const home = await fs.mkdtemp(join(candidateBaseDir, 'teamclaude-candidate-'));
    /** @type {{ verified: boolean, detail: string }} */
    let teardown = { verified: true, detail: 'not managed' };
    try {
      await fs.chmod(home, 0o700);
      const argv = candidateTestArgv(candidate);
      // systemd 249 names the scope <unit>.scope and expands a bare name passed
      // to systemctl to .service, so both the launch and the kill use the full
      // name.
      const unit = `${basename(home)}.scope`;
      const managed = candidateManager();
      let command;
      let commandArgv;
      if (managed) {
        const memoryMax = candidateLimit(CANDIDATE_MEMORY_MAX_ENV, CANDIDATE_MEMORY_MAX);
        const swapMax = candidateLimit(CANDIDATE_SWAP_MAX_ENV, CANDIDATE_SWAP_MAX, { allowZero: true });
        command = 'systemd-run';
        commandArgv = [
          '--scope', '--quiet', '--collect', `--unit=${unit}`,
          '-p', `MemoryMax=${memoryMax}`, '-p', `MemorySwapMax=${swapMax}`, '-p', `CPUWeight=${CANDIDATE_CPU_WEIGHT}`,
          '--', 'choom', '-n', String(CANDIDATE_OOM_SCORE_ADJ), '--', 'nice', '-n', String(CANDIDATE_NICE),
          nodePath, ...argv,
        ];
        log(`teamclaude deploy: running candidate tests in a systemd scope (${unit}, MemoryMax=${memoryMax}, MemorySwapMax=${swapMax})`);
      } else if (layout.platform === 'linux' && commandOnPath('choom')) {
        command = 'choom';
        commandArgv = ['-n', String(CANDIDATE_OOM_SCORE_ADJ), '--', 'nice', '-n', String(CANDIDATE_NICE), nodePath, ...argv];
        log('teamclaude deploy: running candidate tests with choom and nice');
      } else {
        command = 'nice';
        commandArgv = ['-n', String(CANDIDATE_NICE), nodePath, ...argv];
        log('teamclaude deploy: running candidate tests with nice only');
      }
      /** @type {any} */
      let result;
      /** @type {any} */
      let runError = null;
      try {
        result = run(command, commandArgv, {
          cwd: candidate.path,
          timeoutMs: SUITE_TIMEOUT_MS,
          stdio: 'inherit',
          env: candidateEnv(home),
          // A preload can install a SIGTERM handler and keep the runner alive past
          // the deadline; kill it outright. A timeout is a failure even when the
          // runner afterwards reports exit code 0.
          killSignal: 'SIGKILL',
        });
      } catch (/** @type {any} */ error) {
        runError = error;
      } finally {
        // The launcher can exit while workers it started are still alive (an
        // OOM-killed runner is the common case), and a throwing runner must not
        // skip cleanup. Tear the scope down on every outcome.
        if (managed) teardown = await stopCandidateScope(unit);
      }
      if (!teardown.verified) {
        const outcome = runError ? `the runner failed: ${runError.message}`
          : result?.timedOut ? 'the runner timed out'
            : commandFailed(result) ? `the runner exited ${result?.code ?? result?.status ?? 'unknown'}`
              : 'the runner exited 0';
        throw new Error(
          `candidate test scope ${unit} could not be verified stopped (${teardown.detail}); ` +
          `the temporary home was kept at ${home} (${outcome})`,
        );
      }
      if (runError) throw runError;
      if (result?.timedOut) throw new Error('candidate tests timed out');
      if (commandFailed(result)) throw new Error(`candidate tests exited ${result?.code ?? result?.status ?? 'unknown'}`);
    } finally {
      if (teardown.verified) await fs.rm(home, { recursive: true, force: true });
    }
  });

  // Read the config the unit was installed with: this CLI may run with another
  // HOME or TEAMCLAUDE_CONFIG than the service does.
  const readHealthConfig = dependencies.readHealthConfig || (async (/** @type {any} */ metadata) => (
    JSON.parse(await fs.readFile(metadata.configPath, 'utf8'))
  ));
  const probeFetch = dependencies.fetch || fetch;
  const checkHealth = dependencies.checkHealth || (async (/** @type {any} */ metadata) => {
    try {
      return await probeProxyHealth(await readHealthConfig(metadata), probeFetch);
    } catch {
      return false;
    }
  });

  /** @param {{ remoteUrl: string, ref: string }} request */
  async function preflight({ remoteUrl, ref }) {
    onStage('preflight');
    if (layout.platform !== 'linux' && layout.platform !== 'darwin') {
      throw new Error(`teamclaude deploy supports Linux and macOS, not ${layout.platform}`);
    }
    assertMutationAllowed(layout, { uid });
    if (below(layout.root, layout.configPath)) {
      throw new Error(`TeamClaude config cannot be stored inside the deployment root: ${layout.configPath}`);
    }
    validateRemoteUrl(remoteUrl);
    validateRequestedRef(ref);
    const config = await loadConfig();
    const eligible = validateInstallConfig(config);
    if (!eligible.ok) throw new Error(`TeamClaude config is not deployable: ${eligible.reason}`);
    const bootstrap = discoverBootstrap();
    const git = run('git', ['--version'], { timeoutMs: 5_000 });
    if (commandFailed(git)) throw new Error('Git is required for teamclaude deploy install');
    return { config, bootstrap };
  }

  /**
   * The baseline read is retried; if it stays unreadable the caller refuses
   * before touching the release links.
   */
  async function baselineMainPid() {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const state = await service.mainPid();
      if (state?.ok === true) return state.pid;
      if (attempt < 3) await sleep(1_000);
    }
    throw new Error(
      'cannot read the running teamclaude service MainPID; refusing to restart and leaving the release links unchanged',
    );
  }

  /**
   * @param {any} metadata
   * @param {number|null} [previousMainPid]
   */
  async function waitForHealth(metadata, previousMainPid = null) {
    const deadline = Date.now() + HEALTH_DEADLINE_MS;
    let lastIdentityUnknown = false;
    for (let attempt = 1; attempt <= HEALTH_ATTEMPTS && Date.now() < deadline; attempt += 1) {
      const serviceState = await service.status();
      lastIdentityUnknown = false;
      if (serviceState.running) {
        const httpPid = await checkHealth(metadata);
        if (httpPid) {
          if (layout.platform !== 'linux') {
            // launchd identity is parked with macOS; the HTTP answer is enough.
            return serviceState;
          }
          const state = await service.mainPid();
          if (state?.ok !== true || !Number.isInteger(state.pid) || state.pid <= 0) {
            // The service answers but its process cannot be identified.
            lastIdentityUnknown = true;
          } else if (state.pid !== previousMainPid && state.pid === httpPid) {
            return serviceState;
          }
        }
      }
      if (attempt < HEALTH_ATTEMPTS && Date.now() < deadline) await sleep(HEALTH_INTERVAL_MS);
    }
    if (lastIdentityUnknown) {
      throw new ServiceStateUnknownError(
        `deployment is answering HTTP but its MainPID cannot be read after ${HEALTH_ATTEMPTS} attempts; state unknown`,
      );
    }
    throw new Error(`deployment did not become healthy after ${HEALTH_ATTEMPTS} attempts`);
  }

  async function requireMetadata({ mutation = true } = {}) {
    const metadata = await readDeployment(layout);
    if (!metadata) {
      throw new Error('Git deployment is not installed. Run: teamclaude deploy install <git-url>');
    }
    if (mutation) assertMutationAllowed(layout, { uid });
    return metadata;
  }

  /**
   * @param {any} candidateError
   * @param {any} rollbackError
   */
  function rollbackAggregate(candidateError, rollbackError) {
    const logCommand = layout.kind === 'systemd'
      ? 'teamclaude deploy logs --no-follow'
      : `tail -n 100 ${layout.logFile}`;
    return new AggregateError(
      [candidateError, rollbackError],
      `Candidate deployment failed: ${candidateError.message}. Rollback also failed: ${rollbackError.message}. Inspect logs with: ${logCommand}`,
    );
  }

  /**
   * @param {any} selection
   * @param {any} metadata
   * @param {any} candidateError
   */
  async function restoreRuntime(selection, metadata, candidateError) {
    try {
      await store.restoreSelection(selection);
      // A restore is already the recovery path: an unreadable baseline cannot
      // prove the old process changed, so health must at least match the
      // readable MainPID to the HTTP pid (or report unknown state).
      const baseline = await service.mainPid();
      const previousMainPid = baseline?.ok === true ? baseline.pid : null;
      await service.restart();
      await waitForHealth(metadata, previousMainPid);
    } catch (rollbackError) {
      if (isUnknownServiceState(rollbackError)) throw unknownStateFailure(rollbackError);
      throw rollbackAggregate(candidateError, rollbackError);
    }
    throw candidateError;
  }

  /** @param {{ remoteUrl: string, ref?: string }} request */
  async function install({ remoteUrl, ref = 'master' }) {
    const { bootstrap } = await preflight({ remoteUrl, ref });
    const existingMetadata = await readDeployment(layout);
    if (existingMetadata && existingMetadata.remoteUrl !== remoteUrl) {
      throw new Error(`Deployment already uses a different remote: ${existingMetadata.remoteUrl}`);
    }
    const repository = await store.ensureRepository(remoteUrl);
    await store.fetch();
    const commit = await store.resolveRef(ref);
    const originalSelection = await store.readSelection();
    const currentRelease = originalSelection.current
      ? await store.describeRelease(originalSelection.current)
      : null;
    const candidate = currentRelease?.commit === commit
      ? currentRelease
      : await store.createCandidate(commit);
    await runCandidateTests(candidate, bootstrap.nodePath);

    const definition = renderService({ layout, nodePath: bootstrap.nodePath });
    await service.validateDefinition(definition);
    const serviceBackup = await service.backupExisting();
    const adopted = !existingMetadata && !repository.cloned && Boolean(originalSelection.current);
    const launcherSelection = existingMetadata
      ? { path: existingMetadata.launcherPath, pathInstruction: null }
      : chooseLauncherPath({ layout });
    const provisionalMetadata = {
      schemaVersion: DEPLOYMENT_SCHEMA_VERSION,
      remoteUrl,
      requestedRef: ref,
      nodePath: bootstrap.nodePath,
      launcherPath: launcherSelection.path,
      configPath: layout.configPath,
      serviceKind: layout.kind,
      installedAt: existingMetadata?.installedAt || now().toISOString(),
      npmCleanupPending: false,
      npmRestore: existingMetadata?.npmRestore || {
        packageName: '@karpeleslab/teamclaude', version: null, npmPath: bootstrap.npmPath,
      },
      serviceBackup: existingMetadata?.serviceBackup ?? publicBackup(serviceBackup),
    };
    let serviceTakeoverAttempted = false;
    let candidateActivated = false;
    let handoff;
    try {
      if (serviceBackup) {
        serviceTakeoverAttempted = true;
        await service.stop();
      }
      if (candidate.path !== originalSelection.current) {
        await store.activate(candidate.path);
        candidateActivated = true;
      }
      serviceTakeoverAttempted = true;
      await service.install(definition);
      await service.start();
      await waitForHealth(provisionalMetadata);
      handoff = await handoffLauncher({
        bootstrap: adopted ? { ...bootstrap, installKind: 'git', packageVersion: null } : bootstrap,
        launcherPath: launcherSelection.path,
        entryPath: join(layout.current, 'src', 'index.js'),
      });
    } catch (/** @type {any} */ candidateError) {
      if (isUnknownServiceState(candidateError)) throw unknownStateFailure(candidateError);
      if (!serviceTakeoverAttempted && !candidateActivated) throw candidateError;
      /** @type {any[]} */
      const rollbackErrors = [];
      if (serviceTakeoverAttempted) {
        try {
          await service.restore(serviceBackup);
        } catch (/** @type {any} */ error) {
          rollbackErrors.push(error);
        }
      }
      if (candidateActivated) {
        try {
          await store.restoreSelection(originalSelection);
        } catch (/** @type {any} */ error) {
          rollbackErrors.push(error);
        }
      }
      if (rollbackErrors.length === 0) {
        try {
          await waitForHealth(provisionalMetadata);
        } catch (/** @type {any} */ error) {
          rollbackErrors.push(error);
        }
      }
      if (rollbackErrors.length > 0) {
        const logCommand = layout.kind === 'systemd'
          ? 'teamclaude deploy logs --no-follow'
          : `tail -n 100 ${layout.logFile}`;
        const detail = rollbackErrors.map(error => error.message).join('; ');
        throw new AggregateError(
          [candidateError, ...rollbackErrors],
          `Candidate deployment failed: ${candidateError.message}. Rollback also failed: ${detail}. Inspect logs with: ${logCommand}`,
        );
      }
      throw candidateError;
    }
    const metadata = {
      ...provisionalMetadata,
      launcherPath: handoff.launcherPath,
      npmCleanupPending: handoff.npmCleanupPending,
      npmRestore: existingMetadata?.npmRestore || handoff.npmRestore,
    };
    await writeDeployment(layout, metadata);
    const partial = Boolean(handoff.npmCleanupPending);
    return {
      ok: !partial,
      partial,
      requestedRef: ref,
      commit,
      releasePath: candidate.path,
      launcherPath: handoff.launcherPath,
      npmCleanupPending: handoff.npmCleanupPending,
      npmRestore: metadata.npmRestore,
      serviceBackup: metadata.serviceBackup,
      ...(handoff.warning ? { warning: handoff.warning } : {}),
    };
  }

  /** @returns {Promise<any>} */
  async function deployRef(/** @type {{ ref: string }} */ { ref }) {
    const metadata = await requireMetadata();
    validateRequestedRef(ref);
    await store.ensureRepository(metadata.remoteUrl);
    await store.fetch();
    const commit = await store.resolveRef(ref);
    const candidate = await store.createCandidate(commit);
    await runCandidateTests(candidate, metadata.nodePath);
    const originalSelection = await store.readSelection();
    const previousMainPid = await baselineMainPid();
    await store.activate(candidate.path);
    try {
      await service.restart();
      await waitForHealth(metadata, previousMainPid);
    } catch (/** @type {any} */ candidateError) {
      if (isUnknownServiceState(candidateError)) throw unknownStateFailure(candidateError);
      return restoreRuntime(originalSelection, metadata, candidateError);
    }
    await writeDeployment(layout, { ...metadata, requestedRef: ref });
    return {
      ok: true,
      requestedRef: ref,
      commit,
      releasePath: candidate.path,
      previous: originalSelection.current,
    };
  }

  /** @returns {Promise<any>} */
  async function rollback() {
    const metadata = await requireMetadata();
    const originalSelection = await store.readSelection();
    const previousMainPid = await baselineMainPid();
    const selection = await store.swapForRollback();
    try {
      await service.restart();
      await waitForHealth(metadata, previousMainPid);
    } catch (/** @type {any} */ candidateError) {
      if (isUnknownServiceState(candidateError)) throw unknownStateFailure(candidateError);
      return restoreRuntime(originalSelection, metadata, candidateError);
    }
    return { ok: true, current: selection.current, previous: selection.previous };
  }

  async function restart() {
    const metadata = await requireMetadata();
    try {
      const previousMainPid = await baselineMainPid();
      await service.restart();
      await waitForHealth(metadata, previousMainPid);
    } catch (/** @type {any} */ error) {
      if (isUnknownServiceState(error)) throw unknownStateFailure(error);
      throw error;
    }
    return { ok: true };
  }

  async function logs({ lines = 100, follow = true } = {}) {
    if (!Number.isInteger(lines) || lines < 1 || lines > 100_000) {
      throw new Error('logs lines must be an integer from 1 to 100000');
    }
    await requireMetadata({ mutation: false });
    const result = await service.logs({ lines, follow });
    return { ok: result.code === 0, code: result.code };
  }

  async function status() {
    const metadata = await readDeployment(layout);
    if (!metadata) {
      return { installed: false, platform: layout.platform, root: layout.root, detail: 'not installed' };
    }
    const selection = await store.readSelection();
    const [current, previous, serviceState] = await Promise.all([
      selection.current ? store.describeRelease(selection.current) : null,
      selection.previous ? store.describeRelease(selection.previous) : null,
      service.status(),
    ]);
    return {
      schemaVersion: metadata.schemaVersion,
      platform: layout.platform,
      root: layout.root,
      remoteUrl: metadata.remoteUrl,
      requestedRef: metadata.requestedRef,
      current,
      previous,
      service: serviceState,
      nodePath: metadata.nodePath,
      launcherPath: metadata.launcherPath,
      configPath: metadata.configPath,
      npmCleanupPending: metadata.npmCleanupPending,
      npmRestore: metadata.npmRestore,
      serviceBackup: metadata.serviceBackup,
    };
  }

  /** @param {any} [options] */
  async function uninstall({ restoreNpm } = {}) {
    if (typeof restoreNpm !== 'boolean') {
      throw new Error('uninstall restoreNpm must be an explicit boolean');
    }
    const metadata = await requireMetadata();
    await validateUninstallLayout(layout, metadata);
    await store.readSelection();
    const deploymentDefinition = await readServiceDefinition();
    if (!isDeploymentOwnedDefinition(deploymentDefinition)) {
      throw new Error(`Service definition is not deployment-owned: ${layout.serviceFile}`);
    }
    const validBackup = metadata.serviceBackup
      ? await service.validateBackup(metadata.serviceBackup)
      : null;
    const launcherState = await validateLauncher(metadata.launcherPath);
    if (launcherState.exists && !launcherState.owned && restoreNpm) {
      throw new Error(`Refusing to overwrite a launcher that is not deployment-owned: ${metadata.launcherPath}`);
    }

    let resolvedNpm = null;
    if (restoreNpm) {
      resolvedNpm = await resolveNpmRestore({
        npmRestore: metadata.npmRestore,
        nodePath: metadata.nodePath,
        run,
      });
      const commandState = resolvedNpm.commandPath === metadata.launcherPath
        ? launcherState
        : await validateLauncher(resolvedNpm.commandPath);
      if (commandState.exists && !commandState.owned) {
        throw new Error(`Refusing to overwrite a non-deployment command: ${resolvedNpm.commandPath}`);
      }
      if (!launcherState.exists || !launcherState.owned || launcherState.symlink) {
        throw new Error(`A regular deployment-owned launcher is required for safe npm restoration: ${metadata.launcherPath}`);
      }
    }

    const stagedLauncher = launcherState.exists && launcherState.owned
      ? await stageLauncher(metadata.launcherPath)
      : null;
    let npmRestored = false;
    if (restoreNpm) {
      try {
        await restoreGlobalNpm(resolvedNpm, { run });
        npmRestored = true;
      } catch (/** @type {any} */ error) {
        if (stagedLauncher) await restoreStagedLauncher(stagedLauncher, metadata.launcherPath).catch(() => {});
        await cleanupStagedLauncher(stagedLauncher).catch(() => {});
        throw new Error(
          `npm restoration failed: ${error.message}. Retry manually: npm install --global ${resolvedNpm.packageSpec}`,
          { cause: error },
        );
      }
    }

    const shouldRestorePriorService = Boolean(
      restoreNpm && validBackup?.restoreOnUninstall,
    );
    let restoredService = false;
    let launcherRemoved = false;
    let commitBoundary = false;
    try {
      await service.stop();
      await service.removeOwnedDefinition();
      if (shouldRestorePriorService) {
        await service.restore(validBackup);
        const priorState = await service.status();
        if (!priorState.installed || (validBackup.wasRunning && !priorState.running)) {
          throw new Error('The prior TeamClaude service did not restore to its recorded state');
        }
        restoredService = true;
      }
      const launcherResult = await removeOwnedLauncher({ launcherPath: metadata.launcherPath });
      launcherRemoved = launcherResult.removed;
      await assertSafeRootRemoval(layout, metadata);
      commitBoundary = true;
      await removeDeploymentRoot(layout.root);
    } catch (/** @type {any} */ primaryError) {
      if (commitBoundary) {
        if (restoreNpm) await verifyRestoredCommand(resolvedNpm).catch(() => {});
        await cleanupStagedLauncher(stagedLauncher).catch(() => {});
        return {
          ok: false,
          partial: true,
          restoredNpm: npmRestored,
          packageSpec: resolvedNpm?.packageSpec || null,
          commandPath: resolvedNpm?.commandPath || null,
          restoredService,
          launcherRemoved,
          removedRoot: false,
          remainingPaths: [layout.root],
          warning: `Deployment teardown committed, but the deployment root remains: ${primaryError.message}`,
        };
      }

      const compensationErrors = [];
      try {
        await service.stop().catch(() => {});
        await service.install(deploymentDefinition);
        if (stagedLauncher) await restoreStagedLauncher(stagedLauncher, metadata.launcherPath);
        await service.start();
        await waitForHealth(metadata);
      } catch (/** @type {any} */ error) {
        compensationErrors.push(error);
      }
      await cleanupStagedLauncher(stagedLauncher).catch(() => {});
      if (compensationErrors.length > 0) {
        throw rollbackAggregate(primaryError, compensationErrors[0]);
      }
      throw primaryError;
    }

    if (restoreNpm) {
      try {
        await verifyRestoredCommand(resolvedNpm);
      } catch (/** @type {any} */ error) {
        await cleanupStagedLauncher(stagedLauncher).catch(() => {});
        return {
          ok: false,
          partial: true,
          restoredNpm: npmRestored,
          packageSpec: resolvedNpm.packageSpec,
          commandPath: resolvedNpm.commandPath,
          restoredService,
          launcherRemoved,
          removedRoot: true,
          remainingPaths: [resolvedNpm.commandPath],
          warning: `Deployment was removed, but the restored npm command failed verification: ${error.message}`,
        };
      }
    }
    await cleanupStagedLauncher(stagedLauncher);
    return {
      ok: true,
      partial: false,
      restoredNpm: npmRestored,
      packageSpec: resolvedNpm?.packageSpec || null,
      commandPath: resolvedNpm?.commandPath || null,
      restoredService,
      launcherRemoved,
      removedRoot: true,
      remainingPaths: [],
      ...(!restoreNpm ? {
        warning: 'TeamClaude was intentionally left uninstalled; the config, state, nginx, and retained logs were preserved.',
      } : {}),
    };
  }

  return { install, deployRef, rollback, restart, logs, status, uninstall };
}
