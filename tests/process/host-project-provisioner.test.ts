import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, readFileSync, rmSync, writeFileSync, realpathSync, statSync, symlinkSync, chmodSync, existsSync, readdirSync, renameSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { getPublicKey } from 'nostr-tools';
import type { ProjectAllocation } from '../../src/runtime/host-project-provisioner.ts';
import { ExecFileHostProjectProvisioner, HostRetirementRefusal, hostObservationSchema } from '../../src/runtime/host-project-provisioner.ts';
import { readProcessStartToken } from '../../src/core/process-argv.ts';
import { makeHarness } from '../helpers/harness.ts';
import { retireProject } from '../../src/registry/project-retirement.ts';
import { CanonicalSessionRegistry } from '../../src/registry/canonical-session-registry.ts';
import { SELF_CLAIM_EXECUTOR_KIND, SELF_CLAIM_PROTOCOL } from '../../src/registry/canonical-self-claim.ts';
import { ExecutionMode, Role, RunKind, SessionLifecycle } from '../../src/domain/types.ts';
import { digestOf, sha256 } from '../../src/core/digest.ts';
import Database from 'better-sqlite3';
import { cleanupTempDirs, tempDir } from '../helpers/fixtures.ts';
import { startLocalWebSocketRelay, type LocalWebSocketRelay } from '../helpers/local-websocket-relay.ts';
import { stableFixtureLink } from '../helpers/stable-fixture-executable.ts';

// Only the tables and columns currentCanonicalCeoBuzzRoute reads, with one current canonical CEO.
const writeCeoDatabase = (path:string, recipient:string) => {
  const db = new Database(path);
  // The columns the one-CTO check reads from a daemon database too (a database it cannot read is a refusal, not an empty scope).
  db.exec(`CREATE TABLE assignments(assignment_id,binding_generation,actor_id,role_key,role,status,project_id,session_id);
    CREATE TABLE conversational_actors(actor_id,current_session_id,current_session_incarnation);
    CREATE TABLE sessions(session_id,incarnation,buzz_address,buzz_actor_id,lifecycle,os_pid,os_process_started_at);
    CREATE TABLE actor_target_bindings(target_binding_id,target_actor_id,executor_kind,target_locator);
    CREATE TABLE actor_target_attestations(target_binding_id,assignment_id,binding_generation,executor_session_id,executor_session_incarnation,target_bind_receipt_json,target_bind_executor_runtime_identity);
    INSERT INTO assignments(assignment_id,binding_generation,actor_id,role_key,role,status) VALUES('asg_ceo',1,'act_ceo','CEO','CEO','ACTIVE');
    INSERT INTO conversational_actors VALUES('act_ceo','ses_ceo','inc_ceo');
    INSERT INTO actor_target_bindings(target_binding_id,target_actor_id,executor_kind) VALUES('tb_ceo','act_ceo','hermes');
    INSERT INTO actor_target_attestations VALUES('tb_ceo','asg_ceo',1,'ses_ceo','inc_ceo','{}','runtime');`);
  db.prepare(`INSERT INTO sessions(session_id,incarnation,buzz_address,buzz_actor_id,lifecycle) VALUES('ses_ceo','inc_ceo','ffffffff-ffff-4fff-8fff-ffffffffffff',?,'READY')`).run(recipient);
  db.close();
};
const setCeoRecipient = (path:string, recipient:string|null) => {
  const db = new Database(path);
  if (recipient === null) db.exec(`DELETE FROM sessions`); else db.prepare(`UPDATE sessions SET buzz_actor_id = ?`).run(recipient);
  db.close();
};

afterAll(cleanupTempDirs);
// The relay a CTO's own role change is published to (the provisioner sends it there, not through the CLI fake): it
// changes the room's roster in that fixture's fake.json as the deployed relay does, by the same rules as the fake's add-member.
const fakeHomes:{home:string;pubFile:string}[] = [];
let relay:LocalWebSocketRelay;
beforeAll(async () => {
  relay = await startLocalWebSocketRelay();
  relay.onEvent = event => {
    const owner = fakeHomes.find(({pubFile}) => existsSync(pubFile) && readFileSync(pubFile,'utf8').trim() === event.pubkey);
    if (!owner || event.kind !== 9000) return {ok:false,message:'restricted: not a channel member'};
    const file = join(owner.home,'fake.json');
    const s = JSON.parse(readFileSync(file,'utf8')) as {room?:{channel_id:string}|null;members:{pubkey:string;role:string}[];failRoleWrite?:string;roleWrites?:unknown[]};
    const tag = (name:string) => event.tags.find(t => t[0] === name)?.[1];
    const [room,pubkey,role] = [tag('h'),tag('p'),tag('role')];
    if (!pubkey) return {ok:false,message:'invalid: missing p tag'};
    if (!s.room || room !== s.room.channel_id || !role) return {ok:false,message:'restricted: not a channel member'};
    const elevated = (r:string) => r === 'owner' || r === 'admin', actor = s.members.find(m => m.pubkey === event.pubkey), target = s.members.find(m => m.pubkey === pubkey);
    if ((elevated(role) || (target && target.role !== role)) && !(actor && elevated(actor.role))) return {ok:false,message:'only owners/admins may change an active member\'s role'};
    if (target && target.role === 'owner' && role !== 'owner' && s.members.filter(m => m.role === 'owner').length <= 1) return {ok:false,message:'cannot demote the last owner'};
    if (s.failRoleWrite === role) {delete s.failRoleWrite;writeFileSync(file,JSON.stringify(s));return {ok:false,message:'the fake relay stops once'};}
    s.roleWrites = [...(s.roleWrites ?? []),{by:event.pubkey,pubkey,role}];
    s.members = [...s.members.filter(m => m.pubkey !== pubkey),{pubkey,role}];
    writeFileSync(file,JSON.stringify(s));
    return {ok:true,message:''};
  };
});
afterAll(async () => relay?.close());
// What the resident's terminal shows: a registered session (the default), Claude Code's development-channels warning,
// and screens the launcher is not allowed to press anything on.
const RULE = '─'.repeat(100);
const REGISTERED_SCREEN = ' ▐▛███▛█   Claude Code v2.1.323\n\n  Channels (experimental) messages from server:acp-buzz-channel inject directly in this session · restart without --dangerously-load-development-channels to stop\n'+RULE+'\n❯ \n'+RULE+'\n';
const WARNING_SCREEN = '\n'+RULE+'\n  WARNING: Loading development channels\n\n  --dangerously-load-development-channels is for local channel development only. Do not use this option to run channels you have downloaded off the internet.\n\n  Please use --channels to run a list of approved channels.\n\n  Channels: server:acp-buzz-channel\n\n  ❯ 1. I am using this for local development\n    2. Exit\n\n  Enter to confirm · Esc to cancel\n';
const TRUST_SCREEN = RULE+'\n Quick safety check: Is this a project you created or one you trust?\n\n ❯ 1. Yes, I trust this folder\n   2. No, exit\n\n Enter to confirm · Esc to cancel\n';
const fixture = (profileReadback:Record<string,unknown> = {name:'cto-test'},folderTrusted = true) => {
  const home = realpathSync(tempDir('resident-host-home-'));const state = join(home,'acp');const bin = join(home,'bin');mkdirSync(bin);const resolvedBin = join(home,'resolved');mkdirSync(resolvedBin);
  const runtimeNode = join(state,'current','dist','bin','node');const runtimeCli = join(state,'current','dist','cli','agentctl.js');
  const generation = join(state,'generations','fixture');
  mkdirSync(join(generation,'dist','bin'),{recursive:true});mkdirSync(join(generation,'dist','cli'),{recursive:true});
  writeFileSync(join(generation,'dist','bin','node'),'#!/bin/sh\nexit 99\n',{mode:0o700});
  writeFileSync(join(generation,'dist','cli','agentctl.js'),'throw new Error("runtime must not run in tests");');
  symlinkSync(generation,join(state,'current'));
  const a:ProjectAllocation = {projectId:'test',runId:'run_test',repositoryIdentity:'github:acme/fixture',repositoryNodeId:'R_node',head:'a'.repeat(40),sessionUuid:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',roomId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',roomName:'test',clonePath:join(home,'projects','fixture'),tmuxName:'acp-74657374',socketPath:join(state,'cc-session-test.sock'),fleetName:'acp-test',identityName:'cto-test',privateKeyFile:join(home,'.hermes','bridge','keys','cto-test.priv'),bootPacket:join(home,'.claude','watchers','fleet','acp-test.boot.txt'),nonce:'nonce'};
  mkdirSync(join(home,'.hermes','bridge','keys'),{recursive:true});
  writeFileSync(join(home,'.hermes','bridge','keys','owner.pub'),'c'.repeat(64));
  const database = join(home,'state.sqlite');writeCeoDatabase(database,'d'.repeat(64));
  mkdirSync(join(home,'.claude','scripts'),{recursive:true});writeFileSync(join(home,'.claude','scripts','claude-trust-dir.sh'),'#!/bin/sh\nexit 0\n',{mode:0o700});
  // Claude Code's own store, where the launch's folder must already be trusted (the file CLAUDE_CONFIG_DIR names, as the real one does).
  writeFileSync(join(home,'.claude','.claude.json'),JSON.stringify({projects:folderTrusted ? {[a.clonePath]:{hasTrustDialogAccepted:true}} : {[a.clonePath]:{mcpServers:{}}}}));
  const fake = `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const root = process.env.HOME, cmd = path.basename(process.argv[1]), args = process.argv.slice(2), stateFile = path.join(root,'fake.json');
const a = JSON.parse(fs.readFileSync(path.join(root,'allocation.json'),'utf8'));
if(fs.existsSync(path.join(root,'fail-'+cmd))) {process.stdout.write('SECRET-STDOUT');process.stderr.write('SECRET-STDERR');process.exit(23);}
const s = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile,'utf8')) : {members:[],posts:[],creates:0,launches:0};
const out = x => process.stdout.write(typeof x === 'string' ? x : JSON.stringify(x));
const save = () => fs.writeFileSync(stateFile,JSON.stringify(s));
const value = f => args[args.indexOf(f)+1];
if(cmd === 'gh') out('R_node');
else if(cmd === 'git') { if(args[0] === 'clone') fs.mkdirSync(path.join(a.clonePath,'.git'),{recursive:true}); else if(args[0] === 'remote') out(s.badOrigin ? 'https://github.com/other/repo.git' : 'https://github.com/acme/fixture.git'); else if(args[0] === 'cat-file') out('commit'); else if(args[0] === 'rev-parse') out(a.head); else if(args[0] === 'symbolic-ref') out('dev'); else if(args[0] === 'status') out(fs.existsSync(path.join(a.clonePath,'dirty.txt')) ? '?? dirty.txt\\n' : ''); else process.exit(2); }
else if(cmd === 'docker') {s.admitted=s.admitted||[];if(!s.admitted.includes(value('--pubkey'))) {s.admitted.push(value('--pubkey'));s.admissions=(s.admissions||0)+1;}out('{}');}
else if(cmd === 'claude') {if(args[0] !== 'mcp') process.exit(2);if(args[1] === 'add') {s.mcp=true;s.mcpUuid=a.sessionUuid;s.mcpCommand=args.slice(args.indexOf('--')+1);s.mcpAdds=(s.mcpAdds||[]).concat([args]);} else if(args[1] === 'remove') {s.mcp=false;s.mcpRemovals=(s.mcpRemovals||0)+1;} else if(!s.mcp) process.exit(1);else {const command=s.mcpCommand||['agentctl','attach','resident-cto','--claimed-session-id',s.mcpUuid,'--project-id','test'];out('acp-cto\\nCommand: '+command[0]+'\\nArgs: '+command.slice(1).join(' '));}}
else if(cmd === 'tmux') {
 if(args[0] === 'has-session') process.exit(s.launched || s.pane ? 0 : 1);
 if(args[0] === 'new-session') {s.launched=true;s.pane=true;s.paneDead=false;s.launches++;fs.mkdirSync(path.join(root,'.claude','sessions'),{recursive:true});fs.writeFileSync(path.join(root,'.claude','sessions',process.env.TEST_CLAUDE_PID+'.json'),JSON.stringify({sessionId:a.sessionUuid,cwd:a.clonePath,bridgeSessionId:'bridge'}));}
 else if(args[0] === 'display-message' && args.at(-1) === '#{pane_pid}') {if(!s.launched) process.exit(1);out('999999');}
 else if(args[0] === 'display-message') {
  // As real tmux reports them: a dead pane (remain-on-exit) has no current path.
  const fields={pane_dead:s.paneDead ? '1' : '0',session_windows:String(s.windows||1),window_panes:'1',pane_current_path:s.paneDead ? '' : a.clonePath,pane_start_command:s.paneCommand||path.join(process.env.ACP_STATE_DIR,'resident-test.sh'),pane_id:'%1'};
  out(Object.entries(fields).reduce((text,[key,v])=>text.split('#{'+key+'}').join(v),args.at(-1)));
 }
 else if(args[0] === 'capture-pane') {s.captureTargets=(s.captureTargets||[]).concat([args[args.indexOf('-t')+1]]);const f=path.join(root,'screen');out(fs.existsSync(f) ? fs.readFileSync(f,'utf8') : ${JSON.stringify(REGISTERED_SCREEN)});}
 else if(args[0] === 'send-keys') {s.keys=(s.keys||[]).concat([args.slice(args.indexOf('-t')+1)]);const next=path.join(root,'screen-after');if(fs.existsSync(next)) fs.copyFileSync(next,path.join(root,'screen'));}
 else if(args[0] === 'list-panes') out((s.panes||[]).map(p => p.pid+' '+p.name).join('\\n'));
 else if(args[0] === 'kill-session') {s.pane=false;s.paneDead=false;s.kills=(s.kills||0)+1;} else process.exit(2);
}
else if(cmd === 'ps') {if(args[0] === '-axww') {if(s.psFail) process.exit(2);const uid=process.getuid(),row=(pid,ppid,command)=>pid+' '+ppid+' '+uid+' S Thu Oct 22 01:00:00 2026 '+command+'\\n';out(row(process.ppid,1,'node host-project-provisioner')+(s.launched ? row(process.env.TEST_CLAUDE_PID,999999,'claude --session-id '+a.sessionUuid) : '')+(s.others||[]).map(o => row(o.pid,o.ppid||1,o.command)).join(''));} else if(args[0] === '-p') out(s.pinCommand || '');else if(args[0] === '-o' && args[1] === 'lstart=') out(s.lstart || '');else if(s.launched) {if(args.includes('command=')) out('claude --session-id '+a.sessionUuid);else out(process.env.TEST_CLAUDE_PID+' 999999 Thu Oct 22 01:00:00 2026 claude --session-id '+a.sessionUuid+'\\n999999 1 Thu Oct 22 01:00:00 2026 tmux');}}
else if(cmd === 'lsof') {if(args.includes('-Fpn')) {if(s.lsofFail) process.exit(2);out(args[args.indexOf('-p')+1].split(',').map(p => {const o=(s.others||[]).find(x => String(x.pid) === p);return 'p'+p+'\\nn'+(o ? (o.cwd||'/nowhere') : (s.cwd||a.clonePath))+'\\n';}).join(''));} else out('n'+(s.cwd || a.clonePath)+'\\n');}
else if(cmd === 'buzz') {
 // Buzz knows its caller by the key it signs with, which need not be the one at the identity's path.
 const key = process.env.BUZZ_PRIVATE_KEY || '', ecdh = require('node:crypto').createECDH('secp256k1');
 const pk = /^[0-9a-f]{64}$/.test(key) ? (ecdh.setPrivateKey(Buffer.from(key,'hex')),ecdh.getPublicKey(null,'compressed').subarray(1).toString('hex')) : fs.readFileSync(a.privateKeyFile.replace('.priv','.pub'),'utf8').trim();
 const archived = s.archivedRooms || [];
 // With keepRooms a second create leaves the earlier room active with its own members (s.otherRooms).
 const others = s.otherRooms || [], other = others.find(o => o.room.channel_id === value('--channel'));
 if(args[0] === 'users') out([{pubkey:pk,...${JSON.stringify(profileReadback)}}]);
 else if(args[0] === 'channels' && args[1] === 'search') out([...(s.room ? (s.ambiguous ? [s.room,{...s.room,channel_id:'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'}] : [s.room]) : []),...others.map(o => o.room),...(args.includes('--include-archived') ? archived : [])]);
 else if(args[0] === 'channels' && args[1] === 'get') {const id=value('--channel');if((s.unreadableRooms||[]).includes(id)) {out(null);} else {const room=[s.room,...archived,...others.map(o => o.room)].find(r => r && r.channel_id === id);if(!room) process.exit(5);out({channel_id:room.channel_id,name:room.name,description:null,created_at:0,pubkey:pk});}}
 else if(args[0] === 'channels' && args[1] === 'archive') {if(!process.env.BUZZ_PRIVATE_KEY || process.env.BUZZ_IDENTITY !== a.identityName || !s.room || s.room.channel_id !== value('--channel') || !s.members.some(m => m.pubkey === pk && m.role === 'owner')) process.exit(6);s.archivedRooms=[...archived,{...s.room,archived:true}];s.room=null;s.members=[];out({event_id:'a'.repeat(64),accepted:true,message:''});}
 else if(args[0] === 'channels' && args[1] === 'create') {if(args.includes('--id') || !process.env.BUZZ_PRIVATE_KEY || process.env.BUZZ_IDENTITY !== a.identityName) process.exit(3);const intent=JSON.parse(fs.readFileSync(path.join(process.env.ACP_STATE_DIR,'buzz-room-test.json'),'utf8'));if(intent.name!==value('--name') || intent.pubkey!==pk) process.exit(4);if(s.refuseCreate) {s.refuseCreate=false;save();process.exit(1);}if(s.keepRooms && s.room) s.otherRooms=[...others,{room:s.room,members:s.members}];s.creates++;s.room={channel_id:s.creates === 1 ? 'ffffffff-ffff-4fff-8fff-ffffffffffff' : '99999999-9999-4999-8999-999999999999',name:value('--name'),channel_type:value('--type'),visibility:value('--visibility')};s.members=[{pubkey:pk,role:'owner'}];save();if(s.loseCreate) {s.loseCreate=false;save();process.exit(1);}out(s.room);}
 else if(args[0] === 'channels' && args[1] === 'add-member') {
  // As the relay authorizes it: only an owner or admin grants an elevated role or changes a member's role, and the last owner is never demoted.
  const pubkey=value('--pubkey'),role=value('--role'),elevated=r => r === 'owner' || r === 'admin',actor=s.members.find(m=>m.pubkey===pk),target=s.members.find(m=>m.pubkey===pubkey);
  // As the deployed relay answers the Buzz CLI: the CLI leaves out a p tag naming its own signer, so a change to the
  // signer's own membership is refused; the provisioner publishes that one to the relay itself.
  if(pubkey === pk) {process.stderr.write('{"error":"relay_error","message":"relay error 400: invalid: missing p tag","retryable":false}');process.exit(2);}
  if((elevated(role) || (target && target.role !== role)) && !(actor && elevated(actor.role))) process.exit(7);
  if(target && target.role === 'owner' && role !== 'owner' && s.members.filter(m=>m.role === 'owner').length <= 1) process.exit(8);
  if(s.failRoleWrite === role) {delete s.failRoleWrite;save();process.exit(1);}
  s.roleWrites=(s.roleWrites||[]).concat([{by:pk,pubkey,role}]);
  s.members=s.members.filter(m=>m.pubkey!==pubkey);s.members.push({pubkey,role});out({});
 }
 else if(args[0] === 'channels' && args[1] === 'members') out(other ? other.members : s.members);
 else if(args[0] === 'messages' && args[1] === 'send') {
  const rosterFile=path.join(root,'.hermes','bridge','required-mentions.json');
  const roster=fs.existsSync(rosterFile) ? JSON.parse(fs.readFileSync(rosterFile,'utf8')) : {channels:{}};
  if(!roster.channels[value('--channel')]) {s.refusedSends=(s.refusedSends||0)+1;save();process.stderr.write('unregistered channel');process.exit(1);}
  const content=value('--content');s.posts.push({id:'e'.repeat(64),pubkey:pk,content:/(^|\\s)@ceo(\\s|$)/.test(content) ? content : '@ceo '+content});out({});
 }
 else if(args[0] === 'messages' && args[1] === 'get') out(s.posts);
 else process.exit(2);
} else process.exit(2);
save();
`;
  // Keep each fixture's paths and HOME state, but reuse executable inodes so macOS does not
  // rescan eight identical CLI shims for each case. These linked files are never mutated.
  for (const cmd of ['git','gh','docker','buzz','claude','tmux','ps','lsof']) stableFixtureLink(join(['buzz','claude'].includes(cmd) ? resolvedBin : bin,cmd),fake);
  writeFileSync(join(home,'allocation.json'),JSON.stringify(a));
  const script = fileURLToPath(new URL('../../dist/host/host-project-provisioner.mjs',import.meta.url));
  fakeHomes.push({home,pubFile:a.privateKeyFile.replace('.priv','.pub')});
  const env = {...process.env,BUZZ_RELAY_URL:relay.url,HOME:home,ACP_STATE_DIR:state,ACP_HOST_DATABASE_PATH:database,PATH:bin+':/usr/bin:/bin:/usr/sbin',ACP_BUZZ_BINARY:join(resolvedBin,'buzz'),ACP_CLAUDE_BINARY:join(resolvedBin,'claude'),ACP_RESOLVED_BUZZ_BINARY:join(home,'wrong-buzz'),ACP_RESOLVED_CLAUDE_BINARY:join(home,'wrong-claude'),CLAUDE_CONFIG_DIR:join(home,'.claude'),ACP_BUZZ_ADMISSION_COMMAND:JSON.stringify(['docker','exec','buzz-prod-relay-1','buzz-admin','add-member']),TEST_CLAUDE_PID:String(process.pid)};
  const invoke = async (operation:string, overrides:NodeJS.ProcessEnv = {}) => {
    const child = execFile(process.execPath,[script],{env:{...env,...overrides},timeout:30_000,maxBuffer:1_000_000});
    child.stdin!.end(JSON.stringify({version:1,operation,allocation:a,packet:{productIntent:'bytes'}}));
    const stdout = await new Promise<string>((resolve,reject) => {let data='';let err='';child.stdout!.on('data',x=>data+=String(x));child.stderr!.on('data',x=>err+=String(x));child.on('error',reject);child.on('close',code=>code===0 ? resolve(data) : reject(new Error(operation+": "+err)));});
    return JSON.parse(stdout) as Record<string,unknown>;
  };
  return {home,state,bin,resolvedBin,runtimeNode,runtimeCli,a,database,script,env,invoke};
};
const runtimeCommand = (f:ReturnType<typeof fixture>) => [f.runtimeNode,f.runtimeCli,'attach','resident-cto','--claimed-session-id',f.a.sessionUuid,'--project-id',f.a.projectId];

const liveV1Roster = (version:1|undefined) => ({
  ...(version === undefined ? {} : {version}),
  relay:'wss://relay.invalid',
  channels:Object.fromEntries(['a','b','c'].map((key,index) => [`${key.repeat(8)}-${key.repeat(4)}-4${key.repeat(3)}-8${key.repeat(3)}-${key.repeat(12)}`,{
    relay_name:'production',ceo:{pubkey:'d'.repeat(64),handle:'not-ceo'},
    peer:{pubkey:String(index+1).repeat(64),handle:`cto-existing-${index}`},
    classification:'current project',acp_project_id:`existing-${index}`,extra:{preserved:true},
  }])),
  known_profiles:{'not-ceo':'d'.repeat(64),owner:'c'.repeat(64)},
});

it.each([1,undefined] as const)('registers the live v1 roster (version %s) before the nonce and preserves it on retries',async version => {
  const {home,a,invoke} = fixture();
  const rosterFile = join(home,'.hermes','bridge','required-mentions.json');
  const original = liveV1Roster(version);
  writeFileSync(rosterFile,JSON.stringify(original,null,2)+'\n');
  const result = await invoke('ensure-buzz');
  const roomId = (result.buzz as {roomId:string}).roomId;
  const pk = readFileSync(a.privateKeyFile.replace('.priv','.pub'),'utf8').trim();
  const bytes = readFileSync(rosterFile,'utf8');
  const before = statSync(rosterFile);
  expect(JSON.parse(bytes)).toEqual({...original,channels:{...original.channels,[roomId]:{
    relay_name:'production',ceo:{pubkey:'d'.repeat(64),handle:'ceo'},peer:{pubkey:pk,handle:a.identityName},
    acp_project_id:a.projectId,classification:'current project',status:'active',
  }}});
  expect(JSON.parse(bytes)).not.toHaveProperty('generation');
  expect(JSON.parse(readFileSync(join(home,'fake.json'),'utf8')).posts).toHaveLength(1);
  await invoke('ensure-buzz');
  a.roomId = roomId;
  expect(hostObservationSchema.parse(await invoke('ensure-routing'))).toEqual({routing:{roomId}});
  expect(readFileSync(rosterFile,'utf8')).toBe(bytes);
  expect(statSync(rosterFile)).toMatchObject({ino:before.ino,mtimeMs:before.mtimeMs});
  expect(JSON.parse(readFileSync(join(home,'fake.json'),'utf8')).posts).toHaveLength(1);
});

it('registers the verified room before the policy-enforced nonce send and leaves ensure-routing unchanged',async () => {
  const {home,a,invoke} = fixture();
  const rosterFile = join(home,'.hermes','bridge','required-mentions.json');
  expect(existsSync(rosterFile)).toBe(false);
  const result = await invoke('ensure-buzz');
  const buzz = result.buzz as {roomId:string;nonceEventId:string;nonceReadable:boolean};
  expect(buzz).toMatchObject({roomId:'ffffffff-ffff-4fff-8fff-ffffffffffff',nonceEventId:'e'.repeat(64),nonceReadable:true});
  const pk = readFileSync(a.privateKeyFile.replace('.priv','.pub'),'utf8').trim();
  const roster = readFileSync(rosterFile,'utf8');
  const before = statSync(rosterFile);
  expect(JSON.parse(roster)).toEqual({version:2,generation:1,channels:{[buzz.roomId]:{
    relay_name:'production',ceo:{pubkey:'d'.repeat(64),handle:'ceo'},peer:{pubkey:pk,handle:a.identityName},
    acp_project_id:a.projectId,status:'active',classification:'project',
  }}});
  expect(JSON.parse(readFileSync(join(home,'fake.json'),'utf8'))).toMatchObject({posts:[{content:`@ceo acp-provision:${a.nonce}`,pubkey:pk}]});
  a.roomId = buzz.roomId;
  expect(await invoke('ensure-routing')).toEqual({routing:{generation:1,roomId:buzz.roomId}});
  expect(readFileSync(rosterFile,'utf8')).toBe(roster);
  expect(statSync(rosterFile)).toMatchObject({ino:before.ino,mtimeMs:before.mtimeMs});
  await invoke('ensure-buzz');
  expect(readFileSync(rosterFile,'utf8')).toBe(roster);
  expect(JSON.parse(readFileSync(join(home,'fake.json'),'utf8')).posts).toHaveLength(1);
});

it.each([1,2].flatMap(version => ['ensure-buzz','ensure-routing'].flatMap(operation => ['project','peer','retired'].map(conflict => ({version,operation,conflict})))))(
  'refuses a v$version $conflict route conflict in $operation without posting a nonce or changing the roster',async ({version,operation,conflict}) => {
  const {home,a,invoke} = fixture();
  const rosterFile = join(home,'.hermes','bridge','required-mentions.json');
  const roomId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  writeFileSync(a.privateKeyFile,'1'.repeat(64)+'\n');
  const pk = getPublicKey(Buffer.from('1'.repeat(64),'hex'));
  const roster = JSON.stringify({version,...(version === 2 ? {generation:7} : {}),channels:{[roomId]:{
    acp_project_id:conflict === 'project' ? 'other' : a.projectId,peer:{pubkey:conflict === 'peer' ? '0'.repeat(64) : pk},status:conflict === 'retired' ? 'retired' : 'active',
  }}})+'\n';
  writeFileSync(rosterFile,roster);
  const before = statSync(rosterFile);
  // ensure-routing needs a key, while ensure-buzz must discover the actual room id itself.
  if(operation === 'ensure-routing') a.roomId = roomId;
  await expect(invoke(operation)).rejects.toThrow('route conflict');
  expect(readFileSync(rosterFile,'utf8')).toBe(roster);
  expect(statSync(rosterFile)).toMatchObject({ino:before.ino,mtimeMs:before.mtimeMs});
  if(operation === 'ensure-buzz') {
    expect(JSON.parse(readFileSync(join(home,'fake.json'),'utf8'))).toMatchObject({creates:1,posts:[]});
  }
});

it.each([1,2].flatMap(version => ['ceo-key','peer-key','array-key','same-key','invalid-handle','empty-handle','newline-handle','newline-key','room-uuid','newline-uuid','status',
  ...(version === 1 ? ['known-profile-handle','known-profile-key','known-profiles-type','known-profiles-null'] : []),
  ...(version === 2 ? ['ceo-handle','missing-status','missing-relay_name','missing-acp_project_id','missing-classification'] : []),
].map(problem => ({version,problem}))))('refuses a v$version roster with invalid $problem without writing',async ({version,problem}) => {
  const {home,a,invoke} = fixture();
  writeFileSync(a.privateKeyFile,'1'.repeat(64)+'\n');
  const room:Record<string,unknown> = {
    ceo:{pubkey:'d'.repeat(64),handle:'ceo'},peer:{pubkey:'c'.repeat(64),handle:'cto-existing'},
    status:'active',relay_name:'production',acp_project_id:'existing',classification:'current project',
  };
  if(problem === 'ceo-key') room.ceo = {pubkey:'z'.repeat(64),handle:'ceo'};
  if(problem === 'peer-key') room.peer = {pubkey:'c'.repeat(63),handle:'cto-existing'};
  if(problem === 'array-key') room.peer = {pubkey:['c'.repeat(64)],handle:'cto-existing'};
  if(problem === 'same-key') room.peer = {pubkey:'d'.repeat(64),handle:'cto-existing'};
  if(problem === 'invalid-handle') room.peer = {pubkey:'c'.repeat(64),handle:'cto existing'};
  if(problem === 'newline-handle') room.peer = {pubkey:'c'.repeat(64),handle:'cto-existing\n'};
  if(problem === 'newline-key') room.peer = {pubkey:'c'.repeat(64)+'\n',handle:'cto-existing'};
  if(problem === 'empty-handle') room.peer = {pubkey:'c'.repeat(64),handle:''};
  if(problem === 'ceo-handle') room.ceo = {pubkey:'d'.repeat(64),handle:'not-ceo'};
  if(problem === 'status') room.status = 'unknown';
  if(problem.startsWith('missing-')) delete room[problem.slice('missing-'.length)];
  const roomId = problem === 'room-uuid' ? '-'.repeat(36) : 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'+(problem === 'newline-uuid' ? '\n' : '');
  const knownProfiles = problem === 'known-profile-handle' ? {'bad handle':'c'.repeat(64)} :
    problem === 'known-profile-key' ? {owner:'invalid'} : problem === 'known-profiles-type' ? [] : problem === 'known-profiles-null' ? null : {owner:'c'.repeat(64)};
  const bytes = JSON.stringify({version,...(version === 2 ? {generation:7} : {}),channels:{[roomId]:room},known_profiles:knownProfiles})+'\n';
  const rosterFile = join(home,'.hermes','bridge','required-mentions.json');
  writeFileSync(rosterFile,bytes);
  const before = statSync(rosterFile);
  await expect(invoke('ensure-routing')).rejects.toThrow('invalid roster');
  expect(readFileSync(rosterFile,'utf8')).toBe(bytes);
  expect(statSync(rosterFile)).toMatchObject({ino:before.ino,mtimeMs:before.mtimeMs});
});

it.each([['no-ceo-binding','current canonical CEO binding unavailable'],['ceo-key','current canonical CEO binding unavailable'],
  ['same-key','invalid roster'],['room-uuid','invalid roster']])('validates the proposed route with %s before writing',async (problem,refusal) => {
  const {home,a,database,invoke} = fixture();
  writeFileSync(a.privateKeyFile,'1'.repeat(64)+'\n');
  if(problem === 'no-ceo-binding') setCeoRecipient(database,null);
  if(problem === 'ceo-key') setCeoRecipient(database,'invalid');
  if(problem === 'same-key') setCeoRecipient(database,getPublicKey(Buffer.from('1'.repeat(64),'hex')));
  if(problem === 'room-uuid') a.roomId = '-'.repeat(36);
  const rosterFile = join(home,'.hermes','bridge','required-mentions.json');
  await expect(invoke('ensure-routing')).rejects.toThrow(refusal);
  expect(existsSync(rosterFile)).toBe(false);
});

it('takes the room CEO from the current canonical CEO binding, for both the room roster and the route',async () => {
  const {home,database,invoke} = fixture();
  const ceo = 'f'.repeat(64);setCeoRecipient(database,ceo);
  const result = await invoke('ensure-buzz');
  const roomId = (result.buzz as {roomId:string}).roomId;
  expect(JSON.parse(readFileSync(join(home,'fake.json'),'utf8')).members).toContainEqual({pubkey:ceo,role:'admin'});
  expect(JSON.parse(readFileSync(join(home,'.hermes','bridge','required-mentions.json'),'utf8')).channels[roomId].ceo).toEqual({pubkey:ceo,handle:'ceo'});
});

type Roster = Array<{pubkey:string;role:string}>;
const sortedRoster = (members:Roster) => [...members].sort((x,y) => x.pubkey.localeCompare(y.pubkey));
// The fixture's owner (owner.pub) and its current canonical CEO.
const roomOwner = 'c'.repeat(64), roomCeo = 'd'.repeat(64);
const expectedRoster = (pk:string) => sortedRoster([{pubkey:roomOwner,role:'owner'},{pubkey:roomCeo,role:'admin'},{pubkey:pk,role:'member'}]);

const roomIntent = (f:ReturnType<typeof fixture>) => JSON.parse(readFileSync(join(f.state,'buzz-room-test.json'),'utf8')) as Record<string,unknown>;
const ctoKey = (f:ReturnType<typeof fixture>) => readFileSync(f.a.privateKeyFile.replace('.priv','.pub'),'utf8').trim();
const routed = (f:ReturnType<typeof fixture>) => existsSync(join(f.home,'.hermes','bridge','required-mentions.json'));

it('a provisioned room ends with exactly the owner as owner, the CEO as admin and this CTO as member, and a rerun writes no role',async () => {
  const f = fixture();
  const result = await f.invoke('ensure-buzz');
  const pk = ctoKey(f);
  expect(result.buzz).toMatchObject({pubkey:pk,rosterVerified:true});
  expect(sortedRoster(fakeState(f).members as Roster)).toEqual(expectedRoster(pk));
  expect(roomIntent(f)).toMatchObject({roomId:'ffffffff-ffff-4fff-8fff-ffffffffffff',roles:'set'});
  // Buzz makes the creating key the room's owner. That key grants the owner and the CEO their roles through the CLI, then
  // steps down last, by its own signed event to the relay (the CLI fake refuses a key's change to its own membership).
  const writes = [{by:pk,pubkey:roomOwner,role:'owner'},{by:pk,pubkey:roomCeo,role:'admin'},{by:pk,pubkey:pk,role:'member'}];
  expect(fakeState(f).roleWrites).toEqual(writes);
  expect(routed(f)).toBe(true);expect(fakeState(f).posts).toHaveLength(1);
  await f.invoke('ensure-buzz');
  expect(fakeState(f)).toMatchObject({creates:1,roleWrites:writes});
  expect(fakeState(f).posts).toHaveLength(1);
  expect(sortedRoster(fakeState(f).members as Roster)).toEqual(expectedRoster(pk));
});

it.each(['owner','admin','member'])('an ensure-buzz stopped before the %s role was written announces nothing, and its rerun finishes the same room',async role => {
  const f = fixture();
  writeFileSync(join(f.home,'fake.json'),JSON.stringify({members:[],posts:[],creates:0,launches:0,failRoleWrite:role}));
  // The step down is the relay's to refuse: its refusal is reported as the room's own step not taken.
  await expect(f.invoke('ensure-buzz')).rejects.toThrow(role === 'member' ? "cto-test's own step down to member in room ffffffff-ffff-4fff-8fff-ffffffffffff was not taken: the relay refused the role change: the fake relay stops once" : 'buzz in ensure-buzz: non-zero exit with exit code 1');
  // Not ready: no route to the room and no connection notice in it until its roles are confirmed.
  expect(roomIntent(f)).toMatchObject({roomId:'ffffffff-ffff-4fff-8fff-ffffffffffff',roles:'pending'});
  expect(routed(f)).toBe(false);expect(fakeState(f).posts).toEqual([]);
  const result = await f.invoke('ensure-buzz');
  const pk = ctoKey(f);
  expect(result.buzz).toMatchObject({pubkey:pk,roomId:'ffffffff-ffff-4fff-8fff-ffffffffffff',rosterVerified:true});
  expect(fakeState(f)).toMatchObject({creates:1});expect(roomIntent(f)).toMatchObject({roles:'set'});
  expect(sortedRoster(fakeState(f).members as Roster)).toEqual(expectedRoster(pk));
  expect(fakeState(f).roleWrites).toEqual([{by:pk,pubkey:roomOwner,role:'owner'},{by:pk,pubkey:roomCeo,role:'admin'},{by:pk,pubkey:pk,role:'member'}]);
  const writes = fakeState(f).roleWrites;
  await f.invoke('ensure-buzz');
  expect(fakeState(f)).toMatchObject({creates:1,roleWrites:writes});expect(fakeState(f).posts).toHaveLength(1);
});

it.each(['foreign-member','ceo-demoted','owner-removed','room-gone'] as const)('ensure-buzz reports a finished room whose roles changed by hand (%s) and writes nothing',async change => {
  const f = fixture();
  await f.invoke('ensure-buzz');
  const writes = fakeState(f).roleWrites, members = fakeState(f).members as Roster;
  if (change === 'foreign-member') patchFake(f,{members:[...members,{pubkey:'e'.repeat(64),role:'member'}]});
  if (change === 'ceo-demoted') patchFake(f,{members:members.map(m => m.pubkey === roomCeo ? {...m,role:'member'} : m)});
  if (change === 'owner-removed') patchFake(f,{members:members.filter(m => m.pubkey !== roomOwner)});
  if (change === 'room-gone') patchFake(f,{room:null,members:[]});
  const before = fakeState(f);
  const refusal = change === 'room-gone' ? 'persisted room disappeared' :
    `existing room membership roles conflict: room ffffffff-ffff-4fff-8fff-ffffffffffff has ${(before.members as Roster).map(m => `${m.pubkey} as ${m.role}`).join(', ')}, not the owner`;
  await expect(f.invoke('ensure-buzz')).rejects.toThrow(refusal);
  expect(fakeState(f)).toEqual(before);
  expect(fakeState(f)).toMatchObject({creates:1,roleWrites:writes});
});

it.each(['cto-owner','cto-member','ceo-missing'] as const)('a room made before rooms were given their roles is never written: %s',async shape => {
  const f = fixture();
  await f.invoke('ensure-buzz');
  const pk = ctoKey(f);
  // As an earlier provisioner left it: an intent with no roles record, and this CTO the room's owner.
  const {roles:_roles,...earlier} = roomIntent(f);
  writeFileSync(join(f.state,'buzz-room-test.json'),JSON.stringify(earlier));
  const members = {'cto-owner':[{pubkey:pk,role:'owner'},{pubkey:roomOwner,role:'owner'},{pubkey:roomCeo,role:'admin'}],
    'cto-member':expectedRoster(pk),'ceo-missing':[{pubkey:pk,role:'owner'},{pubkey:roomOwner,role:'owner'}]}[shape];
  patchFake(f,{members,roleWrites:[]});
  if (shape === 'ceo-missing') await expect(f.invoke('ensure-buzz')).rejects.toThrow(`existing room membership roles conflict: room ffffffff-ffff-4fff-8fff-ffffffffffff has ${pk} as owner, ${roomOwner} as owner, not the owner`);
  else expect((await f.invoke('ensure-buzz')).buzz).toMatchObject({pubkey:pk,roomId:'ffffffff-ffff-4fff-8fff-ffffffffffff',rosterVerified:true});
  expect(fakeState(f)).toMatchObject({creates:1,roleWrites:[],members});
  expect(roomIntent(f)).toEqual(earlier);
});

it('bumps an existing v2 generation once while preserving other rooms and ignoring known_profiles',async () => {
  const {home,a,invoke} = fixture();
  writeFileSync(a.privateKeyFile,'1'.repeat(64)+'\n');
  const existing = {ceo:{pubkey:'d'.repeat(64),handle:'ceo'},peer:{pubkey:'c'.repeat(64),handle:'cto-existing'},
    status:'retired',relay_name:'production',acp_project_id:'existing',classification:'project'};
  const original = {version:2,generation:7,channels:{'cccccccc-cccc-4ccc-8ccc-cccccccccccc':existing},known_profiles:{ignored:true}};
  const rosterFile = join(home,'.hermes','bridge','required-mentions.json');
  writeFileSync(rosterFile,JSON.stringify(original));
  expect(await invoke('ensure-routing')).toEqual({routing:{generation:8,roomId:a.roomId}});
  const bytes = readFileSync(rosterFile,'utf8');
  expect(JSON.parse(bytes)).toMatchObject({...original,generation:8});
  expect(Object.keys(JSON.parse(bytes).channels)).toHaveLength(2);
  expect(await invoke('ensure-routing')).toEqual({routing:{generation:8,roomId:a.roomId}});
  expect(readFileSync(rosterFile,'utf8')).toBe(bytes);
});

it('registers acp-cto through the ACP current runtime',async () => {
  const f = fixture();
  await f.invoke('ensure-checkout');await f.invoke('ensure-buzz');
  await f.invoke('ensure-resident');
  const saved = JSON.parse(readFileSync(join(f.home,'fake.json'),'utf8'));
  expect(saved.mcpAdds).toEqual([['mcp','add','--scope','local','acp-cto','--',...runtimeCommand(f)]]);
  expect(saved.mcpRemovals ?? 0).toBe(0);
});

it('starts the resident CTO with its Buzz channel: the development flag, the server for this launch only, and a flag after each list',async () => {
  const f = fixture();
  await f.invoke('ensure-checkout');await f.invoke('ensure-buzz');
  await f.invoke('ensure-resident');
  const saved = JSON.parse(readFileSync(join(f.home,'fake.json'),'utf8'));
  // The channel server is defined by the launch itself: nothing is added to the project's or user's MCP configuration.
  expect(saved.mcpAdds).toHaveLength(1);
  const words = readFileSync(join(f.state,'resident-test.sh'),'utf8').split('\n').filter(line => line.startsWith("'")).join(' ').match(/'((?:[^']|'\\'')*)'/g)!.map(w => w.slice(1,-1).replaceAll("'\\''","'"));
  const at = words.indexOf('--dangerously-load-development-channels');
  expect(at).toBeGreaterThan(0);
  expect(words[at+1]).toBe('server:acp-buzz-channel');
  // A list flag must be followed by another flag, or it would take the launch's prompt as a server name.
  expect(words[at+2]).toMatch(/^--/);
  const config = JSON.parse(words[words.indexOf('--mcp-config')+1]!);
  expect(words[words.indexOf('--mcp-config')+2]).toMatch(/^--/);
  // The launch's own id, the one its launch marker names, so only this launch's channel receipts prove it registered.
  const launch = JSON.parse(readFileSync(join(f.state,`launched-${f.a.projectId}`),'utf8')).launch;
  expect(launch).toMatch(/^[0-9a-f-]{36}$/);
  expect(config.mcpServers['acp-buzz-channel']).toEqual({command:f.runtimeNode,args:[join(dirname(f.runtimeCli),'buzz-channel.js'),
    '--project-id',f.a.projectId,'--key-file',f.a.privateKeyFile,'--room',f.a.roomId,'--state-dir',f.state,'--launch-id',launch]});
  // Only a key's path is on the command line, never the key.
  expect(JSON.stringify(config)).not.toContain(readFileSync(f.a.privateKeyFile,'utf8').trim());
  expect(words.at(-1)).toMatch(/^You are .* CTO\. Connect to acp-cto/);
});

it('confirms the development-channels warning once, on the resident it just launched, and then sees the channel registered',async () => {
  const f = fixture();
  await f.invoke('ensure-checkout');await f.invoke('ensure-buzz');
  writeFileSync(join(f.home,'screen'),WARNING_SCREEN);writeFileSync(join(f.home,'screen-after'),REGISTERED_SCREEN);
  await f.invoke('ensure-resident');
  const saved = JSON.parse(readFileSync(join(f.home,'fake.json'),'utf8'));
  // The key and every read of the screen went to the pane's id, never to the session name.
  expect(saved.keys).toEqual([['%1','Enter']]);
  expect(saved.captureTargets.length).toBeGreaterThan(0);
  expect([...new Set(saved.captureTargets)]).toEqual(['%1']);
  expect(saved.launches).toBe(1);
});

it('refuses a launch whose folder is not trusted in Claude Code\'s store before any session exists, and a later trusted store launches',async () => {
  const f = fixture(undefined,false);
  await f.invoke('ensure-checkout');await f.invoke('ensure-buzz');
  const store = join(f.home,'.claude','.claude.json');const before = readFileSync(store,'utf8');
  await expect(f.invoke('ensure-resident')).rejects.toThrow('claude in ensure-resident: workspace trust: launch folder is not trusted');
  const saved = JSON.parse(readFileSync(join(f.home,'fake.json'),'utf8'));
  // No launcher, no session, no keystroke: a dialog that could take the one Enter has nothing to appear in.
  expect(saved.launches ?? 0).toBe(0);expect(saved.keys ?? []).toEqual([]);expect(saved.kills ?? 0).toBe(0);
  expect(existsSync(join(f.state,'resident-test.sh'))).toBe(false);
  // The host trusts nothing for the owner.
  expect(readFileSync(store,'utf8')).toBe(before);
  // The owner's own trust (as claude-trust-dir.sh records it) is all the next attempt needs.
  writeFileSync(store,JSON.stringify({projects:{[f.a.clonePath]:{hasTrustDialogAccepted:true}}}));
  await f.invoke('ensure-resident');
  expect(JSON.parse(readFileSync(join(f.home,'fake.json'),'utf8')).launches).toBe(1);
});

it('launches when the folder is trusted: the check reads the store and nothing is pressed for it',async () => {
  const f = fixture();
  await f.invoke('ensure-checkout');await f.invoke('ensure-buzz');
  await f.invoke('ensure-resident');
  const saved = JSON.parse(readFileSync(join(f.home,'fake.json'),'utf8'));
  expect(saved.launches).toBe(1);expect(saved.keys ?? []).toEqual([]);
});

it('presses nothing when the session is already registered',async () => {
  const f = fixture();
  await f.invoke('ensure-checkout');await f.invoke('ensure-buzz');
  await f.invoke('ensure-resident');
  expect(JSON.parse(readFileSync(join(f.home,'fake.json'),'utf8')).keys ?? []).toEqual([]);
});

it.each([
  ['a trust dialog',TRUST_SCREEN,'channel startup: unrecognized screen'],
  ['the warning for another channel',WARNING_SCREEN.replace('Channels: server:acp-buzz-channel','Channels: server:acp-buzz-channel server:other'),'channel startup: development-channels warning differs from the expected one'],
  ['the warning with a changed sentence',WARNING_SCREEN.replace('for local channel development only','for production use'),'channel startup: development-channels warning differs from the expected one'],
])('presses nothing on %s and refuses with the reason the daemon records',async (_name,screen,reason) => {
  const f = fixture();
  await f.invoke('ensure-checkout');await f.invoke('ensure-buzz');
  writeFileSync(join(f.home,'screen'),screen);
  await expect(f.invoke('ensure-resident')).rejects.toThrow(reason);
  const saved = JSON.parse(readFileSync(join(f.home,'fake.json'),'utf8'));
  expect(saved.keys ?? []).toEqual([]);
  // The session is left as it is: nothing killed, nothing pressed.
  expect(saved.kills ?? 0).toBe(0);
});

describe('one CTO per project at the resident launch door',() => {
  const CONVERSATION = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const spawned:ChildProcess[] = [];
  afterEach(() => {for (const child of spawned.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');});
  /**
   * A real process with the shape of a claude session: an executable named claude (a link to node) running an idle script,
   * with `args` after it. Its argv is the kernel's, so the check reads it exactly as it reads the real thing.
   */
  const claudeStandIn = async (f:ReturnType<typeof fixture>, args:string[], cwd?:string) => {
    const dir = join(f.home,'claude-bin');mkdirSync(dir,{recursive:true});
    const link = join(dir,'claude');if (!existsSync(link)) symlinkSync(process.execPath,link);
    const script = join(dir,'idle.js');writeFileSync(script,'setInterval(() => {}, 1e6);');
    const child = spawn(link,[script,...args],{stdio:'ignore',env:{},...(cwd ? {cwd} : {})});
    spawned.push(child);await new Promise(resolve => child.once('spawn',resolve));
    return {pid:child.pid!,command:[link,script,...args].join(' ')};
  };
  /** A headless query's shape: node's own `-p` evaluates the idle expression, so `-p` is a real argv element. */
  const headlessStandIn = async (f:ReturnType<typeof fixture>) => {
    const dir = join(f.home,'claude-bin');mkdirSync(dir,{recursive:true});
    const link = join(dir,'claude');if (!existsSync(link)) symlinkSync(process.execPath,link);
    const child = spawn(link,['-p','setInterval(() => {}, 1e6)'],{stdio:'ignore',env:{}});
    spawned.push(child);await new Promise(resolve => child.once('spawn',resolve));
    return {pid:child.pid!,command:`${link} -p setInterval(() => {}, 1e6)`};
  };
  /** The live incident: an older plain-path process on the same conversation, in a tmux session of its own name. */
  const oldPlainPath = (f:ReturnType<typeof fixture>) => claudeStandIn(f,['--resume',CONVERSATION,'--messaging-socket-path','/state/cc-session-acp-test.sock','--remote-control','test CTO','--permission-mode','bypassPermissions','--dangerously-skip-permissions']);
  const ready = async () => {const f = fixture();await f.invoke('ensure-checkout');await f.invoke('ensure-buzz');return f;};

  it('refuses to start a second CTO on the conversation an older plain-path process already holds, before any tmux session exists',async () => {
    const f = await ready();
    const old = await oldPlainPath(f);
    patchFake(f,{others:[{...old,ppid:3327,cwd:'/elsewhere'}],panes:[{pid:3327,name:'acp-test'}]});
    await expect(f.invoke('ensure-resident')).rejects.toThrow(new RegExp(`CTO_ALREADY_RUNNING: project test already has a CTO process: pid=${old.pid} started="Thu Oct 22 01:00:00 2026" conversation=${CONVERSATION} tmux=acp-test by=conversation`));
    expect(fakeState(f)).toMatchObject({launches:0});
    expect(fakeState(f).launched).toBeUndefined();
    expect(existsSync(join(f.state,'resident-test.launch.json'))).toBe(false);
  });

  it('refuses a process that sits in the project checkout though its argv names no conversation (a title-rewritten claude)',async () => {
    const f = await ready();
    const silent = await claudeStandIn(f,[]);
    patchFake(f,{others:[{...silent,cwd:f.a.clonePath}]});
    await expect(f.invoke('ensure-resident')).rejects.toThrow(new RegExp(`CTO_ALREADY_RUNNING: .*pid=${silent.pid} .*conversation=none .*by=cwd`));
    expect(fakeState(f)).toMatchObject({launches:0});
  });

  it('reads real argv elements: a prompt that quotes --resume <uuid> is no second CTO, and a prompt that mentions -p does not hide a claude in the checkout',async () => {
    const f = await ready();
    const quoting = await claudeStandIn(f,[`please run claude --resume ${CONVERSATION} for me`]);
    patchFake(f,{others:[{...quoting,cwd:'/elsewhere'}]});
    await f.invoke('ensure-resident');
    expect(fakeState(f)).toMatchObject({launches:1});
    const g = await ready();
    const mentioning = await claudeStandIn(g,['Explain how -p works']);
    patchFake(g,{others:[{...mentioning,cwd:g.a.clonePath}]});
    await expect(g.invoke('ensure-resident')).rejects.toThrow(new RegExp(`CTO_ALREADY_RUNNING: .*pid=${mentioning.pid} .*by=cwd`));
    expect(fakeState(g)).toMatchObject({launches:0});
  });

  it('refuses, with a real exclusive lock on the database, rather than launching on a scope it could not read',async () => {
    const f = await ready();
    const holder = new Database(f.database);
    holder.exec('BEGIN EXCLUSIVE');
    try {
      await expect(f.invoke('ensure-resident')).rejects.toThrow(/CTO_PROCESS_TABLE_UNREADABLE: project test: role scope: read failed \(SQLITE_BUSY\)/);
      expect(fakeState(f)).toMatchObject({launches:0});
      expect(existsSync(join(f.state,'resident-test.launch.json'))).toBe(false);
    } finally {holder.exec('ROLLBACK');holder.close();}
    await f.invoke('ensure-resident');
    expect(fakeState(f)).toMatchObject({launches:1});
  });

  it('fails closed, with a reason of its own, when the process table or a claude\'s working directory cannot be read',async () => {
    const f = await ready();
    patchFake(f,{psFail:true});
    await expect(f.invoke('ensure-resident')).rejects.toThrow(/CTO_PROCESS_TABLE_UNREADABLE: project test: process table: read failed/);
    expect(fakeState(f)).toMatchObject({launches:0});
    const bystander = await claudeStandIn(f,['--resume','99999999-9999-4999-8999-999999999999']);
    patchFake(f,{psFail:false,lsofFail:true,others:[{...bystander,cwd:'/elsewhere'}]});
    await expect(f.invoke('ensure-resident')).rejects.toThrow(/CTO_PROCESS_TABLE_UNREADABLE: project test: working directories: read failed/);
    expect(fakeState(f)).toMatchObject({launches:0});
  });

  it('starts the CTO when the only other claude processes belong to other projects, or are not sessions',async () => {
    const f = await ready();
    const other = await claudeStandIn(f,['--resume','99999999-9999-4999-8999-999999999999']);
    const subcommand = await headlessStandIn(f);
    patchFake(f,{others:[{...other,cwd:'/Users/other/projects/Other'},{...subcommand,cwd:f.a.clonePath}]});
    await f.invoke('ensure-resident');
    expect(fakeState(f)).toMatchObject({launches:1});
  });

  it('carries the refusal to the daemon as the host\'s own one line, and no other free text of its stderr',async () => {
    const f = await ready();
    const old = await oldPlainPath(f);
    patchFake(f,{others:[{...old,cwd:'/elsewhere'}]});
    const failure = await refusal(daemon(f).invoke('ensure-resident',f.a));
    expect(failure.message).toMatch(new RegExp(`^host provisioner ensure-resident failed: CTO_ALREADY_RUNNING: project test already has a CTO process: pid=${old.pid} started="[^"]+" conversation=${CONVERSATION} tmux=none by=conversation$`));
    expect(failure.reason).toBeNull();
    expect(fakeState(f)).toMatchObject({launches:0});
  });

  it('names the refusal for the fleet watcher in the host\'s one line, and the daemon-side failure carries it',async () => {
    const f = await ready();
    const old = await oldPlainPath(f);
    patchFake(f,{others:[{...old,cwd:'/elsewhere'}]});
    const recoveryScript = fileURLToPath(new URL('../../dist/host/resident-fleet-up.mjs',import.meta.url));
    mkdirSync(join(f.home,'.claude','watchers','fleet'),{recursive:true});
    const request = {allocation:f.a,packet:{productIntent:'bytes'}};
    writeFileSync(join(f.home,'.claude','watchers','fleet','acp-test.resident.json'),JSON.stringify(request));
    const result = await new Promise<{code:number|null;stderr:string}>(resolve => {execFile(process.execPath,[recoveryScript],{env:{...f.env,ACP_HOST_PROJECT_PROVISIONER:f.script},timeout:30_000},(error,_out,stderr) => resolve({code:error ? (error as {code?:number}).code ?? 1 : 0,stderr}));});
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`resident not started: acp-test.resident.json: CTO_ALREADY_RUNNING: project test already has a CTO process: pid=${old.pid} `);
    expect(result.stderr).toContain('resident recovery pending: acp-test.resident.json');
    expect(fakeState(f)).toMatchObject({launches:0});
  });
});

it('counts a channel that does not register after the confirmation as a failure, with one key pressed',async () => {
  const f = fixture();
  await f.invoke('ensure-checkout');await f.invoke('ensure-buzz');
  writeFileSync(join(f.home,'screen'),WARNING_SCREEN);writeFileSync(join(f.home,'screen-after'),TRUST_SCREEN);
  await expect(f.invoke('ensure-resident')).rejects.toThrow('channel startup: channel not registered');
  expect(JSON.parse(readFileSync(join(f.home,'fake.json'),'utf8')).keys).toEqual([['%1','Enter']]);
});

it.each(['bare-agentctl','wrong-node','wrong-cli','wrong-role','wrong-session','wrong-project','session-suffix','project-suffix','matching-runtime'])('reconciles a pre-existing %s acp-cto entry',async entry => {
  const f = fixture();
  await f.invoke('ensure-checkout');await f.invoke('ensure-buzz');
  const command = runtimeCommand(f);
  switch(entry) {
    case 'bare-agentctl': command.splice(0,2,'agentctl');break;
    case 'wrong-node': command[0] = process.execPath;break;
    case 'wrong-cli': command[1] = join(f.state,'agentctl.js');break;
    case 'wrong-role': command[3] = 'cto';break;
    case 'wrong-session': command[5] = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';break;
    case 'wrong-project': command[7] = 'other';break;
    case 'session-suffix': command[5] += '-other';break;
    case 'project-suffix': command[7] += '-other';break;
  }
  const stateFile = join(f.home,'fake.json');
  const saved = JSON.parse(readFileSync(stateFile,'utf8'));
  writeFileSync(stateFile,JSON.stringify({...saved,mcp:true,mcpCommand:command}));
  await f.invoke('ensure-resident');
  const after = JSON.parse(readFileSync(stateFile,'utf8'));
  const matching = entry === 'matching-runtime';
  expect(after.mcpRemovals ?? 0).toBe(matching ? 0 : 1);
  expect(after.mcpAdds ?? []).toEqual(matching ? [] : [['mcp','add','--scope','local','acp-cto','--',...runtimeCommand(f)]]);
});

it.each(['missing-node','missing-cli','node-directory','cli-directory','nonexecutable-node'])('refuses %s in the agentctl runtime with a path-free reason',async problem => {
  const f = fixture();
  await f.invoke('ensure-checkout');await f.invoke('ensure-buzz');
  const target = problem.includes('cli') ? f.runtimeCli : f.runtimeNode;
  if(problem === 'nonexecutable-node') chmodSync(target,0o600);
  else {rmSync(target);if(problem.endsWith('directory')) mkdirSync(target);}
  const failure = await f.invoke('ensure-resident').then(() => 'unexpected success',error => String(error));
  expect(failure).toBe('Error: ensure-resident: host project provisioner refused operation: agentctl runtime unavailable in ensure-resident\n');
  const saved = JSON.parse(readFileSync(join(f.home,'fake.json'),'utf8'));
  expect(saved.mcpAdds ?? []).toEqual([]);expect(saved.launches).toBe(0);
});

it.each([
  ['name',{name:'cto-test'}],
  ['profile.name',{profile:{name:'cto-test'}}],
  // The CLI's compact users get response contains only pubkey and display_name.
  ['display_name',{display_name:'cto-test'}],
] as const)('accepts the Buzz profile readback with %s and the expected pubkey',async (_field,profile) => {
  const {a,invoke} = fixture(profile);
  const result = await invoke('ensure-buzz');
  expect(result.buzz).toMatchObject({pubkey:readFileSync(a.privateKeyFile.replace('.priv','.pub'),'utf8').trim(),rosterVerified:true,nonceReadable:true});
});

it.each([
  ['different display_name',{display_name:'cto-other'}],
  ['different pubkey',{display_name:'cto-test',pubkey:'0'.repeat(64)}],
  ['unsupported field',{displayName:'cto-test'}],
] as const)('refuses the Buzz profile readback with %s',async (_reason,profile) => {
  const {home,state,invoke} = fixture(profile);
  await expect(invoke('ensure-buzz')).rejects.toThrow('profile readback mismatch');
  expect(JSON.parse(readFileSync(join(home,'fake.json'),'utf8')).creates).toBe(0);
  expect(existsSync(join(state,'buzz-room-test.json'))).toBe(false);
});

it.each(['normal','lost-response-after-create','ambiguity'])('runs packaged host provisioner with %s Buzz recovery in temp HOME',async recovery => {
  const {home,state,a,script,env,invoke} = fixture();
  await invoke('ensure-checkout');
  // A dirty checkout is never ready, and is never reset: the edits stay until a person settles them.
  writeFileSync(join(a.clonePath,'dirty.txt'),'owner edits');await expect(invoke('ensure-checkout')).rejects.toThrow('uncommitted changes');expect(readFileSync(join(a.clonePath,'dirty.txt'),'utf8')).toBe('owner edits');
  rmSync(join(a.clonePath,'dirty.txt'));await invoke('ensure-checkout');
  const initial = JSON.parse(readFileSync(join(home,'fake.json'),'utf8'));initial.badOrigin=true;writeFileSync(join(home,'fake.json'),JSON.stringify(initial));await expect(invoke('ensure-checkout')).rejects.toThrow();initial.badOrigin=false;writeFileSync(join(home,'fake.json'),JSON.stringify(initial));
  let retryKey:string|undefined;let retryIntent:Record<string,unknown>|undefined;
  if(recovery === 'lost-response-after-create') {
    const saved=JSON.parse(readFileSync(join(home,'fake.json'),'utf8'));saved.loseCreate=true;writeFileSync(join(home,'fake.json'),JSON.stringify(saved));
    await expect(invoke('ensure-buzz')).rejects.toThrow();
    expect(JSON.parse(readFileSync(join(home,'fake.json'),'utf8')).creates).toBe(1);
    retryKey=readFileSync(a.privateKeyFile,'utf8');retryIntent=JSON.parse(readFileSync(join(state,'buzz-room-test.json'),'utf8'));
    expect(retryIntent).toMatchObject({name:'test',runId:a.runId});
  }
  const buzz=await invoke('ensure-buzz');a.roomId=(buzz.buzz as {roomId:string}).roomId;expect(a.roomId).toBe('ffffffff-ffff-4fff-8fff-ffffffffffff');writeFileSync(join(home,'allocation.json'),JSON.stringify(a));
  if(retryKey && retryIntent) {expect(readFileSync(a.privateKeyFile,'utf8')).toBe(retryKey);expect(retryIntent.roles).toBe('pending');expect(JSON.parse(readFileSync(join(state,'buzz-room-test.json'),'utf8'))).toMatchObject({...retryIntent,roles:'set'});}
  expect(readdirSync(state).filter(name=>name.startsWith('buzz-room-'))).toEqual(['buzz-room-test.json']);
  if(recovery === 'ambiguity') {
    const saved=JSON.parse(readFileSync(join(home,'fake.json'),'utf8'));saved.ambiguous=true;writeFileSync(join(home,'fake.json'),JSON.stringify(saved));
    await expect(invoke('ensure-buzz')).rejects.toThrow('ambiguous owned room');
    expect(JSON.parse(readFileSync(join(home,'fake.json'),'utf8')).creates).toBe(1);
    saved.ambiguous=false;writeFileSync(join(home,'fake.json'),JSON.stringify(saved));
  }
  await invoke('ensure-routing');
  const staleMcp = JSON.parse(readFileSync(join(home,'fake.json'),'utf8'));staleMcp.mcp=true;staleMcp.mcpUuid='cccccccc-cccc-4ccc-8ccc-cccccccccccc';writeFileSync(join(home,'fake.json'),JSON.stringify(staleMcp));
  await invoke('ensure-resident');expect(JSON.parse(readFileSync(join(home,'fake.json'),'utf8')).mcpRemovals).toBe(1);
  expect(statSync(a.privateKeyFile).mode & 0o777).toBe(0o600);expect(statSync(a.privateKeyFile.replace('.priv','.pub')).mode & 0o777).toBe(0o600);
  const launcher = readFileSync(join(state,'resident-test.sh'),'utf8');expect(launcher).toContain("\n'"+env.ACP_CLAUDE_BINARY+"' '--model'");for (const flag of ['--session-id','--model','opus','--remote-control','--name','--messaging-socket-path','--permission-mode','bypassPermissions','--dangerously-skip-permissions']) expect(launcher).toContain(flag);
  const rcPath = join(home,'.claude','sessions',`${process.pid}.json`);const rc = readFileSync(rcPath,'utf8');writeFileSync(rcPath,JSON.stringify({sessionId:a.sessionUuid,cwd:a.clonePath,bridgeSessionId:null}));await expect(invoke('observe')).rejects.toThrow();await expect(invoke('ensure-resident')).rejects.toThrow();writeFileSync(rcPath,rc);
  const intentPath = join(state,'buzz-room-test.json');const intent = readFileSync(intentPath,'utf8');const admitted = JSON.parse(readFileSync(join(home,'fake.json'),'utf8')).admitted;
  const key = readFileSync(a.privateKeyFile,'utf8');const roster = readFileSync(join(home,'.hermes','bridge','required-mentions.json'),'utf8');const fleet = readFileSync(join(home,'.claude','watchers','fleet','manifest.tsv'),'utf8');
  await invoke('ensure-buzz');await invoke('ensure-routing');await invoke('ensure-resident');
  expect((await invoke('observe'))['resident']).toMatchObject({pid:process.pid,sessionUuid:a.sessionUuid,bridgeSessionId:'bridge',tmuxAncestry:true});
  expect(readFileSync(intentPath,'utf8')).toBe(intent);expect(JSON.parse(readFileSync(join(home,'fake.json'),'utf8'))).toMatchObject({admitted,admissions:1,creates:1});
  expect(readFileSync(a.privateKeyFile,'utf8')).toBe(key);expect(readFileSync(join(home,'.hermes','bridge','required-mentions.json'),'utf8')).toBe(roster);expect(readFileSync(join(home,'.claude','watchers','fleet','manifest.tsv'),'utf8')).toBe(fleet);
  const effects = JSON.parse(readFileSync(join(home,'fake.json'),'utf8')) as {creates:number;launches:number;launched:boolean;pane:boolean};expect(effects.creates).toBe(1);expect(effects.launches).toBe(1);
  effects.launched=false;effects.pane=false;writeFileSync(join(home,'fake.json'),JSON.stringify(effects));
  // The watcher recovery entry uses exactly the same resident launcher and preserves its UUID.
  const recoveryScript = fileURLToPath(new URL('../../dist/host/resident-fleet-up.mjs',import.meta.url));
  await new Promise<void>((resolve,reject) => {execFile(process.execPath,[recoveryScript],{env:{...env,ACP_HOST_PROJECT_PROVISIONER:script},timeout:30_000},error=>error ? reject(error) : resolve());});
  expect(readFileSync(join(state,'resident-test.sh'),'utf8')).toContain('--resume');
  const recovered = JSON.parse(readFileSync(join(home,'fake.json'),'utf8'));expect(recovered.launches).toBe(2);recovered.launched=false;recovered.pane=false;writeFileSync(join(home,'fake.json'),JSON.stringify(recovered));
  writeFileSync(join(a.clonePath,'dirty.txt'),'owner edits');
  ownedByItsCto({home,a});
  expect(await invoke('retire')).toMatchObject({retired:true,retirementArchivePath:join(home,'projects','.retired','fixture-test')});
  expect(readFileSync(join(home,'projects','.retired','fixture-test','dirty.txt'),'utf8')).toBe('owner edits');
  expect(JSON.parse(readFileSync(join(home,'.hermes','bridge','required-mentions.json'),'utf8')).channels[a.roomId].status).toBe('retired');
  expect(readFileSync(join(home,'.claude','watchers','fleet','manifest.tsv'),'utf8')).not.toContain(a.fleetName);
  // Protocol refuses path escape before invoking any binary.
  const invalid = execFile(process.execPath,[script],{env:{...process.env,HOME:home,ACP_STATE_DIR:state},timeout:10_000});invalid.stdin!.end(JSON.stringify({version:1,operation:'ensure-checkout',allocation:{...a,clonePath:'/tmp/escape'}}));
  await new Promise<void>(resolve => invalid.on('close',code=>{expect(code).toBe(1);resolve();}));
});

const binaries = ['buzz','claude'] as const;
const binaryCases = binaries.flatMap(binary =>
  ['missing','empty','relative','absent-file','directory','not-executable','broken-symlink'].map(reason => ({binary,reason})),
);
it.each(binaryCases)('refuses $binary in its step for $reason without searching PATH',async ({binary,reason}) => {
  const {home,bin,resolvedBin,invoke} = fixture();
  await invoke('ensure-checkout');
  if(binary === 'claude') await invoke('ensure-buzz');
  const trap = join(home,'path-was-used');
  for(const name of binaries) writeFileSync(join(bin,name),`#!/bin/sh\ntouch '${trap}'\nexit 99\n`,{mode:0o700});
  let value:string|undefined;
  let expected:string;
  switch(reason) {
    case 'missing': value=undefined;expected='missing binary variable';break;
    case 'empty': value='';expected='missing binary variable';break;
    case 'relative': value='relative/'+binary;expected='binary path is not absolute';break;
    case 'absent-file': value=join(home,'absent');expected='binary is missing';break;
    case 'directory': value=resolvedBin;expected='binary is not an executable regular file';break;
    case 'not-executable': value=join(home,'disabled');writeFileSync(value,'SECRET-FILE');chmodSync(value,0o600);expected='binary is not executable';break;
    default: value=join(home,'broken');symlinkSync(join(home,'absent'),value);expected='binary is missing';
  }
  const operation = binary === 'buzz' ? 'ensure-buzz' : 'ensure-resident';
  // An invalid nonempty operator pin must not fall back to a valid install pin either.
  const fallback = reason === 'missing' || reason === 'empty' ? '' : join(resolvedBin,binary);
  await expect(invoke(operation,{[`ACP_${binary.toUpperCase()}_BINARY`]:value,[`ACP_RESOLVED_${binary.toUpperCase()}_BINARY`]:fallback})).rejects.toThrow(`${binary} in ${operation}: ${expected}`);
  expect(existsSync(trap)).toBe(false);
});

it.each(binaries)('uses the install-time %s pin when the primary variable is empty',async binary => {
  const {resolvedBin,invoke} = fixture();
  await invoke('ensure-checkout');
  if(binary === 'claude') await invoke('ensure-buzz');
  await invoke(binary === 'buzz' ? 'ensure-buzz' : 'ensure-resident',{
    [`ACP_${binary.toUpperCase()}_BINARY`]:'',
    [`ACP_RESOLVED_${binary.toUpperCase()}_BINARY`]:join(resolvedBin,binary),
  });
});

it('accepts a stable Claude symlink to an executable regular file',async () => {
  const {home,state,resolvedBin,invoke} = fixture();
  const link = join(home,'.local','bin','claude');mkdirSync(join(home,'.local','bin'),{recursive:true});
  symlinkSync(join(resolvedBin,'claude'),link);
  await invoke('ensure-checkout');await invoke('ensure-buzz');
  await invoke('ensure-resident',{ACP_CLAUDE_BINARY:link});
  expect(readFileSync(join(state,'resident-test.sh'),'utf8')).toContain(`\n'${link}' '--model'`);
});

it("the launcher's PATH line appends $HOME/.local/bin without shadowing the daemon's own earlier entries",async () => {
  const {home,state,bin,env,invoke} = fixture();
  await invoke('ensure-checkout');await invoke('ensure-buzz');await invoke('ensure-resident');
  const launcher = readFileSync(join(state,'resident-test.sh'),'utf8');
  const pathLine = launcher.split('\n').find(line => line.startsWith('export PATH='));
  expect(pathLine).toBeDefined();
  const localBin = join(home,'.local','bin');mkdirSync(localBin,{recursive:true});
  // (1) A tool that exists only under $HOME/.local/bin must still resolve: the daemon PATH
  // (like this fixture's own PATH) never includes it, so only the launcher's export line can add it.
  writeFileSync(join(localBin,'probe-tool'),'#!/bin/sh\nexit 0\n',{mode:0o700});
  // (2) $HOME/.local/bin also carries node/npm/npx/buzz/claude. `bin` sits earlier on the inherited
  // PATH than anything the export line adds (standing in for the daemon's own runtime bin dir), so
  // a bare `node` must still resolve to `bin`'s copy, never to $HOME/.local/bin's — append, not prepend.
  writeFileSync(join(bin,'node'),'#!/bin/sh\nexit 0\n',{mode:0o700});
  writeFileSync(join(localBin,'node'),'#!/bin/sh\nexit 0\n',{mode:0o700});
  const resolve = (tool:string) => new Promise<string>((res,rej) => {
    execFile('/bin/sh',['-c',`${pathLine}; command -v ${tool}`],{env,timeout:10_000},(error,stdout) => error ? rej(error) : res(stdout.trim()));
  });
  expect(await resolve('probe-tool')).toBe(join(localBin,'probe-tool'));
  expect(await resolve('node')).toBe(join(bin,'node'));
});

it.each(binaries)('reports the %s step and non-zero exit code without subprocess output',async binary => {
  const {home,invoke} = fixture();
  await invoke('ensure-checkout');
  if(binary === 'claude') await invoke('ensure-buzz');
  writeFileSync(join(home,'fail-'+binary),'');
  const operation = binary === 'buzz' ? 'ensure-buzz' : 'ensure-resident';
  const failure = await invoke(operation).then(() => 'unexpected success',error => String(error));
  expect(failure).toBe(`Error: ${operation}: host project provisioner refused operation: ${binary} in ${operation}: non-zero exit with exit code 23\n`);
});

const saveAllocation = (f:ReturnType<typeof fixture>) => writeFileSync(join(f.home,'allocation.json'),JSON.stringify(f.a));
const saveArchivedRoomReceipt = (f:ReturnType<typeof fixture>) => writeFileSync(
  join(f.state,`retired-buzz-room-${f.a.projectId}.json`),
  JSON.stringify({version:1,projectId:f.a.projectId,roomId:f.a.roomId,archived:true})+'\n',
);
const fakeState = (f:ReturnType<typeof fixture>) => JSON.parse(readFileSync(join(f.home,'fake.json'),'utf8')) as Record<string,unknown>;
const patchFake = (f:ReturnType<typeof fixture>, patch:Record<string,unknown>) => writeFileSync(join(f.home,'fake.json'),JSON.stringify({...fakeState(f),...patch}));
/** The room as every room was provisioned before its roles were set at creation: this CTO's key still owns it, so
 * retirement archives it with that key. A room provisioned now has this CTO as a member, and an owner archives it. */
const ownedByItsCto = ({home,a}:{home:string;a:ProjectAllocation}) => {
  const pk = readFileSync(a.privateKeyFile.replace('.priv','.pub'),'utf8').trim();
  const fake = JSON.parse(readFileSync(join(home,'fake.json'),'utf8')) as {members:Roster};
  writeFileSync(join(home,'fake.json'),JSON.stringify({...fake,members:fake.members.map(m => m.pubkey === pk ? {...m,role:'owner'} : m)}));
};
/** A process this test starts and owns, standing in for a CTO incarnation; only its exact PID is ever signalled. */
const standInCto = async (args:string[] = []) => {
  const child:ChildProcess = spawn(process.execPath,['-e','setInterval(() => {}, 1000)','--',...args],{stdio:'ignore'});
  const exit = new Promise<NodeJS.Signals|null>(resolve => child.once('exit',(_code,signal) => resolve(signal)));
  let startedAt:string|null = null;
  for (let i = 0;i < 100 && startedAt === null;i++) {startedAt = readProcessStartToken(child.pid!);if (startedAt === null) await new Promise(r => setTimeout(r,20));}
  if (startedAt === null) throw new Error('stand-in CTO did not start');
  return {pid:child.pid!,startedAt,exit,stop:() => {if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');}};
};
const sessionRecord = (f:ReturnType<typeof fixture>, pid:number, record:Record<string,unknown>) => {
  mkdirSync(join(f.home,'.claude','sessions'),{recursive:true});
  writeFileSync(join(f.home,'.claude','sessions',`${pid}.json`),JSON.stringify(record));
};

it('#1229: retires the recorded CTO incarnation, identified by its session row pid and start token, while its cwd is outside the clone',async () => {
  const f = fixture();
  await f.invoke('ensure-checkout');
  saveArchivedRoomReceipt(f);
  const cto = await standInCto();
  try {
    // The CTO session runs from the home directory, not the clone; its argv and Claude's session record name the session.
    sessionRecord(f,cto.pid,{sessionId:f.a.sessionUuid,cwd:f.home});
    patchFake(f,{pinCommand:`claude --resume ${f.a.sessionUuid}`,cwd:f.home});
    f.a.retirementPin = {pid:cto.pid,startedAt:cto.startedAt};saveAllocation(f);
    expect(await f.invoke('retire')).toMatchObject({retired:true,retirementArchivePath:join(f.home,'projects','.retired','fixture-test')});
    expect(await cto.exit).toBe('SIGTERM');
  } finally {cto.stop();}
});

it('#1229: refuses with the required order, before any host change, when the recorded incarnation no longer names its session',async () => {
  const f = fixture();
  await f.invoke('ensure-checkout');
  const buzz = await f.invoke('ensure-buzz');f.a.roomId = (buzz.buzz as {roomId:string}).roomId;saveAllocation(f);
  await f.invoke('ensure-routing');
  const fleetDir = join(f.home,'.claude','watchers','fleet');mkdirSync(fleetDir,{recursive:true});
  writeFileSync(join(fleetDir,'manifest.tsv'),[f.a.fleetName,f.a.clonePath,'test CTO',f.a.bootPacket,f.a.sessionUuid].join('\t')+'\n');
  writeFileSync(join(fleetDir,`${f.a.fleetName}.resident.json`),'{}');
  // Its argv names no session and Claude's own record now names another one: it cannot be verified, so it is not stopped.
  const cto = await standInCto();
  try {
    sessionRecord(f,cto.pid,{sessionId:'cccccccc-cccc-4ccc-8ccc-cccccccccccc',cwd:f.a.clonePath});
    f.a.retirementPin = {pid:cto.pid,startedAt:cto.startedAt};saveAllocation(f);
    const snapshot = () => [join(f.home,'.hermes','bridge','required-mentions.json'),join(fleetDir,'manifest.tsv'),join(fleetDir,`${f.a.fleetName}.resident.json`),f.a.privateKeyFile,join(f.state,'buzz-room-test.json')]
      .map(file => existsSync(file) ? readFileSync(file,'utf8') : null).concat([String(existsSync(f.a.clonePath))]);
    const before = snapshot();
    // The daemon's own protocol class against the packaged script: real ps reads the stand-in's argv.
    const refused = await new ExecFileHostProjectProvisioner(f.script,f.home,f.state,30_000,f.database).invoke('retire',f.a).then(() => null,(error:unknown) => error);
    expect(refused).toBeInstanceOf(HostRetirementRefusal);
    expect((refused as HostRetirementRefusal).requiredOrder).toEqual([
      `end the CTO session ${f.a.sessionUuid} (pid ${cto.pid}) yourself: exit it in its own terminal`,
      `run agentctl project retire ${f.a.projectId} again`,
    ]);
    expect(snapshot()).toEqual(before);
    expect(readProcessStartToken(cto.pid)).toBe(cto.startedAt);
  } finally {cto.stop();}
});

it('#1230: retire archives the room and moves the key and room intent aside; a same-named provisioning mints a new key and leaves one active room',async () => {
  const f = fixture();
  await f.invoke('ensure-checkout');
  const first = await f.invoke('ensure-buzz');const oldRoom = (first.buzz as {roomId:string}).roomId;
  f.a.roomId = oldRoom;saveAllocation(f);await f.invoke('ensure-routing');
  const oldKey = readFileSync(f.a.privateKeyFile,'utf8');const oldIntent = readFileSync(join(f.state,'buzz-room-test.json'),'utf8');
  ownedByItsCto(f);
  const retired = await f.invoke('retire');
  expect(retired).toMatchObject({retired:true,buzzRoom:'archived'});
  expect(JSON.parse(readFileSync(join(f.state,'retired-buzz-room-test.json'),'utf8'))).toEqual({
    version:1,projectId:'test',roomId:oldRoom,archived:true,
  });
  const archive = retired['identityArchivePath'] as string;
  expect(archive.startsWith(join(f.state,'retired-buzz-identities','cto-test.'))).toBe(true);
  expect(statSync(archive).mode & 0o777).toBe(0o700);expect(statSync(join(f.state,'retired-buzz-identities')).mode & 0o777).toBe(0o700);
  expect(readdirSync(archive).sort()).toEqual(['buzz-key-test.json','buzz-room-test.json','cto-test.priv','cto-test.pub']);
  expect(readFileSync(join(archive,'cto-test.priv'),'utf8')).toBe(oldKey);
  expect(readFileSync(join(archive,'buzz-room-test.json'),'utf8')).toBe(oldIntent);
  expect(existsSync(f.a.privateKeyFile)).toBe(false);expect(existsSync(join(f.state,'buzz-room-test.json'))).toBe(false);
  expect(JSON.parse(readFileSync(join(f.home,'.hermes','bridge','required-mentions.json'),'utf8')).channels[oldRoom].status).toBe('retired');
  // A new project provisioned under the same identity name: a new run, session and nonce.
  Object.assign(f.a,{runId:'run_next',sessionUuid:'cccccccc-cccc-4ccc-8ccc-cccccccccccc',nonce:'next-nonce',roomId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'});saveAllocation(f);
  const next = await f.invoke('ensure-buzz');
  const newKey = readFileSync(f.a.privateKeyFile,'utf8');
  expect(newKey).not.toBe(oldKey);
  expect(next.buzz).toMatchObject({pubkey:getPublicKey(Buffer.from(newKey.trim(),'hex')),roomId:'99999999-9999-4999-8999-999999999999'});
  const fake = fakeState(f) as {room:{channel_id:string}|null;archivedRooms:Array<{channel_id:string;archived:boolean}>;creates:number};
  expect(fake.room?.channel_id).toBe('99999999-9999-4999-8999-999999999999');
  expect(fake.archivedRooms).toEqual([expect.objectContaining({channel_id:oldRoom,archived:true})]);
  expect(fake.creates).toBe(2);
});

it.each(['hand-made','bound'] as const)('#1230: ensure-buzz uses an existing key only when this run minted it or the roster binds it (%s)',async kind => {
  const f = fixture();
  const handMade = '1'.repeat(64);const pk = getPublicKey(Buffer.from(handMade,'hex'));
  writeFileSync(f.a.privateKeyFile,handMade+'\n');writeFileSync(f.a.privateKeyFile.replace('.priv','.pub'),pk+'\n');
  if (kind === 'hand-made') {
    // Left by a hand-made setup under this identity name, with its own room intent from another run.
    mkdirSync(f.state,{recursive:true});writeFileSync(join(f.state,'buzz-room-test.json'),JSON.stringify({name:'test',pubkey:pk,runId:'run_old',roomId:'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'}));
  } else {
    writeFileSync(join(f.home,'.hermes','bridge','required-mentions.json'),JSON.stringify({version:2,generation:3,channels:{'ffffffff-ffff-4fff-8fff-ffffffffffff':{
      relay_name:'production',ceo:{pubkey:'d'.repeat(64),handle:'ceo'},peer:{pubkey:pk,handle:'cto-test'},acp_project_id:'test',status:'active',classification:'project'}}}));
  }
  const result = await f.invoke('ensure-buzz');
  const key = readFileSync(f.a.privateKeyFile,'utf8').trim();
  const archives = existsSync(join(f.state,'retired-buzz-identities')) ? readdirSync(join(f.state,'retired-buzz-identities')) : [];
  if (kind === 'bound') {
    expect(key).toBe(handMade);expect(archives).toEqual([]);
    expect(result.buzz).toMatchObject({pubkey:pk});
  } else {
    expect(key).not.toBe(handMade);expect(archives).toHaveLength(1);
    const archive = join(f.state,'retired-buzz-identities',archives[0]!);
    expect(statSync(archive).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(archive,'cto-test.priv'),'utf8')).toBe(handMade+'\n');
    expect(JSON.parse(readFileSync(join(archive,'buzz-room-test.json'),'utf8'))).toMatchObject({runId:'run_old'});
    expect(result.buzz).toMatchObject({pubkey:getPublicKey(Buffer.from(key,'hex'))});
    expect(JSON.parse(readFileSync(join(f.state,'buzz-key-test.json'),'utf8'))).toEqual({runId:f.a.runId,pubkey:getPublicKey(Buffer.from(key,'hex'))});
  }
});

it('#1229 C-1: a session row holding ps lstart text still pins the CTO; it is stopped, never skipped as exited',async () => {
  const f = fixture();
  await f.invoke('ensure-checkout');
  saveArchivedRoomReceipt(f);
  const cto = await standInCto();
  try {
    // Its argv names no session; Claude's own record does. The row's start is in setPid's lstart form, not the native token.
    sessionRecord(f,cto.pid,{sessionId:f.a.sessionUuid,cwd:f.home});
    const lstart = 'Mon Oct 26 01:00:00 2026';
    patchFake(f,{pinCommand:'claude',lstart});
    f.a.retirementPin = {pid:cto.pid,startedAt:lstart};saveAllocation(f);
    expect(await f.invoke('retire')).toMatchObject({retired:true,buzzRoom:'archived'});
    expect(await Promise.race([cto.exit,new Promise(resolve => setTimeout(() => resolve('still running'),5_000))])).toBe('SIGTERM');
  } finally {cto.stop();}
});

/**
 * A legacy project retired through the daemon's own path and the packaged host script: its PRIMARY_CTO bound and pinned
 * to a stand-in process, its entitlement granted, its roster route, fleet entry and files under a temporary home.
 */
const legacyRetirement = async (options:{key:boolean;clone:boolean;roster:boolean}) => {
  const home = realpathSync(tempDir('retire-verify-home-'));
  const script = fileURLToPath(new URL('../../dist/host/host-project-provisioner.mjs',import.meta.url));
  const h = makeHarness({residentProvisioner:{home,script}});
  const cto = await standInCto();
  const entry = {sessionUuid:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',projectId:'resident',buzzActorId:'a'.repeat(64),buzzAddress:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'};
  h.cp.projects.register({projectId:entry.projectId,name:entry.projectId});
  const session = h.cp.sessions.create({provider:'claude',model:'claude-cli',buzzAddress:entry.buzzAddress});
  expect(h.cp.sessions.transition(session.sessionId,SessionLifecycle.READY,'fixture').allowed).toBe(true);
  expect(h.cp.sessions.bindBuzzActor({sessionId:session.sessionId,sessionSecret:session.sessionSecret!,buzzActorId:entry.buzzActorId},{isAllowedActor:() => true}).allowed).toBe(true);
  const claimed = {executorKind:SELF_CLAIM_EXECUTOR_KIND,targetLocator:entry.sessionUuid,targetLocatorDigest:sha256(entry.sessionUuid)};
  const bound = h.cp.bindings.bind({role:Role.PRIMARY_CTO,projectId:entry.projectId,sessionId:session.sessionId,
    authenticatedTarget:{claimed,protocolVersion:SELF_CLAIM_PROTOCOL,attestationDigest:digestOf({fixture:entry}),verify:() => claimed}});
  if (!bound.allowed) throw new Error(bound.message);
  h.cp.db.run(`UPDATE sessions SET os_pid = ?, os_process_started_at = ? WHERE session_id = ?`,[cto.pid,cto.startedAt,session.sessionId]);
  new CanonicalSessionRegistry(h.cp.db).grant(entry,null);
  const clone = join(home,'projects','fixture');
  if (options.clone) {mkdirSync(clone,{recursive:true});writeFileSync(join(clone,'work.txt'),'unfinished');}
  h.cp.db.run(`INSERT INTO repositories(repository_id,identity,checkout_path,project_id,created_at) VALUES ('resident-repo','github:acme/fixture',?,'resident',?)`,[clone,h.clock.nowIso()]);
  const sessionRecord = (sessionId:string) => {
    mkdirSync(join(home,'.claude','sessions'),{recursive:true});
    writeFileSync(join(home,'.claude','sessions',`${cto.pid}.json`),JSON.stringify({sessionId,cwd:clone}));
  };
  const fleetDir = join(home,'.claude','watchers','fleet');mkdirSync(fleetDir,{recursive:true});
  const keys = join(home,'.hermes','bridge','keys');mkdirSync(keys,{recursive:true});
  const files = {
    roster:join(home,'.hermes','bridge','required-mentions.json'),fleet:join(fleetDir,'manifest.tsv'),resident:join(fleetDir,'acp-resident.resident.json'),
    key:join(keys,'cto-resident.priv'),intent:join(h.root,'buzz-room-resident.json'),work:join(clone,'work.txt'),
  };
  if (options.roster) writeFileSync(files.roster,JSON.stringify({version:2,generation:4,channels:{[entry.buzzAddress]:{relay_name:'production',ceo:{pubkey:'d'.repeat(64),handle:'ceo'},peer:{pubkey:entry.buzzActorId,handle:'cto-resident'},acp_project_id:'resident',status:'active',classification:'project'}}}));
  writeFileSync(files.fleet,['acp-resident',clone,'resident CTO',join(fleetDir,'acp-resident.boot.txt'),entry.sessionUuid].join('\t')+'\n');
  writeFileSync(files.resident,'{}');
  if (options.key) {writeFileSync(files.key,'not a real key\n');writeFileSync(files.intent,'{}');}
  const tables = (except:string[] = []) => h.cp.db.all<{name:string}>(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)
    .filter(({name}) => !except.includes(name)).map(({name}) => [name,h.cp.db.all(`SELECT * FROM "${name.replaceAll('"','""')}"`)]);
  const host = () => ({...Object.fromEntries(Object.entries(files).map(([name,file]) => [name,existsSync(file) ? readFileSync(file,'utf8') : null])),retired:existsSync(join(home,'projects','.retired'))});
  return {h,cto,entry,session,sessionRecord,tables,host};
};

it('#1229 C-1: a refused retirement changes no database row and no host file',async () => {
  const r = await legacyRetirement({key:true,clone:true,roster:true});
  try {
    // The session row pins the stand-in CTO, which now names another session: it cannot be verified.
    r.sessionRecord('cccccccc-cccc-4ccc-8ccc-cccccccccccc');
    const before = {database:r.tables(),host:r.host()};
    const refused = await retireProject(r.h.cp,r.entry.projectId,'operator retirement');
    expect(refused).toMatchObject({allowed:false,evidence:{projectId:'resident',requiredOrder:[
      `end the CTO session ${r.entry.sessionUuid} (pid ${r.cto.pid}) yourself: exit it in its own terminal`,'run agentctl project retire resident again']}});
    expect({database:r.tables(),host:r.host()}).toEqual(before);
    expect(readProcessStartToken(r.cto.pid)).toBe(r.cto.startedAt);
  } finally {r.cto.stop();r.h.cp.close();}
});

it('#1229 C-3: when the CTO changes between verification and the host step, the refusal commits nothing irreversible',async () => {
  // The exact host receipt proves the room was archived already; the CTO is the only unsettled boundary.
  const r = await legacyRetirement({key:false,clone:false,roster:false});
  try {
    writeFileSync(join(r.h.root,'retired-buzz-room-resident.json'),JSON.stringify({
      version:1,projectId:r.entry.projectId,roomId:r.entry.buzzAddress,archived:true,
    })+'\n');
    r.sessionRecord(r.entry.sessionUuid);
    const verify = r.h.cp.residentProjects.verifyRetirement.bind(r.h.cp.residentProjects);
    vi.spyOn(r.h.cp.residentProjects,'verifyRetirement').mockImplementation(async projectId => {
      await verify(projectId);
      // Verified; then, before the host step, the incarnation's session record names another session.
      r.sessionRecord('cccccccc-cccc-4ccc-8ccc-cccccccccccc');
    });
    // Audit rows are the one committed change a refusal may leave; sqlite_sequence counts them.
    const before = {database:r.tables(['audit_events','sqlite_sequence']),host:r.host()};
    const refused = await retireProject(r.h.cp,r.entry.projectId,'operator retirement');
    expect(refused).toMatchObject({allowed:false,evidence:{projectId:'resident',requiredOrder:[
      `end the CTO session ${r.entry.sessionUuid} (pid ${r.cto.pid}) yourself: exit it in its own terminal`,'run agentctl project retire resident again']}});
    expect(r.h.cp.projects.get('resident')).toMatchObject({suspended:false,retiredAt:null});
    expect(r.h.cp.db.get(`SELECT 1 FROM project_retirements WHERE project_id = 'resident'`)).toBeUndefined();
    expect(new CanonicalSessionRegistry(r.h.cp.db).effective()).toEqual([r.entry]);
    expect({database:r.tables(['audit_events','sqlite_sequence']),host:r.host()}).toEqual(before);
    expect(readProcessStartToken(r.cto.pid)).toBe(r.cto.startedAt);
  } finally {r.cto.stop();r.h.cp.close();}
});

it.each(['member','no-key'] as const)('#1230 C-4: retire refuses, moving nothing, while the room cannot be archived (%s)',async problem => {
  const f = fixture();
  await f.invoke('ensure-checkout');
  const first = await f.invoke('ensure-buzz');const roomId = (first.buzz as {roomId:string}).roomId;
  f.a.roomId = roomId;saveAllocation(f);await f.invoke('ensure-routing');
  const pk = readFileSync(f.a.privateKeyFile.replace('.priv','.pub'),'utf8').trim();
  if (problem === 'member') {
    // The CTO identity was demoted: only the owner's key still owns the room.
    const state = fakeState(f) as {members:Array<{pubkey:string;role:string}>};
    patchFake(f,{members:state.members.map(m => m.pubkey === pk ? {...m,role:'member'} : m)});
  } else {
    // The room's owner key is not at this identity's path (a hand-made identity under another name).
    for (const ext of ['priv','pub']) renameSync(f.a.privateKeyFile.replace('.priv',`.${ext}`),join(dirname(f.a.privateKeyFile),`cto-other.${ext}`));
  }
  const rosterFile = join(f.home,'.hermes','bridge','required-mentions.json');
  const snapshot = () => ({
    fake:fakeState(f).room,archived:fakeState(f).archivedRooms ?? [],roster:readFileSync(rosterFile,'utf8'),
    key:existsSync(f.a.privateKeyFile) ? readFileSync(f.a.privateKeyFile,'utf8') : null,intent:readFileSync(join(f.state,'buzz-room-test.json'),'utf8'),
    clone:existsSync(f.a.clonePath),identities:existsSync(join(f.state,'retired-buzz-identities')),
  });
  const before = snapshot();
  const order = problem === 'member'
    ? [`have an owner archive room ${roomId} (buzz channels archive --channel ${roomId})`,'run agentctl project retire test again']
    : [`put the key of room ${roomId}'s owner (pubkey ${pk} per the roster) at ${f.a.privateKeyFile}; retirement archives the room with it and then moves it aside`,'run agentctl project retire test again'];
  for (const operation of ['retire','verify-retire']) {
    const failure = await f.invoke(operation).then(result => `unexpected success ${JSON.stringify(result)}`,(error:unknown) => String(error));
    expect(failure).not.toContain('unexpected success');
    const outcome = JSON.parse(failure.trim().split('\n').at(-1)!) as {retirementOutcome:{hostChanged:boolean;reason:string;requiredOrder:string[]}};
    expect(outcome.retirementOutcome).toMatchObject({hostChanged:false,requiredOrder:order});
    expect(outcome.retirementOutcome.reason).toContain(roomId);
    if (problem === 'member') expect(outcome.retirementOutcome.reason).toContain(`owned by ${'c'.repeat(64)}`);
    expect(snapshot()).toEqual(before);
  }
});

it('a room this CTO is a member of is archived by an owner, not by retirement: retire stops before changing anything, and completes once the room is archived',async () => {
  const f = fixture();
  await f.invoke('ensure-checkout');
  const roomId = ((await f.invoke('ensure-buzz')).buzz as {roomId:string}).roomId;
  f.a.roomId = roomId;saveAllocation(f);await f.invoke('ensure-routing');
  const pk = ctoKey(f);
  const rosterFile = join(f.home,'.hermes','bridge','required-mentions.json');
  const snapshot = () => ({fake:fakeState(f),roster:readFileSync(rosterFile,'utf8'),key:readFileSync(f.a.privateKeyFile,'utf8'),intent:roomIntent(f),
    clone:existsSync(f.a.clonePath),identities:existsSync(join(f.state,'retired-buzz-identities')),receipt:existsSync(join(f.state,'retired-buzz-room-test.json'))});
  const before = snapshot();
  for (const operation of ['verify-retire','retire']) {
    const failure = await f.invoke(operation).then(result => `unexpected success ${JSON.stringify(result)}`,(error:unknown) => String(error));
    expect(failure).not.toContain('unexpected success');
    expect(JSON.parse(failure.trim().split('\n').at(-1)!)).toEqual({retirementOutcome:{hostChanged:false,
      reason:`Buzz room ${roomId} is owned by ${roomOwner}, and cto-test (${pk}) is member`,
      requiredOrder:[`have an owner archive room ${roomId} (buzz channels archive --channel ${roomId})`,'run agentctl project retire test again']}});
    expect(snapshot()).toEqual(before);
  }
  // The owner archives the room with their own key, as the fake's archive leaves it.
  const room = fakeState(f).room as Record<string,unknown>;
  patchFake(f,{room:null,members:[],archivedRooms:[{...room,archived:true}]});
  expect(await f.invoke('retire')).toMatchObject({retired:true,buzzRoom:'archived'});
});

it('#1230 C-4: a retired local route alone does not prove the external room was archived',async () => {
  const f = fixture();
  await f.invoke('ensure-checkout');
  const first = await f.invoke('ensure-buzz');const roomId = (first.buzz as {roomId:string}).roomId;
  f.a.roomId = roomId;saveAllocation(f);await f.invoke('ensure-routing');
  const pk = readFileSync(f.a.privateKeyFile.replace('.priv','.pub'),'utf8').trim();
  for (const ext of ['priv','pub']) renameSync(f.a.privateKeyFile.replace('.priv',`.${ext}`),join(dirname(f.a.privateKeyFile),`cto-lost.${ext}`));
  rmSync(join(f.state,'buzz-room-test.json'),{force:true});
  const rosterFile = join(f.home,'.hermes','bridge','required-mentions.json');
  const roster = JSON.parse(readFileSync(rosterFile,'utf8')) as {channels:Record<string,{status:string}>};
  roster.channels[roomId]!.status = 'retired';
  writeFileSync(rosterFile,JSON.stringify(roster,null,2)+'\n');
  const snapshot = () => ({
    fake:fakeState(f).room,
    archived:fakeState(f).archivedRooms ?? [],
    roster:readFileSync(rosterFile,'utf8'),
    clone:existsSync(f.a.clonePath),
    marker:existsSync(join(f.state,'retired-buzz-room-test.json')),
  });
  const before = snapshot();
  for (const operation of ['retire','verify-retire']) {
    const failure = await f.invoke(operation).then(result => `unexpected success ${JSON.stringify(result)}`,(error:unknown) => String(error));
    expect(failure).not.toContain('unexpected success');
    const outcome = JSON.parse(failure.trim().split('\n').at(-1)!) as {retirementOutcome:{hostChanged:boolean;reason:string;requiredOrder:string[]}};
    expect(outcome.retirementOutcome).toMatchObject({
      hostChanged:false,
      reason:expect.stringContaining(`no key for cto-test`),
      requiredOrder:[
        `put the key of room ${roomId}'s owner (pubkey ${pk} per the roster) at ${f.a.privateKeyFile}; retirement archives the room with it and then moves it aside`,
        'run agentctl project retire test again',
      ],
    });
    expect(snapshot()).toEqual(before);
  }
});

/**
 * #1251 C-P2 — the daemon's own ledger and protocol class against the packaged script. The wrapper hands the script
 * the fixture's binaries and writes the allocation the fakes read; the daemon supplies the state directory.
 */
const daemonHost = (f:ReturnType<typeof fixture>) => {
  const wrapper = join(f.home,'host-wrapper.cjs');
  const env = Object.fromEntries((['HOME','PATH','BUZZ_RELAY_URL','ACP_HOST_DATABASE_PATH','ACP_BUZZ_BINARY','ACP_CLAUDE_BINARY','ACP_RESOLVED_BUZZ_BINARY','ACP_RESOLVED_CLAUDE_BINARY','CLAUDE_CONFIG_DIR','ACP_BUZZ_ADMISSION_COMMAND','TEST_CLAUDE_PID'] as const).map(key => [key,f.env[key]]));
  writeFileSync(wrapper,`const {spawnSync} = require('node:child_process'), fs = require('node:fs');
const input = fs.readFileSync(0,'utf8');
fs.writeFileSync(${JSON.stringify(join(f.home,'allocation.json'))},JSON.stringify(JSON.parse(input).allocation));
const child = spawnSync(process.execPath,[${JSON.stringify(f.script)}],{input,encoding:'utf8',timeout:30000,env:{...${JSON.stringify(env)},ACP_STATE_DIR:process.env.ACP_STATE_DIR}});
process.stdout.write(child.stdout ?? '');process.stderr.write(child.stderr ?? '');process.exit(child.status ?? 1);
`);
  return wrapper;
};

it.each(['profile','create','refused-create'] as const)('#1251 C-P2: retirement settles the room of an ensure-buzz that stopped before the daemon recorded it (%s)',async failure => {
  const f = fixture();
  const root = realpathSync(tempDir('retire-unbound-'));
  const wrapper = daemonHost(f);
  const h = makeHarness({root,residentProvisioner:{home:f.home,script:wrapper}});
  try {
    const run = h.cp.runs.create({kind:RunKind.PROJECT_BOOTSTRAP,executionMode:ExecutionMode.STANDARD,
      contract:{goal:'bootstrap',why:'owner request',scope:[],nonGoals:[],acceptance:['developable'],priority:'NORMAL',humanGate:[],references:[]}});
    if (!run.allowed) throw new Error(run.message);
    const runId = run.value.runId;
    h.cp.projects.register({projectId:'test',name:'test'});
    h.cp.residentProjects.attachSubscriber(async () => false);
    h.cp.residentProjects.remember({runId,candidateSnapshotDigest:'candidate',ceoSessionId:'ceo'},'test',{});
    // Buzz fails at profile setup, after this run's key was minted; or it creates the room and its answer is lost; or,
    // after the room intent was written, it refuses the create and no room exists.
    if (failure === 'profile') writeFileSync(join(f.home,'fail-buzz'),'');
    else writeFileSync(join(f.home,'fake.json'),JSON.stringify({members:[],posts:[],creates:0,launches:0,...(failure === 'create' ? {loseCreate:true} : {refuseCreate:true})}));
    await expect(h.cp.residentProjects.ensure({runId,projectId:'test',repositoryIdentity:'github:acme/fixture',repositoryNodeId:'R_node',head:'a'.repeat(40),packet:{}})).rejects.toThrow();
    rmSync(join(f.home,'fail-buzz'),{force:true});
    const allocation = h.cp.residentProjects.allocation(runId)!;
    expect(existsSync(f.a.privateKeyFile)).toBe(true);
    const retired = await retireProject(h.cp,'test','operator retirement');
    expect(retired,JSON.stringify(retired)).toMatchObject({allowed:true});
    expect(allocation.roomLifecycle).toBe('unbound');
    const created = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const settled = () => ({creates:fakeState(f).creates,archived:fakeState(f).archivedRooms ?? []});
    expect(settled()).toEqual(failure === 'create' ? {creates:1,archived:[expect.objectContaining({channel_id:created,archived:true})]} : {creates:0,archived:[]});
    expect(h.cp.residentProjects.row(runId)?.status).toBe('RETIRED');
    expect(existsSync(f.a.privateKeyFile)).toBe(false);
    expect(existsSync(f.a.clonePath)).toBe(false);
    if (failure === 'create') expect(JSON.parse(readFileSync(join(root,'retired-buzz-room-test.json'),'utf8'))).toEqual({version:1,projectId:'test',roomId:created,archived:true});
    // A daemon exit after the host step and before its ledger recorded it: the host retire runs again, changing nothing.
    // After a refused create, the moved-aside intent is looked up again with the key moved aside with it (#1251 C6).
    const before = settled();
    const again = await new ExecFileHostProjectProvisioner(wrapper,f.home,root,30_000,join(root,'state.sqlite')).invoke('retire',allocation);
    expect(again).toMatchObject({retired:true,buzzRoom:failure === 'create' ? 'archived' : 'none'});
    expect(settled()).toEqual(before);
  } finally {h.cp.close();}
});

/** #1251 C5 — a bootstrap run through the daemon's ledger whose ensure-buzz the host lock refuses before any key step. */
const lockRefusedEnsureBuzz = async (f:ReturnType<typeof fixture>, root:string) => {
  const h = makeHarness({root,residentProvisioner:{home:f.home,script:daemonHost(f)}});
  const run = h.cp.runs.create({kind:RunKind.PROJECT_BOOTSTRAP,executionMode:ExecutionMode.STANDARD,
    contract:{goal:'bootstrap',why:'owner request',scope:[],nonGoals:[],acceptance:['developable'],priority:'NORMAL',humanGate:[],references:[]}});
  if (!run.allowed) throw new Error(run.message);
  const runId = run.value.runId;
  h.cp.projects.register({projectId:'test',name:'test'});
  h.cp.residentProjects.attachSubscriber(async () => false);
  h.cp.residentProjects.remember({runId,candidateSnapshotDigest:'candidate',ceoSessionId:'ceo'},'test',{});
  // Another provisioner, alive (this test process), holds the host lock while ensure-buzz runs.
  const busy = join(f.home,'busy-provisioner');mkdirSync(busy);
  writeFileSync(join(busy,'owner.json'),JSON.stringify({pid:process.pid,start:readProcessStartToken(process.pid)}));
  const host = h.cp.hostProjectProvisioner!;const invoke = host.invoke.bind(host);
  const lock = join(root,'host-provisioner.lock');
  const refusals:string[] = [];
  vi.spyOn(host,'invoke').mockImplementation(async (operation,allocation,packet) => {
    if (operation !== 'ensure-buzz') return invoke(operation,allocation,packet);
    symlinkSync(busy,lock);
    try {return await invoke(operation,allocation,packet);} catch (error) {refusals.push(String(error));throw error;} finally {rmSync(lock);}
  });
  await expect(h.cp.residentProjects.ensure({runId,projectId:'test',repositoryIdentity:'github:acme/fixture',repositoryNodeId:'R_node',head:'a'.repeat(40),packet:{}})).rejects.toThrow();
  expect(refusals).toHaveLength(1);
  vi.mocked(host.invoke).mockRestore();
  const allocation = h.cp.residentProjects.allocation(runId)!;
  expect(allocation.roomLifecycle).toBe('unbound');
  return {h,runId,allocation};
};

it.each(['older-identity','no-key'] as const)('#1251 C5: retirement after ensure-buzz was refused at the host lock settles no room and needs no key (%s)',async left => {
  const f = fixture();
  const root = realpathSync(tempDir('retire-lock-refused-'));
  const olderRoom = '12345678-1234-4123-8123-123456789abc';
  const olderKey = '2'.repeat(64);const olderPk = getPublicKey(Buffer.from(olderKey,'hex'));
  const identity = [f.a.privateKeyFile,f.a.privateKeyFile.replace('.priv','.pub'),join(root,'buzz-key-test.json'),join(root,'buzz-room-test.json')];
  if (left === 'older-identity') {
    // C5-1: an older run's key, its records and its same-named room, which that key owns. No roster route binds it here.
    mkdirSync(root,{recursive:true});
    writeFileSync(identity[0]!,olderKey+'\n');writeFileSync(identity[1]!,olderPk+'\n');
    writeFileSync(identity[2]!,JSON.stringify({runId:'run_old',pubkey:olderPk}));
    writeFileSync(identity[3]!,JSON.stringify({name:'test',pubkey:olderPk,runId:'run_old',roomId:olderRoom}));
    writeFileSync(join(f.home,'fake.json'),JSON.stringify({members:[{pubkey:olderPk,role:'owner'}],posts:[],creates:0,launches:0,
      room:{channel_id:olderRoom,name:'test',channel_type:'stream',visibility:'private'}}));
  }
  const files = () => identity.map(file => existsSync(file) ? readFileSync(file,'utf8') : null);
  const before = files();
  const {h,runId,allocation} = await lockRefusedEnsureBuzz(f,root);
  try {
    // The refused ensure-buzz rotated nothing and minted nothing.
    expect(files()).toEqual(before);
    const retired = await retireProject(h.cp,'test','operator retirement');
    expect(retired,JSON.stringify(retired)).toMatchObject({allowed:true});
    expect(h.cp.residentProjects.row(runId)?.status).toBe('RETIRED');
    expect((JSON.parse(h.cp.residentProjects.row(runId)!.steps_json) as {retire:{buzzRoom:string}}).retire.buzzRoom).toBe('none');
    const settled = () => ({room:fakeState(f).room ?? null,archived:fakeState(f).archivedRooms ?? [],creates:fakeState(f).creates,
      receipt:existsSync(join(root,'retired-buzz-room-test.json')),identities:existsSync(join(root,'retired-buzz-identities')),files:files()});
    // The older run's room stays active and its identity stays where it was; this run had no room and no key.
    expect(settled()).toEqual({room:left === 'older-identity' ? expect.objectContaining({channel_id:olderRoom}) : null,archived:[],creates:0,receipt:false,identities:false,files:before});
    expect(existsSync(f.a.clonePath)).toBe(false);
    // A daemon exit after the host step and before its ledger recorded it: the host retire runs again, changing nothing.
    const again = settled();
    expect(await new ExecFileHostProjectProvisioner(daemonHost(f),f.home,root,30_000,join(root,'state.sqlite')).invoke('retire',allocation)).toMatchObject({retired:true,buzzRoom:'none'});
    expect(settled()).toEqual(again);
  } finally {h.cp.close();}
});

it('#1251 C5-1: a key that replaced the one this run created its room with is never used; retirement names the key it needs',async () => {
  const f = fixture();
  await f.invoke('ensure-checkout');
  // This run's ensure-buzz created its room and lost the answer: the room intent names this run's key and no room yet.
  patchFake(f,{loseCreate:true});
  await expect(f.invoke('ensure-buzz')).rejects.toThrow();
  const pubFile = f.a.privateKeyFile.replace('.priv','.pub');
  const ownKey = readFileSync(f.a.privateKeyFile,'utf8');const ownPk = readFileSync(pubFile,'utf8').trim();
  const room = (fakeState(f).room as {channel_id:string}).channel_id;
  // Another identity under this name is put at the path: this run did not mint it and no route binds it.
  const otherKey = '3'.repeat(64);const otherPk = getPublicKey(Buffer.from(otherKey,'hex'));
  writeFileSync(f.a.privateKeyFile,otherKey+'\n');writeFileSync(pubFile,otherPk+'\n');
  f.a.roomLifecycle = 'unbound';saveAllocation(f);
  const snapshot = () => ({room:fakeState(f).room,archived:fakeState(f).archivedRooms ?? [],
    files:[f.a.privateKeyFile,pubFile,join(f.state,'buzz-room-test.json'),join(f.state,'buzz-key-test.json')].map(file => existsSync(file) ? readFileSync(file,'utf8') : null),clone:existsSync(f.a.clonePath)});
  const before = snapshot();
  const order = [
    `move the key at ${f.a.privateKeyFile} (pubkey ${otherPk}) aside: this run did not mint it and the roster binds it to no active route of test`,
    `put the key this run minted (pubkey ${ownPk}) at ${f.a.privateKeyFile}`,
    'run agentctl project retire test again',
  ];
  const host = new ExecFileHostProjectProvisioner(daemonHost(f),f.home,f.state,30_000,f.database);
  for (const operation of ['verify-retire','retire'] as const) {
    const refused = await host.invoke(operation,f.a).then(() => null,(error:unknown) => error);
    expect(refused).toBeInstanceOf(HostRetirementRefusal);
    expect(refused,String(refused)).toMatchObject({hostChanged:false,requiredOrder:order});
    expect(snapshot()).toEqual(before);
  }
  // The order is executable: with this run's key back, retirement archives the room it created.
  renameSync(f.a.privateKeyFile,join(f.home,'other.priv'));renameSync(pubFile,join(f.home,'other.pub'));
  writeFileSync(f.a.privateKeyFile,ownKey);writeFileSync(pubFile,ownPk+'\n');
  expect(await host.invoke('retire',f.a)).toMatchObject({retired:true,buzzRoom:'archived'});
  expect(fakeState(f).archivedRooms).toEqual([expect.objectContaining({channel_id:room,archived:true})]);
});

/** #1251 C6 — this run's ensure-buzz created its room and lost the answer: its intent names this run's key and no room. */
const lostCreate = async () => {
  const f = fixture();
  await f.invoke('ensure-checkout');
  patchFake(f,{loseCreate:true});
  await expect(f.invoke('ensure-buzz')).rejects.toThrow();
  const pubFile = f.a.privateKeyFile.replace('.priv','.pub');
  const room = (fakeState(f).room as {channel_id:string}).channel_id;
  return {f,pubFile,room,ownPk:readFileSync(pubFile,'utf8').trim(),retiredDir:join(f.state,'retired-buzz-identities'),
    identity:[pubFile,join(f.state,'buzz-room-test.json'),join(f.state,'buzz-key-test.json')]};
};
const refusesUnchanged = async (f:ReturnType<typeof fixture>, order:string[], snapshot:() => unknown) => {
  const host = new ExecFileHostProjectProvisioner(daemonHost(f),f.home,f.state,30_000,f.database);
  const before = snapshot();
  for (const operation of ['verify-retire','retire'] as const) {
    const refused = await host.invoke(operation,f.a).then(result => result,(error:unknown) => error);
    expect(refused).toBeInstanceOf(HostRetirementRefusal);
    expect(refused,String(refused)).toMatchObject({hostChanged:false,requiredOrder:[...order,'run agentctl project retire test again']});
    expect(snapshot()).toEqual(before);
  }
  return host;
};

it.each(['interrupted','replaced'] as const)('#1251 C6: an intent of this run moved aside without its key keeps retirement from settling no room (%s)',async variant => {
  const {f,room,ownPk,retiredDir,identity} = await lostCreate();
  // The key is moved away. An ensure-buzz retry moves this run's surviving identity aside and is interrupted before it
  // mints a replacement key (the state its moveIdentityAside leaves), or mints one and stops at the profile step.
  renameSync(f.a.privateKeyFile,join(f.home,'lost.priv'));
  if (variant === 'interrupted') {
    const moved = join(retiredDir,'cto-test.2026-10-30T00-00-00-000Z.c6c6c6c6');mkdirSync(moved,{recursive:true,mode:0o700});
    for (const file of identity) renameSync(file,join(moved,basename(file)));
  } else {
    writeFileSync(join(f.home,'fail-buzz'),'');
    await expect(f.invoke('ensure-buzz')).rejects.toThrow();
    rmSync(join(f.home,'fail-buzz'));
  }
  expect(readdirSync(retiredDir)).toHaveLength(1);
  const dir = join(retiredDir,readdirSync(retiredDir)[0]!);
  expect(readdirSync(dir).sort()).toEqual(['buzz-key-test.json','buzz-room-test.json','cto-test.pub']);
  f.a.roomLifecycle = 'unbound';saveAllocation(f);
  const snapshot = () => ({room:fakeState(f).room,archived:fakeState(f).archivedRooms ?? [],clone:existsSync(f.a.clonePath),moved:readdirSync(dir).sort(),
    files:[f.a.privateKeyFile,...identity,join(f.state,'retired-buzz-room-test.json')].map(file => existsSync(file) ? readFileSync(file,'utf8') : null)});
  const host = await refusesUnchanged(f,variant === 'interrupted'
    ? [`put this run's identity back from ${dir}: its cto-test.pub in ${dirname(f.a.privateKeyFile)}, its buzz-key-test.json and buzz-room-test.json in ${f.state}, and the key this run minted (pubkey ${ownPk}), which is not with them, at ${f.a.privateKeyFile}`]
    : [`put the key this run minted (pubkey ${ownPk}) in ${dir} as cto-test.priv; retirement looks for that room with it`],snapshot);
  expect(fakeState(f).room).toMatchObject({channel_id:room});
  // The order is executable, and retirement leaves no room of this run active.
  if (variant === 'interrupted') {
    for (const file of identity) renameSync(join(dir,basename(file)),file);
    renameSync(join(f.home,'lost.priv'),f.a.privateKeyFile);
    expect(await host.invoke('retire',f.a)).toMatchObject({retired:true,buzzRoom:'archived'});
  } else {
    renameSync(join(f.home,'lost.priv'),join(dir,'cto-test.priv'));
    await refusesUnchanged(f,[`have an owner archive room ${room} (buzz channels archive --channel ${room})`],snapshot);
    const active = fakeState(f).room as Record<string,unknown>;
    patchFake(f,{room:null,members:[],archivedRooms:[{...active,archived:true}]});
    expect(await host.invoke('retire',f.a)).toMatchObject({retired:true});
  }
  expect(fakeState(f)).toMatchObject({room:null,archivedRooms:[expect.objectContaining({channel_id:room,archived:true})]});
});

it('#1251 C6: an intent of this run moved aside with its key is looked up with that key before retirement settles no room',async () => {
  const {f,pubFile,room,ownPk,retiredDir,identity} = await lostCreate();
  // A later run's ensure-buzz under the same identity name moves this run's whole identity aside, key included, and
  // stops at the profile step: its own key, which no route binds, is left at the path.
  f.a.runId = 'run_next';writeFileSync(join(f.home,'fail-buzz'),'');
  await expect(f.invoke('ensure-buzz')).rejects.toThrow();
  rmSync(join(f.home,'fail-buzz'));
  f.a.runId = 'run_test';f.a.roomLifecycle = 'unbound';saveAllocation(f);
  const dir = join(retiredDir,readdirSync(retiredDir)[0]!);
  expect(readdirSync(dir).sort()).toEqual(['buzz-key-test.json','buzz-room-test.json','cto-test.priv','cto-test.pub']);
  const nextPk = readFileSync(pubFile,'utf8').trim();
  const snapshot = () => ({room:fakeState(f).room,archived:fakeState(f).archivedRooms ?? [],clone:existsSync(f.a.clonePath),moved:readdirSync(dir).sort(),
    files:[f.a.privateKeyFile,...identity].map(file => existsSync(file) ? readFileSync(file,'utf8') : null)});
  const host = await refusesUnchanged(f,[
    `move the key at ${f.a.privateKeyFile} (pubkey ${nextPk}) aside: this run did not mint it and the roster binds it to no active route of test`,
    `put this run's identity back from ${dir}: its cto-test.priv and cto-test.pub in ${dirname(f.a.privateKeyFile)}, its buzz-key-test.json and buzz-room-test.json in ${f.state}`,
  ],snapshot);
  expect(fakeState(f).room).toMatchObject({channel_id:room});
  // The order is executable: with this run's identity back, retirement archives the room it created.
  renameSync(f.a.privateKeyFile,join(f.home,'next.priv'));renameSync(pubFile,join(f.home,'next.pub'));
  for (const file of [f.a.privateKeyFile,...identity]) renameSync(join(dir,basename(file)),file);
  expect(readFileSync(pubFile,'utf8').trim()).toBe(ownPk);
  expect(await host.invoke('retire',f.a)).toMatchObject({retired:true,buzzRoom:'archived'});
  expect(fakeState(f)).toMatchObject({room:null,archivedRooms:[expect.objectContaining({channel_id:room,archived:true})]});
});

it.each(['in place','moved aside'] as const)('#1251 C8: a room of this run whose key was demoted to member keeps an unbound retirement from settling no room (%s)',async where => {
  const {f,pubFile,room,ownPk,retiredDir,identity} = await lostCreate();
  // Another owner joins the room this run created, and this run's key is demoted to member: the room is still active.
  patchFake(f,{members:[{pubkey:'c'.repeat(64),role:'owner'},{pubkey:ownPk,role:'member'}]});
  if (where === 'moved aside') {
    // As in C6: a later run's ensure-buzz moves this run's whole identity aside and stops, leaving its own key at the path.
    f.a.runId = 'run_next';writeFileSync(join(f.home,'fail-buzz'),'');
    await expect(f.invoke('ensure-buzz')).rejects.toThrow();
    rmSync(join(f.home,'fail-buzz'));
  }
  f.a.runId = 'run_test';f.a.roomLifecycle = 'unbound';saveAllocation(f);
  const snapshot = () => ({fake:fakeState(f),clone:existsSync(f.a.clonePath),moved:existsSync(retiredDir) ? readdirSync(retiredDir,{recursive:true}).sort() : [],
    files:[f.a.privateKeyFile,...identity].map(file => existsSync(file) ? readFileSync(file,'utf8') : null)});
  if (where === 'moved aside') {
    const dir = join(retiredDir,readdirSync(retiredDir)[0]!);const nextPk = readFileSync(pubFile,'utf8').trim();
    await refusesUnchanged(f,[
      `move the key at ${f.a.privateKeyFile} (pubkey ${nextPk}) aside: this run did not mint it and the roster binds it to no active route of test`,
      `put this run's identity back from ${dir}: its cto-test.priv and cto-test.pub in ${dirname(f.a.privateKeyFile)}, its buzz-key-test.json and buzz-room-test.json in ${f.state}`,
    ],snapshot);
    renameSync(f.a.privateKeyFile,join(f.home,'next.priv'));renameSync(pubFile,join(f.home,'next.pub'));
    for (const file of [f.a.privateKeyFile,...identity]) renameSync(join(dir,basename(file)),file);
  }
  // With this run's key at the path, retirement finds the room and, not owning it, names the owner archive step.
  const host = await refusesUnchanged(f,[`have an owner archive room ${room} (buzz channels archive --channel ${room})`],snapshot);
  // Once an owner archives it, no active room of this run is left and retirement completes.
  patchFake(f,{room:null,members:[],archivedRooms:[{...(fakeState(f).room as Record<string,unknown>),archived:true}]});
  expect(await host.invoke('retire',f.a)).toMatchObject({retired:true});
  expect(fakeState(f)).toMatchObject({room:null,archivedRooms:[expect.objectContaining({channel_id:room,archived:true})]});
});

// #1251 C8 — with the earlier key demoted to member under another owner, its room is as active and refused the same way.
it.each(['owner','member'] as const)('#1251 C7: a room this run created before a retry bound its replacement keeps retirement from archiving only the replacement (earlier key %s)',async role => {
  const f = fixture();
  const root = realpathSync(tempDir('retire-replaced-'));
  const h = makeHarness({root,residentProvisioner:{home:f.home,script:daemonHost(f)}});
  try {
    const run = h.cp.runs.create({kind:RunKind.PROJECT_BOOTSTRAP,executionMode:ExecutionMode.STANDARD,
      contract:{goal:'bootstrap',why:'owner request',scope:[],nonGoals:[],acceptance:['developable'],priority:'NORMAL',humanGate:[],references:[]}});
    if (!run.allowed) throw new Error(run.message);
    const runId = run.value.runId;
    h.cp.projects.register({projectId:'test',name:'test'});
    h.cp.residentProjects.attachSubscriber(async () => false);
    h.cp.residentProjects.remember({runId,candidateSnapshotDigest:'candidate',ceoSessionId:'ceo'},'test',{});
    const ensure = () => h.cp.residentProjects.ensure({runId,projectId:'test',repositoryIdentity:'github:acme/fixture',repositoryNodeId:'R_node',head:'a'.repeat(40),packet:{}});
    // The first create lands and its answer is lost; its key is then moved away. The retry moves this run's identity
    // aside, mints a replacement key and creates a second room, which the daemon binds; the relay keeps both rooms.
    writeFileSync(join(f.home,'fake.json'),JSON.stringify({members:[],posts:[],creates:0,launches:0,loseCreate:true,keepRooms:true}));
    await expect(ensure()).rejects.toThrow();
    const pubFile = f.a.privateKeyFile.replace('.priv','.pub');const firstPk = readFileSync(pubFile,'utf8').trim();
    renameSync(f.a.privateKeyFile,join(f.home,'lost.priv'));
    await expect(ensure()).rejects.toThrow();
    const first = 'ffffffff-ffff-4fff-8fff-ffffffffffff';const replacement = '99999999-9999-4999-8999-999999999999';
    const allocation = h.cp.residentProjects.allocation(runId)!;
    expect(allocation).toMatchObject({roomLifecycle:'created-or-unknown',roomId:replacement});
    expect(fakeState(f)).toMatchObject({creates:2,room:{channel_id:replacement},otherRooms:[{room:{channel_id:first},members:[{pubkey:firstPk,role:'owner'}]}]});
    expect(fakeState(f).launched).toBeUndefined();
    const retiredDir = join(root,'retired-buzz-identities');
    expect(readdirSync(retiredDir)).toHaveLength(1);
    const dir = join(retiredDir,readdirSync(retiredDir)[0]!);
    expect(readdirSync(dir).sort()).toEqual(['buzz-key-test.json','buzz-room-test.json','cto-test.pub']);
    const snapshot = () => ({room:fakeState(f).room,others:fakeState(f).otherRooms,archived:fakeState(f).archivedRooms ?? [],clone:existsSync(f.a.clonePath),
      moved:readdirSync(dir).sort(),status:h.cp.residentProjects.row(runId)?.status,
      files:[f.a.privateKeyFile,pubFile,join(root,'buzz-room-test.json'),join(root,'buzz-key-test.json'),join(root,'retired-buzz-room-test.json')].map(file => existsSync(file) ? readFileSync(file,'utf8') : null)});
    const refuses = async (order:string[]) => {
      const before = snapshot();
      const refused = await retireProject(h.cp,'test','operator retirement');
      expect(refused,JSON.stringify(refused)).toMatchObject({allowed:false,evidence:{projectId:'test',requiredOrder:[...order,'run agentctl project retire test again']}});
      expect(snapshot()).toEqual(before);
    };
    // The earlier room's key is not there to look with: refused before any host write.
    await refuses([`put the key this run minted (pubkey ${firstPk}) in ${dir} as cto-test.priv; retirement looks for that room with it`]);
    // With that key back it finds the earlier room still active: refused, naming the owner archive step.
    renameSync(join(f.home,'lost.priv'),join(dir,'cto-test.priv'));
    if (role === 'member') patchFake(f,{otherRooms:(fakeState(f).otherRooms as {room:unknown}[]).map(o => ({...o,members:[{pubkey:'c'.repeat(64),role:'owner'},{pubkey:firstPk,role:'member'}]}))});
    await refuses([`have an owner archive room ${first} (buzz channels archive --channel ${first})`]);
    // Once an owner archives it, the replacement room is left: this CTO is a member of it, so retirement stops again,
    // before changing anything, until an owner archives that one too; then no room of this run is active.
    const kept = (fakeState(f).otherRooms as {room:Record<string,unknown>}[])[0]!.room;
    patchFake(f,{otherRooms:[],archivedRooms:[{...kept,archived:true}]});
    await refuses([`have an owner archive room ${replacement} (buzz channels archive --channel ${replacement})`]);
    patchFake(f,{room:null,members:[],archivedRooms:[...fakeState(f).archivedRooms as unknown[],{...fakeState(f).room as Record<string,unknown>,archived:true}]});
    const retired = await retireProject(h.cp,'test','operator retirement');
    expect(retired,JSON.stringify(retired)).toMatchObject({allowed:true});
    expect(h.cp.residentProjects.row(runId)?.status).toBe('RETIRED');
    expect(fakeState(f)).toMatchObject({room:null,otherRooms:[],archivedRooms:[expect.objectContaining({channel_id:first}),expect.objectContaining({channel_id:replacement})]});
    expect(existsSync(f.a.clonePath)).toBe(false);
    // A daemon exit after the host step and before its ledger recorded it: the host retire runs again, changing nothing.
    const settled = () => ({fake:fakeState(f),identities:readdirSync(retiredDir).sort()});
    const before = settled();
    expect(await new ExecFileHostProjectProvisioner(daemonHost(f),f.home,root,30_000,join(root,'state.sqlite')).invoke('retire',allocation)).toMatchObject({retired:true,buzzRoom:'archived'});
    expect(settled()).toEqual(before);
  } finally {h.cp.close();}
});

/** #1251 C9 — a retry bound a replacement room while the relay kept the room this run's earlier key created: the first
 * ensure-buzz stopped after recording that room ('recorded') or lost its create answer ('lost'), and its key was moved
 * away. The retry moved this run's identity aside; the earlier key is then put back with it. */
const replaced = async (first:'recorded'|'lost') => {
  const f = fixture();
  await f.invoke('ensure-checkout');
  patchFake(f,{keepRooms:true,...(first === 'lost' ? {loseCreate:true} : {})});
  if (first === 'recorded') setCeoRecipient(f.database,'invalid');
  await expect(f.invoke('ensure-buzz')).rejects.toThrow();
  setCeoRecipient(f.database,'d'.repeat(64));
  const pubFile = f.a.privateKeyFile.replace('.priv','.pub');const firstPk = readFileSync(pubFile,'utf8').trim();
  const earlier = 'ffffffff-ffff-4fff-8fff-ffffffffffff';const replacement = '99999999-9999-4999-8999-999999999999';
  expect(JSON.parse(readFileSync(join(f.state,'buzz-room-test.json'),'utf8')).roomId).toBe(first === 'recorded' ? earlier : undefined);
  renameSync(f.a.privateKeyFile,join(f.home,'lost.priv'));
  f.a.roomId = ((await f.invoke('ensure-buzz')).buzz as {roomId:string}).roomId;saveAllocation(f);
  expect(f.a.roomId).toBe(replacement);
  expect(fakeState(f)).toMatchObject({room:{channel_id:replacement},otherRooms:[{room:{channel_id:earlier,name:'test'},members:[{pubkey:firstPk,role:'owner'}]}]});
  const retiredDir = join(f.state,'retired-buzz-identities');
  expect(readdirSync(retiredDir)).toHaveLength(1);
  renameSync(join(f.home,'lost.priv'),join(retiredDir,readdirSync(retiredDir)[0]!,'cto-test.priv'));
  const rosterFile = join(f.home,'.hermes','bridge','required-mentions.json');
  const snapshot = () => ({fake:fakeState(f),clone:existsSync(f.a.clonePath),moved:readdirSync(retiredDir,{recursive:true}).sort(),
    files:[f.a.privateKeyFile,pubFile,join(f.state,'buzz-room-test.json'),join(f.state,'buzz-key-test.json'),join(f.state,'retired-buzz-room-test.json'),rosterFile].map(file => existsSync(file) ? readFileSync(file,'utf8') : null)});
  const kept = (fakeState(f).otherRooms as {room:Record<string,unknown>}[])[0]!.room;
  ownedByItsCto(f);
  return {f,firstPk,earlier,replacement,rosterFile,snapshot,kept};
};

it('#1251 C9-1: the recorded room of an earlier key of this run is found by its id after a rename',async () => {
  const {f,firstPk,earlier,replacement,snapshot,kept} = await replaced('recorded');
  // The earlier room is renamed, and its key is demoted to member under another owner: the room is still active.
  patchFake(f,{otherRooms:[{room:{...kept,name:'renamed'},members:[{pubkey:'c'.repeat(64),role:'owner'},{pubkey:firstPk,role:'member'}]}]});
  const host = await refusesUnchanged(f,[`have an owner archive room ${earlier} (buzz channels archive --channel ${earlier})`],snapshot);
  // Once an owner archives it, retirement archives the replacement room and leaves no room of this run active.
  patchFake(f,{otherRooms:[],archivedRooms:[{...kept,name:'renamed',archived:true}]});
  expect(await host.invoke('retire',f.a)).toMatchObject({retired:true,buzzRoom:'archived'});
  expect(fakeState(f)).toMatchObject({room:null,otherRooms:[],archivedRooms:[expect.objectContaining({channel_id:earlier}),expect.objectContaining({channel_id:replacement})]});
});

it('#1251 C9-2: a same-name room the roster routes to another project is not a room of this run for retirement',async () => {
  const {f,firstPk,earlier,replacement,rosterFile,snapshot,kept} = await replaced('lost');
  // The earlier room is archived, and its key is a member of another active room under the same name.
  const other = '11111111-1111-4111-8111-111111111111';const members = [{pubkey:'e'.repeat(64),role:'owner'},{pubkey:firstPk,role:'member'}];
  patchFake(f,{otherRooms:[{room:{...kept,channel_id:other},members}],archivedRooms:[{...kept,archived:true}]});
  const route = (project:string) => {
    const roster = JSON.parse(readFileSync(rosterFile,'utf8'));
    writeFileSync(rosterFile,JSON.stringify({...roster,channels:{...roster.channels,[other]:{relay_name:'production',ceo:{pubkey:'d'.repeat(64),handle:'ceo'},
      peer:{pubkey:'e'.repeat(64),handle:'cto-other'},acp_project_id:project,status:'active',classification:'project'}}},null,2)+'\n');
  };
  // Routed to this project, that room is this run's: refused, naming its owner archive step.
  route('test');
  await refusesUnchanged(f,[`have an owner archive room ${other} (buzz channels archive --channel ${other})`],snapshot);
  // Routed to another project, it is not: retirement archives this run's room and leaves that project's room as it was.
  route('other');
  const host = new ExecFileHostProjectProvisioner(daemonHost(f),f.home,f.state,30_000,f.database);
  expect(await host.invoke('retire',f.a)).toMatchObject({retired:true,buzzRoom:'archived'});
  expect(fakeState(f)).toMatchObject({room:null,otherRooms:[{room:{channel_id:other},members}],
    archivedRooms:[expect.objectContaining({channel_id:earlier}),expect.objectContaining({channel_id:replacement})]});
});

it('#1251 C10: an earlier key that cannot read its recorded room is refused with the room and a remedy, not silently passed',async () => {
  const {f,firstPk,earlier,snapshot,kept} = await replaced('recorded');
  const dir = join(f.state,'retired-buzz-identities',readdirSync(join(f.state,'retired-buzz-identities'))[0]!);
  // The relay answers `channels get` for the earlier room with a valid null: the key lost its membership of it (the
  // room may still be active, archived, or gone), not a lookup error. Retirement must not treat this as settled.
  patchFake(f,{unreadableRooms:[earlier]});
  const host = new ExecFileHostProjectProvisioner(daemonHost(f),f.home,f.state,30_000,f.database);
  const before = snapshot();
  const order = [
    `have an owner add pubkey ${firstPk} back to room ${earlier} as a member (buzz channels add-member --channel ${earlier} --pubkey ${firstPk} --role member) so retirement can read it and verify its archive`,
    'run agentctl project retire test again',
  ];
  for (const operation of ['verify-retire','retire'] as const) {
    const refused = await host.invoke(operation,f.a).then(result => result,(error:unknown) => error);
    expect(refused).toBeInstanceOf(HostRetirementRefusal);
    expect(refused,String(refused)).toMatchObject({hostChanged:false,requiredOrder:order,
      reason:`this run's earlier key (pubkey ${firstPk}), moved aside to ${dir}, cannot read its recorded Buzz room ${earlier}: it may have lost membership of that room, archived or not, or the room may have been deleted, in which case retirement cannot verify it and this needs a CEO decision, not a rerun`});
    expect(snapshot()).toEqual(before);
  }
  // The order is executable: once the key can read it again, retirement finds it still active and asks for its archive.
  patchFake(f,{unreadableRooms:[]});
  const host2 = await refusesUnchanged(f,[`have an owner archive room ${earlier} (buzz channels archive --channel ${earlier})`],snapshot);
  // Once an owner archives it, retirement archives the replacement room and leaves no room of this run active.
  patchFake(f,{otherRooms:[],archivedRooms:[{...kept,archived:true}]});
  expect(await host2.invoke('retire',f.a)).toMatchObject({retired:true,buzzRoom:'archived'});
  expect(fakeState(f)).toMatchObject({room:null,otherRooms:[],archivedRooms:[expect.objectContaining({channel_id:earlier}),expect.objectContaining({channel_id:'99999999-9999-4999-8999-999999999999'})]});
});

// #1215 and #1216: the daemon's own runner against the packaged script, in the fixture's HOME.
afterEach(() => {vi.unstubAllEnvs();});
const daemon = (f:ReturnType<typeof fixture>, overrides:Record<string,string> = {}) => {
  for (const [key,value] of Object.entries({...f.env,...overrides})) if (value !== undefined && process.env[key] !== value) vi.stubEnv(key,value);
  return new ExecFileHostProjectProvisioner(f.script,f.home,f.state,30_000,f.database);
};
const refusal = (pending:Promise<unknown>) => pending.then(() => {throw new Error('unexpected success');},(error:unknown) => error as Error & {reason?:unknown});
const launchResident = (f:ReturnType<typeof fixture>) => new Promise<unknown>(resolve => {
  execFile('/bin/sh',[join(f.state,'resident-test.sh')],{env:f.env,timeout:10_000},error => resolve(error ? error.code : 0));
});
const residentGone = (f:ReturnType<typeof fixture>) => {
  const file = join(f.home,'fake.json');
  writeFileSync(file,JSON.stringify({...JSON.parse(readFileSync(file,'utf8')),launched:false,pane:false}));
};

it.each([
  ['missing binary variable',{ACP_BUZZ_BINARY:'',ACP_RESOLVED_BUZZ_BINARY:''},{binary:'buzz',operation:'ensure-buzz',kind:'missing binary variable'}],
  ['non-zero exit',{},{binary:'buzz',operation:'ensure-buzz',kind:'non-zero exit',exitCode:23}],
] as const)('the host script\'s own structured reason (%s) reaches the daemon result',async (_case,env,reason) => {
  const f = fixture();
  await f.invoke('ensure-checkout');
  if(reason.kind === 'non-zero exit') writeFileSync(join(f.home,'fail-buzz'),'');
  const failure = await refusal(daemon(f,env).invoke('ensure-buzz',f.a));
  expect(failure.reason).toEqual(reason);
  expect(failure.message).toBe(`host provisioner ensure-buzz failed: buzz in ensure-buzz: ${reason.kind}${'exitCode' in reason ? ' with exit code 23' : ''}`);
  expect(failure.message).not.toContain('SECRET');
});

it('the daemon takes only one exact allowlisted reason for its own operation and drops raw stderr and every off-shape report',async () => {
  const {a} = fixture();
  const line = (detail:string) => `host project provisioner refused operation: ${detail}\n`;
  const exited = {binary:'claude',operation:'observe',kind:'non-zero exit',exitCode:2};
  const cases:[string,unknown][] = [
    [line('claude in observe: non-zero exit with exit code 2'),exited],
    [line('claude in observe: exited with exit code 0'),{binary:'claude',operation:'observe',kind:'exited',exitCode:0}],
    [line('buzz in observe: binary is missing (ENOENT)'),{binary:'buzz',operation:'observe',kind:'binary is missing (ENOENT)'}],
    ['SECRET-STDERR',null],
    ['SECRET-STDERR\n'+line('claude in observe: non-zero exit with exit code 2'),null],
    [line('claude in observe: non-zero exit with exit code 2')+'SECRET-STDERR\n',null],
    [line('claude in observe: non-zero exit with exit code 2 SECRET-STDERR'),null],
    [line('claude in observe: non-zero exit with exit code 2').trimEnd(),null],
    [line('git in observe: non-zero exit with exit code 2'),null],
    [line('claude in observe: SECRET-STDERR'),null],
    [line('agentctl runtime unavailable in observe'),null],
    [line('claude in ensure-resident: non-zero exit with exit code 2'),null],
    [line('claude in observe: non-zero exit with exit code 0'),null],
    [line('claude in observe: exited with exit code 2'),null],
    [line('claude in observe: non-zero exit with exit code 256'),null],
    [line('claude in observe: non-zero exit with exit code 02'),null],
    [line('claude in observe: non-zero exit'),null],
    [line('claude in observe: binary is missing with exit code 2'),null],
    [JSON.stringify({ceoBuzzSignerFailure:{outcome:'REFUSED',code:'SECRET-STDERR',message:'SECRET-STDERR'}}),null],
  ];
  for (const [stderr,expected] of cases) {
    const dir = realpathSync(tempDir('host-reason-wire-'));const script = join(dir,'host.mjs');
    writeFileSync(script,`import {readFileSync} from 'node:fs';readFileSync(0);process.stderr.write(${JSON.stringify(stderr)});process.exitCode = 1;\n`);
    const failure = await refusal(new ExecFileHostProjectProvisioner(script,dir,join(dir,'state'),30_000).invoke('observe',a));
    expect({stderr,reason:failure.reason}).toEqual({stderr,reason:expected});
    if(expected === null) expect(failure.message).toBe('host provisioner observe failed');
    expect(failure.message).not.toContain('SECRET');
  }
});

it('the resident launcher records only claude\'s exit status for its launch, and observe reports a non-zero exit as a structured reason',async () => {
  const f = fixture();
  await f.invoke('ensure-checkout');await f.invoke('ensure-buzz');await f.invoke('ensure-resident');
  // The fake claude now prints SECRET-STDOUT and SECRET-STDERR and exits 23.
  writeFileSync(join(f.home,'fail-claude'),'');
  expect(await launchResident(f)).toBe(23);
  residentGone(f);
  const failure = await refusal(daemon(f).invoke('observe',f.a));
  expect(failure.reason).toEqual({binary:'claude',operation:'observe',kind:'non-zero exit',exitCode:23});
  expect(failure.message).toBe('host provisioner observe failed: claude in observe: non-zero exit with exit code 23');
  const record = readFileSync(join(f.state,'resident-test.exit.json'),'utf8');
  expect(Object.keys(JSON.parse(record)).sort()).toEqual(['exitCode','launch']);
  for (const secret of ['SECRET',readFileSync(f.a.privateKeyFile,'utf8').trim(),f.home]) expect(record).not.toContain(secret);
  // Written by rename: no partial record is left beside it.
  expect(readdirSync(f.state).filter(name => name.startsWith('resident-test.exit'))).toEqual(['resident-test.exit.json']);
});

it('an ensure-resident retry reports the current launch exit before a later retry replaces it',async () => {
  const f = fixture();
  await f.invoke('ensure-checkout');await f.invoke('ensure-buzz');await f.invoke('ensure-resident');
  expect(await launchResident(f)).toBe(2);
  residentGone(f);
  const marker = readFileSync(join(f.state,'launched-test'),'utf8');

  const failed = await refusal(daemon(f).invoke('ensure-resident',f.a));
  expect(failed.reason).toEqual({binary:'claude',operation:'ensure-resident',kind:'non-zero exit',exitCode:2});
  expect(failed.message).toBe('host provisioner ensure-resident failed: claude in ensure-resident: non-zero exit with exit code 2');
  expect(readFileSync(join(f.state,'launched-test'),'utf8')).toBe(marker);
  expect(JSON.parse(readFileSync(join(f.home,'fake.json'),'utf8')).launches).toBe(1);

  // A lost daemon response cannot consume the diagnostic: the host repeats it until the daemon
  // acknowledges only after its provisioning ledger write has committed.
  const repeated = await refusal(daemon(f).invoke('ensure-resident',f.a));
  expect(repeated.reason).toEqual(failed.reason);
  expect(readFileSync(join(f.state,'launched-test'),'utf8')).toBe(marker);
  await expect(daemon(f).invoke('acknowledge-resident-exit',f.a,{residentExitReason:{binary:'claude',operation:'ensure-resident',kind:'non-zero exit',exitCode:3}})).rejects.toThrow();
  expect(readFileSync(join(f.state,'launched-test'),'utf8')).toBe(marker);
  await daemon(f).invoke('acknowledge-resident-exit',f.a,{residentExitReason:failed.reason});
  expect(JSON.parse(readFileSync(join(f.state,'launched-test'),'utf8'))).toEqual({...JSON.parse(marker),exitReported:true});
  expect((await daemon(f).invoke('ensure-resident',f.a)).resident).toMatchObject({sessionUuid:f.a.sessionUuid,bridgeSessionId:'bridge'});
  expect(JSON.parse(readFileSync(join(f.home,'fake.json'),'utf8')).launches).toBe(2);
});

it('does not rotate a launch marker while its verified tmux launcher can still publish an exit',async () => {
  const f = fixture();
  await f.invoke('ensure-checkout');await f.invoke('ensure-buzz');await f.invoke('ensure-resident');
  const markerPath = join(f.state,'launched-test');const marker = readFileSync(markerPath,'utf8');
  const effects = JSON.parse(readFileSync(join(f.home,'fake.json'),'utf8'));
  effects.launched=false;effects.pane=true;writeFileSync(join(f.home,'fake.json'),JSON.stringify(effects));

  const settling = await refusal(daemon(f).invoke('ensure-resident',f.a));
  expect(settling.reason ?? null).toBeNull();
  expect(readFileSync(markerPath,'utf8')).toBe(marker);
  expect(JSON.parse(readFileSync(join(f.home,'fake.json'),'utf8')).launches).toBe(1);
});

const fakeLaunchState = (f:ReturnType<typeof fixture>, changes:Record<string,unknown> = {}) => {
  const file = join(f.home,'fake.json');const s = {...JSON.parse(readFileSync(file,'utf8')),...changes};
  writeFileSync(file,JSON.stringify(s));return s as {launches:number;kills?:number;pane:boolean};
};

it('replaces a retained dead launcher pane after its exit is acknowledged, never a foreign one',async () => {
  const f = fixture();
  await f.invoke('ensure-checkout');await f.invoke('ensure-buzz');await f.invoke('ensure-resident');
  expect(await launchResident(f)).toBe(2);
  // tmux remain-on-exit keeps the ended launcher's pane: has-session succeeds and pane_dead is 1.
  fakeLaunchState(f,{launched:false,pane:true,paneDead:true});
  const failed = await refusal(daemon(f).invoke('ensure-resident',f.a));
  expect(failed.reason).toEqual({binary:'claude',operation:'ensure-resident',kind:'non-zero exit',exitCode:2});
  await daemon(f).invoke('acknowledge-resident-exit',f.a,{residentExitReason:failed.reason});
  // The same launcher pane while it is still alive may yet publish an exit: it is left running.
  fakeLaunchState(f,{paneDead:false});
  await expect(f.invoke('ensure-resident')).rejects.toThrow('resident launcher is still settling');
  const live = fakeLaunchState(f,{paneDead:true});
  expect([live.launches,live.pane,live.kills]).toEqual([1,true,undefined]);
  // A dead pane that is not exactly this launcher's only pane is never removed.
  for (const foreign of [{paneCommand:'/bin/sh'},{windows:2}]) {
    fakeLaunchState(f,foreign);
    await expect(f.invoke('ensure-resident')).rejects.toThrow('unverified tmux pane cannot be replaced');
    expect(fakeLaunchState(f,{paneCommand:'',windows:1})).toMatchObject({launches:1,pane:true});
  }
  expect((await daemon(f).invoke('ensure-resident',f.a)).resident).toMatchObject({sessionUuid:f.a.sessionUuid,bridgeSessionId:'bridge'});
  expect(fakeLaunchState(f)).toMatchObject({launches:2,kills:1});
});

const fleetRecovery = fileURLToPath(new URL('../../dist/host/resident-fleet-up.mjs',import.meta.url));
// The sweep's host is the packaged script behind a recorder of each operation the sweep asks of it.
const sweep = (f:ReturnType<typeof fixture>) => new Promise<{code:unknown;stderr:string}>(resolve => {
  const host = join(f.home,'recording-host.mjs');
  writeFileSync(host,`import {appendFileSync,readFileSync} from 'node:fs';import {spawnSync} from 'node:child_process';
const input = readFileSync(0,'utf8');appendFileSync(${JSON.stringify(join(f.home,'host-operations'))},JSON.parse(input).operation+'\\n');
process.exitCode = spawnSync(process.execPath,[${JSON.stringify(f.script)}],{input,stdio:['pipe','inherit','inherit']}).status ?? 1;\n`);
  execFile(process.execPath,[fleetRecovery],{env:{...f.env,ACP_HOST_PROJECT_PROVISIONER:host},timeout:30_000},(error,_stdout,stderr) => resolve({code:error ? error.code : 0,stderr:String(stderr)}));
});
const sweptOperations = (f:ReturnType<typeof fixture>) => {
  const file = join(f.home,'host-operations');const operations = existsSync(file) ? readFileSync(file,'utf8').split('\n').filter(Boolean) : [];
  rmSync(file,{force:true});return operations;
};

it('fleet recovery logs a completed project\'s recorded Claude exit, acknowledges it and relaunches once',async () => {
  const f = fixture();
  await f.invoke('ensure-checkout');await f.invoke('ensure-buzz');await f.invoke('ensure-resident');
  expect(await launchResident(f)).toBe(2);
  residentGone(f);
  // No daemon pass resumes a completed row, so no daemon acknowledgment arrives: the watcher's log line is the durable copy.
  expect(await sweep(f)).toEqual({code:0,stderr:'resident exited: acp-test.resident.json: claude in ensure-resident: non-zero exit with exit code 2\n'});
  expect(sweptOperations(f)).toEqual(['ensure-resident','acknowledge-resident-exit','ensure-resident']);
  expect(fakeLaunchState(f).launches).toBe(2);
  // The relaunched resident is alive: a later sweep never starts it again.
  expect(await sweep(f)).toEqual({code:0,stderr:''});
  expect(fakeLaunchState(f).launches).toBe(2);
});

it('fleet recovery reports claude failing in provisioning as a provisioning failure, never as a resident exit',async () => {
  const f = fixture();
  await f.invoke('ensure-checkout');await f.invoke('ensure-buzz');await f.invoke('ensure-resident');
  // The resident stays healthy; only ensure-resident's own `claude mcp` calls exit 23, in the same reason shape as a recorded exit.
  writeFileSync(join(f.home,'fail-claude'),'');
  const marker = readFileSync(join(f.state,'launched-test'),'utf8');
  expect(await sweep(f)).toEqual({code:1,stderr:'resident provisioning failed: acp-test.resident.json: claude in ensure-resident: non-zero exit with exit code 23\nresident recovery pending: acp-test.resident.json\n'});
  expect(sweptOperations(f)).toEqual(['ensure-resident']);
  expect(readFileSync(join(f.state,'launched-test'),'utf8')).toBe(marker);
  expect(existsSync(join(f.state,'resident-test.exit.json'))).toBe(false);
  expect(fakeLaunchState(f)).toMatchObject({launches:1,launched:true});
});

it('an exit record for one session never explains another session of the same project',async () => {
  const f = fixture();
  await f.invoke('ensure-checkout');await f.invoke('ensure-buzz');await f.invoke('ensure-resident');
  writeFileSync(join(f.home,'fail-claude'),'');
  expect(await launchResident(f)).toBe(23);
  residentGone(f);
  expect((await refusal(daemon(f).invoke('observe',f.a))).reason).toEqual({binary:'claude',operation:'observe',kind:'non-zero exit',exitCode:23});
  // Session B of the same project, before B has launched: A's marker and record are current, but they are A's.
  f.a.sessionUuid = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';writeFileSync(join(f.home,'allocation.json'),JSON.stringify(f.a));
  const other = await refusal(daemon(f).invoke('observe',f.a));
  expect(other.reason ?? null).toBeNull();
  expect(other.message).toBe('host provisioner observe failed');
});

it('an exit record from an earlier launch never explains a later one',async () => {
  const f = fixture();
  await f.invoke('ensure-checkout');await f.invoke('ensure-buzz');await f.invoke('ensure-resident');
  writeFileSync(join(f.home,'fail-claude'),'');
  expect(await launchResident(f)).toBe(23);
  residentGone(f);
  expect((await refusal(daemon(f).invoke('observe',f.a))).reason).toEqual({binary:'claude',operation:'observe',kind:'non-zero exit',exitCode:23});
  // Fleet recovery relaunches the dead resident: the first launch's record stays on disk but no longer describes it.
  rmSync(join(f.home,'fail-claude'));
  const reported = await refusal(daemon(f).invoke('ensure-resident',f.a));
  expect(reported.reason).toEqual({binary:'claude',operation:'ensure-resident',kind:'non-zero exit',exitCode:23});
  await daemon(f).invoke('acknowledge-resident-exit',f.a,{residentExitReason:reported.reason});
  await f.invoke('ensure-resident');
  expect(JSON.parse(readFileSync(join(f.home,'fake.json'),'utf8')).launches).toBe(2);
  residentGone(f);
  const stale = await refusal(daemon(f).invoke('observe',f.a));
  expect(stale.reason ?? null).toBeNull();
  expect(stale.message).toBe('host provisioner observe failed');
  // A record naming any other launch, even a clean exit, is ignored the same way.
  writeFileSync(join(f.state,'resident-test.exit.json'),JSON.stringify({launch:randomUUID(),exitCode:0}));
  expect((await refusal(daemon(f).invoke('observe',f.a))).reason ?? null).toBeNull();
  // The current launch's own exit is reported: the fake claude exits 2 for a session launch.
  expect(await launchResident(f)).toBe(2);
  expect((await refusal(daemon(f).invoke('observe',f.a))).reason).toEqual({binary:'claude',operation:'observe',kind:'non-zero exit',exitCode:2});
});

// v58 — the canonical CTO switchover record is the one source of the project's current conversation. Only the columns
// the recovery path reads, as the daemon's database holds them.
const recordRotation = (f:ReturnType<typeof fixture>, transferId:string, from:string, to:string, claimed:boolean) => {
  const db = new Database(f.database);
  db.exec(`CREATE TABLE IF NOT EXISTS canonical_entitlement_transfers(transfer_id,project_id,from_session_uuid,to_session_uuid,claimed_at,revoked_at);
    CREATE TABLE IF NOT EXISTS canonical_cto_rotations(transfer_id)`);
  db.prepare(`INSERT INTO canonical_entitlement_transfers VALUES(?,?,?,?,?,NULL)`).run(transferId,f.a.projectId,from,to,claimed ? '2026-11-15T00:00:00Z' : null);
  db.prepare(`INSERT INTO canonical_cto_rotations VALUES(?)`).run(transferId);
  db.close();
};
const hostState = (f:ReturnType<typeof fixture>) => fakeLaunchState(f) as unknown as {launches:number;mcpAdds:string[][]};
const acknowledge = (f:ReturnType<typeof fixture>, transferId:string) => {
  const db = new Database(f.database);db.prepare(`UPDATE canonical_entitlement_transfers SET claimed_at = '2026-11-15T00:01:00Z' WHERE transfer_id = ?`).run(transferId);db.close();
};

it('fleet recovery follows the switchover record: while it is pending nothing is relaunched, and once acknowledged only the new conversation is, never the old one',async () => {
  const f = fixture();
  await f.invoke('ensure-checkout');await f.invoke('ensure-buzz');await f.invoke('ensure-resident');
  const OLD = f.a.sessionUuid;const NEW = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const requestFile = join(f.home,'.claude','watchers','fleet','acp-test.resident.json');
  const provisioned = readFileSync(requestFile,'utf8');
  recordRotation(f,'t-pending',OLD,NEW,false);
  // The launcher stopped the old conversation; its pane is gone. Pending: the watcher relaunches nobody and rewrites nothing.
  residentGone(f);
  const before = hostState(f);
  const held = await sweep(f);
  expect(held.code).toBe(1);
  expect(held.stderr).toContain('resident recovery pending: acp-test.resident.json');
  const during = hostState(f);
  expect([during.launches,during.mcpAdds.length]).toEqual([before.launches,before.mcpAdds.length]);
  // Acknowledged: the fake host's processes are now the new conversation's, and the watcher recovers it.
  acknowledge(f,'t-pending');
  writeFileSync(join(f.home,'allocation.json'),JSON.stringify({...f.a,sessionUuid:NEW}));
  expect(await sweep(f)).toEqual({code:0,stderr:''});
  const after = hostState(f);
  expect(after.launches).toBe(before.launches + 1);
  expect(after.mcpAdds.at(-1)).toEqual(['mcp','add','--scope','local','acp-cto','--',f.runtimeNode,f.runtimeCli,'attach','resident-cto','--claimed-session-id',NEW,'--project-id',f.a.projectId]);
  const launcher = readFileSync(join(f.state,'resident-test.sh'),'utf8');
  expect(launcher).toContain(`'${NEW}'`);expect(launcher).not.toContain(OLD);
  expect(readFileSync(join(f.home,'.claude','watchers','fleet','manifest.tsv'),'utf8')).toBe([f.a.fleetName,f.a.clonePath,'test CTO',f.a.bootPacket,NEW].join('\t')+'\n');
  expect(JSON.parse(readFileSync(f.a.bootPacket,'utf8')).sessionUuid).toBe(NEW);
  // The watcher's request keeps the allocation it was provisioned with: the record, not a second store, names the target.
  expect(readFileSync(requestFile,'utf8')).toBe(provisioned);
  // A later sweep finds the new conversation alive and starts nothing; the old conversation's UUID is never named again.
  expect(await sweep(f)).toEqual({code:0,stderr:''});
  const settled = hostState(f);
  expect(settled.launches).toBe(after.launches);
  expect(settled.mcpAdds.slice(before.mcpAdds.length).flat()).not.toContain(OLD);
  // A second switchover from the new conversation is followed the same way: the chain, never its first link.
  const NEXT = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  recordRotation(f,'t-next',NEW,NEXT,true);residentGone(f);
  writeFileSync(join(f.home,'allocation.json'),JSON.stringify({...f.a,sessionUuid:NEXT}));
  expect(await sweep(f)).toEqual({code:0,stderr:''});
  expect(readFileSync(join(f.state,'resident-test.sh'),'utf8')).toContain(`'${NEXT}'`);
  expect(readFileSync(join(f.home,'.claude','watchers','fleet','manifest.tsv'),'utf8')).toContain(NEXT);
});
