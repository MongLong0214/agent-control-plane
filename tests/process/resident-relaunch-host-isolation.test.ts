import { afterAll, expect, it, vi } from 'vitest';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readProcessStartToken } from '../../src/core/process-argv.ts';
import { Daemon } from '../../src/daemon/daemon.ts';
import { DEAD_CANONICAL_BINDING_RECOVERY_REASON_PREFIX } from '../../src/daemon/dead-binding-recovery.ts';
import { Role, RunKind, SessionLifecycle, roleKeyFor } from '../../src/domain/types.ts';
import { ExecFileHostProjectProvisioner, HostOperationFailure, type HostObservation, type HostOperation, type HostProjectProvisioner, type ProjectAllocation } from '../../src/runtime/host-project-provisioner.ts';
import { git } from '../../src/git/git.ts';
import { cleanupTempDirs, tempDir } from '../helpers/fixtures.ts';
import { makeHarness } from '../helpers/harness.ts';
import { commit } from '../helpers/resident-git-host.ts';

afterAll(cleanupTempDirs);

/** The host script from source: its locks are the ones under test, nothing in front of them. */
const hostScript = fileURLToPath(new URL('../../scripts/host-project-provisioner.mjs', import.meta.url));
/**
 * Claude, tmux, ps, lsof and GitHub's identity lookup for two projects on one host; git is the real binary. Each call serves
 * the allocation its operation was given (TEST_ALLOCATION) with that project's own state, and `tmux new-session` waits while
 * HOME/hold-<project> exists: a launch, holding its project's lock, whose CTO is slow to come up.
 */
const fake = `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const root = process.env.HOME, cmd = path.basename(process.argv[1]), args = process.argv.slice(2);
const a = JSON.parse(process.env.TEST_ALLOCATION), pid = process.env.TEST_CLAUDE_PID, stateFile = path.join(root,'fake-'+a.projectId+'.json');
const s = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile,'utf8')) : {};
const out = x => process.stdout.write(x);
if (cmd === 'gh') out(a.repositoryNodeId);
else if (cmd === 'claude') { if (args[1] === 'add') s.mcp = args.slice(args.indexOf('--')+1); else if (args[1] === 'remove') s.mcp = null; else if (args[1] === 'get') { if (!s.mcp) process.exit(1); out('acp-cto\\nCommand: '+s.mcp[0]+'\\nArgs: '+s.mcp.slice(1).join(' ')); } }
else if (cmd === 'tmux') {
  if (args[0] === 'has-session') process.exit(s.launched ? 0 : 1);
  if (args[0] === 'new-session') {
    const hold = path.join(root,'hold-'+a.projectId), tick = new Int32Array(new SharedArrayBuffer(4));
    for (let i = 0; fs.existsSync(hold) && i < 500; i++) Atomics.wait(tick,0,0,50);
    s.launched = true; s.launches = (s.launches || 0) + 1;
    fs.mkdirSync(path.join(root,'.claude','sessions'),{recursive:true});
    fs.writeFileSync(path.join(root,'.claude','sessions',pid+'.json'),JSON.stringify({sessionId:a.sessionUuid,cwd:a.clonePath,bridgeSessionId:'bridge-'+a.projectId}));
  }
  else if (args[0] === 'display-message') { if (!s.launched) process.exit(1); out(args.at(-1) === '#{pane_start_command}' ? path.join(process.env.ACP_STATE_DIR,'resident-'+a.projectId+'.sh') : args.at(-1) === '#{pane_id}' ? '%1' : '999999'); }
  else if (args[0] === 'capture-pane') out('Channels (experimental) messages from server:acp-buzz-channel inject directly in this session');
}
else if (cmd === 'ps') { if (args[0] === '-axww') { const row = (p,ppid,command) => p+' '+ppid+' '+process.getuid()+' S Thu Oct 22 01:00:00 2026 '+command+'\\n'; out(row(process.ppid,1,'node host-project-provisioner')+(s.launched ? row(pid,999999,'claude --session-id '+a.sessionUuid) : '')); } else if (s.launched) { if (args.includes('command=')) out('claude --session-id '+a.sessionUuid); else out(pid+' 999999 Thu Oct 22 01:00:00 2026 claude --session-id '+a.sessionUuid+'\\n999999 1 Thu Oct 22 01:00:00 2026 tmux'); } }
else if (cmd === 'lsof') out(args.includes('-Fpn') ? args[args.indexOf('-p')+1].split(',').map(p => 'p'+p+'\\nn'+a.clonePath+'\\n').join('') : 'n'+a.clonePath+'\\n');
else process.exit(2);
fs.writeFileSync(stateFile,JSON.stringify(s));
`;
const projects = ['alpha', 'beta'] as const;
const backoff = 5 * 60_000;
const died = `${DEAD_CANONICAL_BINDING_RECOVERY_REASON_PREFIX}session s process 1 is gone`;
const contract = {goal:'bootstrap',why:'owner request',scope:[],nonGoals:[],acceptance:['developable'],priority:'NORMAL' as const,humanGate:[],references:[]};

/**
 * #1447 — two completed projects whose CTOs died, on one host, relaunched by one daemon pass through the real host script.
 * The rows are first written through an answering double (activation is not what this is about); every relaunch after that
 * goes to the script.
 */
const twoProjectHost = async () => {
  const home = realpathSync(tempDir('resident-isolation-home-'));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  for (const cmd of ['gh', 'claude', 'tmux', 'ps', 'lsof']) writeFileSync(join(bin, cmd), fake, {mode: 0o700});
  mkdirSync(join(home, '.claude', 'scripts'), {recursive: true});
  writeFileSync(join(home, '.claude', 'scripts', 'claude-trust-dir.sh'), '#!/bin/sh\nexit 0\n', {mode: 0o700});
  mkdirSync(join(home, '.hermes', 'bridge', 'keys'), {recursive: true, mode: 0o700});
  const heads = new Map<string, string>();
  for (const [i, projectId] of projects.entries()) {
    const clone = join(home, 'projects', projectId);
    mkdirSync(clone, {recursive: true});
    await git(clone, ['init', '-q', '-b', 'dev']);
    await commit(clone, 'README.md', 'autoInit');
    heads.set(projectId, await commit(clone, 'genesis.txt', `genesis ${projectId}`));
    const origin = `https://github.com/acme/${projectId}.git`;
    await git(clone, ['remote', 'add', 'origin', origin]);
    writeFileSync(join(clone, '.git', 'acp-repository.json'), JSON.stringify({projectId, nodeId: `R_${projectId}`, origin}));
    writeFileSync(join(home, '.hermes', 'bridge', 'keys', `cto-${projectId}.priv`), `${String(i + 1).repeat(64)}\n`, {mode: 0o600});
  }
  // Claude Code's own store, where each launch's folder is already trusted.
  writeFileSync(join(home, '.claude', '.claude.json'), JSON.stringify({projects: Object.fromEntries(projects.map(p => [join(home, 'projects', p), {hasTrustDialogAccepted: true}]))}));

  // Until `real` is set the double answers; from then on each call goes to the script.
  let real: HostProjectProvisioner | null = null;
  const port: HostProjectProvisioner = {
    invoke: async (op: HostOperation, a, packet) => {
      if (real) return real.invoke(op, a, packet);
      const allocation = a as ProjectAllocation;
      const checkout = {path: allocation.clonePath, origin: `https://github.com/acme/${allocation.projectId}.git`, head: allocation.head, repositoryNodeId: allocation.repositoryNodeId};
      if (op === 'ensure-checkout') return {checkout};
      if (op === 'ensure-buzz') return {buzz: {pubkey: (allocation.projectId === 'alpha' ? 'c' : 'd').repeat(64), roomId: allocation.roomId, rosterVerified: true, nonceEventId: 'b'.repeat(64), nonceReadable: true}};
      if (op === 'ensure-routing') return {routing: {generation: 1, roomId: allocation.roomId}};
      return {checkout, resident: {pid: 12345, startedAt: 'start', cwd: allocation.clonePath, sessionUuid: allocation.sessionUuid, tmuxName: allocation.tmuxName, tmuxAncestry: true, bridgeSessionId: 'rc'}} satisfies HostObservation;
    },
  };
  const h = makeHarness({residentProvisioner: {home, port}});
  h.cp.residentProjects.attachSubscriber(async () => true);
  const runs = new Map<string, string>();
  for (const projectId of projects) {
    const run = h.cp.runs.create({kind: RunKind.PROJECT_BOOTSTRAP, executionMode: 'STANDARD', contract});
    if (!run.allowed) throw new Error(run.message);
    h.cp.projects.register({projectId, name: projectId});
    h.cp.residentProjects.remember({runId: run.value.runId, candidateSnapshotDigest: 'candidate', ceoSessionId: 'ceo'}, projectId, {});
    await h.cp.residentProjects.ensure({runId: run.value.runId, projectId, repositoryIdentity: `github:acme/${projectId}`, repositoryNodeId: `R_${projectId}`, head: heads.get(projectId)!, packet: {bytes: 'approved'}});
    h.cp.residentProjects.complete(run.value.runId);
    // Its CTO bound, then released by the liveness sweep as dead (#1448).
    const session = h.cp.sessions.create({provider: 'scripted', model: 'scripted-cto'});
    h.cp.sessions.transition(session.sessionId, SessionLifecycle.READY, 'test');
    expect(h.cp.bindings.bind({role: Role.PRIMARY_CTO, projectId, sessionId: session.sessionId}).allowed).toBe(true);
    expect(h.cp.bindings.revoke(roleKeyFor(Role.PRIMARY_CTO, {projectId}), died).allowed).toBe(true);
    runs.set(projectId, run.value.runId);
    // What the first launch left on the host: the resident request a relaunch reads its packet from.
    const allocation = h.cp.residentProjects.allocation(run.value.runId)!;
    mkdirSync(join(home, '.claude', 'watchers', 'fleet'), {recursive: true});
    writeFileSync(join(home, '.claude', 'watchers', 'fleet', `acp-${projectId}.resident.json`), JSON.stringify({allocation, packet: {bytes: 'approved'}}));
  }
  // The deployed runtime the MCP entry names (`state/current/dist`); never run here.
  mkdirSync(join(h.root, 'current', 'dist', 'bin'), {recursive: true});
  mkdirSync(join(h.root, 'current', 'dist', 'cli'), {recursive: true});
  writeFileSync(join(h.root, 'current', 'dist', 'bin', 'node'), '#!/bin/sh\nexit 99\n', {mode: 0o700});
  writeFileSync(join(h.root, 'current', 'dist', 'cli', 'agentctl.js'), 'throw new Error("runtime must not run in tests");');

  // The daemon's own call, through a wrapper that adds the doubles' environment and names the allocation for them. Each
  // project's resident is a different live process, so their records never overwrite each other.
  const wrapper = join(home, 'host-wrapper.cjs');
  const env = {PATH: `${bin}:${process.env['PATH']}`, ACP_CLAUDE_BINARY: join(bin, 'claude'), ACP_RESOLVED_CLAUDE_BINARY: '', ACP_BUZZ_BINARY: '', ACP_RESOLVED_BUZZ_BINARY: '', CLAUDE_CONFIG_DIR: join(home, '.claude')};
  const pids = {alpha: process.pid, beta: process.ppid};
  writeFileSync(wrapper, `const {spawnSync} = require('node:child_process'), fs = require('node:fs');
const input = fs.readFileSync(0,'utf8'), allocation = JSON.parse(input).allocation;
const child = spawnSync(process.execPath,[${JSON.stringify(hostScript)}],{input,encoding:'utf8',timeout:60000,env:{...${JSON.stringify(env)},
  HOME:process.env.HOME,ACP_STATE_DIR:process.env.ACP_STATE_DIR,ACP_HOST_DATABASE_PATH:process.env.ACP_HOST_DATABASE_PATH,
  TEST_ALLOCATION:JSON.stringify(allocation),TEST_CLAUDE_PID:String(${JSON.stringify(pids)}[allocation.projectId])}});
process.stdout.write(child.stdout ?? '');process.stderr.write(child.stderr ?? '');process.exit(child.status ?? 1);
`);
  const host = new ExecFileHostProjectProvisioner(wrapper, home, h.root, 90_000, join(h.root, 'state.sqlite'));
  const asked: Array<{op: HostOperation; projectId: string}> = [];
  const useScript = () => {
    real = {invoke: (op, a, packet) => {asked.push({op, projectId: (a as ProjectAllocation).projectId});return host.invoke(op, a, packet);}};
  };
  const step = (projectId: string) => (JSON.parse(h.cp.residentProjects.row(runs.get(projectId)!)!.steps_json) as Record<string, {state: string}>)['ensure-resident']!.state;
  const launched = (projectId: string) => {
    const file = join(home, `fake-${projectId}.json`);
    return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as {launches?: number}).launches ?? 0 : 0;
  };
  return {h, home, host, runs, asked, useScript, step, launched};
};

it('#1447: one project\'s slow relaunch, holding its own lock at the real host script, holds back neither another project\'s relaunch nor the checkout pass', async () => {
  const {h, home, host, runs, asked, useScript, step, launched} = await twoProjectHost();
  try {
    const daemon = new Daemon(h.cp, {stateDir: join(h.root, 'daemon'), residentRelaunchBackoffMs: backoff});
    const ensureAll = vi.spyOn(h.cp.workerCheckouts, 'ensureAll');
    useScript();
    h.clock.advance(backoff);
    // alpha's launch is held at the host while it holds alpha's lock: its CTO is slow to come up.
    writeFileSync(join(home, 'hold-alpha'), '');
    await daemon.resumeResidentProjects();
    expect(ensureAll).toHaveBeenCalledTimes(1);
    // beta is relaunched to completion while alpha is still held: no `provisioner busy`, no refusal, no backoff.
    await vi.waitFor(() => expect(step('beta')).toBe('OBSERVED'), {timeout: 40_000, interval: 50});
    expect(h.cp.residentProjects.row(runs.get('beta')!)?.last_error).toBeNull();
    expect(launched('beta')).toBe(1);
    expect(step('alpha')).toBe('INTENT');
    expect(launched('alpha')).toBe(0);
    expect(lstatSync(join(h.root, 'host-provisioner-project.alpha.lock')).isSymbolicLink()).toBe(true);
    // The lock still serializes one project: a second ensure-resident of alpha meanwhile is refused as busy, exit status
    // and all, and that refusal is contention the caller asks again about.
    const second = await host.invoke('ensure-resident', h.cp.residentProjects.allocation(runs.get('alpha')!)!).then(() => null, (error: unknown) => error);
    expect(second).toBeInstanceOf(HostOperationFailure);
    expect((second as HostOperationFailure).busy).toBe(true);
    expect((second as HostOperationFailure).message).toBe('host provisioner ensure-resident failed: provisioner busy');
    // Released: alpha's relaunch completes and is recorded the same way.
    unlinkSync(join(home, 'hold-alpha'));
    await daemon.settleResidentRelaunches();
    expect(step('alpha')).toBe('OBSERVED');
    expect(h.cp.residentProjects.row(runs.get('alpha')!)?.last_error).toBeNull();
    expect(launched('alpha')).toBe(1);
    expect(asked.filter(x => x.op === 'ensure-resident').map(x => x.projectId).sort()).toEqual(['alpha', 'beta']);
    expect(existsSync(join(h.root, 'host-provisioner-project.alpha.lock'))).toBe(false);
    expect(readFileSync(join(home, '.claude', 'watchers', 'fleet', 'manifest.tsv'), 'utf8').split('\n').filter(Boolean).map(l => l.split('\t')[0]).sort()).toEqual(['acp-alpha', 'acp-beta']);
  } finally {
    rmSync(join(home, 'hold-alpha'), {force: true});
    h.cp.close();
  }
}, 120_000);

it('#1447: the files every project writes are still written one provisioner at a time: a project waits for another\'s shared write, and is not refused', async () => {
  const {h, home, host, runs, useScript} = await twoProjectHost();
  try {
    useScript();
    // A live provisioner (this process) is in the middle of a shared write.
    const holder = join(h.root, '.host-provisioner-test-holder');
    mkdirSync(holder, {mode: 0o700});
    writeFileSync(join(holder, 'owner.json'), JSON.stringify({pid: process.pid, start: readProcessStartToken(process.pid)}));
    symlinkSync(holder, join(h.root, 'host-provisioner.lock'));
    let settled = false;
    const relaunch = host.invoke('ensure-resident', h.cp.residentProjects.allocation(runs.get('beta')!)!).finally(() => {settled = true;});
    // It holds its own project's lock and waits at its first shared write: nothing of the manifest is written meanwhile.
    await vi.waitFor(() => expect(existsSync(join(h.root, 'host-provisioner-project.beta.lock'))).toBe(true), {timeout: 20_000, interval: 25});
    await new Promise(resolve => setTimeout(resolve, 1_500));
    expect(settled).toBe(false);
    expect(existsSync(join(home, '.claude', 'watchers', 'fleet', 'manifest.tsv'))).toBe(false);
    unlinkSync(join(h.root, 'host-provisioner.lock'));
    await expect(relaunch).resolves.toMatchObject({fleet: true, resident: {sessionUuid: h.cp.residentProjects.allocation(runs.get('beta')!)!.sessionUuid}});
    expect(readFileSync(join(home, '.claude', 'watchers', 'fleet', 'manifest.tsv'), 'utf8')).toContain('acp-beta\t');
    expect(existsSync(join(h.root, 'host-provisioner.lock'))).toBe(false);
  } finally {
    h.cp.close();
  }
}, 120_000);
