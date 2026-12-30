#!/usr/bin/env node
// The fleet watcher calls this once per recovery sweep, alongside its existing non-ACP entries. Each resident is recovered
// on its own, at the same time as the others: one whose request does not read, whose provisioner hangs or refuses, never
// keeps another dead resident from being started (2026-12-30).
import { execFile } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { formatHostProvisionerReason, readHostProvisionerReason, recordedResidentExitStatus } from '../src/runtime/host-provisioner-reason.ts';
import { ctoRefusalOfStderr } from '../src/cto/one-cto-per-project.ts';
const home = process.env.HOME;
const script = process.env.ACP_HOST_PROJECT_PROVISIONER;
if (!home || !script || !process.env.ACP_STATE_DIR) throw new Error('resident fleet recovery requires HOME, ACP_STATE_DIR and ACP_HOST_PROJECT_PROVISIONER');
const dir = join(home,'.claude','watchers','fleet');
/** One provisioner operation; rejects with the child's status and stderr, as execFileSync threw them. */
const host = (request, operation, packet = request.packet) => new Promise((done, fail) => {
  const child = execFile(process.execPath,[resolve(script)],{env:process.env,timeout:120_000,maxBuffer:2_000_000,encoding:'utf8'},(error,stdout,stderr) => {
    if (error) fail(Object.assign(error,{status:typeof error.code === 'number' ? error.code : null,stderr}));
    else done(stdout);
  });
  child.stdin.end(JSON.stringify({...request,version:1,operation,packet}));
});
const recover = async (name) => {
  let request;
  try {request = JSON.parse(readFileSync(join(dir,name),'utf8'));} catch (error) {
    process.stderr.write(`resident request unreadable: ${name}: ${error.message}\n`);
    return false;
  }
  try {await host(request,'ensure-resident'); return true;} catch (error) {
    // No daemon pass resumes a completed provisioning row, so this sweep is the consumer of Claude's
    // recorded exit: the reason goes to the watcher's log first, then is acknowledged and recovered.
    // Claude failing in ensure-resident's own `claude mcp` calls has the same reason shape; only the host's
    // exit status says the refusal is the recorded exit, and anything else is never acknowledged.
    const reason = readHostProvisionerReason(String(error.stderr ?? ''),'ensure-resident');
    if (reason && error.status === recordedResidentExitStatus) {
      process.stderr.write(`resident exited: ${name}: ${formatHostProvisionerReason(reason)}\n`);
      try {await host(request,'acknowledge-resident-exit',{residentExitReason:reason});await host(request,'ensure-resident');return true;} catch { /* Reported as pending below. */ }
    } else if (reason) process.stderr.write(`resident provisioning failed: ${name}: ${formatHostProvisionerReason(reason)}\n`);
    else {
      // Another CTO process of the project is running (or the process table could not be read): the host's own line, in its one shape.
      const refusal = ctoRefusalOfStderr(String(error.stderr ?? ''));
      if (refusal) process.stderr.write(`resident not started: ${name}: ${refusal}\n`);
      else process.stderr.write(`resident recovery failed: ${name}: ${String(error.stderr ?? error.message ?? '').split('\n')[0]}\n`);
    }
    return false;
  }
};
const names = readdirSync(dir).filter(n => n.endsWith('.resident.json'));
const results = await Promise.all(names.map(async (name) => ({name,ok:await recover(name)})));
for (const {name,ok} of results) if (!ok) {process.stderr.write(`resident recovery pending: ${name}\n`);process.exitCode = 1;}
