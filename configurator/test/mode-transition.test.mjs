import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { resolveHardwareContext, runTransition } from '../mode-transition.mjs';
import { readTransitionHistory } from '../lib/transition-history.mjs';

const execFileAsync = promisify(execFile);
const script = new URL('../mode-transition.mjs', import.meta.url).pathname;
const stateCli = new URL('../state-cli.mjs', import.meta.url).pathname;

async function waitFor(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('timed out waiting for transition state');
}

async function waitForChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => child.once('exit', resolve));
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'spacewright-mode-'));
  const stateRoot = join(root, 'state');
  const fakeFish = join(root, 'fake-fish');
  const log = join(root, 'runs.log');
  await writeFile(fakeFish, `#!/bin/sh
trap 'printf "stopped %s\\n" "$3" >> "$FAKE_LOG"; exit 143' TERM INT
printf 'started %s\\n' "$3" >> "$FAKE_LOG"
printf '==> fake workspace step\\n'
sleep "$FAKE_DURATION" &
wait $!
printf 'completed %s\\n' "$3" >> "$FAKE_LOG"
printf 'SPACEWRIGHT_VERIFIED\\n'
`);
  await chmod(fakeFish, 0o755);
  return { root, stateRoot, fakeFish, log };
}

function args(stateRoot, mode) {
  return [script, 'run', mode, `--package-root=${process.cwd()}`, `--state-root=${stateRoot}`];
}

function workspaceArgs(stateRoot, workspace, mode) {
  return [script, 'workspace', workspace, mode, `--package-root=${process.cwd()}`, `--state-root=${stateRoot}`];
}

test('hardware context uses the confirmed profile and a concise setup label', async () => {
  const root = await mkdtemp(join(tmpdir(), 'spacewright-mode-context-'));
  const stateRoot = join(root, 'state');
  const configRoot = join(root, 'config');
  await mkdir(stateRoot, { recursive: true });
  await mkdir(configRoot, { recursive: true });
  await writeFile(join(stateRoot, 'machine.json'), `${JSON.stringify({ hardwareProfile: 'mac_mini', activeSetup: 'single_tall' })}\n`);
  await writeFile(join(configRoot, 'config.v3.json'), `${JSON.stringify({ hardwareProfiles: { mac_mini: { name: 'Mac mini', setups: { single_tall: { name: 'Single tall' } } } } })}\n`);
  try {
    assert.deepEqual(await resolveHardwareContext({ stateRoot, configRoot }), {
      hardwareLabel: 'Mac mini',
      setupLabel: 'Tall',
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a repeated request for the same mode is coalesced', async () => {
  const { root, stateRoot, fakeFish, log } = await fixture();
  const env = { ...process.env, SPACEWRIGHT_BANNER_DISABLE: '1', SPACEWRIGHT_TRANSITION_FISH: fakeFish, FAKE_LOG: log, FAKE_DURATION: '2' };
  const first = spawn(process.execPath, args(stateRoot, 'wide'), { env, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await waitFor(async () => (await readFile(log, 'utf8').catch(() => '')).includes('started'));
    const duplicate = await execFileAsync(process.execPath, args(stateRoot, 'wide'), { env });
    assert.match(duplicate.stderr, /duplicate request ignored/);
    assert.equal((await readFile(log, 'utf8')).match(/started/g)?.length, 1);
  } finally {
    first.kill('SIGTERM');
    await waitForChild(first);
    await rm(root, { recursive: true, force: true });
  }
});

test('an immediately completed child cannot outrun exit observation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'spacewright-mode-fast-'));
  const stateRoot = join(root, 'state');
  const env = { ...process.env, SPACEWRIGHT_BANNER_DISABLE: '1', SPACEWRIGHT_TRANSITION_FISH: '/usr/bin/true' };
  try {
    await assert.rejects(execFileAsync(process.execPath, args(stateRoot, 'wide'), { env, timeout: 2_000 }));
    const status = JSON.parse(await readFile(join(stateRoot, 'mode-transition', 'status.json'), 'utf8'));
    assert.equal(status.status, 'failed');
    const [history] = await readTransitionHistory(stateRoot);
    assert.equal(history.status, 'failed');
    assert.equal(history.scope, 'mode');
    assert.equal(history.targetLabel, 'Wide');
    assert.ok(history.durationMs >= 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('JSON mode keeps the verification marker out of stdout and propagates verification failures', async t => {
  const { root, stateRoot, fakeFish } = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { ...process.env, SPACEWRIGHT_BANNER_DISABLE: '1', SPACEWRIGHT_TRANSITION_FISH: fakeFish };
  const jsonArgs = [...args(stateRoot, 'wide'), '--json'];
  await writeFile(fakeFish, `#!/bin/sh
printf '%s\\n' '{"status":"completed","runId":"layout-run","verification":{"converged":true}}'
printf '%s\\n' '[WARN] example warning' >&2
if [ "$FAKE_UNVERIFIED" != 1 ]; then printf '%s\\n' SPACEWRIGHT_VERIFIED; fi
`);
  const { stdout, stderr } = await execFileAsync(process.execPath, jsonArgs, { env });
  const result = JSON.parse(stdout);
  assert.equal(result.status, 'completed');
  assert.equal(result.exitCode, 0);
  assert.equal(result.runId, 'layout-run');
  assert.ok(result.transitionRunId);
  assert.equal(result.verification.converged, true);
  assert.match(stderr, /example warning/);
  await assert.rejects(execFileAsync(process.execPath, jsonArgs, { env: { ...env, FAKE_UNVERIFIED: '1' } }), error => {
    assert.equal(error.code, 1);
    const failure = JSON.parse(error.stdout);
    assert.equal(failure.status, 'failed');
    assert.match(failure.reason.message, /without a verification marker/);
    return true;
  });
});

test('transition history retains warning, skipped-app, and failure diagnostics', async () => {
  const root = await mkdtemp(join(tmpdir(), 'spacewright-mode-history-'));
  const stateRoot = join(root, 'state');
  const fakeFish = join(root, 'fake-fish');
  await writeFile(fakeFish, `#!/bin/sh
printf '==> Arrange target\n'
printf '[WARN] ChatGPT is unavailable; skipping ChatGPT\n' >&2
printf '[ERROR] layout failed for required role\n' >&2
exit 7
`);
  await chmod(fakeFish, 0o755);
  try {
    const result = await runTransition({ mode: 'solo', packageRoot: process.cwd(), stateRoot, fishExecutable: fakeFish, bannerExecutable: null, sourceSpaceLabel: 'research_wide', scope: 'workspace', workspace: 'gtd_ai', targetKey: 'workspace:gtd_ai:solo', targetLabel: 'GTD AI · solo' });
    assert.equal(result.status, 'failed');
    const [history] = await readTransitionHistory(stateRoot);
    assert.equal(history.status, 'failed');
    assert.equal(history.workspace, 'gtd_ai');
    assert.equal(history.sourceSpaceLabel, 'research_wide');
    assert.match(history.skipped[0], /ChatGPT is unavailable/);
    assert.match(history.errors[0], /layout failed/);
    assert.ok(history.logTail.some((line) => line.includes('Arrange target')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the pre-transition workspace label is passed to the Fish run', async () => {
  const root = await mkdtemp(join(tmpdir(), 'spacewright-mode-source-'));
  const stateRoot = join(root, 'state');
  const fakeFish = join(root, 'fake-fish');
  const log = join(root, 'source.log');
  await writeFile(fakeFish, `#!/bin/sh\nprintf '%s\\n' "$SPACEWRIGHT_SOURCE_SPACE_LABEL" > ${JSON.stringify(log)}\n`);
  await chmod(fakeFish, 0o755);
  try {
    await runTransition({ mode: 'solo', packageRoot: process.cwd(), stateRoot, fishExecutable: fakeFish, bannerExecutable: null, sourceSpaceLabel: 'research_wide' });
    assert.equal((await readFile(log, 'utf8')).trim(), 'research_wide');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('state reconciliation cannot overlap an active mode transition', async () => {
  const { root, stateRoot, fakeFish, log } = await fixture();
  const env = { ...process.env, SPACEWRIGHT_BANNER_DISABLE: '1', SPACEWRIGHT_TRANSITION_FISH: fakeFish, FAKE_LOG: log, FAKE_DURATION: '2' };
  const transition = spawn(process.execPath, args(stateRoot, 'wide'), { env, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await waitFor(async () => (await readFile(log, 'utf8').catch(() => '')).includes('started'));
    await assert.rejects(execFileAsync(process.execPath, [
      stateCli, 'apply', 'wide',
      `--package-root=${root}`,
      `--config-root=${join(root, 'config')}`,
      `--state-root=${stateRoot}`,
    ], { env }), (error) => {
      assert.match(error.stderr, /another SpaceWright mutation|unrecognized live owner/);
      return true;
    });
  } finally {
    transition.kill('SIGTERM');
    await waitForChild(transition);
    await rm(root, { recursive: true, force: true });
  }
});

test('a mode transition does not replace an active state reconciliation run', async () => {
  const { root, stateRoot, fakeFish, log } = await fixture();
  const fakeConfigurator = join(root, 'configurator');
  const ownerScript = join(fakeConfigurator, 'state-cli.mjs');
  await mkdir(fakeConfigurator, { recursive: true });
  await writeFile(ownerScript, `
    import { mkdir, writeFile } from 'node:fs/promises';
    const lock = ${JSON.stringify(join(stateRoot, 'execution.lock'))};
    await mkdir(lock, { recursive: true });
    await writeFile(lock + '/owner.json', JSON.stringify({ runId: 'state-run', pid: process.pid, controller: 'state-cli' }));
    setTimeout(() => process.exit(0), 5000);
  `);
  const owner = spawn(process.execPath, [ownerScript], { stdio: 'ignore' });
  const env = { ...process.env, SPACEWRIGHT_BANNER_DISABLE: '1', SPACEWRIGHT_TRANSITION_FISH: fakeFish, FAKE_LOG: log, FAKE_DURATION: '0.1' };
  try {
    await waitFor(async () => (await readFile(join(stateRoot, 'execution.lock', 'owner.json'), 'utf8').catch(() => '')).includes('state-run'));
    await assert.rejects(execFileAsync(process.execPath, args(stateRoot, 'solo'), { env }), (error) => {
      assert.match(error.stderr, /another SpaceWright mutation|unrecognized live owner/);
      return true;
    });
    assert.equal(await readFile(log, 'utf8').catch(() => ''), '');
  } finally {
    owner.kill('SIGTERM');
    await waitForChild(owner);
    await rm(root, { recursive: true, force: true });
  }
});

test('a newer different mode replaces the active transition', async () => {
  const { root, stateRoot, fakeFish, log } = await fixture();
  const common = { ...process.env, SPACEWRIGHT_BANNER_DISABLE: '1', SPACEWRIGHT_TRANSITION_FISH: fakeFish, FAKE_LOG: log };
  const first = spawn(process.execPath, args(stateRoot, 'wide'), { env: { ...common, FAKE_DURATION: '10' }, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await waitFor(async () => (await readFile(log, 'utf8').catch(() => '')).includes('apply wide'));
    await execFileAsync(process.execPath, args(stateRoot, 'solo'), { env: { ...common, FAKE_DURATION: '0.1' } });
    await waitForChild(first);
    const lines = await readFile(log, 'utf8');
    assert.match(lines, /started .*apply wide/);
    assert.match(lines, /started .*apply solo/);
    assert.doesNotMatch(lines, /completed .*apply wide/);
    assert.match(lines, /completed .*apply solo/);
    const status = JSON.parse(await readFile(join(stateRoot, 'mode-transition', 'status.json'), 'utf8'));
    assert.equal(status.mode, 'solo');
    assert.equal(status.status, 'completed');
  } finally {
    if (first.exitCode === null) first.kill('SIGKILL');
    await rm(root, { recursive: true, force: true });
  }
});

test('a different workspace in the same mode replaces the active scoped transition', async () => {
  const { root, stateRoot, fakeFish, log } = await fixture();
  const common = { ...process.env, SPACEWRIGHT_BANNER_DISABLE: '1', SPACEWRIGHT_TRANSITION_FISH: fakeFish, FAKE_LOG: log };
  const first = spawn(process.execPath, workspaceArgs(stateRoot, 'gtd_ai', 'solo'), { env: { ...common, FAKE_DURATION: '10' }, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await waitFor(async () => (await readFile(log, 'utf8').catch(() => '')).includes('gtd_ai'));
    await execFileAsync(process.execPath, workspaceArgs(stateRoot, 'research', 'solo'), { env: { ...common, FAKE_DURATION: '0.1' } });
    await waitForChild(first);
    const lines = await readFile(log, 'utf8');
    assert.match(lines, /started .*SPACEWRIGHT_TRANSITION_PACKAGE_ROOT.*SPACEWRIGHT_TRANSITION_PACKAGE_ROOT\/bin\/spacewright.*apply gtd_ai solo/);
    assert.match(lines, /started .*SPACEWRIGHT_TRANSITION_PACKAGE_ROOT.*SPACEWRIGHT_TRANSITION_PACKAGE_ROOT\/bin\/spacewright.*apply research solo/);
    assert.doesNotMatch(lines, /completed .*gtd_ai solo/);
    assert.match(lines, /completed .*research solo/);
    const status = JSON.parse(await readFile(join(stateRoot, 'mode-transition', 'status.json'), 'utf8'));
    assert.equal(status.scope, 'workspace');
    assert.equal(status.workspace, 'research');
    assert.equal(status.mode, 'solo');
    assert.equal(status.status, 'completed');
  } finally {
    if (first.exitCode === null) first.kill('SIGKILL');
    await rm(root, { recursive: true, force: true });
  }
});

test('the cancellation command records cancellation and stops the child group', async () => {
  const { root, stateRoot, fakeFish, log } = await fixture();
  const env = { ...process.env, SPACEWRIGHT_BANNER_DISABLE: '1', SPACEWRIGHT_TRANSITION_FISH: fakeFish, FAKE_LOG: log, FAKE_DURATION: '10' };
  const transition = spawn(process.execPath, args(stateRoot, 'wide'), { env, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await waitFor(async () => (await readFile(log, 'utf8').catch(() => '')).includes('started'));
    const result = await execFileAsync(process.execPath, [script, 'cancel', `--package-root=${process.cwd()}`, `--state-root=${stateRoot}`], { env });
    assert.equal(JSON.parse(result.stdout).status, 'cancelling');
    await waitForChild(transition);
    const status = JSON.parse(await readFile(join(stateRoot, 'mode-transition', 'status.json'), 'utf8'));
    assert.equal(status.status, 'cancelled');
    assert.doesNotMatch(await readFile(log, 'utf8'), /completed/);
  } finally {
    if (transition.exitCode === null) transition.kill('SIGKILL');
    await rm(root, { recursive: true, force: true });
  }
});

test('a transition is stopped at its safety deadline', async () => {
  const { root, stateRoot, fakeFish, log } = await fixture();
  const env = {
    ...process.env,
    SPACEWRIGHT_BANNER_DISABLE: '1',
    SPACEWRIGHT_TRANSITION_FISH: fakeFish,
    SPACEWRIGHT_MODE_TIMEOUT_SECONDS: '0.2',
    FAKE_LOG: log,
    FAKE_DURATION: '10',
  };
  try {
    await assert.rejects(execFileAsync(process.execPath, args(stateRoot, 'tall'), { env }));
    const status = JSON.parse(await readFile(join(stateRoot, 'mode-transition', 'status.json'), 'utf8'));
    assert.equal(status.status, 'timed_out');
    assert.match(status.phase, /Stopped after 1 seconds/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('executor timeout preserves its journal reference and failure phase', async () => {
  const { root, stateRoot, fakeFish } = await fixture();
  const failure = { runId: '100-deadbeef', phase: 'preparation', error: 'adapter deadline exceeded', errorCode: 'SPACEWRIGHT_TIMEOUT' };
  try {
    await writeFile(fakeFish, `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(failure)}'\nexit 124\n`);
    await assert.rejects(execFileAsync(process.execPath, args(stateRoot, 'tall'), { env: {
      ...process.env, SPACEWRIGHT_BANNER_DISABLE: '1', SPACEWRIGHT_TRANSITION_FISH: fakeFish
    } }), error => error.code === 124);
    const [record] = await readTransitionHistory(stateRoot);
    assert.equal(record.status, 'timed_out');
    assert.deepEqual(record.execution, { runId: failure.runId, phase: failure.phase });
    assert.deepEqual(record.reason, { code: failure.errorCode, message: failure.error, phase: failure.phase });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('current setup controller pins the setup and omits physical display profiles', async () => {
  const {root,stateRoot,fakeFish,log}=await fixture();
  const env={...process.env,SPACEWRIGHT_BANNER_DISABLE:'1',SPACEWRIGHT_TRANSITION_FISH:fakeFish,FAKE_LOG:log,FAKE_DURATION:'0'};
  try {
    await execFileAsync(process.execPath,[...args(stateRoot,'wide'),'--current-setup=wide_sidecar','--hardware-profile=mac_mini'],{env});
    const command=await readFile(log,'utf8');
    assert.match(command,/apply wide --expected-setup=wide_sidecar --expected-hardware-profile=mac_mini/);
    assert.doesNotMatch(command,/--mode-transition/);
    const history=JSON.parse(await readFile(join(stateRoot,'mode-transition','status.json'),'utf8'));
    assert.equal(history.status,'completed');
  } finally {await rm(root,{recursive:true,force:true});}
});

test('public cancellation preview leaves an active transition running and rejects invalid flags', async t => {
  const { root, stateRoot, fakeFish, log } = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { ...process.env, SPACEWRIGHT_STATE_ROOT: stateRoot, SPACEWRIGHT_BANNER_DISABLE: '1',
    SPACEWRIGHT_TRANSITION_FISH: fakeFish, FAKE_LOG: log, FAKE_DURATION: '2' };
  const cancel = (...args) => execFileAsync(join(process.cwd(), 'bin/spacewright'), ['mode-cancel', ...args], { env });
  const idle = JSON.parse((await cancel('--dry-run')).stdout);
  assert.equal(idle.wouldCancel, false);
  await assert.rejects(readFile(join(stateRoot, 'mode-transition/cancel')), { code: 'ENOENT' });
  const transition = spawn(process.execPath, args(stateRoot, 'wide'), { env, stdio: 'ignore' });
  try {
    await waitFor(async () => (await readFile(log, 'utf8').catch(() => '')).includes('started'));
    const preview = JSON.parse((await cancel('--dry-run', '--json')).stdout);
    assert.equal(preview.wouldCancel, true);
    assert.equal(preview.mutates, false);
    assert.equal(preview.mode, 'wide');
    assert.ok(preview.runId);
    for (const option of ['--dry-rn', '--dry-run=false', 'extra']) await assert.rejects(cancel(option));
    await waitForChild(transition);
    const status = JSON.parse(await readFile(join(stateRoot, 'mode-transition/status.json')));
    assert.equal(status.runId, preview.runId);
    assert.equal(status.status, 'completed');
  } finally {
    if (transition.exitCode === null && !transition.signalCode) transition.kill('SIGTERM');
    await waitForChild(transition);
  }
});
