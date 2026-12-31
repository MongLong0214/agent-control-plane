import { ResidentProjectProvisioning } from "../registry/resident-project-provisioning.ts";
import { ExecFileHostProjectProvisioner, type HostProjectProvisioner } from "../runtime/host-project-provisioner.ts";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

import { type Clock, systemClock } from "../core/clock.ts";
import { AuditLog } from "../db/audit.ts";
import { Db } from "../db/database.ts";
import type { SingleInstanceLock } from "../db/single-instance.ts";
import { ensurePrivateDirectory } from "../db/state-preflight.ts";
import { Outbox } from "../outbox/outbox.ts";
import { ProjectRegistry } from "../registry/project-registry.ts";
import { RepositoryRegistry } from "../registry/repository-registry.ts";
import { BindingRegistry } from "../session/binding-registry.ts";
import { SessionRegistry } from "../session/session-registry.ts";
import { OwnerAuthority, type OwnerIdentity, readOwnerIdentities } from "../ceo/owner-authority.ts";
import { Doctor } from "../doctor/doctor.ts";
import { RepairService } from "../doctor/repair.ts";
import { Daemon, type DaemonOptions } from "../daemon/daemon.ts";
import { FlowSource } from "../flow/flow-source.ts";
import { GhGitHub, execGh } from "../flow/github-state.ts";
import { WorkLedger } from "../flow/ledger.ts";
import { PrReader } from "../flow/pr-reader.ts";
import { ProjectSettings } from "../flow/project-settings.ts";
import { StepDelivery, currentHolder } from "../flow/step-delivery.ts";
import { WorkService } from "../flow/work-service.ts";
import { LoadService } from "../load/load-service.ts";
import { EngineSettings } from "../flow/engine-settings.ts";
import { OwnerNotices } from "../flow/owner-notices.ts";
import { ghTipReader } from "../flow/pr-reader.ts";
import { ctoActivity, roleActivity, roleProcessGone } from "../flow/session-activity.ts";
import { StallWatch } from "../flow/stall.ts";
import { WebhookServer } from "../flow/webhook.ts";
import { WorkRuns } from "../flow/work-runs.ts";
import { BoardRunner, BoardSource, execBuzz, tellCtoByOutbox } from "../flow/board-canvas.ts";
import { IssueCloser } from "../flow/roadmap.ts";
import { createEngineEffects } from "../flow/effects/engine-effects.ts";
import type { EffectRunner } from "../flow/effects/runner.ts";

export interface ControlPlaneConfig {
  databasePath: string;
  /** Tests only: SQLite's temporary storage in memory. */
  databaseTemporaryStorage?: "MEMORY";
  /** The start's lease, held across the open so a migration runs under it. */
  databaseMigrationLock?: SingleInstanceLock;
  /** What the open checks the database with; `integrity_check` unless a daemon start asks for `quick_check`. */
  databaseIntegrityCheck?: "integrity_check" | "quick_check";
  ownerIdentities?: readonly OwnerIdentity[];
  secretsDir: string;
  /** The path of the entrypoint this process serves from, which the audit's path checks allow. */
  servingEntrypoint?: string;
  clock?: Clock;
  residentProvisioner?: {port?: HostProjectProvisioner; script?: string; home?: string};
  ghProgram?: string;
  boardBuzz?: { program: string; home: string };
  reviewModule?: string;
}

export const defaultConfig = (root = join(homedir(), ".agent-control-plane")): ControlPlaneConfig => ({
  databasePath: join(root, "state.sqlite"),
  secretsDir: join(root, "secrets"),
  ghProgram: "gh",
  boardBuzz: { program: process.env["ACP_BUZZ_BINARY"] ?? "buzz", home: homedir() },
  ownerIdentities: readOwnerIdentities(join(root, "owner-identities")),
});

export class ControlPlane {
  readonly db: Db;
  readonly clock: Clock;
  readonly audit: AuditLog;
  readonly outbox: Outbox;
  readonly projects: ProjectRegistry;
  readonly repositories: RepositoryRegistry;
  readonly sessions: SessionRegistry;
  readonly bindings: BindingRegistry;
  readonly ownerAuthority: OwnerAuthority;
  readonly doctor: Doctor;
  readonly repair: RepairService;
  readonly hostProjectProvisioner: HostProjectProvisioner | null;
  /** The resident projects' rooms and keys, read by the Buzz subscriber until packet H replaces them. */
  readonly residentProjects: ResidentProjectProvisioning;
  readonly flows: FlowSource;
  readonly workSettings: ProjectSettings;
  readonly work: WorkLedger;
  readonly stepDelivery: StepDelivery;
  readonly prReader: PrReader;
  readonly workService: WorkService;
  readonly loadService: LoadService;
  readonly engineSettings: EngineSettings;
  readonly workRuns: WorkRuns;
  readonly stall: StallWatch;
  readonly ownerNotices: OwnerNotices;
  readonly webhook: WebhookServer;
  readonly board: BoardSource;
  readonly boardRunner: BoardRunner;
  readonly issueCloser: IssueCloser;
  readonly workEffects: EffectRunner;

  /** The daemon over this control plane; the lock it takes is what makes it the live one. */
  createDaemon(options: DaemonOptions): Daemon {
    return new Daemon(this, options);
  }

  constructor(readonly config: ControlPlaneConfig) {
    this.clock = config.clock ?? systemClock;
    ensurePrivateDirectory(config.secretsDir);
    this.db = new Db(config.databasePath, {
      ...(config.databaseTemporaryStorage === undefined ? {} : { temporaryStorage: config.databaseTemporaryStorage }),
      ...(config.databaseMigrationLock === undefined ? {} : { migrationLock: config.databaseMigrationLock }),
      ...(config.databaseIntegrityCheck === undefined ? {} : { integrityCheck: config.databaseIntegrityCheck }),
    });
    try {
      const residentHome = config.residentProvisioner?.home ?? homedir();
      const locations = { stateRoot: dirname(config.databasePath), residentHome, repoFactoryWorkRoot: null,
        servingEntrypoint: config.servingEntrypoint ?? null };
      this.audit = new AuditLog(this.db, this.clock, locations);
      this.outbox = new Outbox(this.db, this.clock, this.audit);
      this.projects = new ProjectRegistry(this.db, this.clock, this.audit);
      this.repositories = new RepositoryRegistry(this.db, this.clock, this.audit, this.projects);
      this.sessions = new SessionRegistry(this.db, this.clock, this.audit);
      this.bindings = new BindingRegistry(this.db, this.clock, this.audit, this.sessions, this.outbox);
      this.ownerAuthority = new OwnerAuthority(this.db, config.ownerIdentities ?? [], this.clock);
      this.doctor = new Doctor(this.db, this.clock, this.audit, this.projects, this.repositories, this.sessions, this.bindings, this.outbox);
      const hostScript = config.residentProvisioner?.script ?? process.env["ACP_HOST_PROJECT_PROVISIONER"];
      this.hostProjectProvisioner = config.residentProvisioner?.port ?? (hostScript
        ? new ExecFileHostProjectProvisioner(hostScript,residentHome,dirname(config.databasePath),120_000,config.databasePath) : null);
      this.residentProjects = new ResidentProjectProvisioning(this.db,this.clock,
        this.hostProjectProvisioner,residentHome,locations.stateRoot,this.audit);
      this.repair = new RepairService(this.db, this.clock, this.audit, this.repositories, { ownerAuthority: this.ownerAuthority });
      this.flows = new FlowSource({ db: this.db });
      this.workSettings = new ProjectSettings({ db: this.db });
      this.work = new WorkLedger({
        db: this.db,
        clock: this.clock,
        audit: this.audit,
        flows: this.flows,
        settings: (repositoryId) => this.workSettings.forRepository(repositoryId),
        holder: (roleKey) => {
          const holder = currentHolder(this.db, roleKey);
          return holder === null ? null : { model: holder.model, effort: holder.effort };
        },
      });
      this.stepDelivery = new StepDelivery({ db: this.db, clock: this.clock, outbox: this.outbox, ledger: this.work, flows: this.flows });
      // After a write the owner's notice and a problem's message it made go out at once, not at the next tick.
      const afterWrite = {
        deliverOpenSteps: () => {
          const pass = this.stepDelivery.deliverOpenSteps();
          try {
            this.stall.tellProblems();
          } catch {
            // The next tick tells it.
          }
          void this.ownerNotices.run().catch(() => undefined);
          return pass;
        },
      };
      this.prReader = new PrReader({
        db: this.db,
        clock: this.clock,
        audit: this.audit,
        ledger: this.work,
        flows: this.flows,
        settings: (repositoryId) => this.workSettings.forRepository(repositoryId),
        delivery: afterWrite,
        github: config.ghProgram === undefined ? null : new GhGitHub(execGh(config.ghProgram)),
        tips: config.ghProgram === undefined ? null : ghTipReader(execGh(config.ghProgram)),
      });
      const stateDir = dirname(config.databasePath);
      this.engineSettings = new EngineSettings({ stateDir });
      this.workRuns = new WorkRuns({ stateDir, db: this.db, clock: this.clock, outbox: this.outbox, ledger: this.work });
      this.stall = new StallWatch({
        db: this.db, clock: this.clock, outbox: this.outbox, ledger: this.work, delivery: this.stepDelivery, runs: this.workRuns,
        settings: () => this.engineSettings.current(),
        activity: (roleKey) => roleActivity(this.db, roleKey),
        gone: (roleKey) => roleProcessGone(this.db, roleKey),
      });
      this.ownerNotices = new OwnerNotices({ db: this.db, clock: this.clock, ledger: this.work, program: () => this.engineSettings.current().hermes });
      this.webhook = new WebhookServer({ stateDir, readNow: (repository) => this.prReader.readNow(repository) });
      this.board = new BoardSource({
        db: this.db, clock: this.clock, flows: this.flows, activity: (projectId) => ctoActivity(this.db, projectId), stuck: () => this.stall.stuck(),
      });
      this.workService = new WorkService({
        db: this.db, audit: this.audit, ledger: this.work, delivery: afterWrite, reader: this.prReader, runs: this.workRuns, board: this.board,
      });
      this.boardRunner = new BoardRunner({
        db: this.db, clock: this.clock, source: this.board, takeNext: () => this.work.takeNext(), deliver: () => this.stepDelivery.deliverOpenSteps(),
        buzz: config.boardBuzz === undefined ? null : { exec: execBuzz(config.boardBuzz.program), home: config.boardBuzz.home },
        tell: tellCtoByOutbox(this.db, this.outbox, this.clock),
      });
      this.issueCloser = new IssueCloser({ ledger: this.work, gh: config.ghProgram === undefined ? null : execGh(config.ghProgram) });
      this.loadService = new LoadService({ db: this.db, clock: this.clock, ledger: this.work, delivery: this.stepDelivery });
      this.workEffects = createEngineEffects({
        db: this.db, ledger: this.work, settings: (repositoryId) => this.workSettings.forRepository(repositoryId), stateDir,
        ghProgram: config.ghProgram, hermesProgram: () => this.engineSettings.current().hermes, reviewer: config.reviewModule, outbox: this.outbox,
        afterSettle: (steps) => {
          afterWrite.deliverOpenSteps();
          this.prReader.stepsOpened(steps);
        },
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  /**
   * The flow engine's tick (FLOW_ENGINE_PRD §9, §12): the `work run`s read, late items noted, quiet steps asked, the webhook
   * listening as the settings say, and the owner's notices sent.
   */
  async workTick(): Promise<void> {
    const settings = this.engineSettings.current();
    this.workRuns.scan();
    this.work.recordLate();
    this.stall.pass();
    await this.webhook.apply(settings.webhook);
    await this.ownerNotices.run();
  }

  close(): void {
    this.db.close();
  }
}
