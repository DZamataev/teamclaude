import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, statSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, basename, dirname } from 'node:path';
import { createDeployManager } from '../src/deploy/manager.js';
import { createDeployServiceAdapter } from '../src/deploy/service.js';

const remoteUrl = 'https://github.com/dzamataev/teamclaude.git';
const oldRelease = '/opt/teamclaude/releases/old';
const candidate = {
  path: '/opt/teamclaude/releases/20260827T103003Z-1342e92b7207',
  commit: '1342e92b7207d5e3bb5af08402909810d7378019',
};

function validConfig() {
  return { accounts: [{ type: 'apikey', apiKey: 'secret' }] };
}

function deploymentMetadata(layout, overrides = {}) {
  return {
    schemaVersion: 1,
    remoteUrl,
    requestedRef: 'master',
    nodePath: '/absolute/node',
    launcherPath: '/usr/local/bin/teamclaude',
    configPath: layout.configPath,
    serviceKind: 'systemd',
    installedAt: '2026-08-27T10:30:03.000Z',
    npmCleanupPending: false,
    npmRestore: { packageName: '@karpeleslab/teamclaude', version: null, npmPath: '/absolute/npm' },
    serviceBackup: null,
    ...overrides,
  };
}

function fixture(overrides = {}) {
  const calls = [];
  const metadataWrites = [];
  const layout = {
    platform: 'linux', kind: 'systemd', root: '/opt/teamclaude', repo: '/opt/teamclaude/repo',
    releases: '/opt/teamclaude/releases', current: '/opt/teamclaude/current',
    previous: '/opt/teamclaude/previous', binDir: '/opt/teamclaude/bin', backups: '/opt/teamclaude/backups',
    metadataFile: '/opt/teamclaude/deployment.json', serviceFile: '/etc/systemd/system/teamclaude.service',
    defaultLauncher: '/usr/local/bin/teamclaude', configPath: '/root/.config/teamclaude.json',
  };
  const backup = {
    source: layout.serviceFile,
    backupPath: '/opt/teamclaude/backups/20260827T103003Z/teamclaude.service',
    contents: '[Service]\nExecStart=/npm/teamclaude\n',
    sha256: 'a'.repeat(64),
    wasRunning: true,
    restoreOnUninstall: true,
  };
  let mainPid = 4242;
  const dependencies = {
    layout,
    uid: 0,
    loadConfig: async () => validConfig(),
    readDeployment: async () => null,
    writeDeployment: async (_layout, value) => { calls.push('writeMetadataWithRestoreState'); metadataWrites.push(value); },
    run: (command, argv) => command === 'git' && argv[0] === '--version'
      ? { code: 0, stdout: 'git version 2.51.0\n', stderr: '' }
      : { code: 0, stdout: '', stderr: '' },
    discoverBootstrap: () => ({
      nodePath: '/absolute/node', npmPath: '/absolute/npm', invokedCommandPath: '/usr/local/bin/teamclaude',
      installKind: 'global', packageVersion: '1.1.13',
    }),
    chooseLauncherPath: () => ({ path: '/usr/local/bin/teamclaude', pathInstruction: null }),
    handoffLauncher: async () => {
      calls.push('handoffLauncher');
      return {
        launcherPath: '/usr/local/bin/teamclaude', npmCleanupPending: false,
        npmRestore: { packageName: '@karpeleslab/teamclaude', version: '1.1.13', npmPath: '/absolute/npm' },
      };
    },
    renderService: () => { calls.push('renderService'); return '# owned service'; },
    store: {
      ensureRepository: async () => { calls.push('ensureRepository'); return { cloned: true, remoteUrl }; },
      fetch: () => calls.push('fetch'),
      resolveRef: () => { calls.push('resolveRef'); return candidate.commit; },
      createCandidate: async () => { calls.push('createCandidate'); return candidate; },
      readSelection: async () => ({ current: oldRelease, previous: null }),
      activate: async () => { calls.push('activateCandidate'); return { current: candidate.path, previous: oldRelease }; },
      swapForRollback: async () => { calls.push('swapForRollback'); return { current: oldRelease, previous: candidate.path }; },
      restoreSelection: async () => calls.push('restoreSelection'),
      describeRelease: async path => ({ path, commit: path === candidate.path ? candidate.commit : 'b'.repeat(40) }),
    },
    service: {
      validateDefinition: async () => calls.push('validateService'),
      backupExisting: async () => { calls.push('backupService'); return backup; },
      stop: async () => calls.push('stopOldService'),
      install: async () => calls.push('installService'),
      start: async () => calls.push('startService'),
      restart: async () => { calls.push('restartService'); mainPid += 1; },
      restore: async () => calls.push('restoreService'),
      status: async () => { calls.push('serviceHealth'); return { kind: 'systemd', running: true }; },
      mainPid: async () => ({ ok: true, pid: mainPid }),
    },
    runCandidateTests: async () => calls.push('testCandidate'),
    checkHealth: async () => { calls.push('applicationHealth'); return mainPid; },
    sleep: async () => {},
    now: () => new Date('2026-08-27T10:30:03.000Z'),
    onStage: stage => { if (stage === 'preflight') calls.push(stage); },
    ...overrides,
  };
  return { calls, metadataWrites, dependencies, layout, backup, mainPid: () => mainPid };
}

test('preflight failures never begin repository, service, or launcher mutation', async () => {
  const cases = [
    ['unsupported platform', { layout: { ...fixture().layout, platform: 'win32' } }, /supports Linux and macOS/i],
    ['non-root Linux', { uid: 501 }, /require root/i],
    ['old Node', { discoverBootstrap: () => { throw new Error('Node.js 20 or newer is required'); } }, /Node\.js 20/],
    ['missing Git', { run: () => ({ code: 127, stdout: '', stderr: 'not found' }) }, /Git is required/i],
    ['missing config', { loadConfig: async () => null }, /config/i],
    ['empty config', { loadConfig: async () => ({ accounts: [] }) }, /accounts|configured/i],
  ];
  for (const [name, override, pattern] of cases) {
    const { calls, dependencies } = fixture(override);
    const manager = createDeployManager(dependencies);
    await assert.rejects(manager.install({ remoteUrl, ref: 'master' }), pattern, name);
    assert.deepEqual(calls.filter(call => call !== 'preflight'), [], name);
  }

  for (const [name, input] of [
    ['bad URL', { remoteUrl: 'https://user:secret@example.test/repo.git', ref: 'master' }],
    ['bad ref', { remoteUrl, ref: '--upload-pack=evil' }],
  ]) {
    const { calls, dependencies } = fixture();
    await assert.rejects(createDeployManager(dependencies).install(input), /credential|ref/i, name);
    assert.deepEqual(calls.filter(call => call !== 'preflight'), [], name);
  }
});

test('clean install takes over only after candidate and service validation', async () => {
  const { calls, dependencies, metadataWrites, backup } = fixture();
  const result = await createDeployManager(dependencies).install({ remoteUrl, ref: 'master' });

  assert.deepEqual(calls, [
    'preflight', 'ensureRepository', 'fetch', 'resolveRef', 'createCandidate',
    'testCandidate', 'renderService', 'validateService', 'backupService',
    'stopOldService', 'activateCandidate', 'installService', 'startService',
    'serviceHealth', 'applicationHealth', 'handoffLauncher', 'writeMetadataWithRestoreState',
  ]);
  assert.deepEqual(result, {
    ok: true, partial: false, requestedRef: 'master', commit: candidate.commit,
    releasePath: candidate.path, launcherPath: '/usr/local/bin/teamclaude',
    npmCleanupPending: false,
    npmRestore: { packageName: '@karpeleslab/teamclaude', version: '1.1.13', npmPath: '/absolute/npm' },
    serviceBackup: {
      source: backup.source, backupPath: backup.backupPath, sha256: backup.sha256,
      wasRunning: true, restoreOnUninstall: true,
    },
  });
  assert.equal(Object.hasOwn(metadataWrites[0].serviceBackup, 'contents'), false);
  assert.equal(metadataWrites[0].nodePath, '/absolute/node');
  assert.equal(metadataWrites[0].requestedRef, 'master');
});

test('install compensates every failed takeover boundary and rechecks restored health', async () => {
  const boundaries = [
    { name: 'stopOldService', target: 'service', method: 'stop', activationExpected: false, serviceRestoreExpected: true },
    { name: 'activateCandidate', target: 'store', method: 'activate', activationExpected: false, serviceRestoreExpected: true },
    { name: 'installService', target: 'service', method: 'install', activationExpected: true, serviceRestoreExpected: true },
    { name: 'startService', target: 'service', method: 'start', activationExpected: true, serviceRestoreExpected: true },
    { name: 'serviceHealth', target: 'service', method: 'status', activationExpected: true, serviceRestoreExpected: true },
    { name: 'applicationHealth', target: 'manager', method: 'checkHealth', activationExpected: true, serviceRestoreExpected: true },
    { name: 'handoffLauncher', target: 'manager', method: 'handoffLauncher', activationExpected: true, serviceRestoreExpected: true },
  ];

  for (const boundary of boundaries) {
    const fx = fixture();
    const failure = new Error(`candidate failed at ${boundary.name}`);
    if (boundary.target === 'service') {
      const original = fx.dependencies.service[boundary.method];
      let failed = false;
      fx.dependencies.service[boundary.method] = async (...args) => {
        if (!failed) {
          failed = true;
          fx.calls.push(boundary.name);
          throw failure;
        }
        return original(...args);
      };
    } else if (boundary.target === 'store') {
      fx.dependencies.store[boundary.method] = async () => {
        fx.calls.push(boundary.name);
        throw failure;
      };
    } else {
      const original = fx.dependencies[boundary.method];
      let failed = false;
      fx.dependencies[boundary.method] = async (...args) => {
        if (!failed) {
          failed = true;
          fx.calls.push(boundary.name);
          throw failure;
        }
        return original(...args);
      };
    }

    await assert.rejects(
      createDeployManager(fx.dependencies).install({ remoteUrl, ref: 'master' }),
      error => error === failure,
      boundary.name,
    );
    assert.equal(fx.metadataWrites.length, 0, boundary.name);
    assert.equal(fx.calls.includes('restoreSelection'), boundary.activationExpected, boundary.name);
    assert.equal(fx.calls.includes('restoreService'), boundary.serviceRestoreExpected, boundary.name);
    if (boundary.serviceRestoreExpected) {
      const restoreIndex = fx.calls.lastIndexOf('restoreService');
      const selectionIndex = fx.calls.lastIndexOf('restoreSelection');
      if (boundary.activationExpected) assert.ok(restoreIndex < selectionIndex, boundary.name);
      assert.ok(fx.calls.lastIndexOf('serviceHealth') > restoreIndex, boundary.name);
      assert.ok(fx.calls.lastIndexOf('applicationHealth') > restoreIndex, boundary.name);
    }
  }
});

test('rollback failure reports both candidate and compensation errors', async () => {
  const fx = fixture();
  fx.dependencies.service.start = async () => { fx.calls.push('startService'); throw new Error('candidate start exploded'); };
  fx.dependencies.service.restore = async () => { fx.calls.push('restoreService'); throw new Error('old service restore exploded'); };
  await assert.rejects(
    createDeployManager(fx.dependencies).install({ remoteUrl, ref: 'master' }),
    error => {
      assert.match(error.message, /candidate start exploded/);
      assert.match(error.message, /old service restore exploded/);
      assert.match(error.message, /logs/i);
      return true;
    },
  );
});

test('pending npm cleanup is recorded as the only partial install result', async () => {
  const fx = fixture({
    handoffLauncher: async () => {
      fx.calls.push('handoffLauncher');
      return {
        launcherPath: '/usr/local/bin/teamclaude', npmCleanupPending: true,
        npmRestore: { packageName: '@karpeleslab/teamclaude', version: '1.1.13', npmPath: '/absolute/npm' },
        warning: 'Run npm uninstall -g @karpeleslab/teamclaude',
      };
    },
  });
  const result = await createDeployManager(fx.dependencies).install({ remoteUrl, ref: 'master' });
  assert.equal(result.ok, false);
  assert.equal(result.partial, true);
  assert.equal(result.npmCleanupPending, true);
  assert.match(result.warning, /npm uninstall -g/);
  assert.equal(fx.metadataWrites[0].npmCleanupPending, true);
  assert.equal(fx.calls.includes('restoreSelection'), false);
  assert.equal(fx.calls.includes('restoreService'), false);
});

test('idempotent install reuses a healthy current commit and preserves original restore metadata', async () => {
  const fx = fixture();
  const originalBackup = {
    source: fx.layout.serviceFile,
    backupPath: '/opt/teamclaude/backups/original/teamclaude.service',
    sha256: 'c'.repeat(64), wasRunning: true, restoreOnUninstall: true,
  };
  const existing = {
    schemaVersion: 1, remoteUrl, requestedRef: 'master', nodePath: '/old/node',
    launcherPath: '/usr/local/bin/teamclaude', configPath: fx.layout.configPath,
    serviceKind: 'systemd', installedAt: '2026-08-26T10:00:00.000Z', npmCleanupPending: false,
    npmRestore: { packageName: '@karpeleslab/teamclaude', version: '1.1.12', npmPath: '/old/npm' },
    serviceBackup: originalBackup,
  };
  fx.dependencies.readDeployment = async () => existing;
  fx.dependencies.store.ensureRepository = async () => { fx.calls.push('ensureRepository'); return { cloned: false, remoteUrl }; };
  fx.dependencies.store.readSelection = async () => ({ current: candidate.path, previous: oldRelease });
  fx.dependencies.store.describeRelease = async path => ({ path, commit: path === candidate.path ? candidate.commit : 'b'.repeat(40) });

  const result = await createDeployManager(fx.dependencies).install({ remoteUrl, ref: 'master' });
  assert.equal(fx.calls.includes('createCandidate'), false);
  assert.equal(result.releasePath, candidate.path);
  assert.deepEqual(result.npmRestore, existing.npmRestore);
  assert.deepEqual(result.serviceBackup, originalBackup);
  assert.equal(fx.metadataWrites[0].installedAt, existing.installedAt);
});

test('an installed deployment with another remote refuses before fetch or takeover', async () => {
  const fx = fixture({
    readDeployment: async () => ({ remoteUrl: 'https://example.test/other.git' }),
  });
  await assert.rejects(
    createDeployManager(fx.dependencies).install({ remoteUrl, ref: 'master' }),
    /different remote/i,
  );
  assert.equal(fx.calls.includes('ensureRepository'), false);
  assert.equal(fx.calls.includes('fetch'), false);
  assert.equal(fx.calls.includes('backupService'), false);
});

test('legacy Git layout is adopted without clone, release deletion, or npm-version invention', async () => {
  const fx = fixture();
  fx.dependencies.store.ensureRepository = async () => { fx.calls.push('ensureRepository'); return { cloned: false, remoteUrl }; };
  fx.dependencies.store.readSelection = async () => ({ current: candidate.path, previous: oldRelease });
  fx.dependencies.store.describeRelease = async path => ({ path, commit: path === candidate.path ? candidate.commit : 'b'.repeat(40) });
  let handoffBootstrap;
  fx.dependencies.handoffLauncher = async options => {
    fx.calls.push('handoffLauncher');
    handoffBootstrap = options.bootstrap;
    return {
      launcherPath: '/usr/local/bin/teamclaude', npmCleanupPending: false,
      npmRestore: { packageName: '@karpeleslab/teamclaude', version: null, npmPath: options.bootstrap.npmPath },
    };
  };

  const result = await createDeployManager(fx.dependencies).install({ remoteUrl, ref: 'master' });
  assert.equal(fx.calls.includes('createCandidate'), false);
  assert.equal(fx.calls.some(call => /clone|remove|nginx/i.test(call)), false);
  assert.equal(result.releasePath, candidate.path);
  assert.equal(handoffBootstrap.installKind, 'git');
  assert.equal(handoffBootstrap.packageVersion, null);
  assert.deepEqual(fx.metadataWrites[0].npmRestore, {
    packageName: '@karpeleslab/teamclaude', version: null, npmPath: '/absolute/npm',
  });
});

test('deployRef tests an immutable candidate before activation and updates only requestedRef', async () => {
  const fx = fixture();
  const metadata = deploymentMetadata(fx.layout);
  fx.dependencies.readDeployment = async () => metadata;
  const result = await createDeployManager(fx.dependencies).deployRef({ ref: 'feature/deploy' });
  assert.deepEqual(fx.calls, [
    'ensureRepository', 'fetch', 'resolveRef', 'createCandidate', 'testCandidate',
    'activateCandidate', 'restartService', 'serviceHealth', 'applicationHealth',
    'writeMetadataWithRestoreState',
  ]);
  assert.equal(result.ok, true);
  assert.equal(result.requestedRef, 'feature/deploy');
  assert.equal(result.commit, candidate.commit);
  assert.deepEqual(fx.metadataWrites[0], { ...metadata, requestedRef: 'feature/deploy' });
});

test('deployRef test failure never activates or restarts', async () => {
  const fx = fixture();
  fx.dependencies.readDeployment = async () => deploymentMetadata(fx.layout);
  fx.dependencies.runCandidateTests = async () => { fx.calls.push('testCandidate'); throw new Error('test failure'); };
  await assert.rejects(createDeployManager(fx.dependencies).deployRef({ ref: 'broken' }), /test failure/);
  assert.equal(fx.calls.includes('activateCandidate'), false);
  assert.equal(fx.calls.includes('restartService'), false);
  assert.equal(fx.metadataWrites.length, 0);
});

test('deployRef restores selection and old runtime after post-activation failure', async () => {
  const fx = fixture();
  fx.dependencies.readDeployment = async () => deploymentMetadata(fx.layout);
  let restarts = 0;
  let pid = 4242;
  fx.dependencies.service.mainPid = async () => ({ ok: true, pid });
  fx.dependencies.service.restart = async () => {
    fx.calls.push('restartService');
    restarts += 1;
    if (restarts === 1) throw new Error('candidate restart failed');
    pid += 1;
  };
  fx.dependencies.checkHealth = async () => {
    fx.calls.push('applicationHealth');
    return pid;
  };
  await assert.rejects(
    createDeployManager(fx.dependencies).deployRef({ ref: 'broken' }),
    error => {
      assert.equal(error instanceof AggregateError, false);
      assert.match(error.message, /candidate restart failed/);
      return true;
    },
  );
  assert.ok(fx.calls.indexOf('restoreSelection') > fx.calls.indexOf('activateCandidate'));
  assert.ok(fx.calls.lastIndexOf('restartService') > fx.calls.indexOf('restoreSelection'));
  assert.ok(fx.calls.lastIndexOf('serviceHealth') > fx.calls.indexOf('restoreSelection'));
  assert.ok(fx.calls.lastIndexOf('applicationHealth') > fx.calls.indexOf('restoreSelection'));
  assert.equal(fx.metadataWrites.length, 0);
});

test('rollback swaps releases, verifies them, and restores the exact pair on failure', async () => {
  const success = fixture();
  success.dependencies.readDeployment = async () => deploymentMetadata(success.layout);
  const result = await createDeployManager(success.dependencies).rollback();
  assert.deepEqual(success.calls, ['swapForRollback', 'restartService', 'serviceHealth', 'applicationHealth']);
  assert.deepEqual(result, { ok: true, current: oldRelease, previous: candidate.path });

  const failed = fixture();
  failed.dependencies.readDeployment = async () => deploymentMetadata(failed.layout);
  let checks = 0;
  failed.dependencies.checkHealth = async () => {
    failed.calls.push('applicationHealth');
    checks += 1;
    return checks > 20 ? failed.mainPid() : null;
  };
  const manager = createDeployManager(failed.dependencies);
  await assert.rejects(manager.rollback(), /deployment did not become healthy/);
  assert.ok(failed.calls.indexOf('restoreSelection') > failed.calls.indexOf('swapForRollback'));
  assert.ok(failed.calls.lastIndexOf('restartService') > failed.calls.indexOf('restoreSelection'));
  assert.equal(failed.metadataWrites.length, 0);
});

test('restart checks health without touching Git, links, or metadata', async () => {
  const fx = fixture();
  fx.dependencies.readDeployment = async () => deploymentMetadata(fx.layout);
  assert.deepEqual(await createDeployManager(fx.dependencies).restart(), { ok: true });
  assert.deepEqual(fx.calls, ['restartService', 'serviceHealth', 'applicationHealth']);
  assert.equal(fx.metadataWrites.length, 0);
});

test('logs validates bounded integer line counts and delegates follow mode', async () => {
  const fx = fixture();
  fx.dependencies.readDeployment = async () => deploymentMetadata(fx.layout);
  fx.dependencies.service.logs = options => { fx.calls.push(`logs:${options.lines}:${options.follow}`); return { code: 0 }; };
  const manager = createDeployManager(fx.dependencies);
  for (const lines of [0, -1, 1.5, 100001]) {
    await assert.rejects(manager.logs({ lines }), /lines/i);
  }
  assert.deepEqual(await manager.logs(), { ok: true, code: 0 });
  assert.deepEqual(await manager.logs({ lines: 25, follow: false }), { ok: true, code: 0 });
  assert.deepEqual(fx.calls, ['logs:100:true', 'logs:25:false']);
});

test('status is JSON-safe and describes actual release commits', async () => {
  const fx = fixture();
  const backup = {
    source: fx.layout.serviceFile,
    backupPath: '/opt/teamclaude/backups/20260827T103003Z/teamclaude.service',
    sha256: 'd'.repeat(64), wasRunning: true, restoreOnUninstall: false,
  };
  const metadata = deploymentMetadata(fx.layout, { serviceBackup: backup });
  fx.dependencies.readDeployment = async () => metadata;
  fx.dependencies.store.readSelection = async () => ({ current: candidate.path, previous: oldRelease });
  fx.dependencies.store.describeRelease = async path => ({
    path,
    commit: path === candidate.path ? candidate.commit : 'b'.repeat(40),
  });
  const status = await createDeployManager(fx.dependencies).status();
  assert.deepEqual(status, {
    schemaVersion: 1,
    platform: 'linux',
    root: '/opt/teamclaude',
    remoteUrl,
    requestedRef: 'master',
    current: { path: candidate.path, commit: candidate.commit },
    previous: { path: oldRelease, commit: 'b'.repeat(40) },
    service: { kind: 'systemd', running: true },
    nodePath: '/absolute/node',
    launcherPath: '/usr/local/bin/teamclaude',
    configPath: fx.layout.configPath,
    npmCleanupPending: false,
    npmRestore: metadata.npmRestore,
    serviceBackup: backup,
  });

  const absent = fixture({ readDeployment: async () => null });
  assert.deepEqual(await createDeployManager(absent.dependencies).status(), {
    installed: false, platform: 'linux', root: '/opt/teamclaude', detail: 'not installed',
  });
  assert.deepEqual(absent.calls, []);
});

test('operations other than status explain how to install when metadata is absent', async () => {
  const fx = fixture({ readDeployment: async () => null });
  const manager = createDeployManager(fx.dependencies);
  for (const operation of [
    () => manager.deployRef({ ref: 'master' }),
    () => manager.rollback(),
    () => manager.restart(),
    () => manager.logs(),
  ]) await assert.rejects(operation(), /teamclaude deploy install <git-url>/i);
  assert.deepEqual(fx.calls, []);
});

// The candidate suite runs beside the live proxy, so the next few tests pin the
// isolation the default runner gives it: a fresh home and a constructed env, a
// systemd scope when one is available, and cleanup after a failure or timeout.
async function candidateFixture({
  existsPaths = ['/run/systemd/system'],
  processEnv = {},
  testResult = { code: 0, stdout: '', stderr: '' },
  testThrows = null,
  killResult = { code: 0, stdout: '', stderr: '' },
  systemdState = 'running',
  scopeStates = ['inactive'],
  platform = 'linux',
} = {}) {
  const base = await fsPromises.mkdtemp(join(tmpdir(), 'teamclaude-candidate-'));
  const fx = fixture();
  const layout = { ...fx.layout, platform };
  const files = new Set(existsPaths);
  const calls = [];
  const events = [];
  const logs = [];
  const warnings = [];
  const removals = [];
  const states = [...scopeStates];
  let observed = null;
  let sleeps = 0;
  delete fx.dependencies.runCandidateTests;
  Object.assign(fx.dependencies, {
    layout,
    uid: 0,
    candidateBaseDir: base,
    processEnv: {
      PATH: '/opt/node/bin:/usr/bin:/bin',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'en_US.UTF-8',
      TEAMCLAUDE_CONFIG: '/root/.config/teamclaude.json',
      TEAMROUTER_CONFIG: '/root/.config/teamrouter.json',
      NODE_OPTIONS: '--max-old-space-size=64',
      ...processEnv,
    },
    existsSync: path => files.has(path),
    log: message => logs.push(message),
    warn: message => warnings.push(message),
    readDeployment: async () => deploymentMetadata(layout),
    sleep: async () => { sleeps += 1; },
    fs: {
      mkdtemp: fsPromises.mkdtemp,
      chmod: fsPromises.chmod,
      rm: async (...args) => {
        events.push('rm');
        removals.push(args[0]);
        return fsPromises.rm(...args);
      },
    },
    run: (command, argv, options = {}) => {
      calls.push({ command, argv, options });
      events.push(`run ${command} ${argv[0] ?? ''}`);
      if (command === 'systemctl' && argv[0] === 'is-system-running') {
        return { code: systemdState === 'running' ? 0 : 1, stdout: `${systemdState}\n`, stderr: '' };
      }
      if (command === 'systemctl' && argv[0] === 'kill') {
        const unit = argv[2];
        if (!unit?.endsWith('.scope')) {
          throw new Error(`systemctl kill received a bare unit name: ${unit}`);
        }
        return killResult;
      }
      if (command === 'systemctl' && argv[0] === 'show') {
        const state = states.length > 1 ? states.shift() : states[0] ?? 'inactive';
        if (typeof state !== 'string') return state;
        const shown = {
          active: 'ActiveState=active\nSubState=running\nJob=\n',
          activating: 'ActiveState=activating\nSubState=start\nJob=42 /org/freedesktop/systemd1/job/42\n',
          'auto-restart': 'ActiveState=activating\nSubState=auto-restart\nJob=\n',
          deactivating: 'ActiveState=deactivating\nSubState=stop-sigterm\nJob=42 /org/freedesktop/systemd1/job/42\n',
          inactive: 'ActiveState=inactive\nSubState=dead\nJob=\n',
          failed: 'ActiveState=failed\nSubState=failed\nJob=\n',
        }[state];
        return { code: 0, stdout: shown ?? `${state}\n`, stderr: '' };
      }
      if (command === 'systemd-run' || command === 'choom' || command === 'nice') {
        observed = { argv, options, mode: statSync(options.env.HOME).mode & 0o777 };
        if (testThrows) throw testThrows;
        return testResult;
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  return {
    base,
    fx,
    layout,
    calls,
    events,
    logs,
    warnings,
    removals,
    observed: () => observed,
    sleeps: () => sleeps,
    manager: createDeployManager(fx.dependencies),
    cleanup: () => fsPromises.rm(base, { recursive: true, force: true }),
  };
}

test('candidate tests run in a capped systemd scope with a built environment', async () => {
  const helperPath = join(candidate.path, 'test-helpers', 'isolate-env.js');
  const f = await candidateFixture({ existsPaths: ['/run/systemd/system', helperPath] });
  const decoy = join(f.base, 'teamclaude-candidate-incumbent');
  await fsPromises.mkdir(decoy, { recursive: true, mode: 0o700 });
  await fsPromises.writeFile(join(decoy, 'sentinel'), 'keep');
  try {
    await f.manager.deployRef({ ref: 'master' });
    const home = f.observed().options.env.HOME;
    const unit = `${basename(home)}.scope`;
    assert.equal(dirname(home), f.base);
    assert.match(basename(home), /^teamclaude-candidate-/);
    assert.match(unit, /^teamclaude-candidate-.+\.scope$/);
    const testCall = f.calls.find(call => call.command === 'systemd-run');
    assert.deepEqual(testCall.argv, [
      '--scope', '--quiet', '--collect', `--unit=${unit}`,
      '-p', 'MemoryMax=800M', '-p', 'MemorySwapMax=512M', '-p', 'CPUWeight=20',
      '--', 'choom', '-n', '500', '--', 'nice', '-n', '19', '/absolute/node',
      '--test', '--test-concurrency=1', '--test-timeout=120000',
      '--import', './test-helpers/isolate-env.js',
    ]);
    assert.equal(testCall.options.cwd, candidate.path);
    assert.equal(testCall.options.timeoutMs, 30 * 60_000);
    assert.equal(testCall.options.stdio, 'inherit');
    assert.equal(testCall.options.killSignal, 'SIGKILL');
    assert.deepEqual(f.calls[0].argv, ['is-system-running'], 'detection uses the deploy process env');

    const env = testCall.options.env;
    assert.deepEqual(Object.keys(env).sort(), [
      'HOME', 'LANG', 'LC_ALL', 'PATH', 'TMPDIR',
      'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME',
    ]);
    assert.equal(env.HOME, home);
    assert.equal(env.TMPDIR, env.HOME);
    assert.equal(env.XDG_CONFIG_HOME, join(env.HOME, '.config'));
    assert.equal(env.XDG_DATA_HOME, join(env.HOME, '.local', 'share'));
    assert.equal(env.XDG_STATE_HOME, join(env.HOME, '.local', 'state'));
    assert.equal(env.XDG_CACHE_HOME, join(env.HOME, '.cache'));
    assert.equal(env.PATH, '/opt/node/bin:/usr/bin:/bin');
    assert.equal(env.LANG, 'en_US.UTF-8');
    assert.equal(env.LC_ALL, 'en_US.UTF-8');
    for (const name of ['TEAMCLAUDE_CONFIG', 'TEAMROUTER_CONFIG', 'NODE_OPTIONS']) {
      assert.equal(Object.hasOwn(env, name), false, name);
    }
    assert.equal(f.observed().mode, 0o700);
    assert.deepEqual(f.removals, [home]);
    assert.equal(existsSync(home), false);
    assert.equal(existsSync(join(decoy, 'sentinel')), true, 'only the created home is removed');
    assert.match(f.logs.join('\n'), /systemd scope/);
  } finally {
    await f.cleanup();
  }
});

test('manager detection needs a running or degraded system manager', async () => {
  const testArgs = ['--test', '--test-concurrency=1', '--test-timeout=120000'];
  const cases = [
    ['a degraded manager still counts', { systemdState: 'degraded' }, 'systemd-run', unit => [
      '--scope', '--quiet', '--collect', `--unit=${unit}`,
      '-p', 'MemoryMax=800M', '-p', 'MemorySwapMax=512M', '-p', 'CPUWeight=20',
      '--', 'choom', '-n', '500', '--', 'nice', '-n', '19', '/absolute/node',
    ], /systemd scope/],
    ['a manager that is not running does not', {
      systemdState: 'offline', existsPaths: ['/run/systemd/system', '/usr/bin/choom'],
    }, 'choom', () => ['-n', '500', '--', 'nice', '-n', '19', '/absolute/node'], /choom and nice/],
    ['no systemd system dir', { existsPaths: ['/usr/bin/choom'] }, 'choom', () => [
      '-n', '500', '--', 'nice', '-n', '19', '/absolute/node',
    ], /choom and nice/],
    ['Linux without choom uses nice', { existsPaths: [] }, 'nice', () => [
      '-n', '19', '/absolute/node',
    ], /nice only/],
    ['macOS uses nice only', {
      platform: 'darwin', existsPaths: ['/run/systemd/system', '/usr/bin/choom'],
    }, 'nice', () => ['-n', '19', '/absolute/node'], /nice only/],
  ];
  for (const [name, options, expected, prefix, logPattern] of cases) {
    const f = await candidateFixture(options);
    try {
      await f.manager.deployRef({ ref: 'master' });
      const testCall = f.calls.find(call => ['systemd-run', 'choom', 'nice'].includes(call.command));
      const unit = `${basename(f.observed().options.env.HOME)}.scope`;
      assert.equal(testCall.command, expected, name);
      assert.deepEqual(testCall.argv, [...prefix(unit), ...testArgs], name);
      assert.match(f.logs.join('\n'), logPattern, name);
      if (!(options.existsPaths ?? ['/run/systemd/system']).includes('/run/systemd/system')) {
        assert.equal(
          f.calls.some(call => call.command === 'systemctl' && call.argv[0] === 'is-system-running'),
          false,
          name,
        );
      }
    } finally {
      await f.cleanup();
    }
  }
});

test('candidate memory caps accept a valid override and ignore a bad one with a warning', async () => {
  const good = await candidateFixture({
    processEnv: { TEAMCLAUDE_DEPLOY_TEST_MEMORY_MAX: '650M', TEAMCLAUDE_DEPLOY_TEST_SWAP_MAX: '1G' },
  });
  try {
    await good.manager.deployRef({ ref: 'master' });
    const argv = good.calls.find(call => call.command === 'systemd-run').argv;
    assert.ok(argv.includes('MemoryMax=650M'));
    assert.ok(argv.includes('MemorySwapMax=1G'));
    assert.deepEqual(good.warnings, []);
  } finally {
    await good.cleanup();
  }

  const bad = await candidateFixture({
    processEnv: { TEAMCLAUDE_DEPLOY_TEST_MEMORY_MAX: 'lots', TEAMCLAUDE_DEPLOY_TEST_SWAP_MAX: '512MB' },
  });
  try {
    await bad.manager.deployRef({ ref: 'master' });
    const argv = bad.calls.find(call => call.command === 'systemd-run').argv;
    assert.ok(argv.includes('MemoryMax=800M'));
    assert.ok(argv.includes('MemorySwapMax=512M'));
    assert.equal(bad.warnings.length, 2);
    assert.match(bad.warnings[0], /TEAMCLAUDE_DEPLOY_TEST_MEMORY_MAX=lots/);
    assert.match(bad.warnings[1], /TEAMCLAUDE_DEPLOY_TEST_SWAP_MAX=512MB/);
  } finally {
    await bad.cleanup();
  }

  // systemd 249 rejects MemoryMax=0 but a zero swap cap is valid.
  for (const value of ['0', '0K', '0M', '0G']) {
    const zero = await candidateFixture({
      processEnv: { TEAMCLAUDE_DEPLOY_TEST_MEMORY_MAX: value, TEAMCLAUDE_DEPLOY_TEST_SWAP_MAX: '0' },
    });
    try {
      await zero.manager.deployRef({ ref: 'master' });
      const argv = zero.calls.find(call => call.command === 'systemd-run').argv;
      assert.ok(argv.includes('MemoryMax=800M'), value);
      assert.ok(argv.includes('MemorySwapMax=0'), value);
      assert.equal(zero.warnings.length, 1, value);
      assert.match(zero.warnings[0], new RegExp(`TEAMCLAUDE_DEPLOY_TEST_MEMORY_MAX=${value}`), value);
    } finally {
      await zero.cleanup();
    }
  }
});

test('the isolate-env import is added only when the candidate ships the helper', async () => {
  const helperPath = join(candidate.path, 'test-helpers', 'isolate-env.js');
  const withHelper = await candidateFixture({ existsPaths: ['/run/systemd/system', helperPath] });
  try {
    await withHelper.manager.deployRef({ ref: 'master' });
    const argv = withHelper.calls.find(call => call.command === 'systemd-run').argv;
    assert.equal(argv[argv.indexOf('--import') + 1], './test-helpers/isolate-env.js');
  } finally {
    await withHelper.cleanup();
  }

  const withoutHelper = await candidateFixture();
  try {
    await withoutHelper.manager.deployRef({ ref: 'master' });
    const argv = withoutHelper.calls.find(call => call.command === 'systemd-run').argv;
    assert.equal(argv.includes('--import'), false);
  } finally {
    await withoutHelper.cleanup();
  }
});

test('a timed-out candidate fails, kills the scoped unit, waits for it to drain, then removes the home', async () => {
  for (const code of [1, 0]) {
    const f = await candidateFixture({
      testResult: { code, stdout: '', stderr: 'timed out', timedOut: true },
      scopeStates: ['active', 'deactivating', 'inactive'],
    });
    try {
      // Exit code 0 after the deadline must not activate: the timeout alone fails it.
      await assert.rejects(f.manager.deployRef({ ref: 'master' }), /candidate tests timed out/);
      const home = f.observed().options.env.HOME;
      const unit = `${basename(home)}.scope`;
      assert.match(unit, /^teamclaude-candidate-.+\.scope$/, `exit code ${code}`);
      const kill = f.calls.find(call => call.command === 'systemctl' && call.argv[0] === 'kill');
      assert.deepEqual(kill.argv, ['kill', '--signal=KILL', unit], `exit code ${code}`);
      const shows = f.calls.filter(call => call.command === 'systemctl' && call.argv[0] === 'show');
      assert.equal(shows.length, 3, `exit code ${code}`);
      assert.deepEqual(shows[0].argv, ['show', '-p', 'ActiveState,SubState,Job', unit]);
      assert.equal(f.calls.filter(call => call.command === 'systemctl' && call.argv[0] === 'kill').length, 2);
      assert.equal(f.sleeps(), 2);
      assert.ok(f.events.indexOf('run systemctl show') < f.events.indexOf('run systemctl kill'));
      assert.ok(f.events.lastIndexOf('run systemctl show') < f.events.indexOf('rm'));
      assert.equal(f.fx.calls.includes('activateCandidate'), false);
      assert.equal(f.fx.calls.includes('restartService'), false);
      assert.equal(f.removals.length, 1);
      assert.equal(f.removals[0], home);
      assert.equal(existsSync(home), false);
    } finally {
      await f.cleanup();
    }
  }
});

test('a failed scope probe does not count as drained', async () => {
  const f = await candidateFixture({
    testResult: { code: 1, stdout: '', stderr: 'timed out', timedOut: true },
    scopeStates: [
      { code: 1, stdout: '', stderr: 'D-Bus timeout' },
      { code: 1, stdout: '', stderr: 'D-Bus timeout' },
      'inactive',
    ],
  });
  try {
    await assert.rejects(f.manager.deployRef({ ref: 'master' }), /candidate tests timed out/);
    const home = f.observed().options.env.HOME;
    const shows = f.calls.filter(call => call.command === 'systemctl' && call.argv[0] === 'show');
    assert.equal(shows.length, 3);
    assert.equal(f.sleeps(), 2);
    assert.ok(f.events.lastIndexOf('run systemctl show') < f.events.indexOf('rm'));
    assert.deepEqual(f.warnings, []);
    assert.equal(f.removals.length, 1);
    assert.equal(f.removals[0], home);
    assert.equal(existsSync(home), false);
  } finally {
    await f.cleanup();
  }
});

test('a nonzero candidate exit still tears down and drains its scope before removing the home', async () => {
  const f = await candidateFixture({
    testResult: { code: 2, stdout: '', stderr: 'runner died' },
    scopeStates: ['active', 'inactive'],
  });
  try {
    await assert.rejects(f.manager.deployRef({ ref: 'master' }), /candidate tests exited 2/);
    const home = f.observed().options.env.HOME;
    const unit = `${basename(home)}.scope`;
    const kill = f.calls.find(call => call.command === 'systemctl' && call.argv[0] === 'kill');
    assert.deepEqual(kill.argv, ['kill', '--signal=KILL', unit]);
    const shows = f.calls.filter(call => call.command === 'systemctl' && call.argv[0] === 'show');
    assert.equal(shows.length, 2);
    assert.equal(f.sleeps(), 1);
    assert.ok(f.events.lastIndexOf('run systemctl show') < f.events.indexOf('rm'));
    assert.equal(f.fx.calls.includes('activateCandidate'), false);
    assert.equal(f.removals.length, 1);
    assert.equal(f.removals[0], home);
    assert.equal(existsSync(home), false);
  } finally {
    await f.cleanup();
  }
});

test('a failing candidate suite is not retried, never activates, and removes its temp home', async () => {
  const f = await candidateFixture({ testResult: { code: 3, stdout: '', stderr: 'boom' } });
  try {
    await assert.rejects(f.manager.deployRef({ ref: 'master' }), /candidate tests exited 3/);
    assert.equal(
      f.calls.filter(call => ['systemd-run', 'choom', 'nice'].includes(call.command)).length,
      1,
    );
    // The unit was already collected: a successful show says inactive.
    assert.equal(f.calls.some(call => call.command === 'systemctl' && call.argv[0] === 'kill'), false);
    assert.equal(f.sleeps(), 0);
    assert.equal(f.fx.calls.includes('activateCandidate'), false);
    assert.equal(f.fx.calls.includes('restartService'), false);
    assert.equal(f.fx.metadataWrites.length, 0);
    assert.equal(f.removals.length, 1);
    assert.equal(f.removals[0], f.observed().options.env.HOME);
    assert.equal(existsSync(f.removals[0]), false);
  } finally {
    await f.cleanup();
  }
});


test('a collected scope after a passing suite needs no kill and no sleep', async () => {
  const f = await candidateFixture();
  try {
    const result = await f.manager.deployRef({ ref: 'master' });
    assert.equal(result.ok, true);
    assert.equal(f.calls.some(call => call.command === 'systemctl' && call.argv[0] === 'kill'), false);
    const shows = f.calls.filter(call => call.command === 'systemctl' && call.argv[0] === 'show');
    assert.equal(shows.length, 1);
    assert.equal(f.sleeps(), 0);
    assert.equal(f.removals.length, 1);
    assert.equal(existsSync(f.removals[0]), false);
  } finally {
    await f.cleanup();
  }
});

test('an unverifiable scope teardown fails before activation and keeps the home', async () => {
  const f = await candidateFixture({
    scopeStates: ['active'],
    killResult: { code: 1, stdout: '', stderr: 'kill refused' },
  });
  try {
    await assert.rejects(f.manager.deployRef({ ref: 'master' }), error => {
      assert.match(error.message, /could not be verified stopped/);
      assert.match(error.message, /kill refused|active\/running/);
      assert.match(error.message, new RegExp(f.observed().options.env.HOME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      return true;
    });
    assert.equal(f.fx.calls.includes('activateCandidate'), false);
    assert.equal(f.fx.metadataWrites.length, 0);
    assert.equal(f.removals.length, 0, 'the home was kept');
    assert.equal(existsSync(f.observed().options.env.HOME), true);
    assert.equal(f.calls.filter(call => call.command === 'systemctl' && call.argv[0] === 'kill').length, 15);
  } finally {
    await f.cleanup();
  }
});

test('a throwing runner still tears its scope down before the home is removed', async () => {
  const f = await candidateFixture({
    testThrows: new Error('runner exploded'),
    scopeStates: ['active', 'inactive'],
  });
  try {
    await assert.rejects(f.manager.deployRef({ ref: 'master' }), /runner exploded/);
    const home = f.observed().options.env.HOME;
    const shows = f.calls.filter(call => call.command === 'systemctl' && call.argv[0] === 'show');
    assert.equal(shows.length, 2);
    assert.equal(f.calls.filter(call => call.command === 'systemctl' && call.argv[0] === 'kill').length, 1);
    assert.equal(f.sleeps(), 1);
    assert.ok(f.events.lastIndexOf('run systemctl show') < f.events.indexOf('rm'));
    assert.equal(f.fx.calls.includes('activateCandidate'), false);
    assert.equal(f.removals.length, 1);
    assert.equal(f.removals[0], home);
    assert.equal(existsSync(home), false);
  } finally {
    await f.cleanup();
  }
});

// The deploy's health check must come from the service itself, not from the
// exit code of the candidate's status CLI (a JSON 401 exits 0 there). The
// config is the file the unit was installed with, not this CLI's default path.
async function statusResponder(statusCode, payload, requiredKey = null) {
  const requests = [];
  const server = createServer((req, res) => {
    const key = req.headers['x-api-key'] ?? null;
    requests.push({ method: req.method, url: req.url, key });
    const authorized = requiredKey === null || key === requiredKey;
    res.writeHead(authorized ? statusCode : 401, { 'content-type': 'application/json' });
    res.end(JSON.stringify(authorized ? payload : { error: 'unauthorized' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { port, requests, close: () => new Promise(resolve => server.close(resolve)) };
}

async function deployConfigFile(proxy) {
  const directory = await fsPromises.mkdtemp(join(tmpdir(), 'teamclaude-deploy-health-'));
  const path = join(directory, 'teamclaude.json');
  await fsPromises.writeFile(path, JSON.stringify({ proxy }));
  return { path, cleanup: () => fsPromises.rm(directory, { recursive: true, force: true }) };
}

test('a JSON 401 status answer fails deploy health and rolls back', async () => {
  const responder = await statusResponder(401, { error: 'unauthorized' });
  const config = await deployConfigFile({ port: responder.port, apiKey: 'deploy-key' });
  try {
    const fx = fixture();
    fx.dependencies.readDeployment = async () => deploymentMetadata(fx.layout, { configPath: config.path });
    fx.dependencies.loadConfig = async () => { throw new Error('must not read the process config'); };
    delete fx.dependencies.checkHealth;
    await assert.rejects(
      createDeployManager(fx.dependencies).deployRef({ ref: 'master' }),
      /did not become healthy|Rollback also failed/i,
    );
    assert.ok(responder.requests.length > 0);
    assert.ok(responder.requests.every(request => request.url === '/teamclaude/status'));
    assert.equal(responder.requests[0].key, 'deploy-key');
    assert.ok(fx.calls.includes('activateCandidate'));
    assert.ok(fx.calls.includes('restoreSelection'));
  } finally {
    await responder.close();
    await config.cleanup();
  }
});

test('a 2xx status payload passes deploy health from the unit config', async () => {
  const responder = await statusResponder(200, {
    accounts: [], server: { pid: 4243, port: 3456 },
  });
  const config = await deployConfigFile({ port: responder.port, apiKey: 'deploy-key' });
  try {
    const fx = fixture();
    fx.dependencies.readDeployment = async () => deploymentMetadata(fx.layout, { configPath: config.path });
    // The unit's config is the only one that may be read.
    fx.dependencies.loadConfig = async () => { throw new Error('must not read the process config'); };
    delete fx.dependencies.checkHealth;
    const result = await createDeployManager(fx.dependencies).deployRef({ ref: 'master' });
    assert.equal(result.ok, true);
    assert.equal(fx.calls.includes('restoreSelection'), false);
    assert.equal(responder.requests.length, 1);
    assert.equal(responder.requests[0].key, 'deploy-key');
  } finally {
    await responder.close();
    await config.cleanup();
  }
});

test('a 200 answer without the status payload shape fails health', async () => {
  const responder = await statusResponder(200, { ok: true });
  const config = await deployConfigFile({ port: responder.port, apiKey: 'deploy-key' });
  try {
    const fx = fixture();
    fx.dependencies.readDeployment = async () => deploymentMetadata(fx.layout, { configPath: config.path });
    fx.dependencies.loadConfig = async () => { throw new Error('must not read the process config'); };
    delete fx.dependencies.checkHealth;
    await assert.rejects(
      createDeployManager(fx.dependencies).deployRef({ ref: 'master' }),
      /did not become healthy|Rollback also failed/i,
    );
    assert.ok(fx.calls.includes('restoreSelection'));
  } finally {
    await responder.close();
    await config.cleanup();
  }
});

test('a wildcard proxy.host probes loopback', async () => {
  for (const bound of ['0.0.0.0', '::']) {
    const config = await deployConfigFile({ port: 3456, host: bound });
    try {
      const seen = [];
      const fx = fixture();
      fx.dependencies.readDeployment = async () => deploymentMetadata(fx.layout, { configPath: config.path });
      fx.dependencies.fetch = async (url) => {
        seen.push(url);
        return {
          ok: true,
          json: async () => ({ accounts: [], server: { pid: 4243 } }),
        };
      };
      delete fx.dependencies.checkHealth;
      const result = await createDeployManager(fx.dependencies).deployRef({ ref: 'master' });
      assert.equal(result.ok, true);
      assert.deepEqual(seen, ['http://127.0.0.1:3456/teamclaude/status']);
    } finally {
      await config.cleanup();
    }
  }
});

test('a client-key-only host sends a full-scope key, never an inference key', async () => {
  const responder = await statusResponder(200, {
    accounts: [], server: { pid: 4243, port: 3456 },
  }, 'full-key');
  const config = await deployConfigFile({
    port: responder.port,
    trustLoopback: false,
    clientKeys: [
      { name: 'analytics', key: 'inference-key', scope: 'inference' },
      { name: 'operator', key: 'full-key', scope: 'full' },
    ],
  });
  try {
    const fx = fixture();
    fx.dependencies.readDeployment = async () => deploymentMetadata(fx.layout, { configPath: config.path });
    delete fx.dependencies.checkHealth;
    const result = await createDeployManager(fx.dependencies).deployRef({ ref: 'master' });
    assert.equal(result.ok, true);
    assert.equal(responder.requests[0].key, 'full-key');
    assert.equal(responder.requests.some(request => request.key === 'inference-key'), false);
  } finally {
    await responder.close();
    await config.cleanup();
  }
});

// A timed-out systemctl restart is not yet a failed deploy: systemd may finish
// the job after the CLI deadline. Follow it to its final state before rolling back.
test('an unknown systemd state fails without rolling back the links', async () => {
  const fx = fixture();
  fx.dependencies.readDeployment = async () => deploymentMetadata(fx.layout);
  let restarts = 0;
  const run = (command, argv) => {
    if (command === 'systemctl' && argv[0] === 'restart') {
      restarts += 1;
      return { code: 1, stdout: '', stderr: 'timed out', timedOut: true };
    }
    if (command === 'systemctl' && argv[0] === 'show') {
      if (argv[2] === 'MainPID') return { code: 0, stdout: '4242\n', stderr: '' };
      return { code: 1, stdout: '', stderr: 'D-Bus timeout' };
    }
    if (command === 'systemctl' && argv[0] === 'is-enabled') return { code: 0, stdout: 'enabled\n', stderr: '' };
    if (command === 'systemctl' && argv[0] === 'is-active') return { code: 0, stdout: 'active\n', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  fx.dependencies.service = createDeployServiceAdapter({ layout: fx.layout, run, sleep: async () => {} });
  await assert.rejects(
    createDeployManager(fx.dependencies).deployRef({ ref: 'master' }),
    error => {
      assert.match(error.message, /state unknown after 60s/);
      assert.match(error.message, /systemctl status teamclaude/);
      assert.match(error.message, /docs\/deployment\.md/);
      return true;
    },
  );
  assert.ok(fx.calls.includes('activateCandidate'));
  assert.equal(fx.calls.includes('restoreSelection'), false);
  assert.equal(restarts, 1);
});

test('restart health rejects an unchanged MainPID', async () => {
  const fx = fixture();
  fx.dependencies.readDeployment = async () => deploymentMetadata(fx.layout);
  fx.dependencies.service.mainPid = async () => ({ ok: true, pid: 5000 });
  fx.dependencies.service.restart = async () => { fx.calls.push('restartService'); };
  fx.dependencies.checkHealth = async () => 5000;
  await assert.rejects(
    createDeployManager(fx.dependencies).deployRef({ ref: 'master' }),
    /did not become healthy|Rollback also failed/i,
  );
  assert.ok(fx.calls.includes('restoreSelection'));
});

test('restart health rejects an HTTP pid that does not match MainPID', async () => {
  const fx = fixture();
  fx.dependencies.readDeployment = async () => deploymentMetadata(fx.layout);
  let pid = 5000;
  fx.dependencies.service.mainPid = async () => ({ ok: true, pid });
  fx.dependencies.service.restart = async () => { fx.calls.push('restartService'); pid += 1; };
  fx.dependencies.checkHealth = async () => pid + 1;
  await assert.rejects(
    createDeployManager(fx.dependencies).deployRef({ ref: 'master' }),
    /did not become healthy|Rollback also failed/i,
  );
  assert.ok(fx.calls.includes('restoreSelection'));
});

test('restart health accepts a fresh MainPID matching the HTTP pid', async () => {
  const fx = fixture();
  fx.dependencies.readDeployment = async () => deploymentMetadata(fx.layout);
  let pid = 5000;
  fx.dependencies.service.mainPid = async () => ({ ok: true, pid });
  fx.dependencies.service.restart = async () => { fx.calls.push('restartService'); pid += 1; };
  fx.dependencies.checkHealth = async () => pid;
  const result = await createDeployManager(fx.dependencies).deployRef({ ref: 'master' });
  assert.equal(result.ok, true);
  assert.equal(fx.calls.includes('restoreSelection'), false);
});

test('an unreadable baseline MainPID refuses before changing links', async () => {
  const deploy = fixture();
  deploy.dependencies.readDeployment = async () => deploymentMetadata(deploy.layout);
  deploy.dependencies.service.mainPid = async () => ({ ok: false });
  await assert.rejects(
    createDeployManager(deploy.dependencies).deployRef({ ref: 'master' }),
    /cannot read the running teamclaude service MainPID/,
  );
  assert.equal(deploy.calls.includes('activateCandidate'), false);

  const rollback = fixture();
  rollback.dependencies.readDeployment = async () => deploymentMetadata(rollback.layout);
  rollback.dependencies.service.mainPid = async () => ({ ok: false });
  await assert.rejects(
    createDeployManager(rollback.dependencies).rollback(),
    /cannot read the running teamclaude service MainPID/,
  );
  assert.equal(rollback.calls.includes('swapForRollback'), false);
});

test('HTTP healthy with an unreadable MainPID is unknown state and leaves links', async () => {
  const fx = fixture();
  fx.dependencies.readDeployment = async () => deploymentMetadata(fx.layout);
  let reads = 0;
  fx.dependencies.service.mainPid = async () => {
    reads += 1;
    return reads === 1 ? { ok: true, pid: 4242 } : { ok: false };
  };
  fx.dependencies.service.restart = async () => { fx.calls.push('restartService'); };
  fx.dependencies.checkHealth = async () => 4243;
  await assert.rejects(
    createDeployManager(fx.dependencies).deployRef({ ref: 'master' }),
    error => {
      assert.match(error.message, /MainPID cannot be read/);
      assert.match(error.message, /systemctl status teamclaude/);
      return true;
    },
  );
  assert.ok(fx.calls.includes('activateCandidate'));
  assert.equal(fx.calls.includes('restoreSelection'), false);
});

test('a redirecting status answer is refused', async () => {
  const requested = [];
  const server = createServer((req, res) => {
    requested.push(req.url);
    if (req.url === '/teamclaude/status') {
      res.writeHead(302, { location: '/ok' });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ accounts: [], server: { pid: 4243 } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const config = await deployConfigFile({ port, apiKey: 'deploy-key' });
  try {
    const fx = fixture();
    fx.dependencies.readDeployment = async () => deploymentMetadata(fx.layout, { configPath: config.path });
    delete fx.dependencies.checkHealth;
    await assert.rejects(
      createDeployManager(fx.dependencies).deployRef({ ref: 'master' }),
      /did not become healthy|Rollback also failed/i,
    );
    assert.equal(requested.includes('/ok'), false, 'the redirect target was never fetched');
  } finally {
    await new Promise(resolve => server.close(resolve));
    await config.cleanup();
  }
});

test('a timed-out restart that settles active is success and does not roll back', async () => {
  const fx = fixture();
  fx.dependencies.readDeployment = async () => deploymentMetadata(fx.layout);
  let restarts = 0;
  let mainPid = 4242;
  const showStates = [
    { code: 0, stdout: 'ActiveState=activating\nSubState=start\nJob=42 /org/freedesktop/systemd1/job/42\n', stderr: '' },
    { code: 0, stdout: 'ActiveState=active\nSubState=running\nJob=\n', stderr: '' },
  ];
  const run = (command, argv) => {
    if (command === 'systemctl' && argv[0] === 'restart') {
      restarts += 1;
      mainPid += 1;
      return restarts === 1
        ? { code: 1, stdout: '', stderr: 'timed out', timedOut: true }
        : { code: 0, stdout: '', stderr: '' };
    }
    if (command === 'systemctl' && argv[0] === 'show') {
      if (argv[2] === 'MainPID') return { code: 0, stdout: `${mainPid}\n`, stderr: '' };
      return showStates.shift();
    }
    if (command === 'systemctl' && argv[0] === 'is-enabled') return { code: 0, stdout: 'enabled\n', stderr: '' };
    if (command === 'systemctl' && argv[0] === 'is-active') return { code: 0, stdout: 'active\n', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  fx.dependencies.checkHealth = async () => mainPid;
  fx.dependencies.service = createDeployServiceAdapter({ layout: fx.layout, run, sleep: async () => {} });
  const result = await createDeployManager(fx.dependencies).deployRef({ ref: 'master' });
  assert.equal(result.ok, true);
  assert.equal(fx.calls.includes('restoreSelection'), false);
  assert.equal(restarts, 1);
});

test('a timed-out restart that settles failed rolls back', async () => {
  const fx = fixture();
  fx.dependencies.readDeployment = async () => deploymentMetadata(fx.layout);
  let restarts = 0;
  let mainPid = 4242;
  const showStates = [
    { code: 0, stdout: 'ActiveState=activating\nSubState=auto-restart\nJob=\n', stderr: '' },
    { code: 0, stdout: 'ActiveState=failed\nSubState=failed\nJob=\n', stderr: '' },
  ];
  const run = (command, argv) => {
    if (command === 'systemctl' && argv[0] === 'restart') {
      restarts += 1;
      // The failed unit has no process; the rollback restart gets a new one.
      mainPid = restarts === 1 ? 0 : 4243;
      return restarts === 1
        ? { code: 1, stdout: '', stderr: 'timed out', timedOut: true }
        : { code: 0, stdout: '', stderr: '' };
    }
    if (command === 'systemctl' && argv[0] === 'show') {
      if (argv[2] === 'MainPID') return { code: 0, stdout: `${mainPid}\n`, stderr: '' };
      return showStates.shift() ?? { code: 0, stdout: 'ActiveState=failed\nSubState=failed\nJob=\n', stderr: '' };
    }
    if (command === 'systemctl' && argv[0] === 'is-enabled') return { code: 0, stdout: 'enabled\n', stderr: '' };
    if (command === 'systemctl' && argv[0] === 'is-active') return { code: 0, stdout: 'active\n', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  fx.dependencies.checkHealth = async () => mainPid;
  fx.dependencies.service = createDeployServiceAdapter({ layout: fx.layout, run, sleep: async () => {} });
  await assert.rejects(
    createDeployManager(fx.dependencies).deployRef({ ref: 'master' }),
    /final state failed\/failed/,
  );
  assert.ok(fx.calls.includes('activateCandidate'));
  assert.ok(fx.calls.includes('restoreSelection'));
  assert.equal(restarts, 2);
});
