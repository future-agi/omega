#!/usr/bin/env node
// Offline receipt for the publishable bundle. Run after the CLI has been built.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, symlink, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const cliDir = path.resolve(here, '..');
const repoDir = path.resolve(cliDir, '..', '..');
const bundleDir = path.join(cliDir, 'dist-bundle');
const installerPath = path.join(repoDir, 'install.sh');
const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
const nodeDir = path.dirname(process.execPath);

function run(command, args, options = {}) {
  return execFileSync(command, args, {
    cwd: options.cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      ...options.env,
      HOME: options.home ?? process.env.HOME,
      NODE_PATH: '',
      PATH: `${nodeDir}${path.delimiter}${options.env?.PATH ?? process.env.PATH ?? ''}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function runPty(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      ...options.env,
      HOME: options.home ?? process.env.HOME,
      NODE_PATH: '',
      PATH: `${nodeDir}${path.delimiter}${options.env?.PATH ?? process.env.PATH ?? ''}`,
      TERM: 'xterm-256color',
    };
    let output = '';
    let stderr = '';
    let settled = false;
    // BSD script requires its own stdin to be a terminal. Node has no portable
    // openpty API, so use Python's standard-library pty adapter solely to give
    // script(1) a parent PTY. The command itself is still direct Node argv, not
    // a login shell; Linux's script -c form is its required platform syntax.
    const ptyAdapter = String.raw`
import fcntl, json, os, pty, shlex, struct, subprocess, sys, termios, threading, time
node, command, cwd, *args = sys.argv[1:]
if sys.platform == 'darwin':
    script_argv = ['script', '-q', '-e', os.devnull, node, command, *args]
elif sys.platform.startswith('linux'):
    script_argv = ['script', '-q', '-e', '-c', shlex.join([node, command, *args]), os.devnull]
else:
    raise RuntimeError('script(1) PTY adapter supports only Darwin and Linux')
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 120, 0, 0))
process = subprocess.Popen(script_argv, stdin=slave, stdout=slave, stderr=subprocess.PIPE, cwd=cwd, env=os.environ.copy(), start_new_session=True)
os.close(slave)
captured = bytearray()
def drain():
    while True:
        try:
            chunk = os.read(master, 4096)
        except OSError:
            return
        if not chunk:
            return
        captured.extend(chunk)
reader = threading.Thread(target=drain, daemon=True)
reader.start()
try:
    time.sleep(1.5)
    os.write(master, b'release smoke interaction')
    time.sleep(0.2)
    os.write(master, b'\r')
    time.sleep(0.8)
    os.write(master, b'/exit')
    time.sleep(0.2)
    os.write(master, b'\r')
    process.wait(timeout=30)
except subprocess.TimeoutExpired:
    os.killpg(process.pid, 15)
    process.wait(timeout=3)
    raise RuntimeError('installed TUI PTY smoke timed out')
finally:
    try:
        os.close(master)
    except OSError:
        pass
    reader.join(timeout=1)
stderr = process.stderr.read().decode('utf-8', 'replace') if process.stderr else ''
print(json.dumps({'code': process.returncode, 'output': captured.decode('utf-8', 'replace'), 'stderr': stderr}))
`;
    const child = spawn('python3', ['-c', ptyAdapter, process.execPath, command, options.cwd, ...args], {
      cwd: options.cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve(result);
    };
    child.on('error', (error) => finish(new Error(`script(1) PTY adapter could not start: ${error.message}`)));
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => {
      if (code !== 0) {
        finish(new Error(`script(1) is required for the installed TUI release smoke: ${stderr || output}`));
        return;
      }
      try {
        finish(null, JSON.parse(output));
      } catch (error) {
        finish(new Error(`script(1) PTY adapter returned invalid output: ${error.message}\n${output}\n${stderr}`));
      }
    });
    const timeout = setTimeout(() => {
      child.kill('SIGTERM');
      finish(new Error(`installed TUI PTY adapter timed out\n${output}\n${stderr}`));
    }, 40_000);
  });
}

async function seedPreviousInstall(root) {
  await mkdir(root, { recursive: true });
  const canonicalRoot = await realpath(root);
  const installDir = path.join(canonicalRoot, 'install');
  const binDir = path.join(canonicalRoot, 'bin');
  const previousExecutable = path.join(installDir, 'node_modules', '.bin', 'omega');
  const packageDir = path.join(installDir, 'node_modules', '@omega', 'cli');
  const command = path.join(binDir, 'omega');
  const ownerId = `fixture-${path.basename(root)}`;
  await mkdir(path.dirname(previousExecutable), { recursive: true });
  await mkdir(packageDir, { recursive: true });
  await mkdir(binDir, { recursive: true });
  await writeFile(previousExecutable, '#!/usr/bin/env bash\nprintf "previous omega\\n"\n');
  await chmod(previousExecutable, 0o755);
  await writeFile(path.join(packageDir, 'package.json'), '{"name":"@omega/cli","version":"previous"}\n');
  await symlink(previousExecutable, command);
  await writeFile(path.join(installDir, '.omega-install-owner'), artifactOwner('omega-cli-install-owner-v1', ownerId, installDir, command));
  await writeFile(path.join(binDir, '.omega-install-link-owner'), artifactOwner('omega-cli-link-owner-v1', ownerId, installDir, command));
  return { installDir, binDir, command, ownerId };
}

function artifactOwner(version, id, installDir, command) {
  return `${version}\nid=${id}\ninstall=${installDir}\ncommand=${command}\ntarget=${path.join(installDir, 'node_modules', '.bin', 'omega')}\n`;
}

function installerEnv(bundleDir, installDir, binDir, extra = {}) {
  return {
    OMEGA_INSTALL_TEST_BUNDLE_DIR: bundleDir,
    OMEGA_INSTALL_DIR: installDir,
    OMEGA_BIN_DIR: binDir,
    ...extra,
  };
}

function runInstaller(bundleDir, root, installDir, binDir, extra = {}) {
  return run('bash', [installerPath], {
    cwd: repoDir,
    home: root,
    env: installerEnv(bundleDir, installDir, binDir, extra),
  });
}

function runUninstaller(bundleDir, root, installDir, binDir, { purge = false, env = {} } = {}) {
  return run('bash', [installerPath, 'uninstall', ...(purge ? ['--purge'] : [])], {
    cwd: repoDir,
    home: root,
    env: installerEnv(bundleDir, installDir, binDir, env),
  });
}

function spawnInstaller(bundleDir, root, installDir, binDir, extra = {}) {
  return spawnLifecycle(bundleDir, root, installDir, binDir, [], extra);
}

function spawnUninstaller(bundleDir, root, installDir, binDir, extra = {}) {
  return spawnLifecycle(bundleDir, root, installDir, binDir, ['uninstall'], extra);
}

function spawnLifecycle(bundleDir, root, installDir, binDir, args, extra = {}) {
  const env = {
    ...process.env,
    ...installerEnv(bundleDir, installDir, binDir, extra),
    HOME: root,
    NODE_PATH: '',
    PATH: `${nodeDir}${path.delimiter}${process.env.PATH ?? ''}`,
  };
  const child = spawn('bash', [installerPath, ...args], { cwd: repoDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const completion = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return { child, completion };
}

async function exists(target) {
  try {
    await lstat(target);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

function installerLockPath(installDir) {
  return path.join(path.dirname(installDir), `.${path.basename(installDir)}.omega-install.lock`);
}

async function assertPreviousInstall(root, installDir, command) {
  const previousSource = await readFile(path.join(installDir, 'node_modules', '.bin', 'omega'), 'utf8');
  assert.match(previousSource, /previous omega/);
  assert.equal(await readlink(command), path.join(installDir, 'node_modules', '.bin', 'omega'));
  assert.equal(run(command, [], { cwd: root, home: root }).trim(), 'previous omega');
  assert.equal(await exists(path.join(installDir, 'install')), false, 'installer must never nest stage/install under INSTALL_DIR');
  assert.equal(await exists(installerLockPath(installDir)), false, 'installer lock must be released after failure');
}

async function assertRollbackAfterInjectedFailure(bundleDir, tempDir, failAt) {
  const root = path.join(tempDir, `rollback-${failAt}`);
  try {
    const { installDir, binDir, command } = await seedPreviousInstall(root);
    let failure;
    try {
      runInstaller(bundleDir, root, installDir, binDir, { OMEGA_INSTALL_TEST_FAIL_AT: failAt });
    } catch (error) {
      failure = error;
    }
    assert(failure, `${failAt} must fail the installer`);
    assert.match(String(failure.stderr ?? failure.message), /injected install failure/);
    await assertPreviousInstall(root, installDir, command);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function assertRollbackAfterInjectedSignal(bundleDir, tempDir, phase, signal) {
  const root = path.join(tempDir, `signal-${phase}`);
  try {
    const { installDir, binDir, command } = await seedPreviousInstall(root);
    let failure;
    try {
      runInstaller(bundleDir, root, installDir, binDir, {
        OMEGA_INSTALL_TEST_SIGNAL_AT: phase,
        OMEGA_INSTALL_TEST_SIGNAL_NAME: signal,
      });
    } catch (error) {
      failure = error;
    }
    assert(failure, `${signal} at ${phase} must terminate the installer`);
    await assertPreviousInstall(root, installDir, command);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function assertTargetRecreationFailsCleanly(bundleDir, tempDir) {
  const root = path.join(tempDir, 'target-recreation');
  try {
    const { installDir, binDir, command } = await seedPreviousInstall(root);
    let failure;
    try {
      runInstaller(bundleDir, root, installDir, binDir, {
        OMEGA_INSTALL_TEST_RECREATE_TARGET_AT: 'before-new-install-move',
      });
    } catch (error) {
      failure = error;
    }
    assert(failure, 'recreated install target must fail the commit');
    assert.match(String(failure.stderr ?? failure.message), /Install target was recreated during commit/);
    await assertPreviousInstall(root, installDir, command);
    const conflicts = (await readdir(root)).filter((name) => name.startsWith('.omega-conflict.'));
    assert.equal(conflicts.length, 1, 'unexpected recreated target must be preserved in one conflict quarantine');
    assert.match(await readFile(path.join(root, conflicts[0], 'recreated-by-test'), 'utf8'), /before-new-install-move/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function waitForPath(target, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await exists(target)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${target}`);
}

async function assertConcurrentInstallIsLocked(bundleDir, tempDir) {
  const root = path.join(tempDir, 'concurrent-install');
  const ready = path.join(root, 'lock-ready');
  const release = path.join(root, 'lock-release');
  let first;
  try {
    const { installDir, binDir, command } = await seedPreviousInstall(root);
    first = spawnInstaller(bundleDir, root, installDir, binDir, {
      OMEGA_INSTALL_TEST_HOLD_AT: 'lock-held',
      OMEGA_INSTALL_TEST_READY_FILE: ready,
      OMEGA_INSTALL_TEST_RELEASE_FILE: release,
    });
    await waitForPath(ready);

    let secondFailure;
    try {
      runInstaller(bundleDir, root, installDir, binDir);
    } catch (error) {
      secondFailure = error;
    }
    assert(secondFailure, 'second concurrent installer must fail closed');
    assert.match(String(secondFailure.stderr ?? secondFailure.message), /Another installer \(pid \d+\) holds/);
    assert.equal(run(command, [], { cwd: root, home: root }).trim(), 'previous omega', 'losing installer must not alter the command');

    await writeFile(release, 'release\n');
    const winner = await first.completion;
    first = undefined;
    assert.equal(winner.code, 0, `lock winner must install successfully\n${winner.stderr}`);
    assert.notEqual(run(command, ['--version'], { cwd: root, home: root }).trim(), 'previous omega');
    assert.equal(await exists(path.join(installDir, 'install')), false, 'concurrent install must not create INSTALL_DIR/install');
    assert.equal(await exists(installerLockPath(installDir)), false, 'winning installer must release the lock');
  } finally {
    await writeFile(release, 'release\n').catch(() => undefined);
    if (first?.child.exitCode === null) first.child.kill('SIGTERM');
    if (first !== undefined) await first.completion.catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}

async function assertStaleLockRecoveryAndOwnership(bundleDir, tempDir) {
  const staleRoot = path.join(tempDir, 'stale-lock');
  const mismatchRoot = path.join(tempDir, 'mismatched-lock');
  try {
    const stale = await seedPreviousInstall(staleRoot);
    const staleLock = installerLockPath(stale.installDir);
    const canonicalStaleInstall = path.join(await realpath(path.dirname(stale.installDir)), path.basename(stale.installDir));
    await mkdir(staleLock, { recursive: true });
    await writeFile(path.join(staleLock, 'owner'), `omega-install-lock-v1\npid=2147483647\ntoken=stale-owner\ninstall=${canonicalStaleInstall}\n`);
    runInstaller(bundleDir, staleRoot, stale.installDir, stale.binDir);
    assert.notEqual(run(stale.command, ['--version'], { cwd: staleRoot, home: staleRoot }).trim(), 'previous omega');
    assert.equal(await exists(staleLock), false, 'stale lock must be reclaimed and released');
    assert.equal(await exists(path.join(stale.installDir, 'install')), false);

    const mismatch = await seedPreviousInstall(mismatchRoot);
    const mismatchLock = installerLockPath(mismatch.installDir);
    const canonicalMismatchInstall = path.join(await realpath(path.dirname(mismatch.installDir)), path.basename(mismatch.installDir));
    await mkdir(mismatchLock, { recursive: true });
    await writeFile(path.join(mismatchLock, 'owner'), `omega-install-lock-v1\npid=2147483647\ntoken=wrong-target\ninstall=${canonicalMismatchInstall}-other\n`);
    let failure;
    try {
      runInstaller(bundleDir, mismatchRoot, mismatch.installDir, mismatch.binDir);
    } catch (error) {
      failure = error;
    }
    assert(failure, 'mismatched stale lock ownership must fail closed');
    assert.match(String(failure.stderr ?? failure.message), /lock ownership does not match target/i);
    assert.equal(run(mismatch.command, [], { cwd: mismatchRoot, home: mismatchRoot }).trim(), 'previous omega');
  } finally {
    await rm(staleRoot, { recursive: true, force: true });
    await rm(mismatchRoot, { recursive: true, force: true });
  }
}

async function assertInstallerPathSafety(bundleDir, tempDir) {
  const root = path.join(tempDir, 'path-safety');
  const binDir = path.join(root, 'bin');
  await mkdir(binDir, { recursive: true });
  try {
    let relativeFailure;
    try {
      runInstaller(bundleDir, root, 'relative-install', binDir);
    } catch (error) {
      relativeFailure = error;
    }
    assert(relativeFailure, 'relative install target must fail closed');
    assert.match(String(relativeFailure.stderr ?? relativeFailure.message), /OMEGA_INSTALL_DIR must be an absolute path/);

    const installDir = path.join(root, 'overlap-install');
    const nestedBinDir = path.join(installDir, 'bin');
    let overlapFailure;
    try {
      runInstaller(bundleDir, root, installDir, nestedBinDir);
    } catch (error) {
      overlapFailure = error;
    }
    assert(overlapFailure, 'overlapping command/install targets must fail closed');
    assert.match(String(overlapFailure.stderr ?? overlapFailure.message), /OMEGA_BIN_DIR must not be inside OMEGA_INSTALL_DIR/);
    assert.equal(await exists(installDir), false, 'path validation must reject overlap before creating either target');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function ownerId(ownerText) {
  const match = ownerText.match(/^id=(.+)$/m);
  assert(match, 'ownership receipt must contain an id');
  return match[1];
}

async function assertInstallUpgradeRollbackUninstallLifecycle(bundleDir, tempDir) {
  const root = path.join(tempDir, 'artifact-lifecycle');
  await mkdir(root, { recursive: true });
  const canonicalRoot = await realpath(root);
  const installDir = path.join(canonicalRoot, 'install');
  const binDir = path.join(canonicalRoot, 'bin');
  const command = path.join(binDir, 'omega');
  const installOwner = path.join(installDir, '.omega-install-owner');
  const linkOwner = path.join(binDir, '.omega-install-link-owner');
  const userData = path.join(canonicalRoot, 'omega-home');
  const workspaceData = path.join(canonicalRoot, 'workspace', '.omega');
  const lifecycleEnv = { OMEGA_HOME: userData };
  try {
    runInstaller(bundleDir, root, installDir, binDir, lifecycleEnv);
    assert.equal(await exists(installDir), true, 'fresh install must materialize the artifact');
    assert.equal(await readlink(command), path.join(installDir, 'node_modules', '.bin', 'omega'));
    const freshId = ownerId(await readFile(installOwner, 'utf8'));
    assert.equal(ownerId(await readFile(linkOwner, 'utf8')), freshId, 'install and link receipts must agree');
    assert.match(run(command, ['--version'], { cwd: root, home: root }), /\d+\.\d+\.\d+/);

    await mkdir(userData, { recursive: true });
    await writeFile(path.join(userData, 'config.json'), '{"preserve":true}\n');
    await mkdir(workspaceData, { recursive: true });
    await writeFile(path.join(workspaceData, 'chat-sessions.json'), '[]\n');

    runInstaller(bundleDir, root, installDir, binDir, lifecycleEnv);
    const upgradedId = ownerId(await readFile(installOwner, 'utf8'));
    assert.notEqual(upgradedId, freshId, 'successful upgrade must publish a new ownership generation');
    assert.equal(ownerId(await readFile(linkOwner, 'utf8')), upgradedId);

    let upgradeFailure;
    try {
      runInstaller(bundleDir, root, installDir, binDir, {
        ...lifecycleEnv,
        OMEGA_INSTALL_TEST_FAIL_AT: 'after-command-link-update',
      });
    } catch (error) {
      upgradeFailure = error;
    }
    assert(upgradeFailure, 'injected upgrade failure must exercise rollback');
    assert.equal(ownerId(await readFile(installOwner, 'utf8')), upgradedId, 'rollback must restore prior install receipt');
    assert.equal(ownerId(await readFile(linkOwner, 'utf8')), upgradedId, 'rollback must restore prior link receipt');
    assert.match(run(command, ['--version'], { cwd: root, home: root }), /\d+\.\d+\.\d+/);

    let uninstallSignal;
    try {
      runUninstaller(bundleDir, root, installDir, binDir, {
        env: { ...lifecycleEnv, OMEGA_INSTALL_TEST_SIGNAL_AT: 'inside-uninstall-install-move', OMEGA_INSTALL_TEST_SIGNAL_NAME: 'TERM' },
      });
    } catch (error) {
      uninstallSignal = error;
    }
    assert(uninstallSignal, 'interrupted uninstall must fail');
    assert.equal(ownerId(await readFile(installOwner, 'utf8')), upgradedId, 'interrupted uninstall must restore the artifact');
    assert.equal(ownerId(await readFile(linkOwner, 'utf8')), upgradedId, 'interrupted uninstall must restore PATH ownership');
    assert.match(run(command, ['--version'], { cwd: root, home: root }), /\d+\.\d+\.\d+/);

    runUninstaller(bundleDir, root, installDir, binDir, { env: lifecycleEnv });
    assert.equal(await exists(installDir), false, 'uninstall must remove the exact installed artifact');
    assert.equal(await exists(command), false, 'uninstall must remove the PATH link');
    assert.equal(await exists(linkOwner), false, 'uninstall must remove the link ownership receipt');
    assert.equal(await exists(userData), true, 'default uninstall must preserve OMEGA_HOME');
    assert.equal(await exists(workspaceData), true, 'default uninstall must preserve workspace .omega data');
    assert.throws(
      () => execFileSync('omega', ['--version'], { cwd: root, env: { PATH: binDir }, stdio: 'ignore' }),
      /ENOENT/,
      'omega must no longer resolve through the managed PATH directory',
    );

    const second = runUninstaller(bundleDir, root, installDir, binDir, { env: lifecycleEnv });
    assert.match(second, /already uninstalled/, 'second uninstall must be idempotent');
    let purgeSignal;
    try {
      runUninstaller(bundleDir, root, installDir, binDir, {
        purge: true,
        env: { ...lifecycleEnv, OMEGA_INSTALL_TEST_SIGNAL_AT: 'inside-user-data-purge-move', OMEGA_INSTALL_TEST_SIGNAL_NAME: 'TERM' },
      });
    } catch (error) {
      purgeSignal = error;
    }
    assert(purgeSignal, 'interrupted purge must fail');
    assert.equal(await exists(path.join(userData, 'config.json')), true, 'interrupted purge must restore OMEGA_HOME');
    runUninstaller(bundleDir, root, installDir, binDir, { purge: true, env: lifecycleEnv });
    assert.equal(await exists(userData), false, 'explicit purge must remove the resolved OMEGA_HOME');
    assert.equal(await exists(workspaceData), true, 'purge must never remove workspace .omega data');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function assertConcurrentInstallUninstallSerialization(bundleDir, tempDir) {
  const root = path.join(tempDir, 'concurrent-install-uninstall');
  const ready = path.join(root, 'uninstall-lock-ready');
  const release = path.join(root, 'uninstall-lock-release');
  let uninstaller;
  try {
    const { installDir, binDir, command } = await seedPreviousInstall(root);
    uninstaller = spawnUninstaller(bundleDir, root, installDir, binDir, {
      OMEGA_INSTALL_TEST_HOLD_AT: 'lock-held',
      OMEGA_INSTALL_TEST_READY_FILE: ready,
      OMEGA_INSTALL_TEST_RELEASE_FILE: release,
    });
    await waitForPath(ready);
    let installFailure;
    try {
      runInstaller(bundleDir, root, installDir, binDir);
    } catch (error) {
      installFailure = error;
    }
    assert(installFailure, 'install must serialize behind an active uninstall');
    assert.match(String(installFailure.stderr ?? installFailure.message), /Another installer \(pid \d+\) holds/);
    assert.equal(run(command, [], { cwd: root, home: root }).trim(), 'previous omega');

    await writeFile(release, 'release\n');
    const winner = await uninstaller.completion;
    uninstaller = undefined;
    assert.equal(winner.code, 0, `uninstall lock winner must succeed\n${winner.stderr}`);
    assert.equal(await exists(installDir), false);
    assert.equal(await exists(command), false);
  } finally {
    await writeFile(release, 'release\n').catch(() => undefined);
    if (uninstaller?.child.exitCode === null) uninstaller.child.kill('SIGTERM');
    if (uninstaller !== undefined) await uninstaller.completion.catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}

async function assertUninstallOwnershipMismatchRefusal(bundleDir, tempDir) {
  const root = path.join(tempDir, 'uninstall-mismatch');
  try {
    const { installDir, binDir, command } = await seedPreviousInstall(root);
    const expectedTarget = path.join(installDir, 'node_modules', '.bin', 'omega');
    await rm(command, { force: true });
    await symlink(path.join(root, 'not-owned'), command);
    let linkFailure;
    try {
      runUninstaller(bundleDir, root, installDir, binDir);
    } catch (error) {
      linkFailure = error;
    }
    assert(linkFailure, 'uninstall must refuse a mismatched command link');
    assert.match(String(linkFailure.stderr ?? linkFailure.message), /does not exactly match this installer/);
    assert.equal(await exists(installDir), true, 'mismatch refusal must preserve the artifact');
    assert.equal(await readlink(command), path.join(root, 'not-owned'), 'mismatch refusal must preserve the foreign link');

    await rm(command, { force: true });
    await symlink(expectedTarget, command);
    const linkOwner = path.join(binDir, '.omega-install-link-owner');
    const receipt = await readFile(linkOwner, 'utf8');
    await writeFile(linkOwner, receipt.replace(`install=${installDir}`, `install=${installDir}-other`));
    let ownerFailure;
    try {
      runUninstaller(bundleDir, root, installDir, binDir);
    } catch (error) {
      ownerFailure = error;
    }
    assert(ownerFailure, 'uninstall must refuse mismatched ownership paths');
    assert.match(String(ownerFailure.stderr ?? ownerFailure.message), /does not exactly match this installer/);
    assert.equal(await exists(installDir), true);
    assert.equal(await readlink(command), expectedTarget);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function assertPurgePathSafety(bundleDir, tempDir) {
  const root = path.join(tempDir, 'purge-safety');
  await mkdir(root, { recursive: true });
  const canonicalRoot = await realpath(root);
  const installDir = path.join(canonicalRoot, 'install');
  const binDir = path.join(canonicalRoot, 'bin');
  try {
    let homeFailure;
    try {
      runUninstaller(bundleDir, root, installDir, binDir, { purge: true, env: { OMEGA_HOME: canonicalRoot } });
    } catch (error) {
      homeFailure = error;
    }
    assert(homeFailure, 'purge must refuse OMEGA_HOME equal to HOME');
    assert.match(String(homeFailure.stderr ?? homeFailure.message), /Refusing to purge the home directory/);

    const actualData = path.join(canonicalRoot, 'actual-user-data');
    const linkedData = path.join(canonicalRoot, 'linked-user-data');
    await mkdir(actualData, { recursive: true });
    await writeFile(path.join(actualData, 'config.json'), '{"keep":true}\n');
    await symlink(actualData, linkedData);
    let symlinkFailure;
    try {
      runUninstaller(bundleDir, root, installDir, binDir, { purge: true, env: { OMEGA_HOME: linkedData } });
    } catch (error) {
      symlinkFailure = error;
    }
    assert(symlinkFailure, 'purge must refuse a symlinked OMEGA_HOME');
    assert.match(String(symlinkFailure.stderr ?? symlinkFailure.message), /Refusing to purge unsafe OMEGA_HOME/);
    assert.equal(await exists(path.join(actualData, 'config.json')), true, 'refused purge must preserve symlink target data');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function filesUnder(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await filesUnder(target)));
    else if (entry.isFile()) files.push(target);
  }
  return files;
}

async function main() {
  assert(nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 18), `Node.js >=22.18.0 is required; found ${process.version}`);
  const tempDir = await mkdtemp(path.join(tmpdir(), 'omega-bundle-install-'));
  try {
    run(process.execPath, ['scripts/bundle.mjs'], {
      cwd: cliDir,
      home: tempDir,
      env: { OMEGA_ESBUILD_PATH: path.join(tempDir, 'not-the-declared-dev-dependency.mjs') },
    });

    const manifest = JSON.parse(await readFile(path.join(bundleDir, 'package.json'), 'utf8'));
    assert.equal(manifest.engines?.node, '>=22.18.0');
    assert.equal(JSON.stringify(manifest).includes('workspace:'), false);
    assert.deepEqual(manifest.dependencies ?? {}, {});

    const bundleFiles = await filesUnder(bundleDir);
    const chunkFiles = bundleFiles.filter((file) => file.endsWith('.mjs') && file.includes(`${path.sep}chunks${path.sep}`));
    assert(chunkFiles.length > 0, 'bundle must include code-split chunks');
    const chunkSources = await Promise.all(chunkFiles.map((file) => readFile(file, 'utf8')));
    assert(chunkSources.some((source) => source.includes('runChatTui')), 'bundle must include a lazy Ink TUI chunk');
    const bundleSource = (await Promise.all(bundleFiles.filter((file) => file.endsWith('.mjs')).map((file) => readFile(file, 'utf8')))).join('\n');
    for (const external of ['ink', 'react', 'react/jsx-runtime', 'react-devtools-core']) {
      assert.equal(bundleSource.includes(`from "${external}"`) || bundleSource.includes(`from'${external}'`) || bundleSource.includes(`import("${external}")`) || bundleSource.includes(`import('${external}')`) || bundleSource.includes(`require("${external}")`) || bundleSource.includes(`require('${external}')`), false, `${external} must not be an unresolved artifact runtime external`);
    }
    assert.equal(bundleSource.includes(repoDir), false, 'bundle must not embed the checkout path');

    const packJson = run('npm', ['pack', '--json', '--pack-destination', tempDir], { cwd: bundleDir, home: tempDir });
    const [{ filename }] = JSON.parse(packJson);
    const tarball = path.join(tempDir, filename);
    assert.equal((await stat(tarball)).isFile(), true, 'npm pack must create a tarball');

    const installDir = path.join(tempDir, 'isolated-install');
    run('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', installDir, tarball], {
      cwd: tempDir,
      home: tempDir,
    });
    const executable = path.join(installDir, 'node_modules', '.bin', 'omega');
    assert.equal((await stat(executable)).isFile() || (await stat(executable)).isSymbolicLink(), true);
    const installedPackage = path.join(installDir, 'node_modules', '@omega', 'cli');
    assert.equal((await stat(installedPackage)).isDirectory(), true);
    assert.equal((await lstat(installedPackage)).isSymbolicLink(), false, 'packed install must not link to the checkout');

    const version = run(executable, ['--version'], { cwd: tempDir, home: tempDir }).trim();
    const help = run(executable, ['--help'], { cwd: tempDir, home: tempDir });
    assert(version.length > 0, 'omega --version must produce a version');
    assert.match(help, /omega/i, 'omega --help must launch from the isolated install');

    const pty = await runPty(executable, ['chat', '--demo', '--no-onboarding', '--workspace', tempDir], {
      cwd: tempDir,
      home: tempDir,
    });
    assert.equal(pty.code, 0, `installed lazy Ink TUI must exit successfully under a PTY${pty.output}`);
    assert.match(pty.output, /release smoke interaction/i, 'PTY must submit the deterministic demo interaction');

    for (const failAt of ['install-commit', 'after-install-commit', 'command-link-update', 'after-command-link-update']) {
      await assertRollbackAfterInjectedFailure(bundleDir, tempDir, failAt);
    }

    const signalCases = [
      ['before-old-install-move', 'HUP'],
      ['inside-old-install-move', 'INT'],
      ['after-old-install-move', 'TERM'],
      ['before-new-install-move', 'HUP'],
      ['inside-new-install-move', 'INT'],
      ['after-new-install-move', 'TERM'],
      ['before-command-link-move', 'HUP'],
      ['inside-command-link-move', 'INT'],
      ['after-command-link-move', 'TERM'],
    ];
    for (const [phase, signal] of signalCases) {
      await assertRollbackAfterInjectedSignal(bundleDir, tempDir, phase, signal);
    }
    await assertTargetRecreationFailsCleanly(bundleDir, tempDir);
    await assertConcurrentInstallIsLocked(bundleDir, tempDir);
    await assertStaleLockRecoveryAndOwnership(bundleDir, tempDir);
    await assertInstallerPathSafety(bundleDir, tempDir);
    await assertInstallUpgradeRollbackUninstallLifecycle(bundleDir, tempDir);
    await assertConcurrentInstallUninstallSerialization(bundleDir, tempDir);
    await assertUninstallOwnershipMismatchRefusal(bundleDir, tempDir);
    await assertPurgePathSafety(bundleDir, tempDir);

    process.stdout.write(
      `bundle/install smoke passed: Node ${process.version}; ${path.basename(tarball)}; ${version}; ${chunkFiles.length} chunks; installed Ink TUI PTY; signal rollback; install/upgrade/uninstall lifecycle; lock races\n`,
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  process.stderr.write(`bundle/install smoke failed: ${error.stack ?? error}\n`);
  process.exitCode = 1;
});
