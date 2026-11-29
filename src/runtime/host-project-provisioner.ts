import { execFile } from 'node:child_process';
import { z } from 'zod';
import { join } from 'node:path';
import type { CanonicalCeoBuzzRoute } from '../outbox/ceo-buzz-signer.ts';
import { ctoRefusalOfStderr } from '../cto/one-cto-per-project.ts';
import { formatHostProvisionerReason, hostProvisionerBusyStatus, readHostProvisionerReason, type HostProvisionerReason } from './host-provisioner-reason.ts';

export const hostOperations = ['ensure-checkout', 'ensure-buzz', 'ensure-routing', 'ensure-resident', 'acknowledge-resident-exit', 'observe', 'verify-retire', 'retire'] as const;
export type HostOperation = typeof hostOperations[number];
export interface ProjectAllocation {
  projectId: string; runId: string; repositoryIdentity: string; repositoryNodeId: string; head: string;
  sessionUuid: string; roomId: string; roomName?: string; clonePath: string; tmuxName: string; socketPath: string;
  /**
   * Daemon ledger proof: `never-created` means ensure-buzz has never even reached INTENT; `unbound` that it ran but the
   * daemon recorded no room, so `roomId` is the allocation's placeholder and names no room.
   */
  roomLifecycle?: 'never-created' | 'unbound' | 'created-or-unknown';
  retirementPin?: {pid:number;startedAt:string};
  fleetName: string; identityName: string; privateKeyFile: string; bootPacket: string; nonce: string;
}
/** Narrow extension of ensure-buzz: the host independently reads this tuple from its database. */
export interface CeoBuzzSignerAllocation {
  mode: 'ceo-route-signer'; route: CanonicalCeoBuzzRoute; signer: string;
}
export type HostAllocation = ProjectAllocation | CeoBuzzSignerAllocation;
export const hostObservationSchema = z.object({
  checkout: z.object({ path: z.string(), origin: z.string(), head: z.string(), repositoryNodeId: z.string() }).optional(),
  buzz: z.object({ pubkey: z.string().regex(/^[a-f0-9]{64}$/), roomId: z.string().uuid(), rosterVerified: z.literal(true), nonceEventId: z.string(), nonceReadable: z.literal(true) }).optional(),
  ceoBuzzSigner: z.object({
    route: z.object({ assignmentId: z.string(), bindingGeneration: z.number().int(), actorId: z.string(),
      sessionId: z.string(), incarnation: z.string(), targetBindingId: z.string(), roomId: z.string().uuid(), recipient: z.string() }).strict(),
    signer: z.string().regex(/^[a-f0-9]{64}$/), changed: z.boolean(), rosterVerified: z.literal(true),
  }).strict().optional(),
  routing: z.object({ generation: z.number().int().optional(), roomId: z.string().uuid() }).optional(),
  resident: z.object({ pid: z.number().int().positive(), startedAt: z.string().min(1), cwd: z.string(), sessionUuid: z.string().uuid(), tmuxName: z.string(), tmuxAncestry: z.literal(true), bridgeSessionId: z.string().min(1) }).optional(),
  fleet: z.boolean().optional(), retired: z.boolean().optional(), retirementArchivePath: z.string().optional(),
  buzzRoom: z.enum(['archived', 'none']).optional(), identityArchivePath: z.string().optional(), retirementVerified: z.literal(true).optional(),
}).strict();
export type HostObservation = z.infer<typeof hostObservationSchema>;
export interface HostProjectProvisioner {
  invoke(operation: HostOperation, allocation: HostAllocation, packet?: unknown): Promise<HostObservation>;
}
/** A lost response is recoverable by readback; a known refusal/invalid receipt is not. */
export class HostProvisionerError extends Error {
  constructor(readonly outcome: 'LOST' | 'INVALID' | 'REFUSED', readonly refusal?: { code: string; message: string }) {
    super(refusal ? `host provisioner refused: ${refusal.code}: ${refusal.message}` : `host provisioner result ${outcome.toLowerCase()}`);
  }
}

/**
 * #1229 — the host stopped a retirement (or its verification) and said how far it got. `hostChanged: false` is a
 * refusal before its first host write: the host is exactly as it was. `requiredOrder` is what lets retirement complete.
 */
export class HostRetirementRefusal extends Error {
  constructor(readonly reason: string, readonly requiredOrder: readonly string[], readonly hostChanged: boolean) {
    super(`host retirement refused: ${reason}`);
  }
}

/** The provisioner's own structured retirement outcome: the last stderr line, and nothing else from the child. */
const retirementRefusalOf = (stderr: string): HostRetirementRefusal | null => {
  try {
    const outcome = (JSON.parse(stderr.trim().split('\n').at(-1) ?? '') as {retirementOutcome?: {hostChanged?: unknown; reason?: unknown; requiredOrder?: unknown}}).retirementOutcome;
    const order = outcome?.requiredOrder;
    if (typeof outcome?.hostChanged !== 'boolean' || typeof outcome.reason !== 'string' || !Array.isArray(order) || order.length === 0 || !order.every(step => typeof step === 'string')) return null;
    return new HostRetirementRefusal(outcome.reason, order as string[], outcome.hostChanged);
  } catch { return null; }
};

/**
 * A project operation's failure. Its reason exists only as the shared module read it from the host's stderr:
 * the host's own report in the one allowlisted shape, else null. The stderr itself is never kept.
 */
export class HostOperationFailure extends Error {
  readonly reason: HostProvisionerReason | null;
  /**
   * #1447 — the host exited `hostProvisionerBusyStatus`: another provisioner held a lock this operation needs. That is
   * contention, which its caller asks again about, never a failure of the operation.
   */
  readonly busy: boolean;
  constructor(readonly operation: HostOperation, stderr: string, busy = false) {
    const reason = busy ? null : readHostProvisionerReason(stderr, operation);
    // The one-CTO refusal is the host's own line in one strict shape (`ctoRefusalOfStderr`); no other free text crosses.
    const ctoRefusal = reason || busy ? null : ctoRefusalOfStderr(stderr);
    super(`host provisioner ${operation} failed${busy ? ': provisioner busy' : reason ? `: ${formatHostProvisionerReason(reason)}` : ctoRefusal ? `: ${ctoRefusal}` : ''}`);
    this.reason = reason;
    this.busy = busy;
  }
}

/** One bounded execFile protocol. No shell, command text, credentials or raw child errors cross it. */
export class ExecFileHostProjectProvisioner implements HostProjectProvisioner {
  constructor(private readonly script: string, private readonly home: string, private readonly stateDir: string, private readonly timeoutMs = 120_000, private readonly databasePath = join(stateDir, "state.sqlite")) {}
  invoke(operation: HostOperation, allocation: HostAllocation, packet?: unknown): Promise<HostObservation> {
    if ('mode' in allocation && operation !== 'ensure-buzz') return Promise.reject(new Error('CEO signer allocation requires ensure-buzz'));
    return new Promise((resolve, reject) => {
      const child = execFile(process.execPath, [this.script], { timeout: this.timeoutMs, maxBuffer: 2_000_000,
        env: { ...process.env, HOME: this.home, ACP_STATE_DIR: this.stateDir, ACP_HOST_DATABASE_PATH: this.databasePath }, killSignal: 'SIGKILL' }, (error, stdout, stderr) => {
        if (error) {
          if ('mode' in allocation) {
            try {
              const failure = JSON.parse(stderr).ceoBuzzSignerFailure;
              if (failure && ['INVALID','REFUSED','LOST'].includes(failure.outcome) &&
                typeof failure.code === 'string' && typeof failure.message === 'string') {
                reject(new HostProvisionerError(failure.outcome, {code:failure.code,message:failure.message})); return;
              }
            } catch { /* An unclassified failure supplies no verification. */ }
            reject(new HostProvisionerError(error.killed || error.code === 'ETIMEDOUT' ? 'LOST' : 'INVALID')); return;
          }
          reject((operation === 'retire' || operation === 'verify-retire' ? retirementRefusalOf(String(stderr)) : null) ??
            new HostOperationFailure(operation, String(stderr), (error as { code?: unknown }).code === hostProvisionerBusyStatus)); return;
        }
        try { resolve(hostObservationSchema.parse(JSON.parse(stdout))); }
        catch { reject('mode' in allocation ? new HostProvisionerError('INVALID') : new Error('invalid host provisioner response')); }
      });
      child.stdin?.end(JSON.stringify({ version: 1, operation, allocation, packet }));
    });
  }
}
