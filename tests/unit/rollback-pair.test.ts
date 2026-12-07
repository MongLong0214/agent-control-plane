import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  realpathSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

import Database from "better-sqlite3";
import { afterAll, describe, expect, it, vi } from "vitest";

import { isAcpError, type AcpError } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { SingleInstanceLock } from "../../src/daemon/single-instance.ts";
import { Db, SCHEMA_VERSION } from "../../src/db/database.ts";
import { backupDatabase } from "../../src/db/backup.ts";
import { approveMigration, migrationApprovalPath } from "../../src/db/migration-approval.ts";
import { MIGRATIONS } from "../../src/db/migrations.ts";
import { main as stateAdmin } from "../../src/db/state-admin.ts";
import {
  ROLLBACK_PAIR_INDEX_FILE,
  ROLLBACK_PAIR_MANIFEST_FILE,
  applyRollbackPair,
  recordReplacementSource,
  replacementSourcePath,
  rollbackToSealedPair,
  sealRollbackPair,
  stageRollbackPair,
  validateRollbackPair,
  type RollbackPairDatabaseHighWater,
  type RollbackPairExpectation,
  type RollbackPairManifest,
  type RollbackPairMember,
  type RollbackPairSources,
  type SealedRollbackPair,
  type StageOptions,
} from "../../src/deploy/rollback-pair.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { releasedChainImage } from "../helpers/released-chain-image.ts";
import { contentDigests } from "../helpers/released-v45-schema.ts";

afterAll(cleanupTempDirs);

/**
 * A rollback pair is a whole generation — database image, runtime closure, Node executable, plist
 * and launcher — and these tests are about what has to be refused *before* any of it is installed.
 * Every row builds its own disposable generation and then breaks it the way a mistake, an
 * attacker, or a half-finished copy would.
 *
 * The forging helpers below are the point. A tamper that also rewrites `SHA256SUMS` and
 * `pair.json` is internally perfect: every digest inside the pair agrees with every other one.
 * Only the index digest the approver kept outside can tell it from the sealed original, which is
 * why that value is an argument and never a field.
 */

const LABEL = "com.agentcontrolplane.agentcpd";

interface Tree {
  files: string[];
  directories: string[];
}

const walk = (root: string, prefix = ""): Tree => {
  const files: string[] = [];
  const directories: string[] = [];
  for (const entry of readdirSync(prefix ? join(root, prefix) : root, { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      directories.push(path);
      const nested = walk(root, path);
      files.push(...nested.files);
      directories.push(...nested.directories);
    } else files.push(path);
  }
  return { files, directories };
};

const sha256 = (value: Buffer | string): string =>
  createHash("sha256")
    .update(typeof value === "string" ? Buffer.from(value, "utf8") : value)
    .digest("hex");

const digestOfFile = (path: string): string => sha256(readFileSync(path));

/** Rewrites `SHA256SUMS` to agree with whatever is on disk and returns the forger's digest. */
const reindex = (root: string): string => {
  const members = walk(root)
    .files.filter((member) => member !== ROLLBACK_PAIR_INDEX_FILE)
    .sort();
  const text = `${members.map((member) => `${digestOfFile(join(root, member))}  ${member}`).join("\n")}\n`;
  writeFileSync(join(root, ROLLBACK_PAIR_INDEX_FILE), text, { encoding: "utf8", mode: 0o600 });
  chmodSync(join(root, ROLLBACK_PAIR_INDEX_FILE), 0o600);
  return `sha256:${sha256(text)}`;
};

const readPairManifest = (root: string): RollbackPairManifest =>
  JSON.parse(readFileSync(join(root, ROLLBACK_PAIR_MANIFEST_FILE), "utf8")) as RollbackPairManifest;

const writePairManifest = (root: string, manifest: RollbackPairManifest): void => {
  writeFileSync(join(root, ROLLBACK_PAIR_MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  chmodSync(join(root, ROLLBACK_PAIR_MANIFEST_FILE), 0o600);
};

/** Re-states every inventory digest and size from the bytes on disk, as a careful forger would. */
const restateInventory = (root: string): void => {
  const manifest = readPairManifest(root);
  manifest.inventory = manifest.inventory.map((member) => ({
    path: member.path,
    sha256: `sha256:${digestOfFile(join(root, member.path))}`,
    bytes: lstatSync(join(root, member.path)).size,
    mode: lstatSync(join(root, member.path)).mode & 0o7777,
  }));
  writePairManifest(root, manifest);
};

const buildDatabase = (path: string): void => {
  new Db(path).close();
  chmodSync(path, 0o600);
};

interface Fixture {
  home: string;
  pairsRoot: string;
  appRoot: string;
  databasePath: string;
  plistDestination: string;
  launcherDestination: string;
  sources: RollbackPairSources;
}

interface FixtureOptions {
  label?: string;
  launcherName?: string;
  entrypoint?: string;
  stateAdmin?: string;
  nodeVersion?: string;
  nodeExecutable?: string;
}

/**
 * A whole disposable generation: an app root the runtime installs into, a live database, a plist
 * and a launcher whose text really does name this generation's Node executable and entrypoint.
 * The bindings matter — a fixture whose launcher pointed anywhere would make the checks that stop
 * pair A running under generation B's runtime unfalsifiable.
 */
const makeFixture = (generation = "generation-a", options: FixtureOptions = {}): Fixture => {
  const label = options.label ?? LABEL;
  const launcherName = options.launcherName ?? "agentcpd-launch.sh";
  const entrypoint = options.entrypoint ?? "daemon/agentcpd.js";
  const stateAdmin = options.stateAdmin ?? "db/state-admin.js";
  const nodeExecutable = options.nodeExecutable ?? "bin/node";

  const home = tempDir("acp-rollback-pair-");
  // Canonical, because the installer resolves its app root with `cd -P` before comparing and the
  // rendered plist and launcher carry the resolved spelling. A fixture that wrote the
  // unresolved one would be testing a deployment shape that never exists.
  const appRoot = join(home, "app-root");
  mkdirSync(join(appRoot, "dist"), { recursive: true, mode: 0o700 });

  const canonicalAppRoot = realpathSync(appRoot);
  const installRoot = join(canonicalAppRoot, "dist");
  const state = join(home, "state");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  chmodSync(state, 0o700);
  const databasePath = join(state, "state.sqlite");
  buildDatabase(databasePath);

  const launchAgents = join(home, "LaunchAgents");
  mkdirSync(launchAgents, { recursive: true, mode: 0o700 });
  // Canonical destinations for the same reason as the app root: these strings are written into
  // the sealed plist and launcher, and are compared against later.
  const plistDestination = join(realpathSync(launchAgents), `${label}.plist`);
  const launcherDestination = join(realpathSync(state), launcherName);

  const source = join(home, "source");
  const runtimeRoot = join(source, "runtime");
  mkdirSync(join(runtimeRoot, entrypoint, ".."), { recursive: true, mode: 0o700 });
  mkdirSync(join(runtimeRoot, stateAdmin, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(join(runtimeRoot, entrypoint), `// ${generation} daemon\n`, { mode: 0o600 });
  writeFileSync(join(runtimeRoot, stateAdmin), `// ${generation} state admin\n`, { mode: 0o600 });
  // A tiny synthetic closure carrying its own interpreter, under the same schema, inventory and
  // mode rules production uses. The heavy row in the process suite seals the real one; these rows
  // are the adversarial ones and must not pay 250MB apiece to vary a field.
  mkdirSync(join(runtimeRoot, nodeExecutable, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(join(runtimeRoot, nodeExecutable), `#!/bin/bash\n# ${generation} interpreter\nexit 0\n`, {
    mode: 0o755,
  });
  chmodSync(join(runtimeRoot, nodeExecutable), 0o755);

  const plistPath = join(source, `${label}.plist`);
  writeFileSync(
    plistPath,
    [
      '<?xml version="1.0"?>',
      "<plist><dict>",
      "  <key>Label</key>",
      `  <string>${label}</string>`,
      "  <key>ProgramArguments</key>",
      `  <array><string>${launcherDestination}</string></array>`,
      "  <key>WorkingDirectory</key>",
      `  <string>${canonicalAppRoot}</string>`,
      `  <!-- ${generation} -->`,
      "</dict></plist>",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );

  const launcherPath = join(source, launcherName);
  writeFileSync(
    launcherPath,
    [
      "#!/bin/bash",
      `# ${generation}`,
      `ACP_NODE_PATH=${join(installRoot, nodeExecutable)}`,
      `ACP_APP_ROOT=${canonicalAppRoot}`,
      `exec "$ACP_NODE_PATH" "$ACP_APP_ROOT/dist/${entrypoint}"`,
      "",
    ].join("\n"),
    { mode: 0o600 },
  );

  return {
    home,
    appRoot: canonicalAppRoot,
    databasePath,
    plistDestination,
    launcherDestination,
    pairsRoot: join(home, "rollback-pairs"),
    sources: {
      databasePath,
      runtimeRoot,
      entrypoint,
      stateAdmin,
      nodeExecutable,
      nodeVersion: options.nodeVersion ?? "v22.18.0",
      install: {
        runtimeRoot: installRoot,
        plistPath: plistDestination,
        launcherPath: launcherDestination,
        workingDirectory: appRoot,
      },
      launchd: { label, generation, plistPath, launcherPath },
    },
  };
};

/** What the deployment is, alongside what the approver retained. Every field is required. */
const expectationFor = (
  fixture: Fixture,
  pair: SealedRollbackPair,
  overrides: Partial<RollbackPairExpectation> = {},
): RollbackPairExpectation => ({
  pairId: pair.pairId,
  indexDigest: pair.indexDigest,
  databaseTargetPath: fixture.databasePath,
  serviceLabel: fixture.sources.launchd.label,
  workingDirectory: fixture.appRoot,
  runtimeRoot: fixture.sources.install.runtimeRoot,
  schemaVersion: pair.manifest.identity.schemaVersion,
  serviceGeneration: fixture.sources.launchd.generation,
  nodeVersion: fixture.sources.nodeVersion,
  ...overrides,
});

const sealFixture = async (
  generation = "generation-a",
  options: FixtureOptions = {},
): Promise<{ fixture: Fixture; pair: SealedRollbackPair }> => {
  const fixture = makeFixture(generation, options);
  const pair = await sealRollbackPair(fixture.pairsRoot, fixture.sources);
  return { fixture, pair };
};

const treeFingerprint = (root: string): string =>
  walk(root)
    .files.sort()
    .map((member) => `${member}:${digestOfFile(join(root, member))}`)
    .join("\n");

describe("the exact rollback pair", () => {
  it("seals normal npm scoped-package members with their bytes and digest intact", async () => {
    const fixture = makeFixture();
    const packageRoot = join(fixture.sources.runtimeRoot, "node_modules/@modelcontextprotocol/sdk");
    mkdirSync(packageRoot, { recursive: true, mode: 0o700 });
    const contents = "Synthetic scoped-package license fixture\n";
    writeFileSync(join(packageRoot, "LICENSE"), contents, { mode: 0o600 });

    const pair = await sealRollbackPair(fixture.pairsRoot, fixture.sources);
    const member = "runtime/node_modules/@modelcontextprotocol/sdk/LICENSE";
    expect(pair.manifest.inventory).toContainEqual({
      path: member,
      sha256: `sha256:${sha256(contents)}`,
      bytes: Buffer.byteLength(contents),
      mode: 0o600,
    });
    expect(readFileSync(join(pair.root, member), "utf8")).toBe(contents);
    expect(() => validateRollbackPair(pair.root, expectationFor(fixture, pair))).not.toThrow();
  });

  it("seals a pair that validates with the retained digest and what the deployment is", async () => {
    const { fixture, pair } = await sealFixture();

    // Self-contained after capture: the tree it was made from is gone and the pair still stands.
    rmSync(join(fixture.home, "source"), { recursive: true, force: true });

    const validated = validateRollbackPair(pair.root, expectationFor(fixture, pair));

    expect(validated.pairId).toBe(pair.pairId);
    expect(existsSync(validated.databasePath)).toBe(true);
    expect(existsSync(validated.stateAdminPath)).toBe(true);
    expect(existsSync(validated.entrypointPath)).toBe(true);
    expect(readFileSync(validated.plistPath, "utf8")).toContain("generation-a");
    expect(validated.manifest.identity.service.generation).toBe("generation-a");
    expect(validated.manifest.identity.database.targetPath).toBe(realpathSync(fixture.databasePath));
    expect(validated.manifest.identity.schemaVersion).toBeGreaterThan(0);
  });

  it("refuses a forgery whose own index and manifest were rewritten to agree with it", async () => {
    const { fixture, pair } = await sealFixture();
    const launcher = join(pair.root, pair.manifest.identity.service.launcher);
    writeFileSync(launcher, readFileSync(launcher, "utf8").replace("generation-a", "not-approved"), {
      encoding: "utf8",
      mode: 0o600,
    });
    restateInventory(pair.root);
    const forgedDigest = reindex(pair.root);

    // The forgery is internally perfect: every digest inside the pair now agrees.
    expect(() =>
      validateRollbackPair(pair.root, expectationFor(fixture, pair, { indexDigest: forgedDigest })),
    ).not.toThrow();

    // And it is refused, because the digest that decides is the one kept outside.
    expect(() => validateRollbackPair(pair.root, expectationFor(fixture, pair))).toThrow(/index digest/);
  });

  it("refuses a member replaced by a symlink to a byte-identical member of another pair", async () => {
    const [a, b] = await Promise.all([sealFixture("generation-a"), sealFixture("generation-a")]);
    const member = a.pair.manifest.database.manifestMember;
    const borrowed = join(b.pair.root, member);

    unlinkSync(join(a.pair.root, member));
    symlinkSync(borrowed, join(a.pair.root, member));
    expect(() => validateRollbackPair(a.pair.root, expectationFor(a.fixture, a.pair))).toThrow(
      /regular, non-symlink file/,
    );
  });

  it("refuses a file present in the pair root that the index does not vouch for", async () => {
    const { fixture, pair } = await sealFixture();
    writeFileSync(join(pair.root, "runtime", "unvouched.js"), "// slipped in\n", { mode: 0o600 });

    expect(() => validateRollbackPair(pair.root, expectationFor(fixture, pair))).toThrow(
      /nothing in the sealed pair vouches for/,
    );
  });

  it("refuses a pair sealed for a different database, service or app root", async () => {
    const { fixture, pair } = await sealFixture();
    const elsewhere = makeFixture("generation-elsewhere");

    expect(() =>
      validateRollbackPair(pair.root, expectationFor(fixture, pair, { databaseTargetPath: elsewhere.databasePath })),
    ).toThrow(/recovery point for a different database/);
    expect(() =>
      validateRollbackPair(pair.root, expectationFor(fixture, pair, { serviceLabel: "com.example.other" })),
    ).toThrow(/different service label/);
    expect(() =>
      validateRollbackPair(pair.root, expectationFor(fixture, pair, { workingDirectory: elsewhere.appRoot })),
    ).toThrow(/installs under a different app root/);
  });

  it("refuses an expectation that does not match the schema, generation or runtime sealed", async () => {
    const { fixture, pair } = await sealFixture();

    expect(() =>
      validateRollbackPair(pair.root, expectationFor(fixture, pair, { schemaVersion: 999 })),
    ).toThrow(/different schema version/);
    expect(() =>
      validateRollbackPair(pair.root, expectationFor(fixture, pair, { serviceGeneration: "generation-b" })),
    ).toThrow(/different service generation/);
    expect(() =>
      validateRollbackPair(pair.root, expectationFor(fixture, pair, { nodeVersion: "v0.0.0" })),
    ).toThrow(/different runtime version/);
    expect(() =>
      validateRollbackPair(pair.root, expectationFor(fixture, pair, { runtimeRoot: join(fixture.home, "elsewhere") })),
    ).toThrow(/installs its runtime somewhere else/);
  });

  it("seals the supported backup rather than a raw copy, and deletes no sidecar", async () => {
    const fixture = makeFixture();
    const sidecars = [`${fixture.databasePath}-wal`, `${fixture.databasePath}-shm`];
    for (const sidecar of sidecars) writeFileSync(sidecar, "", { mode: 0o600 });

    const pair = await sealRollbackPair(fixture.pairsRoot, fixture.sources);
    for (const sidecar of sidecars) expect(existsSync(sidecar)).toBe(true);

    const sealedDatabase = join(pair.root, pair.manifest.database.member);
    expect(readFileSync(`${sealedDatabase}.manifest.json`, "utf8")).toContain(
      "agent-control-plane.sqlite-backup/v1",
    );
    expect(basename(sealedDatabase)).toBe(basename(fixture.databasePath));
  });

  it("publishes atomically: a mid-seal failure leaves no pair root and no stage behind", async () => {
    const fixture = makeFixture();
    // The runtime's state-admin is gone, so sealing fails after the database has been captured
    // and the runtime copied — partway, which is exactly when a sequential writer would have
    // left a half-built directory under an approved-looking UUID.
    rmSync(join(fixture.sources.runtimeRoot, fixture.sources.stateAdmin), { force: true });

    await expect(sealRollbackPair(fixture.pairsRoot, fixture.sources)).rejects.toThrow();

    const survivors = existsSync(fixture.pairsRoot) ? readdirSync(fixture.pairsRoot) : [];
    expect(survivors, "a failed seal left something under the pairs root").toEqual([]);
  });

  it("changes nothing at all when it refuses, including for a pair that is not there", async () => {
    const { fixture, pair } = await sealFixture();
    const before = treeFingerprint(pair.root);

    validateRollbackPair(pair.root, expectationFor(fixture, pair));
    expect(treeFingerprint(pair.root)).toBe(before);

    expect(() =>
      validateRollbackPair(pair.root, expectationFor(fixture, pair, { indexDigest: `sha256:${"0".repeat(64)}` })),
    ).toThrow();
    expect(treeFingerprint(pair.root)).toBe(before);

    // Validating a pair that does not exist must not bring its directory into existence, and must
    // not touch the mode of the root it looked in.
    const absent = join(fixture.pairsRoot, "11111111-2222-3333-4444-555555555555");
    const rootModeBefore = statSync(fixture.pairsRoot).mode;
    const entriesBefore = readdirSync(fixture.pairsRoot).sort();

    expect(() =>
      validateRollbackPair(absent, expectationFor(fixture, pair, { pairId: "11111111-2222-3333-4444-555555555555" })),
    ).toThrow(/no sealed rollback pair at this path/);

    expect(existsSync(absent)).toBe(false);
    expect(readdirSync(fixture.pairsRoot).sort()).toEqual(entriesBefore);
    expect(statSync(fixture.pairsRoot).mode).toBe(rootModeBefore);
  });

  it("stages an independent copy, so rewriting the pair afterwards changes nothing that runs", async () => {
    const { fixture, pair } = await sealFixture();
    const stageParent = join(fixture.home, "stage");
    const staged = stageRollbackPair(pair.root, expectationFor(fixture, pair), stageParent);

    const approvedLauncher = readFileSync(staged.launcherPath, "utf8");
    expect(approvedLauncher).toContain("generation-a");

    // Deliberately after `stageRollbackPair` has returned, which is all this row can reach and all
    // its name now claims: the stage is a second, independent object, so a later rewrite of the
    // pair is not a rewrite of what runs. The window *inside* the call — between validation
    // passing and the copy reading the member again — is the two rows below, which need the seam.
    const inPair = join(pair.root, pair.manifest.identity.service.launcher);
    writeFileSync(inPair, "#!/bin/bash\nexec /tmp/attacker\n", { encoding: "utf8", mode: 0o600 });

    expect(readFileSync(staged.launcherPath, "utf8")).toBe(approvedLauncher);
    expect(readFileSync(staged.launcherPath, "utf8")).not.toContain("attacker");
    expect(lstatSync(staged.launcherPath).nlink).toBe(1);

    // And the now-tampered pair no longer validates at all, so a second attempt is refused. The
    // index file itself was not touched, so its digest still matches; what catches this is the
    // member's own digest, which is why both checks exist.
    expect(() => validateRollbackPair(pair.root, expectationFor(fixture, pair))).toThrow(
      /does not match the digest the index gives it/,
    );
  });

  it("refuses a member rewritten in the window between validation and the copy", async () => {
    const { fixture, pair } = await sealFixture();
    const launcherMember = pair.manifest.identity.service.launcher;
    const opened: string[] = [];
    const seam: StageOptions = {
      onMember: (member: RollbackPairMember) => {
        opened.push(member.path);
        // Inside the window `stageRollbackPair` opens and closes on its own: validation has
        // already hashed this member and the copy has not read it yet. Nothing outside the call
        // can be here, which is why this seam exists at all.
        if (member.path !== launcherMember) return;
        writeFileSync(join(pair.root, launcherMember), "#!/bin/bash\nexec /tmp/attacker\n", {
          encoding: "utf8",
          mode: 0o600,
        });
      },
    };

    let thrown: unknown;
    try {
      stageRollbackPair(pair.root, expectationFor(fixture, pair), join(fixture.home, "stage"), seam);
    } catch (error) {
      thrown = error;
    }

    // Asserted before the refusal, and separately from it: a seam that never fired would leave the
    // pair untouched and the staging would pass, which is a different failure from the guard being
    // absent. Read the two apart rather than calling either one a proof of the other.
    expect(opened).toContain(launcherMember);
    expect(String(thrown)).toMatch(/a rollback member changed between validation and staging/);
  });

});

/**
 * A rollback must preserve current writes (SSOT U5). A pair is sealed at one moment and applied at
 * another, and restoring its image rewinds the database to the seal: on 115916ce applying the
 * morning's pre-deploy pair would have discarded everything written since, and reported success.
 *
 * Every row here is in-process and execs nothing. The refusals are reached before any interpreter
 * runs, and acceptance is shown by `failAfter: "recovery"`, which fires only after apply's own
 * re-check of the live database has passed and before anything is installed.
 */
const STALE = ReasonCode.ROLLBACK_PAIR_STALE_DATABASE;
const REMEDY = "seal a fresh pair from the stopped current database";

/** One committed write, the kind the daemon makes every minute it runs. Read-write, so it leaves no sidecar. */
const writeAuditEvent = (databasePath: string, kind: string): void => {
  const raw = new Database(databasePath);
  try {
    raw
      .prepare("INSERT INTO audit_events (at, kind, evidence_json) VALUES (?, ?, ?)")
      .run(new Date().toISOString(), kind, "{}");
  } finally {
    raw.close();
  }
};

const maxAuditEventId = (databasePath: string): number | null => {
  const raw = new Database(databasePath);
  try {
    return raw.prepare("SELECT max(event_id) FROM audit_events").pluck().get() as number | null;
  } finally {
    raw.close();
  }
};

/** The structured refusal an attempt ends in. An attempt that is accepted fails the row by saying so. */
const refusal = (attempt: () => unknown): AcpError => {
  try {
    attempt();
  } catch (error) {
    if (isAcpError(error)) return error;
    throw error;
  }
  throw new Error("accepted: the attempt was not refused");
};

/** Every byte and every name a refused rollback could have touched, as one comparable string. */
const deploymentState = (fixture: Fixture, pair: SealedRollbackPair): string =>
  JSON.stringify({
    database: digestOfFile(fixture.databasePath),
    state: readdirSync(dirname(fixture.databasePath)).sort(),
    launchAgents: readdirSync(dirname(fixture.plistDestination)).sort(),
    home: readdirSync(fixture.home).sort(),
    appRoot: walk(fixture.appRoot),
    pair: treeFingerprint(pair.root),
  });

describe("a rollback preserves every write made since its pair was sealed (SSOT U5)", () => {
  it("records where the sealed image stood, and accepts a pair sealed from the stopped live database", async () => {
    const fixture = makeFixture();
    writeAuditEvent(fixture.databasePath, "before-the-seal");
    const pair = await sealRollbackPair(fixture.pairsRoot, fixture.sources);

    const highWater = pair.manifest.database.highWater;
    expect(highWater, "the seal recorded no high-water mark for its database").toBeDefined();
    expect(highWater!.contentSha256).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(highWater!.userVersion).toBe(pair.manifest.identity.schemaVersion);
    expect(highWater!.auditEventId).toBe(maxAuditEventId(fixture.databasePath));
    // On disk, under the index the retained digest covers — not only in what `seal` returned.
    expect(readPairManifest(pair.root).database.highWater).toEqual(highWater);

    // Accepted at every point a rollback checks: validation, staging, and apply's re-check just
    // before its first mutation. Reaching the injected failure is the proof the last one passed.
    expect(() => validateRollbackPair(pair.root, expectationFor(fixture, pair))).not.toThrow();
    expect(() =>
      rollbackToSealedPair(pair.root, expectationFor(fixture, pair), join(fixture.home, "stage"), {
        failAfter: "recovery",
      }),
    ).toThrow(/injected failure after recovery/);

    // No live database at all is nothing to preserve: the rebuilt-machine case a pair exists for.
    renameSync(fixture.databasePath, join(fixture.home, "moved-away.sqlite"));
    expect(() => validateRollbackPair(pair.root, expectationFor(fixture, pair))).not.toThrow();
  });

  it("refuses a pair the live database has moved past, at every entrypoint, changing nothing", async () => {
    const fixture = makeFixture();
    writeAuditEvent(fixture.databasePath, "before-the-seal");
    const pair = await sealRollbackPair(fixture.pairsRoot, fixture.sources);
    // Staged while the pair was still current, so apply's own re-check is reached on its own below.
    const staged = stageRollbackPair(pair.root, expectationFor(fixture, pair), join(fixture.home, "stage"));

    writeAuditEvent(fixture.databasePath, "after-the-seal");
    const written = maxAuditEventId(fixture.databasePath);
    const before = deploymentState(fixture, pair);

    const attempts: Array<[string, () => unknown]> = [
      ["validate", () => validateRollbackPair(pair.root, expectationFor(fixture, pair))],
      ["stage", () => stageRollbackPair(pair.root, expectationFor(fixture, pair), join(fixture.home, "stage-again"))],
      ["rollback", () => rollbackToSealedPair(pair.root, expectationFor(fixture, pair), join(fixture.home, "stage-rb"))],
      ["apply", () => applyRollbackPair(staged)],
    ];
    for (const [entrypoint, attempt] of attempts) {
      const refused = refusal(attempt);
      expect(refused.reasonCode, `${entrypoint}: ${refused.message}`).toBe(STALE);
      expect(refused.message).toContain(REMEDY);
      // Database bytes, sidecars, install destinations, the pair, and no stage or recovery copy.
      expect(deploymentState(fixture, pair), `${entrypoint} changed something while refusing`).toBe(before);
    }

    // The evidence says how far the live database is past the seal, for the operator reading it.
    const { sealed, live } = refusal(() => validateRollbackPair(pair.root, expectationFor(fixture, pair)))
      .evidence as { sealed: RollbackPairDatabaseHighWater; live: RollbackPairDatabaseHighWater };
    expect(live.auditEventId).toBe(sealed.auditEventId! + 1);

    // The remedy the refusal names works: a pair sealed from the database as it is now is accepted,
    // and the write the refusals protected is still there.
    const fresh = await sealRollbackPair(fixture.pairsRoot, fixture.sources);
    expect(() => validateRollbackPair(fresh.root, expectationFor(fixture, fresh))).not.toThrow();
    expect(() =>
      rollbackToSealedPair(fresh.root, expectationFor(fixture, fresh), join(fixture.home, "stage-fresh"), {
        failAfter: "recovery",
      }),
    ).toThrow(/injected failure after recovery/);
    expect(maxAuditEventId(fixture.databasePath)).toBe(written);
  });

  it("refuses a write no counter can see: an in-place update", async () => {
    const fixture = makeFixture();
    const insert = new Database(fixture.databasePath);
    insert
      .prepare(
        "INSERT INTO capacity_snapshots (snapshot_id, provider, bucket_id, remaining_percent, capabilities_json, " +
          "sensor_health, runtime_health, allocation_admission, observed_at, source) " +
          "VALUES ('snapshot-1', 'provider', 'bucket', 80, '{}', 'HEALTHY', 'HEALTHY', 'OPEN', '2026-10-03T00:00:00Z', 'test')",
      )
      .run();
    insert.close();
    const pair = await sealRollbackPair(fixture.pairsRoot, fixture.sources);

    const update = new Database(fixture.databasePath);
    update.prepare("UPDATE capacity_snapshots SET remaining_percent = 12.5 WHERE snapshot_id = 'snapshot-1'").run();
    update.close();

    const refused = refusal(() => validateRollbackPair(pair.root, expectationFor(fixture, pair)));
    expect(refused.reasonCode).toBe(STALE);
    // Every counter agrees with the seal. Only the content says the database moved.
    const { sealed, live } = refused.evidence as { sealed: RollbackPairDatabaseHighWater; live: RollbackPairDatabaseHighWater };
    expect(live.auditEventId).toBe(sealed.auditEventId);
    expect(live.userVersion).toBe(sealed.userVersion);
    expect(live.contentSha256).not.toBe(sealed.contentSha256);
  });

  it("counts a write still in the write-ahead log, which the main file alone does not have", async () => {
    const { fixture, pair } = await sealFixture();
    const mainBefore = digestOfFile(fixture.databasePath);
    const writer = new Database(fixture.databasePath);
    try {
      writer.pragma("wal_autocheckpoint = 0");
      writer
        .prepare("INSERT INTO audit_events (at, kind, evidence_json) VALUES (?, ?, ?)")
        .run(new Date().toISOString(), "in-the-log", "{}");
      // Committed, and only in the log: a check that read the main file would see no write at all.
      expect(statSync(`${fixture.databasePath}-wal`).size).toBeGreaterThan(0);
      expect(digestOfFile(fixture.databasePath)).toBe(mainBefore);
      // The sidecars the writer holds are part of the live database too. A measurement that
      // opened the live file in place would replay or checkpoint the log and rewrite the index,
      // which the main file's bytes alone cannot show (ACP1058).
      const sidecars = [`${fixture.databasePath}-wal`, `${fixture.databasePath}-shm`];
      const sidecarsBefore = sidecars.map((path) => digestOfFile(path));
      const namesBefore = readdirSync(dirname(fixture.databasePath)).sort();

      const refused = refusal(() => validateRollbackPair(pair.root, expectationFor(fixture, pair)));
      expect(refused.reasonCode).toBe(STALE);
      expect(digestOfFile(fixture.databasePath), "measuring the live database changed it").toBe(mainBefore);
      expect(
        sidecars.map((path) => digestOfFile(path)),
        "measuring the live database changed its -wal or -shm",
      ).toEqual(sidecarsBefore);
      expect(readdirSync(dirname(fixture.databasePath)).sort(), "measuring created or removed a name").toEqual(
        namesBefore,
      );
    } finally {
      writer.close();
    }
  });

  it("refuses a pair sealed before the mark existed, and one whose mark is malformed", async () => {
    const { fixture, pair } = await sealFixture();
    // What the previous seal wrote: this manifest without the mark, under the digest it printed.
    const manifest = readPairManifest(pair.root);
    delete manifest.database.highWater;
    writePairManifest(pair.root, manifest);
    const legacyDigest = reindex(pair.root);
    const before = deploymentState(fixture, pair);

    // Refused although nothing has been written since the seal: unknown is not current.
    for (const attempt of [
      () => validateRollbackPair(pair.root, expectationFor(fixture, pair, { indexDigest: legacyDigest })),
      () =>
        rollbackToSealedPair(
          pair.root,
          expectationFor(fixture, pair, { indexDigest: legacyDigest }),
          join(fixture.home, "stage-legacy"),
        ),
    ]) {
      const refused = refusal(attempt);
      expect(refused.reasonCode).toBe(STALE);
      expect(refused.message).toMatch(/records no database high-water mark/);
      expect(refused.message).toContain(REMEDY);
      expect(deploymentState(fixture, pair)).toBe(before);
    }

    // Present but malformed is not a legacy pair; it is not a pair.
    const forged = readPairManifest(pair.root);
    forged.database.highWater = { contentSha256: "not-a-digest", userVersion: 1, auditEventId: null };
    writePairManifest(pair.root, forged);
    const forgedDigest = reindex(pair.root);
    expect(() =>
      validateRollbackPair(pair.root, expectationFor(fixture, pair, { indexDigest: forgedDigest })),
    ).toThrow(/manifest has an invalid shape/);
  });

});

/**
 * A pair is sealed to be the way back from an approved schema migration, and the migration alone
 * changes the content digest. The audit high-water mark cannot tell that apart from a write (a
 * migration moves no audit row, and neither does a write to another table), so the guard replays
 * the approved chain on the sealed image and compares content (#1492).
 *
 * The chain is real: a v25 database seeded from the committed lineage, migrated to this build's
 * schema by `approveMigration` and `Db`, the way the live upgrade runs.
 */
const V25_LINEAGE = readFileSync(new URL("../fixtures/schema-v25-lineage.sql", import.meta.url), "utf8");

const seedV25Database = (path: string): void => {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
  const raw = new Database(path);
  try {
    raw.function("acp_schema_migration_authorized", () => 1);
    raw.exec(V25_LINEAGE);
    for (const [version, id] of [
      [20, "bootstrap-v20"],
      [21, "v21-canonical-turns"],
      [22, "v22-canonical-turn-ledger"],
      [23, "v23-turn-claimed-at"],
      [24, "v24-observation-ledger"],
      [25, "v25-sources-name-admitted-messages"],
    ] as const) {
      raw
        .prepare("INSERT INTO schema_migrations (version, migration_id, checksum, applied_at) VALUES (?, ?, ?, ?)")
        .run(version, id, `sha256:${"b".repeat(64)}`, "2026-08-23T02:39:31.318Z");
    }
    raw.pragma("user_version = 25");
  } finally {
    raw.close();
    chmodSync(path, 0o600);
  }
};

const userVersionOf = (path: string): number => readFileSync(path).readUInt32BE(60);

/** A pair sealed from the stopped v25 database, and the approved migration run after it. */
const sealAtV25 = async (
  options: { installingNode?: boolean; nodeScript?: string } = {},
): Promise<{ fixture: Fixture; pair: SealedRollbackPair }> => {
  const fixture = makeFixture();
  seedV25Database(fixture.databasePath);
  if (options.installingNode === true) {
    // The sealed generation's own `state-admin restore <image> --database <live> --confirm-restore`,
    // reduced to the one thing a restore does here: put the image where the live database is. The
    // rollback's own check that the destination now holds the staged image byte for byte still runs.
    writeFileSync(
      join(fixture.sources.runtimeRoot, fixture.sources.nodeExecutable),
      options.nodeScript ?? '#!/bin/bash\nset -e\ncp "$3" "$5"\n',
      { mode: 0o755 },
    );
    chmodSync(join(fixture.sources.runtimeRoot, fixture.sources.nodeExecutable), 0o755);
  }
  const pair = await sealRollbackPair(fixture.pairsRoot, fixture.sources);
  expect(pair.manifest.database.highWater!.userVersion).toBe(25);
  return { fixture, pair };
};

const migrateApproved = (databasePath: string): void => {
  approveMigration(databasePath, "rollback-pair-test");
  new Db(databasePath).close();
  expect(existsSync(migrationApprovalPath(databasePath))).toBe(false);
};

const retiredApprovals = (databasePath: string): string[] =>
  readdirSync(dirname(databasePath)).filter((name) => /^migration-approval\.applied-v25-v\d+-\d+\.json$/.test(name));

describe("a rollback across the approved migration it was sealed for (#1492)", () => {
  it("accepts the sealed image when the migration is the only change, and says why", async () => {
    const { fixture, pair } = await sealAtV25({ installingNode: true });
    const image = join(pair.root, pair.manifest.database.member);
    migrateApproved(fixture.databasePath);
    expect(userVersionOf(fixture.databasePath)).toBe(SCHEMA_VERSION);
    // Nothing the audit counters can see moved, which is why they cannot be the proof.
    expect(maxAuditEventId(fixture.databasePath)).toBe(pair.manifest.database.highWater!.auditEventId);

    const validated = validateRollbackPair(pair.root, expectationFor(fixture, pair));
    expect(validated.approvedMigration).toMatchObject({
      fromVersion: 25,
      toVersion: SCHEMA_VERSION,
      migrations: MIGRATIONS.filter((migration) => migration.fromVersion >= 25).map((migration) => migration.id),
      approvedBy: "rollback-pair-test",
    });
    // Accepted at staging and at apply's own re-check, and the whole rollback runs.
    expect(() =>
      stageRollbackPair(pair.root, expectationFor(fixture, pair), join(fixture.home, "stage-a")),
    ).not.toThrow();
    const migratedDigest = digestOfFile(fixture.databasePath);
    const applied = rollbackToSealedPair(pair.root, expectationFor(fixture, pair), join(fixture.home, "stage-b"));
    expect(applied.approvedMigration).toMatchObject({ fromVersion: 25, toVersion: SCHEMA_VERSION });

    // What is installed is the sealed image: its bytes and its version, not the migrated database's.
    expect(digestOfFile(fixture.databasePath)).toBe(digestOfFile(image));
    expect(digestOfFile(fixture.databasePath)).not.toBe(migratedDigest);
    expect(userVersionOf(fixture.databasePath)).toBe(25);
  }, 120_000);

  it("refuses when an ordinary write follows the migration, naming the failed replay", async () => {
    const { fixture, pair } = await sealAtV25();
    migrateApproved(fixture.databasePath);
    writeAuditEvent(fixture.databasePath, "after-the-migration");
    const before = deploymentState(fixture, pair);

    for (const attempt of [
      () => validateRollbackPair(pair.root, expectationFor(fixture, pair)),
      () => rollbackToSealedPair(pair.root, expectationFor(fixture, pair), join(fixture.home, "stage-b")),
    ]) {
      const refused = refusal(attempt);
      expect(refused.reasonCode, refused.message).toBe(STALE);
      expect(refused.message).toContain(REMEDY);
      expect(refused.evidence["migrationReplay"]).toMatchObject({
        outcome: "replay-did-not-match-the-live-database",
        fromVersion: 25,
        toVersion: SCHEMA_VERSION,
      });
    }
    expect(deploymentState(fixture, pair)).toBe(before);
  }, 120_000);

  it("refuses a migrated database that no applied approval accounts for", async () => {
    const { fixture, pair } = await sealAtV25();
    migrateApproved(fixture.databasePath);
    const files = retiredApprovals(fixture.databasePath);
    expect(files).toHaveLength(1);
    rmSync(join(dirname(fixture.databasePath), files[0]!));
    const refused = refusal(() => validateRollbackPair(pair.root, expectationFor(fixture, pair)));
    expect(refused.reasonCode, refused.message).toBe(STALE);
    expect(refused.evidence["migrationReplay"]).toBeUndefined();
  }, 120_000);
});

/**
 * `state-admin migrate-approved` is the offline step that makes an upgrade verifiable before the daemon
 * writes anything: it applies the approved chain through the same open the daemon's first open makes,
 * under the daemon's lock, and stops. What it leaves is exactly what the rollback guard's replay expects,
 * so the pair sealed before the approval restores byte for byte.
 */
const runMigrateApproved = async (databasePath: string): Promise<{ status: number; report: Record<string, unknown> }> => {
  const written: string[] = [];
  const spy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
    written.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);
  try {
    const status = await stateAdmin(["migrate-approved", "--database", databasePath, "--confirm-migration"]);
    return { status, report: JSON.parse(written.join("")) as Record<string, unknown> };
  } finally {
    spy.mockRestore();
  }
};

describe("state-admin migrate-approved, then the rollback (migrate-before-start)", () => {
  it("migrates offline, and the rollback accepts it and restores the sealed image byte for byte", async () => {
    const { fixture, pair } = await sealAtV25({ installingNode: true });
    const image = join(pair.root, pair.manifest.database.member);
    approveMigration(fixture.databasePath, "migrate-before-start-test");

    const { status, report } = await runMigrateApproved(fixture.databasePath);
    expect(status).toBe(0);
    expect(report).toMatchObject({ fromVersion: 25, toVersion: SCHEMA_VERSION, approvalRetired: true });
    expect(userVersionOf(fixture.databasePath)).toBe(SCHEMA_VERSION);
    expect(existsSync(migrationApprovalPath(fixture.databasePath))).toBe(false);
    expect(retiredApprovals(fixture.databasePath)).toHaveLength(1);
    // No daemon, no audit beyond the migration's own: the sealed high-water mark has not moved.
    expect(maxAuditEventId(fixture.databasePath)).toBe(pair.manifest.database.highWater!.auditEventId);
    for (const suffix of ["-wal", "-shm"]) expect(existsSync(`${fixture.databasePath}${suffix}`)).toBe(false);
    // The lock the command held is gone.
    const lock = new SingleInstanceLock(join(dirname(fixture.databasePath), "agentcpd.lock"));
    expect(lock.acquire(new Date().toISOString()).allowed).toBe(true);
    lock.release();

    const validated = validateRollbackPair(pair.root, expectationFor(fixture, pair));
    expect(validated.approvedMigration).toMatchObject({
      fromVersion: 25,
      toVersion: SCHEMA_VERSION,
      approvedBy: "migrate-before-start-test",
    });
    const migratedDigest = digestOfFile(fixture.databasePath);
    const applied = rollbackToSealedPair(pair.root, expectationFor(fixture, pair), join(fixture.home, "stage-migrate-approved"));
    expect(applied.approvedMigration).toMatchObject({ fromVersion: 25, toVersion: SCHEMA_VERSION });
    expect(digestOfFile(fixture.databasePath)).toBe(digestOfFile(image));
    expect(digestOfFile(fixture.databasePath)).not.toBe(migratedDigest);
    expect(userVersionOf(fixture.databasePath)).toBe(25);
  }, 180_000);

  it("refuses with no approval on file, and leaves the database as it was", async () => {
    const { fixture } = await sealAtV25();
    const before = digestOfFile(fixture.databasePath);
    await expect(stateAdmin(["migrate-approved", "--database", fixture.databasePath, "--confirm-migration"])).rejects.toMatchObject({
      reasonCode: ReasonCode.SCHEMA_MIGRATION_NOT_APPROVED,
    });
    expect(userVersionOf(fixture.databasePath)).toBe(25);
    expect(digestOfFile(fixture.databasePath)).toBe(before);
    expect(retiredApprovals(fixture.databasePath)).toHaveLength(0);
  }, 120_000);

  it("refuses while another process holds agentcpd.lock, keeps the approval, and runs once the lock is free", async () => {
    const { fixture } = await sealAtV25();
    approveMigration(fixture.databasePath, "migrate-before-start-test");
    const before = digestOfFile(fixture.databasePath);
    const holder = new SingleInstanceLock(join(dirname(fixture.databasePath), "agentcpd.lock"));
    expect(holder.acquire(new Date().toISOString()).allowed).toBe(true);
    try {
      await expect(
        stateAdmin(["migrate-approved", "--database", fixture.databasePath, "--confirm-migration"]),
      ).rejects.toThrow(/state lock/);
    } finally {
      holder.release();
    }
    expect(userVersionOf(fixture.databasePath)).toBe(25);
    expect(digestOfFile(fixture.databasePath)).toBe(before);
    expect(existsSync(migrationApprovalPath(fixture.databasePath))).toBe(true);

    const { status } = await runMigrateApproved(fixture.databasePath);
    expect(status).toBe(0);
    expect(userVersionOf(fixture.databasePath)).toBe(SCHEMA_VERSION);
  }, 180_000);

  it("refuses a database already at this build's schema, one that does not exist, and an unconfirmed run", async () => {
    const { fixture } = await sealAtV25();
    approveMigration(fixture.databasePath, "migrate-before-start-test");
    await runMigrateApproved(fixture.databasePath);
    const migrated = digestOfFile(fixture.databasePath);
    await expect(
      stateAdmin(["migrate-approved", "--database", fixture.databasePath, "--confirm-migration"]),
    ).rejects.toThrow(/already at schema version/);
    expect(digestOfFile(fixture.databasePath)).toBe(migrated);

    const missing = join(dirname(fixture.databasePath), "absent.sqlite");
    await expect(stateAdmin(["migrate-approved", "--database", missing, "--confirm-migration"])).rejects.toThrow(/does not exist/);
    expect(existsSync(missing)).toBe(false);

    await expect(stateAdmin(["migrate-approved", "--database", fixture.databasePath])).rejects.toThrow(/--confirm-migration/);
  }, 180_000);
});

/**
 * A replacement database (#1501): the live database was converted past the pair's generation, and the
 * way back installs a converted copy instead of the pair's own image. The pair is sealed at v25, the
 * live database takes one more write in v25 and is then migrated to this build's schema, and the image
 * is "live minus the approved migration" — the v25 database with that write. The identity chain is the
 * image, its source record (SHA-256 of the migrated main file and of the image, written by
 * `recordReplacementSource` only after the replay shows the image derives from that source), the
 * unchanged replay, and the live main file still being that source. Images that are not sound are
 * given a hand-forged record, because the writer refuses to write one for them.
 */
const REPLACEMENT_FORMAT = "agent-control-plane.rollback-replacement/v1";

interface ReplacementScenario {
  fixture: Fixture;
  pair: SealedRollbackPair;
  expectation: RollbackPairExpectation;
  /**
   * An image built from the pre-migration copy (or from `build`). Its source record is written by
   * `recordReplacementSource` when the image derives from the live file as it is now, and forged to
   * say the live file's hash when `build` is given — which is what a hostile or careless writer does.
   */
  makeImage: (name: string, build?: (workPath: string) => void) => Promise<string>;
  image: string;
}

const replacementScenario = async (nodeScript?: string): Promise<ReplacementScenario> => {
  const { fixture, pair } = await sealAtV25({ installingNode: true, ...(nodeScript === undefined ? {} : { nodeScript }) });
  const expectation = expectationFor(fixture, pair);
  writeAuditEvent(fixture.databasePath, "v25-era-write");
  const v25Copy = join(fixture.home, "v25-copy.sqlite");
  copyFileSync(fixture.databasePath, v25Copy);
  chmodSync(v25Copy, 0o600);
  migrateApproved(fixture.databasePath);

  const makeImage = async (name: string, build?: (workPath: string) => void): Promise<string> => {
    const work = join(fixture.home, `work-${name}`);
    mkdirSync(work, { mode: 0o700 });
    const workPath = join(work, "state.sqlite");
    if (build === undefined) copyFileSync(v25Copy, workPath);
    else build(workPath);
    chmodSync(workPath, 0o600);
    const out = join(fixture.home, `replacement-${name}`);
    mkdirSync(out, { mode: 0o700 });
    const image = join(out, "state.sqlite");
    await backupDatabase(workPath, image);
    if (build === undefined) {
      recordReplacementSource(pair.root, expectation, fixture.databasePath, image);
    } else {
      writeFileSync(
        replacementSourcePath(image),
        JSON.stringify({
          format: REPLACEMENT_FORMAT,
          sourceMainSha256: `sha256:${digestOfFile(fixture.databasePath)}`,
          imageSha256: `sha256:${digestOfFile(image)}`,
        }),
        { mode: 0o600 },
      );
    }
    return image;
  };
  return { fixture, pair, expectation, makeImage, image: await makeImage("good") };
};

/** Edits the append-only ledger the way only a forger would: the immutability trigger lifted, then put back as it was. */
const editLedger = (path: string, sql: string, ...params: string[]): void => {
  const raw = new Database(path);
  try {
    const trigger = raw
      .prepare("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = 'schema_migrations_immutable'")
      .pluck()
      .get() as string;
    raw.exec("DROP TRIGGER schema_migrations_immutable");
    raw.prepare(sql).run(...params);
    raw.exec(trigger);
  } finally {
    raw.close();
  }
};

describe("a rollback that installs a replacement database (#1501)", () => {
  it("accepts live-minus-the-approved-migration, and installs exactly the staged image", async () => {
    const { fixture, pair, expectation, image } = await replacementScenario();
    const imageDigest = digestOfFile(image);
    const before = deploymentState(fixture, pair);

    const validated = validateRollbackPair(pair.root, expectation, { replacementDatabase: image });
    expect(validated.approvedMigration).toMatchObject({ fromVersion: 25, toVersion: SCHEMA_VERSION });
    expect(validated.replacement?.imageSha256).toBe(`sha256:${imageDigest}`);
    expect(deploymentState(fixture, pair)).toBe(before);

    const applied = rollbackToSealedPair(pair.root, expectation, join(fixture.home, "stage-replacement"), {
      replacementDatabase: image,
    });
    expect(applied.replacementImageSha256).toBe(`sha256:${imageDigest}`);
    expect(digestOfFile(fixture.databasePath)).toBe(imageDigest);
    expect(userVersionOf(fixture.databasePath)).toBe(25);
    // The v25-era write the pair's own image does not hold is the whole point of the replacement.
    expect(maxAuditEventId(fixture.databasePath)).toBeGreaterThan(pair.manifest.database.highWater!.auditEventId ?? 0);
  }, 120_000);

  it("refuses a write after the conversion, a missing approval, and no flag at all, as STALE with nothing changed", async () => {
    const written = await replacementScenario();
    writeAuditEvent(written.fixture.databasePath, "after-conversion");
    const writtenBefore = deploymentState(written.fixture, written.pair);
    for (const attempt of [
      () => validateRollbackPair(written.pair.root, written.expectation, { replacementDatabase: written.image }),
      () =>
        rollbackToSealedPair(written.pair.root, written.expectation, join(written.fixture.home, "stage-w"), {
          replacementDatabase: written.image,
        }),
    ]) {
      const refused = refusal(attempt);
      expect(refused.reasonCode, refused.message).toBe(STALE);
    }
    expect(deploymentState(written.fixture, written.pair)).toBe(writtenBefore);

    const unapproved = await replacementScenario();
    for (const name of retiredApprovals(unapproved.fixture.databasePath)) {
      rmSync(join(dirname(unapproved.fixture.databasePath), name));
    }
    const unapprovedBefore = deploymentState(unapproved.fixture, unapproved.pair);
    const noApproval = refusal(() =>
      validateRollbackPair(unapproved.pair.root, unapproved.expectation, { replacementDatabase: unapproved.image }),
    );
    expect(noApproval.reasonCode, noApproval.message).toBe(STALE);
    expect(deploymentState(unapproved.fixture, unapproved.pair)).toBe(unapprovedBefore);

    const plain = await replacementScenario();
    const plainBefore = deploymentState(plain.fixture, plain.pair);
    for (const attempt of [
      () => validateRollbackPair(plain.pair.root, plain.expectation),
      () => rollbackToSealedPair(plain.pair.root, plain.expectation, join(plain.fixture.home, "stage-p")),
    ]) {
      const refused = refusal(attempt);
      expect(refused.reasonCode, refused.message).toBe(STALE);
    }
    expect(deploymentState(plain.fixture, plain.pair)).toBe(plainBefore);
  }, 180_000);

  it("refuses an image that is not the pair's generation as INTERNAL_ERROR with nothing changed", async () => {
    const scenario = await replacementScenario();
    const { fixture, pair, expectation, makeImage } = scenario;
    // Not converted at all: the live database's own image, at this build's schema version.
    const unconverted = await makeImage("unconverted", (work) => {
      copyFileSync(fixture.databasePath, work);
    });
    // A fresh database at the sealed version: same schema, a ledger written at another moment.
    const fresh = await makeImage("fresh", (work) => {
      seedV25Database(work);
      editLedger(work, "UPDATE schema_migrations SET applied_at = ?", "2026-11-01T00:00:00.000Z");
    });
    const extraTrigger = await makeImage("trigger", (work) => {
      copyFileSync(join(fixture.home, "v25-copy.sqlite"), work);
      const raw = new Database(work);
      try {
        raw.exec("CREATE TRIGGER extra_trigger AFTER INSERT ON audit_events BEGIN SELECT 1; END");
      } finally {
        raw.close();
      }
    });
    const alteredLedger = await makeImage("ledger", (work) => {
      copyFileSync(join(fixture.home, "v25-copy.sqlite"), work);
      editLedger(work, "UPDATE schema_migrations SET checksum = ? WHERE version = 25", `sha256:${"c".repeat(64)}`);
    });
    const before = deploymentState(fixture, pair);
    for (const [name, image] of [
      ["unconverted", unconverted],
      ["fresh", fresh],
      ["extra trigger", extraTrigger],
      ["altered ledger checksum", alteredLedger],
    ] as const) {
      for (const attempt of [
        () => validateRollbackPair(pair.root, expectation, { replacementDatabase: image }),
        () =>
          rollbackToSealedPair(pair.root, expectation, join(fixture.home, `stage-${name.replaceAll(" ", "-")}`), {
            replacementDatabase: image,
          }),
      ]) {
        const refused = refusal(attempt);
        expect(refused.reasonCode, `${name}: ${refused.message}`).toBe(ReasonCode.INTERNAL_ERROR);
      }
    }
    expect(deploymentState(fixture, pair)).toBe(before);
  }, 180_000);

  it("refuses a live database that is not quiescent: a held lock, a journal, a non-empty log", async () => {
    for (const how of ["lock", "journal", "wal"] as const) {
      const { fixture, pair, expectation, image } = await replacementScenario();
      const lock = new SingleInstanceLock(join(dirname(fixture.databasePath), "agentcpd.lock"));
      if (how === "lock") expect(lock.acquire(new Date().toISOString()).allowed).toBe(true);
      if (how === "journal") writeFileSync(`${fixture.databasePath}-journal`, "", { mode: 0o600 });
      if (how === "wal") writeFileSync(`${fixture.databasePath}-wal`, "not empty", { mode: 0o600 });
      const before = deploymentState(fixture, pair);
      try {
        const refused = refusal(() => validateRollbackPair(pair.root, expectation, { replacementDatabase: image }));
        expect(refused.reasonCode, `${how}: ${refused.message}`).toBe(STALE);
        expect(refused.message, how).toContain("not quiescent");
        expect(deploymentState(fixture, pair), how).toBe(before);
      } finally {
        lock.release();
      }
    }
  }, 240_000);

  it("refuses a staged image that changed after validation, and an installed image that is not the staged one", async () => {
    const changed = await replacementScenario();
    const staged = stageRollbackPair(changed.pair.root, changed.expectation, join(changed.fixture.home, "stage-c"), {
      replacementDatabase: changed.image,
    });
    const liveBefore = digestOfFile(changed.fixture.databasePath);
    writeFileSync(staged.databasePath, "not the image that was validated", { mode: 0o600 });
    const refusedStage = refusal(() => applyRollbackPair(staged));
    expect(refusedStage.reasonCode, refusedStage.message).toBe(ReasonCode.INTERNAL_ERROR);
    expect(digestOfFile(changed.fixture.databasePath)).toBe(liveBefore);

    // A restore that exits zero having installed other bytes: the post-condition is file equality.
    const installed = await replacementScenario('#!/bin/bash\nset -e\ncp "$3" "$5"\nprintf x >> "$5"\n');
    const expectation = installed.expectation;
    const refused = refusal(() =>
      rollbackToSealedPair(installed.pair.root, expectation, join(installed.fixture.home, "stage-i"), {
        replacementDatabase: installed.image,
      }),
    );
    expect(refused.reasonCode, refused.message).toBe(ReasonCode.INTERNAL_ERROR);
    expect(refused.message).toContain("without installing the sealed image");
  }, 180_000);

  it("refuses a write made during the runtime copy at the check before the database step, and compensates", async () => {
    const { fixture, pair, expectation, image } = await replacementScenario();
    let wrote = false;
    const appRootBefore = walk(fixture.appRoot);
    const refused = refusal(() =>
      rollbackToSealedPair(pair.root, expectation, join(fixture.home, "stage-window"), {
        replacementDatabase: image,
        onStep: (step) => {
          if (step === "plist" && !wrote) {
            wrote = true;
            writeAuditEvent(fixture.databasePath, "during-the-runtime-copy");
          }
        },
      }),
    );
    expect(wrote).toBe(true);
    expect(refused.reasonCode, refused.message).toBe(STALE);
    // The database step never ran: the live database is still the migrated one, write included.
    expect(userVersionOf(fixture.databasePath)).toBe(SCHEMA_VERSION);
    expect(existsSync(fixture.plistDestination)).toBe(false);
    expect(existsSync(fixture.launcherDestination)).toBe(false);
    expect(walk(fixture.appRoot)).toEqual(appRootBefore);
  }, 120_000);

  it("never loosens STALE: a same-version write with no migration is refused although the image equals the live database", async () => {
    const { fixture, pair } = await sealAtV25({ installingNode: true });
    const expectation = expectationFor(fixture, pair);
    writeAuditEvent(fixture.databasePath, "same-version-write");
    // An image that is a backup of the live database, and a record naming the live file: nothing here is
    // wrong except that no approved migration separates the pair from the live database.
    const work = join(fixture.home, "work-same");
    mkdirSync(work, { mode: 0o700 });
    copyFileSync(fixture.databasePath, join(work, "state.sqlite"));
    chmodSync(join(work, "state.sqlite"), 0o600);
    const out = join(fixture.home, "replacement-same");
    mkdirSync(out, { mode: 0o700 });
    const image = join(out, "state.sqlite");
    await backupDatabase(join(work, "state.sqlite"), image);
    writeFileSync(
      replacementSourcePath(image),
      JSON.stringify({
        format: REPLACEMENT_FORMAT,
        sourceMainSha256: `sha256:${digestOfFile(fixture.databasePath)}`,
        imageSha256: `sha256:${digestOfFile(image)}`,
      }),
      { mode: 0o600 },
    );
    const before = deploymentState(fixture, pair);
    // Refused without the flag, and the flag refuses it for the same reason, with the same code.
    for (const attempt of [
      () => validateRollbackPair(pair.root, expectation),
      () => validateRollbackPair(pair.root, expectation, { replacementDatabase: image }),
      () =>
        rollbackToSealedPair(pair.root, expectation, join(fixture.home, "stage-same"), { replacementDatabase: image }),
    ]) {
      const refused = refusal(attempt);
      expect(refused.reasonCode, refused.message).toBe(STALE);
    }
    const flagged = refusal(() => validateRollbackPair(pair.root, expectation, { replacementDatabase: image }));
    expect(flagged.message).toContain("approved migration");
    // The writer will not vouch for it either.
    rmSync(replacementSourcePath(image));
    const unrecorded = refusal(() => recordReplacementSource(pair.root, expectation, fixture.databasePath, image));
    expect(unrecorded.reasonCode, unrecorded.message).toBe(STALE);
    expect(existsSync(replacementSourcePath(image))).toBe(false);
    expect(deploymentState(fixture, pair)).toBe(before);
  }, 120_000);

  for (const failAfter of ["runtime", "plist", "launcher", "restoreHelper", "database", "compensate"] as const) {
    it(`leaves the previous generation whole when it fails after ${failAfter}`, async () => {
      const { fixture, pair, expectation, image } = await replacementScenario();
      const liveBefore = digestOfFile(fixture.databasePath);
      const auditBefore = maxAuditEventId(fixture.databasePath);
      const appRootBefore = walk(fixture.appRoot);
      let thrown: AcpError | undefined;
      try {
        rollbackToSealedPair(pair.root, expectation, join(fixture.home, `stage-${failAfter}`), {
          replacementDatabase: image,
          failAfter,
        });
      } catch (error) {
        if (!isAcpError(error)) throw error;
        thrown = error;
      }
      expect(thrown?.message).toContain(`injected failure ${failAfter === "compensate" ? "after runtime" : `after ${failAfter}`}`);
      if (failAfter === "compensate") {
        expect(thrown?.evidence["compensationFailed"]).toBe(true);
        expect(existsSync(String(thrown?.evidence["recoveryRoot"]))).toBe(true);
        // Compensation never ran, so the database was never touched by it either.
        expect(digestOfFile(fixture.databasePath)).toBe(liveBefore);
        return;
      }
      expect(walk(fixture.appRoot)).toEqual(appRootBefore);
      expect(existsSync(fixture.plistDestination)).toBe(false);
      expect(existsSync(fixture.launcherDestination)).toBe(false);
      if (failAfter === "database") {
        // The image was installed and then put back from the recovery point: same content, re-imaged.
        expect(userVersionOf(fixture.databasePath)).toBe(SCHEMA_VERSION);
        expect(maxAuditEventId(fixture.databasePath)).toBe(auditBefore);
      } else {
        expect(digestOfFile(fixture.databasePath)).toBe(liveBefore);
      }
    }, 120_000);
  }
});

/**
 * The 61→60 procedure in docs/ops/owner-actions.md, extracted from the document and run as written: a v60
 * database sealed as P60, migrated to v61 under an approval, written to at v61, converted on a copy, recorded
 * as the replacement and installed by the rollback. The v61 build's replay of the retired 60→61 approval is
 * what shows the converted copy is exactly the live database minus v61.
 */
describe("a v61 database returns to v60 through a replacement (61→60)", () => {
  const OWNER_ACTIONS = readFileSync(new URL("../../docs/ops/owner-actions.md", import.meta.url), "utf8");
  const block = (name: string): string => {
    const start = OWNER_ACTIONS.indexOf(`<!-- owner-actions:${name}:start -->`);
    const end = OWNER_ACTIONS.indexOf(`<!-- owner-actions:${name}:end -->`);
    if (start < 0 || end < start) throw new Error(`docs/ops/owner-actions.md carries no ${name} block`);
    return OWNER_ACTIONS.slice(OWNER_ACTIONS.indexOf("\n", start) + 1, end)
      .split("\n").map((line) => line.replace(/^ {4}/, "")).join("\n");
  };
  const V61_TABLE = "repository_identity_renames";
  const sqliteCli = (args: string[], options: { cwd?: string; input?: string } = {}) =>
    spawnSync("sqlite3", args, { encoding: "utf8", timeout: 60_000, ...options });

  /** P60 sealed from a stopped v60 database, the approved 60→61 migration, and two writes made at v61. */
  const atV61 = async (): Promise<{ fixture: Fixture; pair: SealedRollbackPair; expectation: RollbackPairExpectation }> => {
    const fixture = makeFixture();
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${fixture.databasePath}${suffix}`, { force: true });
    releasedChainImage(fixture.databasePath, 60);
    chmodSync(fixture.databasePath, 0o600);
    writeFileSync(join(fixture.sources.runtimeRoot, fixture.sources.nodeExecutable), '#!/bin/bash\nset -e\ncp "$3" "$5"\n', { mode: 0o755 });
    chmodSync(join(fixture.sources.runtimeRoot, fixture.sources.nodeExecutable), 0o755);
    const pair = await sealRollbackPair(fixture.pairsRoot, fixture.sources);
    expect(pair.manifest.database.highWater!.userVersion).toBe(60);
    approveMigration(fixture.databasePath, "v60 → v61 under P60");
    new Db(fixture.databasePath).close();
    expect(userVersionOf(fixture.databasePath)).toBe(61);
    writeAuditEvent(fixture.databasePath, "v61-era-write");
    const raw = new Database(fixture.databasePath);
    try {
      raw.prepare(`INSERT INTO projects (project_id, name, created_at) VALUES ('p-v61', 'written at v61', ?)`).run(new Date().toISOString());
    } finally {
      raw.close();
    }
    writeAuditEvent(fixture.databasePath, "v61-era-second-write");
    return { fixture, pair, expectation: expectationFor(fixture, pair) };
  };

  /** The procedure's copy, its guard text and its conversion, each as the document writes it. */
  const convert = (fixture: Fixture, pair: SealedRollbackPair, name: string) => {
    const work = join(fixture.home, `downgrade-61-60-${name}`);
    mkdirSync(work, { mode: 0o700 });
    const copy = join(work, "state.sqlite");
    expect(sqliteCli([`file:${fixture.databasePath}?immutable=1`, `.backup '${copy}'`]).status).toBe(0);
    chmodSync(copy, 0o600);
    const guardText = spawnSync("bash", ["-c", block("v61-to-v60-guard-text")], {
      encoding: "utf8", timeout: 60_000, env: { ...process.env, PAIR_IMAGE: join(pair.root, pair.manifest.database.member), WORK: work },
    });
    expect(guardText.status, guardText.stderr).toBe(0);
    writeFileSync(join(work, "convert.sql"), block("v61-to-v60-convert"), { mode: 0o600 });
    const before = digestOfFile(copy);
    const converted = sqliteCli([copy], { cwd: work, input: readFileSync(join(work, "convert.sql"), "utf8") });
    return { work, copy, before, converted };
  };
  const withoutV61 = (tables: Record<string, string>): Record<string, string> =>
    Object.fromEntries(Object.entries(tables).filter(([table]) => table !== "schema_migrations" && table !== V61_TABLE));
  const schemaOf = (path: string): unknown[] => {
    const raw = new Database(path, { readonly: true });
    try {
      return raw.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name, tbl_name").all();
    } finally {
      raw.close();
    }
  };

  it("converts the live v61 database on a copy, records it, and the rollback installs it under P60 with every row kept", async () => {
    const { fixture, pair, expectation } = await atV61();
    const live = contentDigests(fixture.databasePath);
    const { copy, converted } = convert(fixture, pair, "good");
    expect(converted.status, converted.stderr).toBe(0);
    expect(converted.stdout).toContain("user_version|60");
    expect(userVersionOf(copy)).toBe(60);
    // Post-checks: every row but the v61 ledger row, and the pair image's schema row for row.
    expect(withoutV61(contentDigests(copy).tables)).toEqual(withoutV61(live.tables));
    const pairImage = join(pair.root, pair.manifest.database.member);
    expect(schemaOf(copy)).toEqual(schemaOf(pairImage));

    const out = join(fixture.home, "replacement-61-60");
    mkdirSync(out, { mode: 0o700 });
    const image = join(out, "state.sqlite");
    await backupDatabase(copy, image);
    recordReplacementSource(pair.root, expectation, fixture.databasePath, image);
    const validated = validateRollbackPair(pair.root, expectation, { replacementDatabase: image });
    expect(validated.approvedMigration).toMatchObject({ fromVersion: 60, toVersion: 61, migrations: ["v61-repository-identity-rename"] });

    const applied = rollbackToSealedPair(pair.root, expectation, join(fixture.home, "stage-61-60"), { replacementDatabase: image });
    expect(applied.replacementImageSha256).toBe(`sha256:${digestOfFile(image)}`);
    expect(digestOfFile(fixture.databasePath)).toBe(digestOfFile(image));
    expect(userVersionOf(fixture.databasePath)).toBe(60);
    // Every row the v61 database held is still there; only v61's ledger row and its empty table are gone.
    expect(withoutV61(contentDigests(fixture.databasePath).tables)).toEqual(withoutV61(live.tables));
    expect(schemaOf(fixture.databasePath)).toEqual(schemaOf(pairImage));
    const restored = new Database(fixture.databasePath, { readonly: true });
    try {
      expect(restored.prepare("SELECT kind FROM audit_events WHERE kind LIKE 'v61-era-%' ORDER BY event_id").pluck().all())
        .toEqual(["v61-era-write", "v61-era-second-write"]);
      expect(restored.prepare("SELECT name FROM projects WHERE project_id = 'p-v61'").pluck().get()).toBe("written at v61");
      expect(restored.prepare("SELECT max(version) FROM schema_migrations").pluck().get()).toBe(60);
    } finally {
      restored.close();
    }
  }, 180_000);

  it("refuses before it writes anything when a rename is recorded: recovery is forward-only on v61", async () => {
    const { fixture, pair } = await atV61();
    // A stand-in for an applied rename: one row in the table, written with its guards set aside.
    const recorded = sqliteCli([fixture.databasePath], {
      input: [".dbconfig enable_trigger off", "PRAGMA foreign_keys = OFF;",
        `INSERT INTO ${V61_TABLE} (rename_id, repository_id, project_id, sequence, from_identity, to_identity, repository_node_id,
          from_manifest_digest, to_manifest_digest, renamed_at) VALUES ('ren_applied', 'repo_x', 'p-v61', 1, 'github:acme/old',
          'github:acme/new', 'R_node', 'sha256:m1', 'sha256:m2', '2026-11-27T00:00:00.000Z');`].join("\n"),
    });
    expect(recorded.status, recorded.stderr).toBe(0);
    const { copy, before, converted } = convert(fixture, pair, "renamed");
    expect(converted.status).not.toBe(0);
    expect(converted.stderr).toContain("integer overflow");
    // Nothing was written: the copy's main file is byte for byte what the conversion started from.
    expect(digestOfFile(copy)).toBe(before);
    expect(userVersionOf(copy)).toBe(61);
    const raw = new Database(copy, { readonly: true });
    try {
      expect(raw.prepare(`SELECT rename_id FROM ${V61_TABLE}`).pluck().all()).toEqual(["ren_applied"]);
      expect(raw.prepare("SELECT max(version) FROM schema_migrations").pluck().get()).toBe(61);
    } finally {
      raw.close();
    }
  }, 120_000);
});
