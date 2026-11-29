import { readFileSync } from 'node:fs';
import { readProcessStartToken } from '../core/process-argv.ts';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { canonicalJson } from '../core/digest.ts';
import { residentBootPacket, residentClonePath, residentPrivateKeyFile, residentSessionSocket } from '../core/resident-allocation-paths.ts';
import type { Db } from '../db/database.ts';
import type { Clock } from '../core/clock.ts';
import { CanonicalSessionRegistry } from '../registry/canonical-session-registry.ts';
import { HostOperationFailure, HostRetirementRefusal, type HostProjectProvisioner, type ProjectAllocation, type HostObservation, type HostOperation } from '../runtime/host-project-provisioner.ts';
import { channelStartupReasonKinds, formatHostProvisionerReason, hostReasonKind } from '../runtime/host-provisioner-reason.ts';
import { ReasonCode } from '../core/reason-codes.ts';
import type { AuditLog } from '../db/audit.ts';
import type { BootstrapConfirmation } from './repo-factory-bootstrap-run.ts';
import { CONTINUITY_CAPACITY_AND_RUNTIME_REVOCATION_REASON, CONTINUITY_FAILOVER_REFUSED_REASON_PREFIX, CONTINUITY_RUNTIME_LOST_REVOCATION_REASON, CONTINUITY_RUNTIME_UNAVAILABLE_REVOCATION_REASON } from '../continuity/continuity-kernel.ts';
import { DEAD_CANONICAL_BINDING_RECOVERY_REASON_PREFIX } from '../daemon/dead-binding-recovery.ts';

/**
 * #1447 — the revocations this daemon writes only after it saw a CTO's runtime gone: the liveness sweep's dead release
 * (#1448), continuity's runtime loss (and a coverage revocation that measured one), and the refused failover an earlier
 * build wrote after a lost runtime. A capacity-only or unclassified coverage revocation, a transfer or a release is not one.
 */
const ctoDied = (reason:string|null):boolean => reason !== null && (
  [CONTINUITY_RUNTIME_LOST_REVOCATION_REASON,CONTINUITY_RUNTIME_UNAVAILABLE_REVOCATION_REASON,CONTINUITY_CAPACITY_AND_RUNTIME_REVOCATION_REASON].includes(reason) ||
  [DEAD_CANONICAL_BINDING_RECOVERY_REASON_PREFIX,CONTINUITY_FAILOVER_REFUSED_REASON_PREFIX].some(prefix => reason.startsWith(prefix)));
interface ProvisioningRow {run_id:string; project_id:string; binding_json:string; allocation_json:string; confirmation_json:string; steps_json:string; status:string; last_error:string|null; updated_at:string}
export interface ProvisioningEvidence {runId:string; allocation:ProjectAllocation; observations:HostObservation; claimSessionId:string|null; subscriberReady:boolean; observedAt:string; complete:boolean}
export class ResidentProjectProvisioning {
  readonly #running = new Set<string>();
  #subscriberConfigured = false;
  #subscriberReady: ((allocation:ProjectAllocation,pubkey:string) => boolean) | null = null;
  #reconcile: (allocation: ProjectAllocation, pubkey: string) => Promise<boolean> = async () => false;
  constructor(private readonly db:Db, private readonly clock:Clock, private readonly host:HostProjectProvisioner | null, private readonly home:string, private readonly stateDir:string, private readonly audit:AuditLog | null = null) {}
  attachSubscriber(reconcile: (allocation:ProjectAllocation,pubkey:string) => Promise<boolean>, current?: (allocation:ProjectAllocation,pubkey:string) => boolean): void { this.#reconcile = reconcile;this.#subscriberReady = current ?? null;this.#subscriberConfigured = true; }
  configured(): boolean {return this.host !== null && this.#subscriberConfigured;}
  remember(confirmation:BootstrapConfirmation, projectId:string, binding:unknown): void {
    const old = this.row(confirmation.runId);
    if (old) {
      if (old.project_id !== projectId || old.binding_json !== canonicalJson(binding) || canonicalJson(JSON.parse(old.confirmation_json)) !== canonicalJson(confirmation)) throw new Error('provisioning confirmation/binding conflict');
      return;
    }
    this.db.run(`INSERT INTO resident_project_provisioning(run_id,project_id,binding_json,allocation_json,confirmation_json,updated_at) VALUES (?,?,?,'{}',?,?)`, [confirmation.runId,projectId,canonicalJson(binding),JSON.stringify(confirmation),this.clock.nowIso()]);
  }
  /** The host read this private room as its CTO identity before launch; the daemon's global key is not a room member. */
  confirmedRoom(roomId:string): boolean {
    const row = this.db.get<ProvisioningRow>(`SELECT * FROM resident_project_provisioning WHERE status IN ('PENDING','COMPLETE') AND COALESCE(json_extract(steps_json,'$.roomBinding.roomId'),json_extract(allocation_json,'$.roomId')) = ?`,[roomId]);
    if (!row) return false;
    const steps = JSON.parse(row.steps_json) as Record<string,{observed?:HostObservation}>;
    const buzz = steps['ensure-buzz']?.observed?.buzz;
    return Boolean(buzz?.roomId === roomId && buzz.rosterVerified && buzz.nonceReadable && buzz.nonceEventId && this.db.get(`SELECT 1 FROM canonical_session_entitlements WHERE provisioning_run_id = ? AND buzz_address = ? AND buzz_actor_id = ? AND revoked_at IS NULL UNION ALL SELECT 1 FROM canonical_entitlement_transfers WHERE provisioning_run_id = ? AND buzz_address = ? AND buzz_actor_id = ? AND claimed_at IS NOT NULL AND revoked_at IS NULL`,[row.run_id,roomId,buzz.pubkey,row.run_id,roomId,buzz.pubkey]));
  }
  pending(): BootstrapConfirmation[] { return this.db.all<{confirmation_json:string}>(`SELECT confirmation_json FROM resident_project_provisioning WHERE status = 'PENDING' ORDER BY run_id`).map(r => JSON.parse(r.confirmation_json) as BootstrapConfirmation); }
  row(runId:string): ProvisioningRow | undefined { return this.db.get<ProvisioningRow>(`SELECT * FROM resident_project_provisioning WHERE run_id = ?`,[runId]); }
  allocation(runId:string): ProjectAllocation | null {
    const row=this.row(runId);if (!row) return null;
    const value=JSON.parse(row.allocation_json) as Partial<ProjectAllocation>;
    const steps=JSON.parse(row.steps_json) as {roomBinding?:{roomId:string};'ensure-buzz'?:unknown};
    const binding=steps.roomBinding;
    // #1251 C-P2 — ensure-buzz ran but recorded no room: the allocation's room id is still its placeholder.
    const roomLifecycle = binding !== undefined ? 'created-or-unknown' : steps['ensure-buzz'] === undefined ? 'never-created' : 'unbound';
    return value.sessionUuid ? {...value,...(binding ? {roomId:binding.roomId} : {}),roomLifecycle} as ProjectAllocation : null;
  }
  async ensure(input:{runId:string;projectId:string;repositoryIdentity:string;repositoryNodeId:string;head:string;packet:unknown}):Promise<ProvisioningEvidence> {
    if (this.#running.has(input.runId)) throw new Error('provisioning already in progress');
    if (!this.host) throw new Error('resident host provisioner is not configured');
    this.#running.add(input.runId);
    try {
      const row = this.row(input.runId);
      if (!row || row.status === 'RETIRED' || row.status === 'RETIRING') throw new Error('no active confirmed provisioning intent');
      let a = this.allocation(input.runId);
      if (!a) {
        a = {projectId:input.projectId,runId:input.runId,repositoryIdentity:input.repositoryIdentity,repositoryNodeId:input.repositoryNodeId,head:input.head,
          sessionUuid:randomUUID(),roomId:randomUUID(),roomName:input.projectId,clonePath:residentClonePath(this.home,input.repositoryIdentity),tmuxName:`acp-${Buffer.from(input.projectId).toString("hex")}`,socketPath:residentSessionSocket(this.stateDir,input.projectId),
          fleetName:`acp-${input.projectId}`,identityName:`cto-${input.projectId}`,privateKeyFile:residentPrivateKeyFile(this.home,input.projectId),bootPacket:residentBootPacket(this.home,input.projectId),nonce:randomUUID()};
        this.db.run(`UPDATE resident_project_provisioning SET allocation_json = ? WHERE run_id = ? AND allocation_json = '{}'`,[JSON.stringify(a),input.runId]);
        a = this.allocation(input.runId)!;
      }
      if (a.projectId !== input.projectId || a.repositoryIdentity !== input.repositoryIdentity || a.repositoryNodeId !== input.repositoryNodeId || a.head !== input.head) throw new Error('provisioning resource conflict');
      const observations:HostObservation = {};
      // Every retry inspects the same allocation. Volatile observations never survive as readiness.
      // Review V52-R1-03 — the host reports Git's own HEAD and never resets the clone. Until a resident
      // of this allocation has been observed on it, activation needs it attached to dev, clean and
      // exactly at the approved head (the host checks branch and cleanliness, this the head).
      // Review V52-R2-01 — once that observation is recorded the clone is the CTO's workspace: a later
      // activation pass (after the handoff ACK) asks only that it is the project's clone with history
      // built on the approved head, the rule fleet recovery uses, so unfinished work never blocks it.
      const recorded = JSON.parse(this.row(input.runId)!.steps_json) as {checkoutHandedOver?:unknown;observe?:{state?:string;observed?:HostObservation}};
      const prior = recorded.observe?.state === 'OBSERVED' ? recorded.observe.observed : undefined;
      const strictObserve = prior?.checkout?.head === a.head && prior.checkout.path === a.clonePath && prior.resident?.sessionUuid === a.sessionUuid && prior.resident.cwd === a.clonePath && prior.resident.tmuxAncestry === true && Boolean(prior.resident.bridgeSessionId);
      let handedOver = recorded.checkoutHandedOver !== undefined || strictObserve;
      if (handedOver && recorded.checkoutHandedOver === undefined) this.save(input.runId,'checkoutHandedOver',{head:a.head,at:this.clock.nowIso()});
      const checkoutHost = ():ProjectAllocation => handedOver ? Object.assign({},a!,{checkoutRequirement:'development' as const}) : a!;
      const bootstrapCheckout = (observed:HostObservation, step:HostOperation):void => {
        const checkout = observed.checkout;
        if (!checkout || checkout.path !== a!.clonePath || checkout.repositoryNodeId !== a!.repositoryNodeId || (!handedOver && checkout.head !== a!.head)) throw new Error(`${step} checkout readback is not the approved genesis head`);
      };
      const checkedOut = await this.step('ensure-checkout',checkoutHost(),input.packet);
      bootstrapCheckout(checkedOut,'ensure-checkout');
      Object.assign(observations,checkedOut);
      Object.assign(observations,await this.step('ensure-buzz',a,input.packet));
      if (!observations.buzz) throw new Error('dedicated Buzz room not verified');
      const binding = (JSON.parse(this.row(input.runId)!.steps_json) as {roomBinding?:{roomId:string}}).roomBinding;
      if (binding && binding.roomId !== observations.buzz.roomId) throw new Error('Buzz room identity drift');
      if (!binding) this.save(input.runId,'roomBinding',{roomId:observations.buzz.roomId});
      a = this.allocation(input.runId)!;
      Object.assign(observations,await this.step('ensure-routing',a,input.packet));
      if (!observations.buzz || observations.buzz.roomId !== a.roomId) throw new Error('dedicated Buzz room not verified');
      const pk = observations.buzz.pubkey;
      new CanonicalSessionRegistry(this.db).grant({sessionUuid:a.sessionUuid,projectId:a.projectId,buzzActorId:pk,buzzAddress:a.roomId},a.runId);
      this.db.run(`UPDATE projects SET buzz_address = ? WHERE project_id = ? AND retired_at IS NULL`,[a.roomId,a.projectId]);
      if (!this.#subscriberConfigured) throw new Error("subscriber and canonical tools are not configured yet");
      await this.#reconcile(a,pk); // configure before launch; admission waits for the canonical claim
      const launched = await this.step('ensure-resident',a,input.packet);
      bootstrapCheckout(launched,'ensure-resident');
      Object.assign(observations,launched);
      const latest = await this.step('observe',checkoutHost());
      bootstrapCheckout(latest,'observe');
      delete observations.resident; delete observations.checkout;
      Object.assign(observations,latest);
      const resident = latest.resident;
      const checkout = latest.checkout;
      if (!resident || !checkout || resident.cwd !== a.clonePath || resident.sessionUuid !== a.sessionUuid || !resident.tmuxAncestry || !resident.bridgeSessionId || checkout.repositoryNodeId !== a.repositoryNodeId) throw new Error('resident/checkout readbacks mismatch');
      // The resident is verified on the approved checkout: from here on the clone is the CTO's workspace.
      if (!handedOver) {handedOver = true;this.save(input.runId,'checkoutHandedOver',{head:a.head,at:this.clock.nowIso()});}
      const claim = this.db.get<{session_id:string}>(`SELECT s.session_id FROM sessions s JOIN conversational_actors c ON c.current_session_id = s.session_id JOIN assignments b ON b.actor_id = c.actor_id AND b.status = 'ACTIVE' JOIN actor_target_bindings tb ON tb.target_actor_id = b.actor_id WHERE b.project_id = ? AND b.role = 'PRIMARY_CTO' AND tb.target_locator = ? AND s.os_pid = ? AND s.os_process_started_at = ? AND s.workdir = ? AND s.buzz_actor_id = ? AND s.buzz_address = ? AND EXISTS (SELECT 1 FROM audit_events e WHERE e.kind = 'CANONICAL_SELF_CLAIM_ADMITTED' AND e.session_id = s.session_id AND json_extract(e.evidence_json,'$.identity') = ?)`,[a.projectId,a.sessionUuid,resident.pid,resident.startedAt,a.clonePath,pk,a.roomId,a.sessionUuid]);
      const subscriberReady = await this.#reconcile(a,pk);
      const evidence = {runId:a.runId,allocation:a,observations,claimSessionId:claim?.session_id ?? null,subscriberReady,observedAt:this.clock.nowIso(),complete:false};
      this.save(a.runId,'readbacks',evidence);
      return evidence;
    } catch (error) {
      throw await this.#refused(input.runId,input.projectId,error);
    } finally {this.#running.delete(input.runId);}
  }
  /**
   * #1447 — COMPLETE rows not written within `backoffMs` (each relaunch writes its row) whose CTO died: the project's newest
   * PRIMARY_CTO binding is one this daemon revoked for that (`ctoDied`). A project never staffed, or whose CTO was ended for
   * any other reason, is never launched.
   */
  relaunchable(backoffMs:number): string[] {
    return this.db.all<{run_id:string;reason:string|null}>(`SELECT r.run_id, b.revoked_reason AS reason FROM resident_project_provisioning r
      JOIN projects p ON p.project_id = r.project_id JOIN assignments b ON b.project_id = r.project_id AND b.role = 'PRIMARY_CTO' AND b.status = 'REVOKED'
        AND b.binding_generation = (SELECT MAX(x.binding_generation) FROM assignments x WHERE x.project_id = r.project_id AND x.role = 'PRIMARY_CTO')
      WHERE r.status = 'COMPLETE' AND r.updated_at <= ? AND p.retired_at IS NULL AND p.suspended = 0
        AND NOT EXISTS (SELECT 1 FROM project_retirements x WHERE x.project_id = r.project_id) ORDER BY r.run_id`,
    [new Date(Date.parse(this.clock.nowIso()) - backoffMs).toISOString()]).filter(row => ctoDied(row.reason)).map(row => row.run_id);
  }
  /**
   * #1447 — ensure-resident with no packet: the host reuses the one it recorded, and its own guards (a live resident, another CTO
   * process, a pane still settling) never launch a live window twice. A refusal is recorded on the row; a later tick asks again.
   * Resolves true once this call's outcome is on the row, false when it asked the host nothing; rejects only when the row
   * could not be written.
   */
  async relaunch(runId:string):Promise<boolean> {
    const a = this.allocation(runId);
    if (!a || !this.configured() || this.#running.has(runId)) return false;
    this.#running.add(runId);
    const found = this.row(runId)!;
    const prior = (JSON.parse(found.steps_json) as Record<string,{state?:string;attempts?:number}|undefined>)['ensure-resident'];
    try {
      // An earlier relaunch whose host call went out and whose outcome never reached the row (its daemon stopped, or the write
      // failed): the host is asked, read-only, what it left, before anything is launched. A resident it shows is that relaunch's
      // outcome and is recorded as it; only a resident it cannot show is relaunched.
      if (prior?.state === 'INTENT') {
        const observed = await this.host!.invoke('observe',Object.assign({},a,{checkoutRequirement:'development' as const})).catch((error:unknown) => {
          if (error instanceof HostOperationFailure && error.busy) throw error;
          return null;
        });
        if (observed?.resident) {this.save(runId,'ensure-resident',{state:'OBSERVED',attempts:prior.attempts ?? 1,observed,reconciled:true});return true;}
      }
      await this.step('ensure-resident',a);
    } catch (error) {
      // Another provisioner held a lock this call needed: contention, not a failed relaunch, so it costs no backoff window. The
      // host wrote nothing (the project's lock is taken before anything, the shared lock before ensure-resident's first write),
      // so the row is put back as this call found it and the next pass asks again.
      if (error instanceof HostOperationFailure && error.busy) {
        const steps = JSON.parse(this.row(runId)!.steps_json) as Record<string,unknown>;
        if (prior === undefined) delete steps['ensure-resident']; else steps['ensure-resident'] = prior;
        this.db.run(`UPDATE resident_project_provisioning SET steps_json = ?, updated_at = ? WHERE run_id = ?`,[JSON.stringify(steps),found.updated_at,runId]);
      } else await this.#refused(runId,a.projectId,error);
    } finally {this.#running.delete(runId);}
    return true;
  }
  /** A refused or failed provisioning step, recorded on its row; returns the error its caller throws, if it throws. */
  async #refused(runId:string,projectId:string,error:unknown):Promise<Error> {
    // Only the host's own allowlisted reason, as the shared module parsed it; any other failure keeps the fixed text.
    const reason = error instanceof HostOperationFailure ? error.reason : null;
    const detail = reason ? `: ${formatHostProvisionerReason(reason)}` : '';
    // The launcher confirms Claude Code's development-channels warning and nothing else; a launch whose channel
    // did not come up is on the audit log, and the doctor names the provisioning row that carries it.
    if (reason?.binary === 'claude' && reason.operation === 'ensure-resident' && channelStartupReasonKinds.includes(reason.kind)) {
      if (this.audit) this.audit.record({kind:'CTO_CHANNEL_STARTUP_REFUSED',reasonCode:ReasonCode.CTO_CHANNEL_STARTUP_REFUSED,runId,projectId,evidence:{reason:reason.kind}});
    }
    // A launch that never started because the folder is not trusted is its own refusal: nothing was launched or pressed.
    if (reason?.binary === 'claude' && reason.operation === 'ensure-resident' && reason.kind === hostReasonKind.launchFolderNotTrusted) {
      if (this.audit) this.audit.record({kind:'CTO_CHANNEL_CWD_NOT_TRUSTED',reasonCode:ReasonCode.CTO_CHANNEL_CWD_NOT_TRUSTED,runId,projectId,evidence:{reason:reason.kind}});
    }
    this.db.run(`UPDATE resident_project_provisioning SET last_error = ?, updated_at = ? WHERE run_id = ?`,[`provisioning readback pending or refused${detail}`,this.clock.nowIso(),runId]);
    // The ledger commit is the durable consumer acknowledgement. If the host response is lost before
    // or after its marker write, a later retry either repeats this reason or safely relaunches it; it
    // can never consume the only copy before the diagnostic is durable here.
    if (reason?.binary === 'claude' && reason.operation === 'ensure-resident' &&
      (reason.kind === 'non-zero exit' || reason.kind === 'exited')) {
      const allocation = this.allocation(runId);
      if (allocation) {
        try {await this.host!.invoke('acknowledge-resident-exit',allocation,{residentExitReason:reason});}
        catch { /* A missing ACK deliberately causes the host to repeat the already durable reason. */ }
      }
    }
    return Object.assign(new Error(`resident provisioning pending or refused${detail}; inspect provisioning ledger`),reason ? {reason} : {});
  }
  evidence(runId:string): ProvisioningEvidence | null {
    const row = this.row(runId); if (!row) return null;
    return (JSON.parse(row.steps_json) as {readbacks?:ProvisioningEvidence}).readbacks ?? null;
  }
  ready(runId:string,sessionId:string): boolean {
    const row = this.row(runId);
    if (!row || !["PENDING","COMPLETE"].includes(row.status) || this.db.get(`SELECT 1 FROM project_retirements WHERE project_id = ?`,[row.project_id]) || !this.db.get(`SELECT 1 FROM canonical_session_entitlements e JOIN projects p ON p.project_id = e.project_id WHERE e.provisioning_run_id = ? AND e.revoked_at IS NULL AND p.retired_at IS NULL AND p.suspended = 0 UNION ALL SELECT 1 FROM canonical_entitlement_transfers t JOIN projects p ON p.project_id = t.project_id WHERE t.provisioning_run_id = ? AND t.claimed_at IS NOT NULL AND t.revoked_at IS NULL AND p.retired_at IS NULL AND p.suspended = 0`,[runId,runId])) return false;
    const evidence = this.evidence(runId);
    if (!evidence?.subscriberReady || evidence.claimSessionId !== sessionId || !evidence.observations.resident) return false;
    const {allocation:a,observations:{resident:r}} = evidence;
    if (this.#subscriberReady && !this.#subscriberReady(a,evidence.observations.buzz!.pubkey)) return false;
    if (Date.parse(this.clock.nowIso()) - Date.parse(evidence.observedAt) > 30_000 || readProcessStartToken(r.pid) !== r.startedAt) return false;
    try {
      const rc = JSON.parse(readFileSync(join(this.home,'.claude','sessions',`${r.pid}.json`),'utf8')) as {sessionId?:string;sessionUuid?:string;session_id?:string;cwd?:string;bridgeSessionId?:string};
      if ((rc.sessionId ?? rc.sessionUuid ?? rc.session_id) !== a.sessionUuid || rc.cwd !== a.clonePath || !rc.bridgeSessionId || rc.bridgeSessionId !== r.bridgeSessionId) return false;
    } catch {return false;}
    return Boolean(this.db.get(`SELECT 1 FROM assignments b JOIN conversational_actors c ON c.actor_id = b.actor_id JOIN sessions s ON s.session_id = c.current_session_id JOIN actor_target_bindings tb ON tb.target_actor_id = b.actor_id WHERE b.project_id = ? AND b.status = 'ACTIVE' AND b.role = 'PRIMARY_CTO' AND s.session_id = ? AND s.os_pid = ? AND s.os_process_started_at = ? AND s.buzz_address = ? AND tb.target_locator = ?`,[a.projectId,sessionId,r.pid,r.startedAt,a.roomId,a.sessionUuid]));
  }
  complete(runId:string): void {this.db.run(`UPDATE resident_project_provisioning SET status = 'COMPLETE', last_error = NULL, updated_at = ? WHERE run_id = ? AND status = 'PENDING'`,[this.clock.nowIso(),runId]);}
  private save(runId:string,step:string,value:unknown):void {
    const row = this.row(runId)!; const steps = JSON.parse(row.steps_json) as Record<string,unknown>; steps[step] = value;
    this.db.run(`UPDATE resident_project_provisioning SET steps_json = ?, updated_at = ? WHERE run_id = ?`,[JSON.stringify(steps),this.clock.nowIso(),runId]);
  }
  private async step(operation:HostOperation,a:ProjectAllocation,packet?:unknown):Promise<HostObservation> {
    const current = this.row(a.runId)!;
    if (current.status !== 'PENDING' && current.status !== 'COMPLETE') throw new Error('provisioning has been retired');
    const steps = JSON.parse(current.steps_json) as Record<string,{attempts?:number}>;
    const attempts = (steps[operation]?.attempts ?? 0)+1;
    this.save(a.runId,operation,{state:'INTENT',attempts});
    let observed:HostObservation;
    // #1447 — INTENT stays only on a call whose answer is not on the row (the daemon stopped, or a write failed, while it was
    // out). A refusal is an answer. A busy host's is left at INTENT here: whether it had written anything depends on the
    // operation, and only its caller knows that.
    try {observed = await this.host!.invoke(operation,a,packet);} catch (error) {
      if (!(error instanceof HostOperationFailure && error.busy)) this.save(a.runId,operation,{state:'REFUSED',attempts});
      throw error;
    }
    this.save(a.runId,operation,{state:'OBSERVED',attempts,observed});
    return observed;
  }
  /** The host allocation a project without a provisioning row retires: its legacy entitlement's, pinned to its PRIMARY_CTO's session row. */
  private legacyRetirementAllocation(projectId:string):ProjectAllocation|null {
    const legacy = this.db.get<{session_uuid:string;buzz_address:string;identity:string;checkout_path:string;last_observed_head:string|null;os_pid:number|null;os_process_started_at:string|null}>(`SELECT e.session_uuid,e.buzz_address,r.identity,r.checkout_path,r.last_observed_head,s.os_pid,s.os_process_started_at FROM canonical_session_entitlements e JOIN repositories r ON r.project_id = e.project_id AND r.retired_at IS NULL LEFT JOIN assignments b ON b.project_id = e.project_id AND b.role = 'PRIMARY_CTO' AND b.status = 'ACTIVE' LEFT JOIN conversational_actors c ON c.actor_id = b.actor_id LEFT JOIN sessions s ON s.session_id = c.current_session_id WHERE e.project_id = ? ORDER BY r.repository_id LIMIT 1`,[projectId]);
    if (!legacy) return null;
    return {projectId,runId:`legacy-retire:${projectId}`,repositoryIdentity:legacy.identity,repositoryNodeId:'legacy-history',head:legacy.last_observed_head ?? '0'.repeat(40),sessionUuid:legacy.session_uuid,roomId:legacy.buzz_address,roomLifecycle:'created-or-unknown',clonePath:legacy.checkout_path,tmuxName:`acp-${Buffer.from(projectId).toString("hex")}`,socketPath:residentSessionSocket(this.stateDir,projectId),fleetName:`acp-${projectId}`,identityName:`cto-${projectId}`,privateKeyFile:residentPrivateKeyFile(this.home,projectId),bootPacket:residentBootPacket(this.home,projectId),nonce:'retirement',...(legacy.os_pid && legacy.os_process_started_at ? {retirementPin:{pid:legacy.os_pid,startedAt:legacy.os_process_started_at}} : {})};
  }
  /**
   * #1229 — asks the host, changing nothing anywhere, whether retire can go ahead: the CTO process it would stop, the
   * route, the clone and the Buzz room. Asked before the daemon changes anything, so a refusal (a
   * `HostRetirementRefusal` naming its order) leaves every row and every host file as it was. Retire asks it again.
   */
  async verifyRetirement(projectId:string):Promise<void> {
    const row = this.db.get<ProvisioningRow>(`SELECT * FROM resident_project_provisioning WHERE project_id = ?`,[projectId]);
    const allocation = row ? (row.status === 'RETIRED' ? null : this.allocation(row.run_id)) : this.legacyRetirementAllocation(projectId);
    // Without an allocation nothing on the host is retired.
    if (!allocation) return;
    if (!this.host) throw new Error('retirement host unavailable');
    if (!(await this.host.invoke('verify-retire',allocation)).retirementVerified) throw new Error('retirement not verifiable');
  }
  async retire(projectId:string):Promise<void> {
    const row = this.db.get<ProvisioningRow>(`SELECT * FROM resident_project_provisioning WHERE project_id = ?`,[projectId]);
    if (!row) {
      const allocation = this.legacyRetirementAllocation(projectId);
      if (!allocation) return;
      if (!this.host) throw new Error('legacy retirement host unavailable');
      if (!(await this.host.invoke('retire',allocation)).retired) throw new Error('legacy retirement incomplete');
      await this.#reconcile(allocation,'');
      return;
    }
    if (row.status === 'RETIRED') return;
    this.db.run(`UPDATE resident_project_provisioning SET status = 'RETIRING' WHERE run_id = ?`,[row.run_id]);
    const a = this.allocation(row.run_id);
    if (a) {
      if (!this.host) throw new Error('retirement host unavailable');
      let observation:HostObservation;
      try {observation = await this.host.invoke('retire',a);} catch (error) {
        // #1229 — the host refused before its first write: this attempt's RETIRING marker is taken back with it.
        if (error instanceof HostRetirementRefusal && !error.hostChanged) this.db.run(`UPDATE resident_project_provisioning SET status = ? WHERE run_id = ? AND status = 'RETIRING'`,[row.status,row.run_id]);
        throw error;
      }
      if (!observation.retired) throw new Error('retirement not verified');
      this.save(row.run_id,'retire',observation);
      await this.#reconcile(a,'');
    }
    this.db.run(`UPDATE resident_project_provisioning SET status = 'RETIRED' WHERE run_id = ?`,[row.run_id]);
  }
}
