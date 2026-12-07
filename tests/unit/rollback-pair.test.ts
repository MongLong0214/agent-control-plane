import { createHash } from "node:crypto";
import {
  chmodSync,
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
import { afterAll, describe, expect, it } from "vitest";

import { isAcpError, type AcpError } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { Db } from "../../src/db/database.ts";
import {
  ROLLBACK_PAIR_INDEX_FILE,
  ROLLBACK_PAIR_MANIFEST_FILE,
  applyRollbackPair,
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
