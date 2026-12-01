#!/usr/bin/env node
/**
 * The exact rollback pair: one sealed, self-contained generation, applied as a whole or not at all.
 *
 * A rollback is not "restore a database". It is putting back a *generation*: the database image,
 * the runtime closure that reads it, the Node executable that runs that closure, and the launchd
 * plist and launcher that start it. Restoring one half and leaving the other is not a smaller
 * rollback, it is a new combination that has never run anywhere — assembled at the exact moment
 * the deployment is already broken. So the pair seals all of it under one UUID, and this module
 * is the orchestrator that consumes it: nothing downstream re-picks a member, and nothing
 * downstream reopens bytes this module has not already copied and re-verified.
 *
 * Three properties do the work, and each exists because its absence is a real failure:
 *
 *   - **The index digest lives outside the pair.** `SHA256(SHA256SUMS)` is retained by the
 *     approver. A pair that vouches for its own index vouches for a forgery just as happily:
 *     rewrite a member, rewrite its line, and every internal check agrees. The index in turn
 *     covers `pair.json` and every member, and cannot cover itself.
 *   - **Validation and use are the same act.** A validator that returns a path string and lets a
 *     caller open it later has proved something about bytes that may no longer be there. So
 *     `stageRollbackPair` copies every member into an owner-only stage and re-verifies the
 *     *copies*; `applyRollbackPair` installs only from that stage. A member swapped, or aliased
 *     through a hard link, after validation cannot reach the installed generation.
 *   - **A failed apply leaves the previous generation whole.** Before the first mutation the
 *     current runtime, plist and launcher are secured into the stage, every destination is
 *     type-checked, and any failure compensates back to what was there.
 *
 * Sealing states every identity rather than probing for it, so the same code seals the generation
 * being left and the one being moved to. Applying is the opposite: it must execute the sealed
 * closure, because running pair A's database under generation B's runtime is the defect this
 * whole mechanism exists to prevent.
 *
 * ## A pair is bound to an installation, not to a machine — and that is a guarantee
 *
 * Nothing in a sealed pair names the host that produced it, and nothing checks one. Every binding
 * the pair carries is `$HOME`-derived: the database target, the install root, the plist and
 * launcher destinations and the working directory are all canonical path strings under the
 * producing user's home, and `validateRollbackPair` compares each of them to the deployment it is
 * being applied to as a string. So a pair sealed on host A validates and applies on host B for the
 * same user at the same paths. That is deliberate and is the case this mechanism exists for:
 * putting a generation back onto a rebuilt machine is disaster recovery, and a host binding would
 * refuse exactly the rollback that matters most. It adds no exposure either — a pair is only
 * reachable by naming a path under the user's home, and whoever can plant one there already has
 * the home directory.
 *
 * The database target is therefore compared by canonical path alone, with the device and inode
 * `src/db/backup.ts`'s `assertRollbackPointAt` insists on deliberately dropped. The two are
 * answering different questions and do not contradict each other:
 *
 *   - `assertRollbackPointAt` runs at migration-approval time, against a database that is still
 *     the same open file it was when the recovery point was taken moments earlier. Its question is
 *     *"is this an image of this exact file"*, and #747's answer is dev+ino, because a second
 *     database that merely occupies the same pathname would otherwise pass.
 *   - A rollback pair is used at rollback time, and a restore **replaces the inode**. The dev and
 *     ino the pair saw when it was sealed are legitimately gone by the time it is applied, so
 *     requiring them would refuse every real rollback — including the second rollback onto a
 *     database the first one restored. The pair's question is *"which installation is this pair
 *     for"*, and a canonical path answers it. What the pair does not weaken is the bytes: the
 *     sealed image, its index and the digest retained outside are a stronger statement about
 *     content than dev/ino ever was.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  constants as fsConstants,
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import Database from "better-sqlite3";

import { acpError, isAcpError } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import { holderProvenGone, SingleInstanceLock } from "../daemon/single-instance.ts";
import { backupDatabase, captureRollbackPointSync, restoreDatabase, validateBackup } from "../db/backup.ts";
import { Db } from "../db/database.ts";
import {
  approveMigration,
  migrationPlanFrom,
  readRetiredMigrationApprovals,
  type MigrationApproval,
} from "../db/migration-approval.ts";
import { SCHEMA_VERSION } from "../db/migrations.ts";
import { isSameTarget, targetIdentityOf } from "../db/target-identity.ts";
import { RollbackFilesystem, type RollbackEntry, type RollbackParent } from "../db/fd-vfs.ts";
import { PRIVATE_FILE_MODE } from "../db/state-preflight.ts";

export const ROLLBACK_PAIR_FORMAT = "agent-control-plane.rollback-pair/v1";
export const ROLLBACK_PAIR_INDEX_FILE = "SHA256SUMS";
export const ROLLBACK_PAIR_MANIFEST_FILE = "pair.json";

const PAIR_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const INDEX_LINE = /^([a-f0-9]{64}) {2}(\S+)$/;
/**
 * Member paths are POSIX-relative, whitespace-free, and cannot climb out by name.
 *
 * Segments may begin with a dot. The first version of this rule required an alphanumeric first
 * character, which is fine for a synthetic pair and cannot express a real one: sealing an actual
 * dependency tree turned up `.npmignore`, `.travis.yml` and a `.bin/` directory immediately. What
 * this is for is refusing traversal and whitespace, so `.` and `..` are refused by name and a
 * leading dot is not treated as suspicious on its own.
 */
const MEMBER_SEGMENT = /^[A-Za-z0-9._-]+$/;
const NPM_SCOPE_SEGMENT = /^@[a-z0-9][a-z0-9._-]*$/;
const NPM_PACKAGE_SEGMENT = /^[a-z0-9][a-z0-9._-]*$/;
/**
 * A pnpm virtual store directory, which spells a whole dependency identity in one segment:
 * `@esbuild+darwin-arm64@0.28.2`, `@eslint+config-array@0.21.2_supports-color@7.2.0`. The scope
 * separator is `+` and the version separator is `@`, so such a name carries both characters and
 * matches neither rule above.
 *
 * This is the same mistake the comment above records, one layer down. That rule was widened once
 * because a real dependency tree turned up `.npmignore` and `.bin/` the moment anyone sealed one;
 * this one was never exercised against a pnpm tree at all. Measured on this deployment's own
 * closure: 24,164 of 32,854 files -- 73% -- sat under 343 distinct store directories that no
 * spelling of the two rules above can express, so the seal could not be taken at all.
 *
 * Kept as narrow as the scope exception it mirrors: the extra characters are admitted only
 * directly below `node_modules/.pnpm`, never in an arbitrary member name. The property this
 * grammar exists for is unchanged -- `.` and `..` are still refused by name, whitespace still
 * cannot appear (the index is `sha256  path`, so a space would break the line itself), and
 * nothing here lets a member climb out of the pair.
 */
const PNPM_STORE_SEGMENT = /^[A-Za-z0-9._+@-]+$/;
const isMemberPath = (value: string): boolean => {
  if (value.length === 0) return false;
  const segments = value.split("/");
  return segments.every((segment, index) => {
    if (segment === "." || segment === "..") return false;
    if (MEMBER_SEGMENT.test(segment)) return true;
    // Only a pnpm store directory gains `+` and an embedded `@`, and only directly below `.pnpm`.
    if (PNPM_STORE_SEGMENT.test(segment) && segments[index - 1] === ".pnpm" &&
      segments[index - 2] === "node_modules") return true;
    // Only a scope directory in node_modules gains a leading @, never arbitrary member names.
    return NPM_SCOPE_SEGMENT.test(segment) && segments[index - 1] === "node_modules" &&
      index + 2 < segments.length && NPM_PACKAGE_SEGMENT.test(segments[index + 1]!);
  });
};

export interface RollbackPairMember {
  /** POSIX-style path relative to the pair root. */
  path: string;
  sha256: string;
  bytes: number;
  /** The permission bits the member is installed with. An executable that arrives 0600 is inert. */
  mode: number;
}

export interface RollbackPairIdentity {
  /** The schema version of the sealed database image. */
  schemaVersion: number;
  /** The logical database this pair is a recovery point for, as recorded when it was taken. */
  database: { targetPath: string };
  runtime: {
    /** The Node executable, relative to the sealed runtime root. Never an external path. */
    nodeExecutable: string;
    nodeVersion: string;
    entrypoint: string;
    entrypointSha256: string;
    stateAdmin: string;
    stateAdminSha256: string;
    /** Where this closure lives once installed — what the launcher and plist must point at. */
    installRoot: string;
  };
  service: {
    label: string;
    generation: string;
    plist: string;
    launcher: string;
    plistDestination: string;
    launcherDestination: string;
    workingDirectory: string;
  };
}

/**
 * Where the sealed database image stood, so a later rollback can tell whether the live database
 * has moved past it (SSOT U5).
 *
 * A pair is sealed at one moment and applied at another, and restoring its image rewinds the
 * database to the seal: every write made in between is discarded, silently, by an operation that
 * reports success. So the seal records the image's identity and a rollback refuses unless the live
 * database is still at it.
 *
 * The identity is the *content*, not the file bytes. The SQLite backup API that takes the image
 * rewrites header counters as it copies (measured: the image and its stopped source differ at
 * bytes 24-27 and 92-95 with no write between them), so a database and the image sealed from it
 * are not byte-identical even when nothing has been written. Nor is a counter enough on its own:
 * `audit_events` is deliberately not the state SSOT, and an in-place `UPDATE` moves no row count
 * and no autoincrement. The digest covers the schema, `user_version`, `application_id` and every
 * row of every table — its hidden rowid included, which `SELECT *` leaves out and the application
 * reads as order (ACP1058-R2) — so any write is a difference. `userVersion` and `auditEventId` ride
 * along for the operator reading a refusal; the decision rests on `contentSha256` alone.
 */
export interface RollbackPairDatabaseHighWater {
  /**
   * Which definition `contentSha256` follows. Two digests are comparable only under the same one,
   * so a mark under any other — or under none, which is v1, before the definition hashed rowids
   * and before it was recorded — is refused at use rather than compared.
   */
  contentFormat?: string;
  contentSha256: string;
  userVersion: number;
  /** `max(audit_events.event_id)`, or null when the image holds no audit event. */
  auditEventId: number | null;
}

export interface RollbackPairManifest {
  format: string;
  pairId: string;
  createdAt: string;
  /**
   * `highWater` is absent only from a pair sealed before it existed. Such a pair is not refused as
   * malformed — it is structurally whole — but no rollback may apply it: whether the live database
   * has moved on since it was sealed cannot be known.
   */
  database: { member: string; manifestMember: string; highWater?: RollbackPairDatabaseHighWater };
  identity: RollbackPairIdentity;
  /**
   * Every directory in the pair with its mode.
   *
   * Not just a census against hiding: a tree copied by walking its *files* never creates an empty
   * directory at all, so one that mattered — a spool, a socket directory, a plugin drop — would
   * be silently absent from the installed generation. Measured before this carried modes: an empty
   * directory produced no file entries and was lost through seal, stage and install alike.
   */
  directories: Array<{ path: string; mode: number }>;
  inventory: RollbackPairMember[];
}

export interface SealedRollbackPair {
  pairId: string;
  root: string;
  indexPath: string;
  /** `SHA256(SHA256SUMS)` — retain this OUTSIDE the pair; nothing inside it can prove it. */
  indexDigest: string;
  manifest: RollbackPairManifest;
}

/**
 * Everything a pair is made of is supplied by the caller. Nothing here is read from the machine
 * the producer happens to be running on, and no value is derived by executing the closure being
 * sealed — a producer that discovers its own generation can only ever seal that generation, which
 * would make a rollback a one-way door with no forward return leg.
 */
export interface RollbackPairSources {
  databasePath: string;
  /**
   * An image already taken of `databasePath` with `state-admin backup` (the SQLite backup API, so it is
   * consistent while the daemon runs), sealed as the pair's database member instead of imaging the
   * database again. It must be named as the database is, carry its manifest, and be an image of this
   * very database; the seal's own checks of the member then hold for it unchanged. A deploy takes one
   * image, before it stops anything, and seals and gates from that one.
   */
  databaseImage?: string;
  /**
   * The runtime closure that reads the database: a directory tree sealed and installed whole.
   *
   * Whatever is under this path is the closure — this module does not decide where one ends. A
   * deployment whose `dist` resolves its dependencies from a sibling `node_modules` seals `dist`
   * and leaves that sibling in place, which is right when the sibling does not change between
   * generations and wrong when it does. If dependencies move with the generation, point this at
   * the tree that holds both; the install root then has to be that tree too.
   */
  runtimeRoot: string;
  /** The daemon entrypoint, relative to `runtimeRoot`. */
  entrypoint: string;
  /** The state maintenance entrypoint, relative to `runtimeRoot`. Applying restores through it. */
  stateAdmin: string;
  /**
   * The Node executable, relative to `runtimeRoot`.
   *
   * It is sealed, not referenced. A pair that names an external interpreter is not self-contained:
   * the rollback it promises is "restore these bytes and run them under whatever `node` happens to
   * be on this machine afterwards", which is the generation-mixing this whole mechanism exists to
   * prevent, one layer down. The closure has to be able to run after the external Node is gone.
   */
  nodeExecutable: string;
  /** Stated by the caller, never probed: the closure being sealed may not run here. */
  nodeVersion: string;
  /** Where this generation lives when it is installed. */
  install: {
    runtimeRoot: string;
    plistPath: string;
    launcherPath: string;
    workingDirectory: string;
  };
  launchd: { label: string; generation: string; plistPath: string; launcherPath: string };
}

/**
 * What the approver retained, and what the deployment is. Every field is required: an expectation
 * a caller may omit is an expectation that will be omitted, and then a pair for one database,
 * service or app root can be applied to another with nothing objecting.
 */
export interface RollbackPairExpectation {
  pairId: string;
  indexDigest: string;
  /** The live database this rollback is for. */
  databaseTargetPath: string;
  /** The launchd service this rollback is for. */
  serviceLabel: string;
  /** The app root this generation installs under. */
  workingDirectory: string;
  /** Where the runtime closure is installed. */
  runtimeRoot: string;
  /** The schema version the sealed image must be at. */
  schemaVersion: number;
  /** The generation being restored, as the approver recorded it. */
  serviceGeneration: string;
  /** The runtime version the sealed closure declares. */
  nodeVersion: string;
}

const hashFile = (path: string): string => {
  const hash = createHash("sha256");
  const fd = openSync(path, "r");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  try {
    let position = 0;
    for (;;) {
      const bytes = readSync(fd, buffer, 0, buffer.length, position);
      if (bytes === 0) break;
      hash.update(buffer.subarray(0, bytes));
      position += bytes;
    }
  } finally {
    closeSync(fd);
  }
  return `sha256:${hash.digest("hex")}`;
};

const hashBytes = (value: Buffer): string => `sha256:${createHash("sha256").update(value).digest("hex")}`;

interface Tree {
  files: string[];
  directories: string[];
}

/**
 * Every entry that is not a directory counts as a file here, symbolic links included — a symlink
 * is a member that has to be refused by name, not one that quietly fails to appear in the walk.
 * Directories are enumerated too, so an empty one cannot sit inside a pair unaccounted for.
 */
const walkTree = (root: string, prefix = ""): Tree => {
  const files: string[] = [];
  const directories: string[] = [];
  for (const entry of readdirSync(prefix ? join(root, prefix) : root, { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      directories.push(path);
      const nested = walkTree(root, path);
      files.push(...nested.files);
      directories.push(...nested.directories);
    } else files.push(path);
  }
  return { files, directories };
};

/**
 * Copies one member, preserving the bits that decide whether it can run.
 *
 * Forcing every member to 0600 was fine while a pair held only data. It is not fine once the pair
 * holds the interpreter: an executable installed without its execute bit is an inert file, and the
 * rollback would put back a generation that cannot start. So the source mode is carried across,
 * refused if it is group- or world-writable, and recorded in the inventory so validation can see a
 * mode that drifted.
 *
 * `COPYFILE_FICLONE` asks APFS for a copy-on-write clone and falls back to a real copy elsewhere,
 * which is what makes sealing a 100MB interpreter cost almost nothing on this filesystem.
 */
const copyMemberFile = (from: string, to: string): void => {
  const source = lstatSync(from);
  if (!source.isFile() || source.isSymbolicLink()) {
    throw acpError(ReasonCode.STATE_PATH_INSECURE, "a sealed pair member source must be a regular file", { from });
  }
  const mode = source.mode & 0o7777;
  if ((mode & 0o022) !== 0) {
    throw acpError(ReasonCode.STATE_PATH_INSECURE, "a sealed pair member source is group- or world-writable", {
      from,
      mode: mode.toString(8),
    });
  }
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
  copyFileSync(from, to, fsConstants.COPYFILE_FICLONE);
  chmodSync(to, mode);
};

const copyPrivateFile = (from: string, to: string): void => {
  copyMemberFile(from, to);
};

const copyPrivateTree = (from: string, to: string): void => {
  const tree = walkTree(from);
  mkdirSync(to, { recursive: true, mode: 0o700 });
  // Directories first, and every one of them — including the empty ones a file walk cannot see.
  for (const directory of tree.directories) {
    const source = lstatSync(join(from, directory));
    mkdirSync(join(to, directory), { recursive: true, mode: 0o700 });
    chmodSync(join(to, directory), source.mode & 0o7777);
  }
  for (const member of tree.files) copyMemberFile(join(from, member), join(to, member));
};

const renderIndex = (root: string, members: readonly string[]): string =>
  `${[...members]
    .sort()
    .map((member) => `${hashFile(join(root, member)).slice("sha256:".length)}  ${member}`)
    .join("\n")}\n`;

/**
 * The canonical spelling of a path that may not exist yet.
 *
 * `realpathSync` refuses a path with a missing tail, but an install root legitimately does not
 * exist before the first install. Resolving the nearest existing ancestor and re-appending the
 * remainder gives the same answer the path will have once it is created, which is the spelling
 * every later comparison uses.
 */
const canonical = (path: string): string => {
  const parts: string[] = [];
  let cursor = path;
  for (;;) {
    if (existsSync(cursor)) return join(realpathSync(cursor), ...parts.reverse());
    const parent = dirname(cursor);
    if (parent === cursor) return path;
    parts.push(basename(cursor));
    cursor = parent;
  }
};

const assertAbsolute = (value: string, what: string): void => {
  if (!isAbsolute(value)) {
    throw acpError(ReasonCode.STATE_PATH_INSECURE, `${what} must be an absolute path`, { value });
  }
};

const XML_ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'",
};

const unescapeXml = (value: string): string =>
  value.replace(/&(?:amp|lt|gt|quot|apos);/g, (entity) => XML_ENTITIES[entity] ?? entity);

export type PlistValue = string | string[];

/**
 * Parses the launchd plist into its top-level keys.
 *
 * A substring search over the plist text is not a check on the plist. `text.includes(label)` is
 * satisfied by the label appearing in an XML comment, in an unrelated key's value, or in a
 * `StandardOutPath` that happens to contain it — none of which is launchd loading that job. What
 * decides at load time is the value bound to a key, so that is what this reads.
 *
 * Deliberately a closed parser over the shape this repository's own renderer emits — a flat
 * `<dict>` of `<key>` to `<string>` or `<array>` of `<string>` — rather than a general XML
 * reader. Anything outside that shape is refused rather than guessed at.
 */
export const parsePlistDictionary = (text: string, where: string): Record<string, PlistValue> => {
  const open = text.indexOf("<dict>");
  const close = text.lastIndexOf("</dict>");
  if (open === -1 || close === -1 || close < open) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed plist has no dictionary to read", { where });
  }
  const body = text.slice(open + "<dict>".length, close);
  const entries: Record<string, PlistValue> = {};
  const scanner = /<key>([\s\S]*?)<\/key>\s*(<string>[\s\S]*?<\/string>|<array>[\s\S]*?<\/array>|<true\/>|<false\/>|<integer>[\s\S]*?<\/integer>|<dict>[\s\S]*?<\/dict>)/g;
  for (;;) {
    const match = scanner.exec(body);
    if (!match) break;
    const key = unescapeXml(match[1]!.trim());
    const raw = match[2]!;
    if (raw.startsWith("<string>")) {
      entries[key] = unescapeXml(raw.slice("<string>".length, -"</string>".length));
    } else if (raw.startsWith("<array>")) {
      const inner = raw.slice("<array>".length, -"</array>".length);
      entries[key] = [...inner.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((entry) =>
        unescapeXml(entry[1]!),
      );
    }
  }
  return entries;
};

export interface LauncherBinding {
  nodePath: string;
  appRoot: string;
  /** The entrypoint the launcher executes, relative to the app root. */
  entrypoint: string;
}

/** `printf %q` leaves a plain path bare and single-quotes anything that needs it. */
const unquoteShell = (value: string): string => {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replaceAll("'\\''", "'");
  }
  return trimmed;
};

/**
 * Reads the launcher as the closed grammar the installer generates, rather than searching it.
 *
 * The installer writes exactly three things this cares about: an `ACP_NODE_PATH` assignment, an
 * `ACP_APP_ROOT` assignment, and a final `exec` of the entrypoint under both. A launcher that does
 * not parse as that grammar is refused — which is the point, because a comment mentioning the
 * right path satisfies a substring search while binding the daemon to something else entirely.
 */
export const parseLauncherBinding = (text: string, where: string): LauncherBinding => {
  const nodeLine = /^ACP_NODE_PATH=(.+)$/m.exec(text);
  const appLine = /^ACP_APP_ROOT=(.+)$/m.exec(text);
  const execLine = /^exec "\$ACP_NODE_PATH" "\$ACP_APP_ROOT\/(.+)"\s*$/m.exec(text);
  if (!nodeLine?.[1] || !appLine?.[1] || !execLine?.[1]) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed launcher does not parse as a launcher this deployment generates", {
      where,
      boundNode: Boolean(nodeLine),
      boundAppRoot: Boolean(appLine),
      boundEntrypoint: Boolean(execLine),
    });
  }
  return {
    nodePath: unquoteShell(nodeLine[1]),
    appRoot: unquoteShell(appLine[1]),
    entrypoint: execLine[1].trim(),
  };
};

/**
 * The bindings the plist and launcher must already carry, checked against the identity the pair
 * declares — by parsed field and parsed grammar, never by substring.
 *
 * This is what stops pair A's database from being installed beside generation B's runtime: the
 * sealed launcher binds one Node executable and one entrypoint, and if they are not the closure
 * in this pair the pair is refused rather than half-applied.
 */
const assertGenerationBindings = (
  identity: RollbackPairIdentity,
  plistText: string,
  launcherText: string,
  where: string,
): void => {
  const { runtime, service } = identity;
  const plist = parsePlistDictionary(plistText, where);

  if (plist["Label"] !== service.label) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed plist does not declare the service label this pair names", {
      where,
      expected: service.label,
      found: plist["Label"],
    });
  }
  const programArguments = plist["ProgramArguments"];
  if (
    !Array.isArray(programArguments) ||
    programArguments.length !== 1 ||
    programArguments[0] !== service.launcherDestination
  ) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed plist does not run the launcher this pair installs", {
      where,
      expected: [service.launcherDestination],
      found: programArguments,
    });
  }
  if (plist["WorkingDirectory"] !== service.workingDirectory) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed plist does not name the working directory this pair installs under", {
      where,
      expected: service.workingDirectory,
      found: plist["WorkingDirectory"],
    });
  }

  const launcher = parseLauncherBinding(launcherText, where);
  const installedNode = join(runtime.installRoot, runtime.nodeExecutable);
  if (launcher.nodePath !== installedNode) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed launcher is not bound to the Node executable this pair installs", {
      where,
      expected: installedNode,
      found: launcher.nodePath,
    });
  }
  if (launcher.appRoot !== service.workingDirectory) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed launcher is not bound to the app root this pair installs under", {
      where,
      expected: service.workingDirectory,
      found: launcher.appRoot,
    });
  }
  const installedEntrypoint = join(runtime.installRoot, runtime.entrypoint);
  const fromAppRoot = relative(service.workingDirectory, installedEntrypoint);
  if (fromAppRoot.startsWith("..") || isAbsolute(fromAppRoot)) {
    throw acpError(ReasonCode.STATE_PATH_INSECURE, "the sealed runtime installs outside the app root it declares", {
      where,
      installRoot: runtime.installRoot,
      workingDirectory: service.workingDirectory,
    });
  }
  if (launcher.entrypoint !== fromAppRoot) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed launcher does not execute the entrypoint this pair installs", {
      where,
      expected: fromAppRoot,
      found: launcher.entrypoint,
    });
  }
};

const SYSTEM_LIBRARY_PREFIXES = ["/usr/lib/", "/System/Library/", "/System/iOSSupport/"];
const MACH_O_LOAD_COMMANDS = new Set([
  "LC_LOAD_DYLIB",
  "LC_LOAD_WEAK_DYLIB",
  "LC_REEXPORT_DYLIB",
  "LC_LOAD_UPWARD_DYLIB",
  "LC_LAZY_LOAD_DYLIB",
]);
/** Mach-O magic numbers: 64/32-bit, both endiannesses, and the fat-binary wrappers. */
const MACH_O_MAGIC = new Set([0xfeedfacf, 0xcffaedfe, 0xfeedface, 0xcefaedfe, 0xcafebabe, 0xbebafeca]);

const isMachO = (path: string): boolean => {
  const fd = openSync(path, "r");
  try {
    const header = Buffer.alloc(4);
    if (readSync(fd, header, 0, 4, 0) < 4) return false;
    return MACH_O_MAGIC.has(header.readUInt32BE(0)) || MACH_O_MAGIC.has(header.readUInt32LE(0));
  } finally {
    closeSync(fd);
  }
};

/**
 * Refuses a closure that cannot run once everything outside it is gone.
 *
 * A pair that carries the interpreter but leaves a dylib behind is self-contained only until the
 * machine it was sealed on changes, and the way that failure shows up is a rollback that installs
 * cleanly and then will not start. So every Mach-O in the sealed tree is asked which libraries its
 * load commands name, recursively; its own LC_ID_DYLIB install name is an identity, not a load.
 * Anything absolute that is neither a macOS system library nor inside
 * this tree is a refusal at seal time — where it is a message, rather than at start time, where it
 * is an outage.
 *
 * `@rpath`, `@loader_path` and `@executable_path` references resolve relative to the image that
 * carries them, so they stay inside the tree by construction and are accepted. macOS system
 * libraries are the one declared platform boundary: they live in the dyld shared cache and are not
 * copyable artifacts.
 */
const assertClosureIsSelfContained = (runtimeRoot: string): void => {
  const external: Array<{ member: string; dependency: string }> = [];
  for (const member of walkTree(runtimeRoot).files) {
    const absolute = join(runtimeRoot, member);
    if (!isMachO(absolute)) continue;
    let linkage: string;
    try {
      // Bounded: reading a Mach-O's linkage is a local read, and the catch below already turns a
      // failure into a refusal rather than an assumption (#859).
      linkage = execFileSync("/usr/bin/otool", ["-l", absolute], {
        encoding: "utf8",
        stdio: "pipe",
        timeout: 10_000,
      });
    } catch {
      // A Mach-O this host cannot read the linkage of is not evidence that it has none.
      throw acpError(ReasonCode.INTERNAL_ERROR, "the dynamic linkage of a sealed binary could not be read", {
        member,
      });
    }
    for (const block of linkage.split(/^Load command \d+\s*$/m).slice(1)) {
      const command = /^\s*cmd (LC_[A-Z_]+)\s*$/m.exec(block)?.[1];
      if (!command || !MACH_O_LOAD_COMMANDS.has(command)) continue;
      const dependency = /^\s*name (.+?) \(offset \d+\)\s*$/m.exec(block)?.[1];
      if (!dependency) {
        throw acpError(ReasonCode.INTERNAL_ERROR, "the dynamic linkage of a sealed binary could not be read", {
          member,
        });
      }
      if (!dependency.startsWith("/")) continue;
      if (SYSTEM_LIBRARY_PREFIXES.some((prefix) => dependency.startsWith(prefix))) continue;
      if (dependency.startsWith(`${runtimeRoot}/`)) continue;
      external.push({ member, dependency });
    }
  }
  if (external.length > 0) {
    throw acpError(ReasonCode.STATE_PATH_INSECURE, "the sealed runtime closure depends on a library outside itself", {
      runtimeRoot,
      external,
    });
  }
};

/**
 * The definition the content digest follows, recorded in every mark beside the digest it produced.
 *
 * v2 hashes each rowid table's hidden rowid as part of its row (ACP1058-R2). v1 hashed declared
 * values only, so `UPDATE … SET rowid = …` left it unchanged, and it recorded no label. The label
 * is hashed too, so the two can never agree by accident; the recorded copy is what lets a rollback
 * say a mark is from another definition instead of reporting a write nobody made.
 */
const DATABASE_CONTENT_FORMAT = "agent-control-plane.database-content/v2";

/**
 * What `rollback-pair.js guards` declares, so a caller can refuse a coordinator that cannot run the
 * check before handing it a rollback (ACP1058-R1). A build from before the check answers `guards`
 * the way it answers any command it does not know: usage, exit 2, and no such line.
 */
const DATABASE_HIGH_WATER_GUARD = "ACP_ROLLBACK_DATABASE_HIGH_WATER";

/**
 * What `guards` declares about `--replacement-database`. A coordinator that predates the flag ignores
 * an argument it does not know and would run a plain rollback, so the installer asks before it passes
 * the flag.
 */
const REPLACEMENT_DATABASE_GUARD = "ACP_ROLLBACK_REPLACEMENT_DATABASE";
/**
 * How long the sealed state-admin restore may run before the install gives up on it. The restore
 * copies one database image into place and renames it, so it is seconds for any real image; ten
 * minutes is a bound on a stuck child, not an expected duration.
 */
const RESTORE_TIMEOUT_MS = 600_000;
const REPLACEMENT_SOURCE_FORMAT = "agent-control-plane.rollback-replacement/v1";

const quoteIdentifier = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** The names SQLite answers with a rowid table's hidden rowid, each unless a declared column takes it. */
const ROWID_NAMES = ["rowid", "_rowid_", "oid"] as const;

/**
 * The name that reaches `table`'s hidden rowid. A declared column of the same name (in any case)
 * takes the name over, so the first one no column claims is used; when every one is claimed the
 * rowid is unreachable from SQL, and the digest refuses rather than leave row identity out.
 */
const hiddenRowidName = (raw: Database.Database, table: string): string => {
  const declared = new Set(
    (raw.prepare("SELECT name FROM pragma_table_xinfo(?)").pluck().all(table) as string[]).map((name) =>
      name.toLowerCase(),
    ),
  );
  const name = ROWID_NAMES.find((candidate) => !declared.has(candidate));
  if (name === undefined) {
    throw acpError(
      ReasonCode.INTERNAL_ERROR,
      "a table declares a column under every name SQLite gives its rowid, so no name reaches its hidden rowid and the content digest cannot cover its row identity",
      { table },
    );
  }
  return name;
};

/**
 * The only fields a migration replay cannot reproduce, named so nothing else is ever excluded.
 *
 * Each migration step appends one `schema_migrations` row stamped with the clock (`applied_at`),
 * and the first step also records the pre-migration backup it took (`backup_file`, a path, and
 * `backup_checksum`, the digest of that file). A replay in a temporary directory takes its own
 * backup at its own time, so these three differ from the live database's on every run, whatever
 * else is true. The ledger is immutable by trigger, so the replay cannot be made to carry the
 * live values; the comparison reads them as NULL on both sides instead.
 *
 * Only for ledger rows above the sealed version, so every row the seal already held, and every
 * row of every other table, is compared exactly. The row's own `version`, `migration_id` and
 * `checksum` stay in the comparison, which is what says the live ledger names the approved chain.
 */
const MIGRATION_BOOKKEEPING_COLUMNS = ["applied_at", "backup_file", "backup_checksum"] as const;

interface MigrationBookkeepingMask {
  /** Ledger rows with `version` above this are the migration's own, and read their bookkeeping as NULL. */
  aboveVersion: number;
}

/**
 * One digest over everything a write can change: `user_version`, `application_id`, the schema
 * without its root pages (layout, not content), and every row of every table in key order. Each
 * value is tagged with its storage class and length-prefixed, so `'1'`, `1` and `1.0` differ and no
 * two rows can run together. Integers are read as BigInt; a JavaScript number would merge two
 * distinct values above 2^53.
 *
 * A row's identity is part of the row. `SELECT *` leaves a rowid table's hidden rowid out, and the
 * application reads it — ingress hands it out as `arrivalSequence`, and outbox, tasks, artifacts
 * and turn coordination break ties by it — so it is hashed first in every row of a rowid table.
 * Where an `INTEGER PRIMARY KEY` already aliases it, the value appears twice, which costs nothing.
 * A `WITHOUT ROWID` table has no hidden identity: its declared primary key is all of it.
 */
const digestDatabaseContent = (raw: Database.Database, mask?: MigrationBookkeepingMask): string => {
  const hash = createHash("sha256");
  const length = Buffer.alloc(8);
  const field = (tag: string, bytes: Uint8Array): void => {
    length.writeBigUInt64BE(BigInt(bytes.length));
    hash.update(tag);
    hash.update(length);
    hash.update(bytes);
  };
  const cell = (value: unknown): void => {
    if (value === null) hash.update("n");
    else if (typeof value === "bigint") field("i", Buffer.from(value.toString(), "latin1"));
    else if (typeof value === "number") {
      const real = Buffer.alloc(8);
      real.writeDoubleBE(value);
      field("r", real);
    } else if (typeof value === "string") field("s", Buffer.from(value, "utf8"));
    else if (value instanceof Uint8Array) field("b", value);
    else {
      throw acpError(ReasonCode.INTERNAL_ERROR, "a database value has a type the content digest cannot encode", {
        type: typeof value,
      });
    }
  };
  const rows = (sql: string): void => {
    for (const row of raw.prepare(sql).raw(true).safeIntegers(true).iterate() as Iterable<unknown[]>) {
      hash.update("R");
      for (const value of row) cell(value);
    }
  };

  // What `SELECT` reads for a table: every column, except that under a mask the migration
  // bookkeeping of the ledger rows the mask names reads as NULL. Nothing else is ever masked.
  const selection = (table: string): string => {
    if (mask === undefined || table !== "schema_migrations") return "*";
    return (raw.prepare("SELECT name FROM pragma_table_info(?)").pluck().all(table) as string[])
      .map((column) =>
        (MIGRATION_BOOKKEEPING_COLUMNS as readonly string[]).includes(column)
          ? `CASE WHEN version > ${mask.aboveVersion} THEN NULL ELSE ${quoteIdentifier(column)} END`
          : quoteIdentifier(column),
      )
      .join(", ");
  };

  field("F", Buffer.from(DATABASE_CONTENT_FORMAT, "utf8"));
  // A masked digest is a different measurement and must never equal an unmasked one.
  if (mask !== undefined) {
    field("M", Buffer.from(`schema_migrations(${MIGRATION_BOOKKEEPING_COLUMNS.join(",")}) above ${mask.aboveVersion}`, "utf8"));
  }
  field("V", Buffer.from(String(raw.pragma("user_version", { simple: true })), "utf8"));
  field("A", Buffer.from(String(raw.pragma("application_id", { simple: true })), "utf8"));
  rows("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name");
  // `shadow` tables hold a virtual table's content; the virtual table itself is read through its
  // module, which this process may not have, and says nothing its shadows do not.
  const tables = raw
    .prepare(
      "SELECT name, wr FROM pragma_table_list WHERE schema = 'main' AND type IN ('table', 'shadow') " +
        "AND name NOT IN ('sqlite_schema', 'sqlite_master') ORDER BY name",
    )
    .all() as Array<{ name: string; wr: number }>;
  for (const table of tables) {
    field("T", Buffer.from(table.name, "utf8"));
    if (table.wr === 0) {
      const rowid = hiddenRowidName(raw, table.name);
      rows(`SELECT ${rowid}, ${selection(table.name)} FROM ${quoteIdentifier(table.name)} ORDER BY ${rowid}`);
      continue;
    }
    const key = (
      raw.prepare("SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk").pluck().all(table.name) as string[]
    )
      .map(quoteIdentifier)
      .join(", ");
    rows(`SELECT ${selection(table.name)} FROM ${quoteIdentifier(table.name)} ORDER BY ${key}`);
  }
  return `sha256:${hash.digest("hex")}`;
};

/**
 * The high-water mark of the database at `databasePath`, or null when there is none.
 *
 * Measured through a private copy, never in place. A read-only SQLite open of a WAL database with
 * no sidecars creates `-wal` and `-shm` beside it and leaves them there (measured), so measuring the
 * live file in place would change the deployment from inside a validation whose refusal must be
 * free. The copy carries `-wal` and `-journal`, so committed writes still in the log are counted —
 * the main file alone is older than the last commit until something checkpoints it. A database
 * that changes while it is being copied has a writer, and is refused rather than measured.
 */
const measureDatabaseAt = (
  databasePath: string,
  mask?: MigrationBookkeepingMask,
): (RollbackPairDatabaseHighWater & { migrationMaskedSha256?: string }) | null => {
  if (lstatSync(databasePath, { throwIfNoEntry: false }) === undefined) return null;
  const files = ["", "-wal", "-journal"];
  for (const suffix of files) {
    const stat = lstatSync(`${databasePath}${suffix}`, { throwIfNoEntry: false });
    if (stat !== undefined && !stat.isFile()) {
      throw acpError(ReasonCode.STATE_PATH_INSECURE, "a database file to be measured is not a regular, non-symlink file", {
        path: `${databasePath}${suffix}`,
      });
    }
  }
  const observe = (): string =>
    files
      .map((suffix) => {
        const stat = lstatSync(`${databasePath}${suffix}`, { bigint: true, throwIfNoEntry: false });
        return stat === undefined ? "-" : `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
      })
      .join("|");

  const before = observe();
  const scratch = mkdtempSync(join(tmpdir(), "acp-rollback-measure-"));
  try {
    const copy = join(scratch, basename(databasePath));
    for (const suffix of files) {
      if (!existsSync(`${databasePath}${suffix}`)) continue;
      copyFileSync(`${databasePath}${suffix}`, `${copy}${suffix}`, fsConstants.COPYFILE_FICLONE);
    }
    if (observe() !== before) {
      throw acpError(
        ReasonCode.ROLLBACK_PAIR_STALE_DATABASE,
        "the database changed while it was being measured, so something is still writing it; stop the service and try again",
        { databasePath },
      );
    }
    // Read-write, because this copy is private: recovering its log or its journal changes only the
    // copy, and a read-only handle cannot roll a hot journal back at all.
    const raw = new Database(copy, { fileMustExist: true });
    try {
      const audited = raw
        .prepare("SELECT count(*) FROM sqlite_schema WHERE type = 'table' AND name = 'audit_events'")
        .pluck()
        .get() as number;
      return {
        contentFormat: DATABASE_CONTENT_FORMAT,
        contentSha256: digestDatabaseContent(raw),
        ...(mask === undefined ? {} : { migrationMaskedSha256: digestDatabaseContent(raw, mask) }),
        userVersion: Number(raw.pragma("user_version", { simple: true })),
        auditEventId:
          audited === 0 ? null : (raw.prepare("SELECT max(event_id) FROM audit_events").pluck().get() as number | null),
      };
    } finally {
      raw.close();
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

/**
 * Refuses a pair whose sealed database image the live database has moved past (SSOT U5).
 *
 * A rollback must preserve current writes. Applying a pair sealed before the live database's last
 * write rewinds it to the seal and discards everything since, so the only pair that may be applied
 * is one sealed from the database as it is now. When this refuses, the remedy is the operator's,
 * and it is the same every time: stop the service, seal a fresh pair from the stopped current
 * database and the target generation's closure, and roll back with that one.
 *
 * A pair sealed before the mark existed is refused too, whatever the live database holds. It is
 * not malformed, but nothing about it can show the live database has not moved on, and assuming so
 * is the defect this exists to end. A marked pair with no live database at all is accepted: there is
 * no write to preserve, and that is the rebuilt-machine case a pair exists for.
 *
 * A mark recorded under another content definition — v1's carries no label — is refused the same
 * way and for the same reason, before the live database is read: its digest and a live one cannot
 * agree even when nothing has been written, so comparing them would report a write nobody made, and
 * no comparison under this definition can show the live database is still at the seal (ACP1058-R2).
 */
const assertLiveDatabaseAtSeal = (manifest: RollbackPairManifest, root: string): void => {
  const databasePath = manifest.identity.database.targetPath;
  const remedy =
    "stop the service, seal a fresh pair from the stopped current database and the target generation's " +
    "runtime closure, and roll back with that pair";
  const sealed = manifest.database.highWater;
  if (sealed === undefined) {
    throw acpError(
      ReasonCode.ROLLBACK_PAIR_STALE_DATABASE,
      `this pair records no database high-water mark, so whether the live database has moved on since it was sealed cannot be known; ${remedy}`,
      { root, databasePath, sealedAt: manifest.createdAt },
    );
  }
  if (sealed.contentFormat !== DATABASE_CONTENT_FORMAT) {
    throw acpError(
      ReasonCode.ROLLBACK_PAIR_STALE_DATABASE,
      "this pair's database high-water mark was recorded under a different database content definition " +
        `than the ${DATABASE_CONTENT_FORMAT} this build measures, so it cannot be compared with the live ` +
        `database and whether the live database has moved on since it was sealed cannot be known; ${remedy}`,
      {
        root,
        databasePath,
        sealedAt: manifest.createdAt,
        sealedContentFormat: sealed.contentFormat ?? "agent-control-plane.database-content/v1 (unlabelled)",
        measuredContentFormat: DATABASE_CONTENT_FORMAT,
      },
    );
  }
  const live = measureDatabaseAt(databasePath);
  if (live === null) return;
  if (live.contentSha256 !== sealed.contentSha256) {
    throw acpError(
      ReasonCode.ROLLBACK_PAIR_STALE_DATABASE,
      `the live database has changed since this pair was sealed, and restoring the sealed image would discard every write made since; ${remedy}`,
      { root, databasePath, sealedAt: manifest.createdAt, sealed, live },
    );
  }
};

/**
 * `assertLiveDatabaseAtSeal`, except that a live database whose content differs from the seal by
 * exactly the migration the owner approved is accepted, and the migration is returned (#1492).
 *
 * A pair is sealed from the stopped database right before an approved schema migration, to be the
 * way back from it. The migration alone changes the content digest and moves no audit row, so the
 * seal check would refuse the one rollback the pair exists for, with nothing written since. Only
 * a content difference is eligible, and only the replay below can excuse it; every other refusal
 * from the check above, and every content difference the replay does not reproduce, stands as it
 * was, with the replay's outcome added to the evidence.
 */
const assertLiveDatabaseAtSealOrApprovedMigration = (
  manifest: RollbackPairManifest,
  root: string,
  sealedImage: string,
): ApprovedMigrationSinceSeal | null => {
  try {
    assertLiveDatabaseAtSeal(manifest, root);
    return null;
  } catch (error) {
    if (
      !isAcpError(error) ||
      error.reasonCode !== ReasonCode.ROLLBACK_PAIR_STALE_DATABASE ||
      error.evidence["live"] === undefined
    ) {
      throw error;
    }
    const replay = replayApprovedMigration(
      manifest.database.highWater!,
      manifest.identity.database.targetPath,
      sealedImage,
    );
    if ("approved" in replay) return replay.approved;
    if (replay.evidence === undefined) throw error;
    throw acpError(error.reasonCode, error.message, { ...error.evidence, migrationReplay: replay.evidence });
  }
};

/** What explained the live database's difference from the seal, for the operator and the audit trail. */
export interface ApprovedMigrationSinceSeal {
  fromVersion: number;
  toVersion: number;
  migrations: readonly string[];
  approvedBy: string;
  approvedAt: string;
  /** The digest, with the migration's own ledger bookkeeping masked, both the replay and the live database produced. */
  replayedContentSha256: string;
}

/**
 * Whether the live database is exactly the sealed image plus the migration the owner approved.
 *
 * The audit high-water mark cannot say so: a migration moves no audit row, and neither does a write
 * to any other table. The content can. So when an applied approval on file names a chain that
 * starts at the sealed version, the sealed image is copied aside, that chain is applied to the copy
 * through the product's own approval and open path, and the copy is compared with the live database
 * under one digest. Equal means the live database holds the seal and the migration and nothing
 * else, so putting the seal back discards nothing. Anything else — no approval, another chain, a
 * replay that fails, a digest that differs by one row — is not explained, and is refused as before.
 *
 * `evidence` is present only when a replay was attempted and did not match.
 */
const replayApprovedMigration = (
  sealed: RollbackPairDatabaseHighWater,
  databasePath: string,
  sealedImage: string,
): { approved: ApprovedMigrationSinceSeal } | { evidence?: Record<string, unknown> } => {
  if (sealed.userVersion >= SCHEMA_VERSION) return {};
  let plan: ReturnType<typeof migrationPlanFrom>;
  try {
    plan = migrationPlanFrom(sealed.userVersion);
  } catch {
    return {};
  }
  const livePath = realpathSync(databasePath);
  const approvals = readRetiredMigrationApprovals(databasePath, sealed.userVersion).filter(
    (approval: MigrationApproval) =>
      approval.toVersion === plan.toVersion &&
      approval.migrations.length === plan.migrations.length &&
      approval.migrations.every((id, index) => id === plan.migrations[index]) &&
      approval.target.path === livePath,
  );
  const approval = approvals.at(-1);
  if (approval === undefined) return {};

  const evidence = (outcome: string, extra: Record<string, unknown> = {}): { evidence: Record<string, unknown> } => ({
    evidence: {
      outcome,
      fromVersion: approval.fromVersion,
      toVersion: approval.toVersion,
      migrations: approval.migrations,
      ...extra,
    },
  });
  const live = measureDatabaseAt(databasePath, { aboveVersion: sealed.userVersion });
  if (live === null || live.userVersion !== approval.toVersion) {
    return evidence("live-database-not-at-the-approved-version", { liveVersion: live?.userVersion ?? null });
  }

  let replayed: string;
  const scratch = mkdtempSync(join(tmpdir(), "acp-rollback-replay-"));
  try {
    const copy = join(scratch, "state.sqlite");
    copyFileSync(sealedImage, copy);
    chmodSync(copy, 0o600);
    approveMigration(copy, "rollback-pair-replay");
    new Db(copy).close();
    const raw = new Database(copy, { fileMustExist: true });
    try {
      replayed = digestDatabaseContent(raw, { aboveVersion: sealed.userVersion });
    } finally {
      raw.close();
    }
  } catch (error) {
    return evidence("replay-failed", { error: error instanceof Error ? error.message : String(error) });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  if (replayed !== live.migrationMaskedSha256) {
    return evidence("replay-did-not-match-the-live-database", {
      replayedContentSha256: replayed,
      liveContentSha256: live.migrationMaskedSha256,
    });
  }
  return {
    approved: {
      fromVersion: approval.fromVersion,
      toVersion: approval.toVersion,
      migrations: approval.migrations,
      approvedBy: approval.approvedBy,
      approvedAt: approval.approvedAt,
      replayedContentSha256: replayed,
    },
  };
};

/**
 * A replacement database image: the converted copy that stands in for the pair's sealed image when
 * the live database is past the pair's schema and the pair's own image cannot be the one installed.
 *
 * The identity chain, each link checked where it is used:
 *  - the image is a `state-admin backup` image with its own manifest (checksum, integrity, version);
 *  - `IMAGE.source.json` records the SHA-256 of the stopped source main file it was converted from
 *    and the image's own SHA-256. The backup manifest is written by code outside this module, so the
 *    record is a sidecar rather than a manifest field;
 *  - the live database must still hash to that source and be quiescent (no lock holder, no
 *    `-journal`, an empty or absent `-wal`), so no write lies between the source and now;
 *  - the unchanged replay shows the image is the live database minus the approved migration;
 *  - the bytes installed are the staged bytes that were validated.
 */
export interface ReplacementDatabaseBinding {
  /** SHA-256 of the private copy that passed validation. Everything later is compared with it. */
  imageSha256: string;
  /** SHA-256 of the stopped source main file the image was converted from, as the sidecar records it. */
  sourceMainSha256: string;
  /** The mark of the image itself, standing in for the pair's sealed mark. */
  highWater: RollbackPairDatabaseHighWater;
}

export const replacementSourcePath = (image: string): string => `${image}.source.json`;

const readReplacementSource = (sidecar: string): { sourceMainSha256: string; imageSha256: string } => {
  const stat = lstatSync(sidecar, { throwIfNoEntry: false });
  if (stat === undefined || !stat.isFile() || stat.isSymbolicLink()) {
    throw acpError(
      ReasonCode.INTERNAL_ERROR,
      "the replacement database has no regular source record beside it, so what it was converted from cannot be shown",
      { sidecar },
    );
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(readFileSync(sidecar, "utf8")) as Record<string, unknown>;
  } catch {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the replacement database's source record is unreadable", { sidecar });
  }
  if (
    parsed["format"] !== REPLACEMENT_SOURCE_FORMAT ||
    typeof parsed["sourceMainSha256"] !== "string" ||
    !DIGEST.test(parsed["sourceMainSha256"]) ||
    typeof parsed["imageSha256"] !== "string" ||
    !DIGEST.test(parsed["imageSha256"])
  ) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the replacement database's source record has an invalid shape", { sidecar });
  }
  return { sourceMainSha256: parsed["sourceMainSha256"], imageSha256: parsed["imageSha256"] };
};

/** Copies the image, its backup manifest and its source record into `into`, keeping the image's name. */
const copyReplacementImage = (
  image: string,
  into: string,
  databaseTargetPath: string,
  withSourceRecord = true,
): string => {
  assertAbsolute(image, "the replacement database");
  if (canonical(image) === databaseTargetPath) {
    throw acpError(ReasonCode.INVALID_ARGUMENT, "the replacement database is the live database", { image });
  }
  const copy = join(into, basename(image));
  mkdirSync(into, { recursive: true, mode: 0o700 });
  for (const [what, from, to] of [
    ["image", image, copy],
    ["backup manifest", `${image}.manifest.json`, `${copy}.manifest.json`],
    ...(withSourceRecord
      ? ([["source record", replacementSourcePath(image), replacementSourcePath(copy)]] as const)
      : []),
  ] as const) {
    if (lstatSync(from, { throwIfNoEntry: false }) === undefined) {
      throw acpError(
        what === "image" ? ReasonCode.NOT_FOUND : ReasonCode.INTERNAL_ERROR,
        `the replacement database's ${what} does not exist`,
        { path: from },
      );
    }
    copyPrivateFile(from, to);
  }
  return copy;
};

/** Reads one database's identity-bearing schema and ledger through a private copy. */
const generationShapeOf = (path: string): { applicationId: number; schema: unknown[]; ledger: unknown[] } => {
  const scratch = mkdtempSync(join(tmpdir(), "acp-rollback-generation-"));
  try {
    const copy = join(scratch, "image.sqlite");
    copyFileSync(path, copy);
    const raw = new Database(copy, { fileMustExist: true });
    try {
      const hasLedger =
        (raw.prepare("SELECT count(*) FROM sqlite_schema WHERE type = 'table' AND name = 'schema_migrations'").pluck().get() as number) > 0;
      return {
        applicationId: Number(raw.pragma("application_id", { simple: true })),
        schema: raw.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name, tbl_name").all(),
        ledger: hasLedger ? raw.prepare("SELECT * FROM schema_migrations ORDER BY version, migration_id").all() : [],
      };
    } finally {
      raw.close();
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

/**
 * The replacement is the pair's own v-N generation, not any database that happens to be at N: its
 * schema version is the pair's, and its `application_id`, every `sqlite_schema` row and every
 * `schema_migrations` row equal the pair's sealed image. A converted copy that still carries a newer
 * generation's trigger, or a fresh database at the same version (its ledger timestamps differ), is
 * not the way back to the generation the pair names.
 */
const assertReplacementAtSealedGeneration = (
  pairImage: string,
  replacementImage: string,
  replacementSchemaVersion: number,
  identity: RollbackPairIdentity,
  expectedSchemaVersion: number,
): void => {
  if (replacementSchemaVersion !== identity.schemaVersion || replacementSchemaVersion !== expectedSchemaVersion) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the replacement database is not at the schema version the pair is sealed at", {
      sealed: identity.schemaVersion,
      expected: expectedSchemaVersion,
      found: replacementSchemaVersion,
    });
  }
  const sealed = generationShapeOf(pairImage);
  const replacement = generationShapeOf(replacementImage);
  for (const [what, same] of [
    ["application_id", sealed.applicationId === replacement.applicationId],
    ["sqlite_schema rows", JSON.stringify(sealed.schema) === JSON.stringify(replacement.schema)],
    ["schema_migrations rows", JSON.stringify(sealed.ledger) === JSON.stringify(replacement.ledger)],
  ] as const) {
    if (!same) {
      throw acpError(
        ReasonCode.INTERNAL_ERROR,
        `the replacement database's ${what} are not the sealed generation's, so it is not the way back to the pair's generation`,
        { differs: what },
      );
    }
  }
};

/**
 * Whether nothing can be writing the live database: no holder of the state lock that is not proven
 * gone, no hot `-journal`, and a `-wal` that is absent or empty. Fails closed on a lock it cannot read.
 */
const assertLiveDatabaseQuiescent = (databasePath: string): void => {
  const refuse = (why: string, evidence: Record<string, unknown> = {}): never => {
    throw acpError(
      ReasonCode.ROLLBACK_PAIR_STALE_DATABASE,
      `the live database is not quiescent (${why}), so it cannot be shown to be the replacement's source; stop the service and try again`,
      { databasePath, ...evidence },
    );
  };
  const lockPath = join(dirname(databasePath), "agentcpd.lock");
  const standing = lstatSync(lockPath, { throwIfNoEntry: false });
  if (standing !== undefined) {
    const holder = standing.isDirectory() || standing.isFile() ? new SingleInstanceLock(lockPath).read() : null;
    if (holder === null) refuse("the state lock cannot be read", { lockPath });
    else if (!holderProvenGone(holder)) refuse("a daemon holds the state lock", { lockPath, pid: holder.pid });
  }
  if (lstatSync(`${databasePath}-journal`, { throwIfNoEntry: false }) !== undefined) {
    refuse("a -journal is present");
  }
  const wal = lstatSync(`${databasePath}-wal`, { throwIfNoEntry: false });
  if (wal !== undefined && (!wal.isFile() || wal.size !== 0)) refuse("the -wal is not empty");
};

/** The live main file is, byte for byte, the stopped source the replacement was converted from. */
const assertLiveDatabaseIsReplacementSource = (databasePath: string, sourceMainSha256: string): void => {
  assertLiveDatabaseQuiescent(databasePath);
  const stat = lstatSync(databasePath, { bigint: true, throwIfNoEntry: false });
  if (stat === undefined || !stat.isFile()) {
    throw acpError(
      ReasonCode.ROLLBACK_PAIR_STALE_DATABASE,
      "there is no live database file to show is the replacement's source",
      { databasePath },
    );
  }
  const actual = hashFile(databasePath);
  const after = lstatSync(databasePath, { bigint: true, throwIfNoEntry: false });
  if (after === undefined || `${after.ino}:${after.size}:${after.mtimeNs}` !== `${stat.ino}:${stat.size}:${stat.mtimeNs}`) {
    throw acpError(
      ReasonCode.ROLLBACK_PAIR_STALE_DATABASE,
      "the live database changed while it was being hashed, so something is still writing it",
      { databasePath },
    );
  }
  if (actual !== sourceMainSha256) {
    throw acpError(
      ReasonCode.ROLLBACK_PAIR_STALE_DATABASE,
      "the live database is not the source file the replacement was converted from, so installing the replacement would discard what the live database holds",
      { databasePath, expected: sourceMainSha256, actual },
    );
  }
};

/** What the image itself shows, with no source record involved: it is sound, and it is the pair's generation. */
const inspectReplacementCopy = (
  validated: ValidatedRollbackPair,
  expectation: RollbackPairExpectation,
  copy: string,
): { imageSha256: string; highWater: RollbackPairDatabaseHighWater } => {
  const backup = validateBackup(copy, { assertSchemaInvariants: false });
  assertReplacementAtSealedGeneration(
    validated.databasePath,
    copy,
    backup.schemaVersion,
    validated.manifest.identity,
    expectation.schemaVersion,
  );
  const measured = measureDatabaseAt(copy)!;
  return {
    imageSha256: hashFile(copy),
    highWater: {
      contentFormat: measured.contentFormat,
      contentSha256: measured.contentSha256,
      userVersion: measured.userVersion,
      auditEventId: measured.auditEventId,
    },
  };
};

/** Checks one private copy of a replacement image and binds it to its source record. */
const bindReplacementCopy = (
  validated: ValidatedRollbackPair,
  expectation: RollbackPairExpectation,
  copy: string,
): ReplacementDatabaseBinding => {
  const record = readReplacementSource(replacementSourcePath(copy));
  const inspected = inspectReplacementCopy(validated, expectation, copy);
  if (inspected.imageSha256 !== record.imageSha256) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the replacement database is not the image its source record names", {
      expected: record.imageSha256,
      actual: inspected.imageSha256,
    });
  }
  return { imageSha256: inspected.imageSha256, sourceMainSha256: record.sourceMainSha256, highWater: inspected.highWater };
};

const withReplacementHighWater = (
  manifest: RollbackPairManifest,
  binding: ReplacementDatabaseBinding,
): RollbackPairManifest => ({ ...manifest, database: { ...manifest.database, highWater: binding.highWater } });

/**
 * The pair's OWN high-water mark, checked as it is without the flag, before the replacement's mark
 * stands in for it: a pair that records none, or one recorded under another content definition, is
 * refused here exactly as it is refused without `--replacement-database`. A content difference from
 * the live database is the expected case for a replacement and is not an error here.
 */
const assertPairMarkAllowsReplacement = (manifest: RollbackPairManifest, root: string): void => {
  try {
    assertLiveDatabaseAtSeal(manifest, root);
  } catch (error) {
    if (
      isAcpError(error) &&
      error.reasonCode === ReasonCode.ROLLBACK_PAIR_STALE_DATABASE &&
      error.evidence["live"] !== undefined
    ) {
      return;
    }
    throw error;
  }
};

/**
 * `assertLiveDatabaseAtSealOrApprovedMigration`, unchanged, run against the replacement image — and
 * then the source link. The replay refusal keeps its evidence; the source check only adds to it.
 *
 * The flag is for exactly one case: a live database past the pair's generation by an approved
 * migration. So it never loosens what STALE refuses without it. The pair's own mark is checked first,
 * and the check must have gone through the approved-migration replay; a replacement that merely
 * equals the live database (a same-version write with no migration) is refused as it is without the
 * flag.
 */
const assertLiveDatabaseAtReplacement = (
  manifest: RollbackPairManifest,
  root: string,
  replacementImage: string,
  binding: ReplacementDatabaseBinding,
): ApprovedMigrationSinceSeal => {
  assertPairMarkAllowsReplacement(manifest, root);
  const approved = assertLiveDatabaseAtSealOrApprovedMigration(
    withReplacementHighWater(manifest, binding),
    root,
    replacementImage,
  );
  if (approved === null) {
    throw acpError(
      ReasonCode.ROLLBACK_PAIR_STALE_DATABASE,
      "a replacement database is accepted only for a live database that is past the pair's generation by an " +
        "approved migration, and this one is not; restore the pair without --replacement-database, or seal a fresh " +
        "pair from the stopped current database",
      { databasePath: manifest.identity.database.targetPath, root },
    );
  }
  assertLiveDatabaseIsReplacementSource(manifest.identity.database.targetPath, binding.sourceMainSha256);
  return approved;
};

/**
 * Writes `IMAGE.source.json`, the record `--replacement-database` requires, after showing what it
 * says. The source is the stopped live database; the image is the converted copy made from it.
 *
 *  1. the source is quiescent (no lock holder, no `-journal`, an empty or absent `-wal`);
 *  2. the image is sound and is the pair's generation, as validate requires;
 *  3. the unchanged replay, run with this pair and its approved migration, shows the image is
 *     exactly the source minus that migration — so the image does derive from this source;
 *  4. the source main file is hashed, and it is the same file before and after the replay.
 *
 * Only then are both hashes written (mode 0600, never over an existing record). A record is thus a
 * statement the coordinator checked, not whatever its writer chose to hash.
 */
export const recordReplacementSource = (
  pairRoot: string,
  expectation: RollbackPairExpectation,
  source: string,
  image: string,
): { sidecar: string; sourceMainSha256: string; imageSha256: string } => {
  const validated = validateSealedPair(pairRoot, expectation);
  const target = validated.manifest.identity.database.targetPath;
  assertAbsolute(source, "the replacement source database");
  if (canonical(source) !== target) {
    throw acpError(
      ReasonCode.INVALID_ARGUMENT,
      "the replacement source must be the live database the pair is for: the approved migration is recorded against it",
      { source, expected: target },
    );
  }
  const sidecar = replacementSourcePath(image);
  assertAbsolute(image, "the replacement database");
  if (lstatSync(sidecar, { throwIfNoEntry: false }) !== undefined) {
    throw acpError(ReasonCode.INVALID_ARGUMENT, "a source record already exists beside this image; remove it to record again", {
      sidecar,
    });
  }
  const scratch = mkdtempSync(join(tmpdir(), "acp-rollback-record-"));
  try {
    const copy = copyReplacementImage(image, scratch, target, false);
    assertLiveDatabaseQuiescent(target);
    const before = hashFile(target);
    const inspected = inspectReplacementCopy(validated, expectation, copy);
    const binding: ReplacementDatabaseBinding = {
      imageSha256: inspected.imageSha256,
      sourceMainSha256: before,
      highWater: inspected.highWater,
    };
    assertPairMarkAllowsReplacement(validated.manifest, validated.root);
    const approved = assertLiveDatabaseAtSealOrApprovedMigration(
      withReplacementHighWater(validated.manifest, binding),
      validated.root,
      copy,
    );
    if (approved === null) {
      throw acpError(
        ReasonCode.ROLLBACK_PAIR_STALE_DATABASE,
        "the image is not the source minus an approved migration, so no record of it is written",
        { databasePath: target },
      );
    }
    assertLiveDatabaseIsReplacementSource(target, before);
    const temporary = `${sidecar}.tmp-${process.pid}-${randomUUID()}`;
    writeFileSync(
      temporary,
      `${JSON.stringify({ format: REPLACEMENT_SOURCE_FORMAT, sourceMainSha256: before, imageSha256: inspected.imageSha256 }, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600, flag: "wx" },
    );
    chmodSync(temporary, 0o600);
    renameSync(temporary, sidecar);
    return { sidecar, sourceMainSha256: before, imageSha256: inspected.imageSha256 };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

/**
 * Seals one pair, published atomically.
 *
 * Everything is built inside an owner-only staging directory beside the destination and validated
 * canonically there; only then is it renamed into place. A sequential write into the final UUID
 * root would leave a half-built pair under a name that looks approved if anything failed partway,
 * and the moment a rollback can find that name it can try to use it.
 */
export const sealRollbackPair = async (
  pairsRoot: string,
  sources: RollbackPairSources,
  pairId: string = randomUUID(),
): Promise<SealedRollbackPair> => {
  assertAbsolute(pairsRoot, "the rollback pair root");
  if (!PAIR_ID.test(pairId)) {
    throw acpError(ReasonCode.INVALID_ARGUMENT, "a rollback pair is named by a UUID", { pairId });
  }
  for (const [what, value] of [
    ["the install runtime root", sources.install.runtimeRoot],
    ["the install plist path", sources.install.plistPath],
    ["the install launcher path", sources.install.launcherPath],
    ["the install working directory", sources.install.workingDirectory],
  ] as const) {
    assertAbsolute(value, what);
  }
  // Canonical from here on. The installer resolves its app root with `cd -P` before it compares,
  // and a deployment reached through a link — `/var` -> `/private/var` on macOS, every time —
  // would otherwise seal one spelling and be validated against the other. The same mistake, in
  // the same direction, as handing an entrypoint its unresolved path.
  const install = {
    runtimeRoot: canonical(sources.install.runtimeRoot),
    plistPath: canonical(sources.install.plistPath),
    launcherPath: canonical(sources.install.launcherPath),
    workingDirectory: canonical(sources.install.workingDirectory),
  };
  const root = join(pairsRoot, pairId);
  if (basename(sources.launchd.plistPath) === basename(sources.launchd.launcherPath)) {
    throw acpError(ReasonCode.INVALID_ARGUMENT, "the plist and launcher cannot share a basename inside one pair", {
      plistPath: sources.launchd.plistPath,
      launcherPath: sources.launchd.launcherPath,
    });
  }

  // Owner-only, hidden, and beside the destination so the rename that publishes it is atomic
  // rather than a cross-device copy. Only this directory is ever removed on failure.
  mkdirSync(pairsRoot, { recursive: true, mode: 0o700 });
  const stageName = `.staging-${pairId}-${process.pid}-${randomUUID()}`;
  const stage = join(pairsRoot, stageName);
  mkdirSync(stage, { mode: 0o700 });
  chmodSync(stage, 0o700);
  const building = join(stage, pairId);

  // Publication and cleanup are anchored on held descriptors and inode identity, not pathnames.
  // `existsSync(root)` then `renameSync` was a check and a use with a gap between them, and the
  // gap is where a foreign directory takes the final name; a pathname-only cleanup then removes
  // whatever is under the stage name when it runs, which after a swap is somebody else's tree.
  const rollbackFs = RollbackFilesystem.load();
  const pairsParent = rollbackFs.openParent(pairsRoot);
  const stageIdentity = rollbackFs.stat(pairsParent, stageName);
  if (stageIdentity === null || stageIdentity.type !== "dir") {
    rollbackFs.dispose();
    throw acpError(ReasonCode.STATE_PATH_INSECURE, "the staging directory vanished as it was created", {
      stage,
    });
  }

  try {
    mkdirSync(building, { mode: 0o700 });
    chmodSync(building, 0o700);

    const databaseMember = `database/${basename(sources.databasePath)}`;
    const sealedDatabase = join(building, databaseMember);
    mkdirSync(join(building, "database"), { mode: 0o700 });
    // The supported path, not a file copy. SQLite in WAL mode commits into a side file, so the
    // bytes of the main file are older than the last commit until something checkpoints them;
    // `cp` yields a database that opens cleanly and is silently missing writes. `backupDatabase`
    // reads through SQLite's own backup API and writes the manifest a copy cannot produce.
    if (sources.databaseImage === undefined) {
      await backupDatabase(sources.databasePath, sealedDatabase);
    } else {
      if (!isAbsolute(sources.databaseImage) || basename(sources.databaseImage) !== basename(sources.databasePath)) {
        throw acpError(ReasonCode.INVALID_ARGUMENT, "a database image is an absolute path named as the database it was taken of", {
          databaseImage: sources.databaseImage,
          databasePath: sources.databasePath,
        });
      }
      copyPrivateFile(sources.databaseImage, sealedDatabase);
      copyPrivateFile(`${sources.databaseImage}.manifest.json`, `${sealedDatabase}.manifest.json`);
    }
    const backupManifestMember = `${databaseMember}.manifest.json`;

    copyPrivateTree(sources.runtimeRoot, join(building, "runtime"));
    const plistMember = `launchd/${basename(sources.launchd.plistPath)}`;
    const launcherMember = `launchd/${basename(sources.launchd.launcherPath)}`;
    copyPrivateFile(sources.launchd.plistPath, join(building, plistMember));
    copyPrivateFile(sources.launchd.launcherPath, join(building, launcherMember));

    const sealedManifest = validateBackup(sealedDatabase, { assertSchemaInvariants: false });
    if (sealedManifest.source === undefined) {
      throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed backup records no database it was taken from", {
        databasePath: sources.databasePath,
      });
    }
    // An image the caller supplied is someone's backup until its manifest says whose: this database's, or refused.
    if (!isSameTarget(sealedManifest.source, targetIdentityOf(sources.databasePath))) {
      throw acpError(ReasonCode.INVALID_ARGUMENT, "the database image is not an image of the database being sealed", {
        databasePath: sources.databasePath,
        ...(sources.databaseImage === undefined ? {} : { databaseImage: sources.databaseImage }),
      });
    }
    // Measured from the image, not the source: the image is what a rollback installs, and a source
    // still being written has already moved past it. Before the inventory is taken, so nothing this
    // reads can change a member after its digest is recorded.
    const highWater = measureDatabaseAt(sealedDatabase)!;
    const entrypointMember = `runtime/${sources.entrypoint}`;
    const stateAdminMember = `runtime/${sources.stateAdmin}`;
    const nodeMember = `runtime/${sources.nodeExecutable}`;
    const nodeStat = lstatSync(join(building, nodeMember));
    if ((nodeStat.mode & 0o111) === 0) {
      throw acpError(ReasonCode.STATE_PATH_INSECURE, "the sealed Node executable has no execute bit", {
        member: nodeMember,
        mode: (nodeStat.mode & 0o7777).toString(8),
      });
    }
    assertClosureIsSelfContained(join(building, "runtime"));
    const identity: RollbackPairIdentity = {
      schemaVersion: sealedManifest.schemaVersion,
      database: { targetPath: sealedManifest.source.path },
      runtime: {
        nodeExecutable: sources.nodeExecutable,
        nodeVersion: sources.nodeVersion,
        entrypoint: sources.entrypoint,
        entrypointSha256: hashFile(join(building, entrypointMember)),
        stateAdmin: sources.stateAdmin,
        stateAdminSha256: hashFile(join(building, stateAdminMember)),
        installRoot: install.runtimeRoot,
      },
      service: {
        label: sources.launchd.label,
        generation: sources.launchd.generation,
        plist: plistMember,
        launcher: launcherMember,
        plistDestination: install.plistPath,
        launcherDestination: install.launcherPath,
        workingDirectory: install.workingDirectory,
      },
    };
    assertGenerationBindings(
      identity,
      readFileSync(join(building, plistMember), "utf8"),
      readFileSync(join(building, launcherMember), "utf8"),
      building,
    );

    const tree = walkTree(building);
    const manifest: RollbackPairManifest = {
      format: ROLLBACK_PAIR_FORMAT,
      pairId,
      createdAt: new Date().toISOString(),
      database: { member: databaseMember, manifestMember: backupManifestMember, highWater },
      identity,
      directories: [...tree.directories]
        .sort()
        .map((directory) => ({ path: directory, mode: lstatSync(join(building, directory)).mode & 0o7777 })),
      inventory: tree.files.sort().map((member) => ({
        path: member,
        sha256: hashFile(join(building, member)),
        bytes: lstatSync(join(building, member)).size,
        mode: lstatSync(join(building, member)).mode & 0o7777,
      })),
    };
    writeFileSync(join(building, ROLLBACK_PAIR_MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, {
      encoding: "utf8",
      mode: PRIVATE_FILE_MODE,
    });

    const indexed = walkTree(building).files.filter((member) => member !== ROLLBACK_PAIR_INDEX_FILE);
    const index = renderIndex(building, indexed);
    writeFileSync(join(building, ROLLBACK_PAIR_INDEX_FILE), index, {
      encoding: "utf8",
      mode: PRIVATE_FILE_MODE,
    });
    const indexDigest = hashBytes(Buffer.from(index, "utf8"));

    // Canonically validated where it was built, under the rules a rollback will apply, so a pair
    // that could never be used never becomes visible under an approved-looking name. Not against
    // the live database: a source still being written has moved past the image already, and that
    // makes the pair stale at use, not malformed at seal.
    validateSealedPair(building, {
      pairId,
      indexDigest,
      databaseTargetPath: identity.database.targetPath,
      serviceLabel: identity.service.label,
      workingDirectory: identity.service.workingDirectory,
      runtimeRoot: identity.runtime.installRoot,
      schemaVersion: identity.schemaVersion,
      serviceGeneration: identity.service.generation,
      nodeVersion: identity.runtime.nodeVersion,
    });

    // One syscall decides both that the name was free and that it is now ours. A pair id already
    // taken — by a real pair or by a foreign empty directory that appeared a moment ago — is an
    // EEXIST refusal, never an overwrite of what is there.
    const stageParent = rollbackFs.openParent(stage);
    try {
      rollbackFs.renameExclusive(stageParent, pairId, pairsParent, pairId);
    } finally {
      rollbackFs.closeParent(stageParent);
    }
    return { pairId, root: realpathSync(root), indexPath: join(root, ROLLBACK_PAIR_INDEX_FILE), indexDigest, manifest };
  } finally {
    // Only the exact directory this call created, identified by the inode it had when it was
    // created. If the stage was replaced in the meantime this refuses and leaves the intruder
    // alone rather than deleting it on somebody else's behalf.
    try {
      rollbackFs.removeOwned(pairsParent, stageName, stageIdentity.dev, stageIdentity.ino);
    } catch {
      /* A cleanup that refuses must not replace the reason the seal failed. The stage is
         owner-private and named as a dotfile; leaving it is the safe half of this trade. */
    }
    rollbackFs.dispose();
  }
};

interface IndexEntry {
  path: string;
  sha256: string;
}

const parseIndex = (text: string, root: string): IndexEntry[] => {
  const lines = text.split("\n");
  if (lines.at(-1) !== "") {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed pair index is not newline-terminated", { root });
  }
  return lines.slice(0, -1).map((line) => {
    const match = INDEX_LINE.exec(line);
    if (!match?.[1] || !match[2]) {
      throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed pair index has an unreadable line", { root, line });
    }
    return { sha256: `sha256:${match[1]}`, path: match[2] };
  });
};

/** Absent is a legacy pair, refused at use; present and malformed is not a pair at all. */
const isHighWater = (value: unknown): value is RollbackPairDatabaseHighWater => {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<RollbackPairDatabaseHighWater>;
  return (
    // Absent is a v1 mark and a label naming another definition is a mark this build cannot
    // compare; both are refused at use. A label that is not a label at all is not a mark.
    (candidate.contentFormat === undefined ||
      (typeof candidate.contentFormat === "string" && candidate.contentFormat.length > 0)) &&
    typeof candidate.contentSha256 === "string" &&
    DIGEST.test(candidate.contentSha256) &&
    Number.isInteger(candidate.userVersion) &&
    (candidate.auditEventId === null || Number.isSafeInteger(candidate.auditEventId))
  );
};

const readPairManifest = (path: string, root: string): RollbackPairManifest => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (error) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed pair manifest is unreadable", {
      root,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  const candidate = parsed as Partial<RollbackPairManifest>;
  const runtime = candidate.identity?.runtime;
  const service = candidate.identity?.service;
  if (
    candidate.format !== ROLLBACK_PAIR_FORMAT ||
    typeof candidate.pairId !== "string" ||
    typeof candidate.createdAt !== "string" ||
    typeof candidate.database?.member !== "string" ||
    typeof candidate.database?.manifestMember !== "string" ||
    (candidate.database.highWater !== undefined && !isHighWater(candidate.database.highWater)) ||
    !Number.isInteger(candidate.identity?.schemaVersion) ||
    typeof candidate.identity?.database?.targetPath !== "string" ||
    candidate.identity.database.targetPath.length === 0 ||
    typeof runtime?.nodeExecutable !== "string" ||
    typeof runtime.nodeVersion !== "string" ||
    typeof runtime.entrypoint !== "string" ||
    typeof runtime.entrypointSha256 !== "string" ||
    typeof runtime.stateAdmin !== "string" ||
    typeof runtime.stateAdminSha256 !== "string" ||
    typeof runtime.installRoot !== "string" ||
    typeof service?.label !== "string" ||
    service.label.length === 0 ||
    typeof service.generation !== "string" ||
    service.generation.length === 0 ||
    typeof service.plist !== "string" ||
    typeof service.launcher !== "string" ||
    typeof service.plistDestination !== "string" ||
    typeof service.launcherDestination !== "string" ||
    typeof service.workingDirectory !== "string" ||
    !Array.isArray(candidate.directories) ||
    candidate.directories.some(
      (entry) => typeof entry?.path !== "string" || !Number.isInteger(entry.mode),
    ) ||
    !Array.isArray(candidate.inventory) ||
    candidate.inventory.some(
      (member) =>
        typeof member?.path !== "string" ||
        typeof member.sha256 !== "string" ||
        !DIGEST.test(member.sha256) ||
        !Number.isInteger(member.bytes) ||
        !Number.isInteger(member.mode),
    )
  ) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed pair manifest has an invalid shape", { root });
  }
  return candidate as RollbackPairManifest;
};

export interface ValidatedRollbackPair {
  pairId: string;
  root: string;
  manifest: RollbackPairManifest;
  databasePath: string;
  plistPath: string;
  launcherPath: string;
  runtimeRoot: string;
  entrypointPath: string;
  stateAdminPath: string;
  /** Present when the live database differs from the seal only by the approved migration it was sealed for. */
  approvedMigration?: ApprovedMigrationSinceSeal;
  /** Present when a replacement database stood in for the pair's image in the live-database checks. */
  replacement?: ReplacementDatabaseBinding;
}

/**
 * Proves a named pair is the exact sealed artifact the approver retained a digest for, that it is
 * for this database, this service and this app root, and that it is internally whole.
 *
 * Mutates nothing, creates nothing, and changes no mode — a refusal has to be free, because the
 * commonest reason to run it is to find out whether a rollback is possible at all.
 *
 * This half asks only about the pair. `sealRollbackPair` runs it on the pair it is building, where
 * the live database is the seal's own source and may legitimately have moved on already;
 * `validateRollbackPair` is this plus the live database.
 */
const validateSealedPair = (
  pairRoot: string,
  expectation: RollbackPairExpectation,
): ValidatedRollbackPair => {
  assertAbsolute(pairRoot, "the sealed pair root");
  if (!PAIR_ID.test(expectation.pairId)) {
    throw acpError(ReasonCode.INVALID_ARGUMENT, "a rollback pair is named by a UUID", {
      pairId: expectation.pairId,
    });
  }
  if (!DIGEST.test(expectation.indexDigest)) {
    throw acpError(ReasonCode.INVALID_ARGUMENT, "the retained index digest must be sha256:<hex>", {
      indexDigest: expectation.indexDigest,
    });
  }
  for (const [what, value] of [
    ["the intended database target", expectation.databaseTargetPath],
    ["the app root", expectation.workingDirectory],
  ] as const) {
    assertAbsolute(value, what);
  }
  if (expectation.serviceLabel.length === 0) {
    throw acpError(ReasonCode.INVALID_ARGUMENT, "the intended service label must be stated", {});
  }
  if (!existsSync(pairRoot)) {
    throw acpError(ReasonCode.NOT_FOUND, "no sealed rollback pair at this path", { pairRoot });
  }
  const rootStat = lstatSync(pairRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw acpError(ReasonCode.STATE_PATH_INSECURE, "the sealed pair root must be a direct directory", { pairRoot });
  }
  const root = realpathSync(pairRoot);
  if (basename(root) !== expectation.pairId) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed pair directory is not named by the requested id", {
      root,
      pairId: expectation.pairId,
    });
  }

  // The externally retained digest, first, because everything below is read out of files this
  // digest is the only evidence about.
  // The index is held to every rule a member is held to. It is the file the whole chain hangs
  // from, and for a while it was the one file exempt from the checks it makes possible: a
  // hard-linked or link-reached index can be rewritten by whoever holds the other name, and then
  // every digest below is measured against text an outsider chose.
  const containedIn = `${root}${sep}`;
  const indexPath = join(root, ROLLBACK_PAIR_INDEX_FILE);
  const indexStat = lstatSync(indexPath);
  if (!indexStat.isFile() || indexStat.isSymbolicLink()) {
    throw acpError(ReasonCode.STATE_PATH_INSECURE, "the sealed pair index must be a regular, non-symlink file", {
      indexPath,
    });
  }
  if (indexStat.nlink !== 1) {
    throw acpError(ReasonCode.STATE_PATH_INSECURE, "the sealed pair index is hard-linked from outside the pair", {
      indexPath,
      links: indexStat.nlink,
    });
  }
  const resolvedIndexPath = realpathSync(indexPath);
  if (!resolvedIndexPath.startsWith(containedIn)) {
    throw acpError(ReasonCode.STATE_PATH_INSECURE, "the sealed pair index escapes the sealed pair root once resolved", {
      indexPath,
      resolved: resolvedIndexPath,
    });
  }
  const indexIdentity = `${indexStat.dev}:${indexStat.ino}`;
  const indexBytes = readFileSync(resolvedIndexPath);
  const indexDigest = hashBytes(indexBytes);
  if (indexDigest !== expectation.indexDigest) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed pair index digest does not match the one retained outside it", {
      root,
      expected: expectation.indexDigest,
      actual: indexDigest,
    });
  }

  const entries = parseIndex(indexBytes.toString("utf8"), root);
  const entryPaths = entries.map((entry) => entry.path);
  // Counted before any set is built. A duplicated line and a missing one collapse to the same
  // set, and a comparison made after the collapse cannot tell them apart.
  const uniqueEntryPaths = new Set(entryPaths);
  if (uniqueEntryPaths.size !== entryPaths.length) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed pair index names the same member twice", {
      root,
      named: entryPaths.length,
      distinct: uniqueEntryPaths.size,
    });
  }
  if (uniqueEntryPaths.has(ROLLBACK_PAIR_INDEX_FILE)) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed pair index cannot cover itself", { root });
  }
  if (!uniqueEntryPaths.has(ROLLBACK_PAIR_MANIFEST_FILE)) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed pair index does not cover the pair manifest", { root });
  }
  for (const member of entryPaths) {
    if (!isMemberPath(member)) {
      throw acpError(ReasonCode.STATE_PATH_INSECURE, "a sealed pair member path is not a plain relative path", {
        root,
        member,
      });
    }
  }

  // Every member is a regular, unaliased, non-symlink file, and the path that gets *opened* — the
  // resolved one — is inside this pair. The unresolved string is never used again below.
  const contained = containedIn;
  const resolvedByMember = new Map<string, string>();
  const identityByMember = new Map<string, string>();
  const sizeByMember = new Map<string, number>();
  const modeByMember = new Map<string, number>();
  for (const entry of entries) {
    const declared = join(root, entry.path);
    let stat;
    try {
      stat = lstatSync(declared);
    } catch {
      throw acpError(ReasonCode.NOT_FOUND, "the sealed pair index names a member that is not present", {
        root,
        member: entry.path,
      });
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw acpError(ReasonCode.STATE_PATH_INSECURE, "a sealed pair member must be a regular, non-symlink file", {
        root,
        member: entry.path,
      });
    }
    // A hard link is a second name for the same inode, outside the pair and not covered by it.
    // Whoever holds the other name can rewrite these bytes after this validation and before the
    // install, and no digest taken here would notice.
    if (stat.nlink !== 1) {
      throw acpError(ReasonCode.STATE_PATH_INSECURE, "a sealed pair member is hard-linked from outside the pair", {
        root,
        member: entry.path,
        links: stat.nlink,
      });
    }
    const resolved = realpathSync(declared);
    if (!resolved.startsWith(contained)) {
      throw acpError(ReasonCode.STATE_PATH_INSECURE, "a sealed pair member escapes the sealed pair root once resolved", {
        root,
        member: entry.path,
        resolved,
      });
    }
    const actual = hashFile(resolved);
    if (actual !== entry.sha256) {
      throw acpError(ReasonCode.INTERNAL_ERROR, "a sealed pair member does not match the digest the index gives it", {
        root,
        member: entry.path,
        expected: entry.sha256,
        actual,
      });
    }
    resolvedByMember.set(entry.path, resolved);
    identityByMember.set(entry.path, `${stat.dev}:${stat.ino}`);
    sizeByMember.set(entry.path, stat.size);
    modeByMember.set(entry.path, stat.mode & 0o7777);
  }

  // Nothing extra, and no empty directory hiding between the named members.
  const tree = walkTree(root);
  const vouched = [...entryPaths, ROLLBACK_PAIR_INDEX_FILE];
  if (tree.files.length !== vouched.length) {
    const vouchedSet = new Set(vouched);
    throw acpError(ReasonCode.INTERNAL_ERROR, "a file is present that nothing in the sealed pair vouches for", {
      root,
      extra: tree.files.filter((member) => !vouchedSet.has(member)),
      missing: vouched.filter((member) => !tree.files.includes(member)),
    });
  }

  const manifest = readPairManifest(resolvedByMember.get(ROLLBACK_PAIR_MANIFEST_FILE)!, root);
  if (manifest.pairId !== expectation.pairId) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed pair manifest names a different pair", {
      root,
      declared: manifest.pairId,
      requested: expectation.pairId,
    });
  }
  const presentDirectories = [...tree.directories].sort();
  const declaredDirectories = [...manifest.directories].map((entry) => entry.path).sort();
  if (
    presentDirectories.length !== declaredDirectories.length ||
    presentDirectories.some((entry, at) => entry !== declaredDirectories[at])
  ) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed pair contains a directory its manifest does not declare", {
      root,
      present: presentDirectories,
      declared: declaredDirectories,
    });
  }
  for (const directory of manifest.directories) {
    const actual = lstatSync(join(root, directory.path));
    if (!actual.isDirectory() || actual.isSymbolicLink()) {
      throw acpError(ReasonCode.STATE_PATH_INSECURE, "a sealed pair directory is not a direct directory", {
        root,
        directory: directory.path,
      });
    }
    if ((actual.mode & 0o7777) !== directory.mode) {
      throw acpError(ReasonCode.INTERNAL_ERROR, "a sealed pair directory is not at the mode its manifest records", {
        root,
        directory: directory.path,
        declared: directory.mode.toString(8),
        actual: (actual.mode & 0o7777).toString(8),
      });
    }
  }

  const inventoryPaths = manifest.inventory.map((member) => member.path);
  const distinctInventory = new Set(inventoryPaths);
  const indexedInventory = entryPaths.filter((member) => member !== ROLLBACK_PAIR_MANIFEST_FILE);
  if (distinctInventory.size !== inventoryPaths.length || inventoryPaths.length !== indexedInventory.length) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed pair index names a file the inventory does not", {
      root,
      indexed: indexedInventory.length,
      inventoried: inventoryPaths.length,
      distinctInventoried: distinctInventory.size,
    });
  }
  const digestByMember = new Map(entries.map((entry) => [entry.path, entry.sha256]));
  for (const member of manifest.inventory) {
    if (!digestByMember.has(member.path)) {
      throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed pair inventory names a file the index does not", {
        root,
        member: member.path,
      });
    }
    if (digestByMember.get(member.path) !== member.sha256) {
      throw acpError(ReasonCode.INTERNAL_ERROR, "a sealed pair member has two different recorded digests", {
        root,
        member: member.path,
        index: digestByMember.get(member.path),
        inventory: member.sha256,
      });
    }
    if (sizeByMember.get(member.path) !== member.bytes) {
      throw acpError(ReasonCode.INTERNAL_ERROR, "a sealed pair member is not the size its inventory records", {
        root,
        member: member.path,
        declared: member.bytes,
        actual: sizeByMember.get(member.path),
      });
    }
    // A digest says what the bytes are; it says nothing about whether they can run. An executable
    // whose mode drifted to 0600 installs as an inert file and the generation will not start.
    if (modeByMember.get(member.path) !== member.mode) {
      throw acpError(ReasonCode.INTERNAL_ERROR, "a sealed pair member is not at the mode its inventory records", {
        root,
        member: member.path,
        declared: member.mode.toString(8),
        actual: modeByMember.get(member.path)?.toString(8),
      });
    }
    if ((member.mode & 0o022) !== 0) {
      throw acpError(ReasonCode.STATE_PATH_INSECURE, "a sealed pair member is group- or world-writable", {
        root,
        member: member.path,
        mode: member.mode.toString(8),
      });
    }
  }
  for (const member of indexedInventory) {
    if (!distinctInventory.has(member)) {
      throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed pair index names a file the inventory does not", {
        root,
        member,
      });
    }
  }

  // Roles: each named member exists, and no two roles are the same file — by path or by inode.
  const roles = {
    database: manifest.database.member,
    databaseManifest: manifest.database.manifestMember,
    entrypoint: `runtime/${manifest.identity.runtime.entrypoint}`,
    stateAdmin: `runtime/${manifest.identity.runtime.stateAdmin}`,
    nodeExecutable: `runtime/${manifest.identity.runtime.nodeExecutable}`,
    plist: manifest.identity.service.plist,
    launcher: manifest.identity.service.launcher,
  } as const;
  for (const [role, member] of Object.entries(roles)) {
    if (!distinctInventory.has(member)) {
      throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed pair names a member it does not contain", {
        root,
        role,
        member,
      });
    }
  }
  const rolePaths = Object.values(roles);
  if (new Set(rolePaths).size !== rolePaths.length) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "two roles in the sealed pair are the same member", { root, roles });
  }
  // Every role, plus the index and the manifest: no two of them may be the same inode. A pair
  // whose index and manifest are one file, or whose plist is also its launcher, has fewer
  // independent artifacts than it claims to have.
  const roleIdentities = [
    ...rolePaths.map((member) => identityByMember.get(member)!),
    indexIdentity,
    identityByMember.get(ROLLBACK_PAIR_MANIFEST_FILE)!,
  ];
  if (new Set(roleIdentities).size !== roleIdentities.length) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "two roles in the sealed pair are the same file", { root, roles });
  }
  if (basename(roles.plist) === basename(roles.launcher)) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the plist and launcher in the sealed pair share a basename", {
      root,
      plist: roles.plist,
      launcher: roles.launcher,
    });
  }
  if (roles.databaseManifest !== `${roles.database}.manifest.json`) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed pair database manifest is not the one beside its image", {
      root,
      ...roles,
    });
  }
  if (digestByMember.get(roles.entrypoint) !== manifest.identity.runtime.entrypointSha256) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed pair states a runtime entrypoint digest its closure is not at", {
      root,
    });
  }
  if (digestByMember.get(roles.stateAdmin) !== manifest.identity.runtime.stateAdminSha256) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed pair states a state-admin digest its closure is not at", {
      root,
    });
  }
  if (((modeByMember.get(roles.nodeExecutable) ?? 0) & 0o111) === 0) {
    throw acpError(ReasonCode.STATE_PATH_INSECURE, "the sealed Node executable is not executable in this pair", {
      root,
      member: roles.nodeExecutable,
      mode: modeByMember.get(roles.nodeExecutable)?.toString(8),
    });
  }

  const databasePath = resolvedByMember.get(roles.database)!;
  const backupManifest = validateBackup(databasePath, { assertSchemaInvariants: false });
  if (backupManifest.schemaVersion !== manifest.identity.schemaVersion) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed pair states a schema version its image is not at", {
      root,
      declared: manifest.identity.schemaVersion,
      found: backupManifest.schemaVersion,
    });
  }
  if (backupManifest.source?.path !== manifest.identity.database.targetPath) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed pair states a database target its image is not of", {
      root,
      declared: manifest.identity.database.targetPath,
      found: backupManifest.source?.path,
    });
  }

  assertGenerationBindings(
    manifest.identity,
    readFileSync(resolvedByMember.get(roles.plist)!, "utf8"),
    readFileSync(resolvedByMember.get(roles.launcher)!, "utf8"),
    root,
  );

  // Compatibility with the deployment this is about to be applied to. The database target is
  // compared by canonical path only: a restore replaces the inode, so device and inode recorded
  // when the pair was sealed are legitimately different by the time it is used.
  const intendedTarget = canonical(expectation.databaseTargetPath);
  if (manifest.identity.database.targetPath !== intendedTarget) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed pair is a recovery point for a different database", {
      root,
      expected: intendedTarget,
      found: manifest.identity.database.targetPath,
    });
  }
  if (manifest.identity.service.label !== expectation.serviceLabel) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed pair is for a different service label", {
      root,
      expected: expectation.serviceLabel,
      found: manifest.identity.service.label,
    });
  }
  const intendedAppRoot = canonical(expectation.workingDirectory);
  if (manifest.identity.service.workingDirectory !== intendedAppRoot) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed pair installs under a different app root", {
      root,
      expected: intendedAppRoot,
      found: manifest.identity.service.workingDirectory,
    });
  }
  // None of these is optional. An expectation a caller may omit is an expectation that will be
  // omitted, and then a pair for one schema, generation, runtime or install root is applied to
  // another with nothing objecting.
  if (expectation.schemaVersion !== manifest.identity.schemaVersion) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed pair is at a different schema version", {
      root,
      expected: expectation.schemaVersion,
      found: manifest.identity.schemaVersion,
    });
  }
  if (expectation.serviceGeneration !== manifest.identity.service.generation) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed pair states a different service generation", {
      root,
      expected: expectation.serviceGeneration,
      found: manifest.identity.service.generation,
    });
  }
  if (expectation.nodeVersion !== manifest.identity.runtime.nodeVersion) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed pair states a different runtime version", {
      root,
      expected: expectation.nodeVersion,
      found: manifest.identity.runtime.nodeVersion,
    });
  }
  if (canonical(expectation.runtimeRoot) !== manifest.identity.runtime.installRoot) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "the sealed pair installs its runtime somewhere else", {
      root,
      expected: canonical(expectation.runtimeRoot),
      found: manifest.identity.runtime.installRoot,
    });
  }

  return {
    pairId: manifest.pairId,
    root,
    manifest,
    databasePath,
    plistPath: resolvedByMember.get(roles.plist)!,
    launcherPath: resolvedByMember.get(roles.launcher)!,
    runtimeRoot: join(root, "runtime"),
    entrypointPath: resolvedByMember.get(roles.entrypoint)!,
    stateAdminPath: resolvedByMember.get(roles.stateAdmin)!,
  };
};

/**
 * Everything `validateSealedPair` proves about the pair, and then that applying it now would lose
 * no write: the live database is still at the image the pair sealed (SSOT U5).
 *
 * Last, so every structural refusal keeps the reason it had. The live database is read through a
 * private copy in the system temporary directory that is removed before this returns; nothing is
 * created beside the live database, which a read-only open in place would do.
 */
export const validateRollbackPair = (
  pairRoot: string,
  expectation: RollbackPairExpectation,
  options: { replacementDatabase?: string } = {},
): ValidatedRollbackPair => {
  const validated = validateSealedPair(pairRoot, expectation);
  if (options.replacementDatabase === undefined) {
    const approvedMigration = assertLiveDatabaseAtSealOrApprovedMigration(
      validated.manifest,
      validated.root,
      validated.databasePath,
    );
    return approvedMigration === null ? validated : { ...validated, approvedMigration };
  }
  // Private copies in the system temporary directory, removed before this returns: a refusal here
  // must leave the deployment and the caller's directories exactly as found.
  const scratch = mkdtempSync(join(tmpdir(), "acp-rollback-replacement-"));
  try {
    const copy = copyReplacementImage(
      options.replacementDatabase,
      scratch,
      validated.manifest.identity.database.targetPath,
    );
    const replacement = bindReplacementCopy(validated, expectation, copy);
    const approvedMigration = assertLiveDatabaseAtReplacement(validated.manifest, validated.root, copy, replacement);
    return { ...validated, approvedMigration, replacement };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

export interface StagedRollbackPair {
  pairId: string;
  stageRoot: string;
  manifest: RollbackPairManifest;
  databasePath: string;
  plistPath: string;
  launcherPath: string;
  runtimeRoot: string;
  stateAdminPath: string;
  approvedMigration?: ApprovedMigrationSinceSeal;
  /** Present when `databasePath` is a staged replacement image rather than the pair's own. */
  replacement?: ReplacementDatabaseBinding;
}

export interface StageOptions {
  /** A converted copy to install instead of the pair's sealed database image. See `ReplacementDatabaseBinding`. */
  replacementDatabase?: string;
  /**
   * Test-only seam, fired immediately before each member is copied into the stage.
   *
   * The window this exists to measure cannot be reached from outside: it opens when
   * `validateRollbackPair` returns and closes when `copyPrivateFile` reads the member again, both
   * inside this one synchronous call. Without a way to act inside it, the re-verification of every
   * staged copy below would be code nothing can fail — which is exactly what
   * `scripts/verify-guards-are-falsifiable.mjs` recorded about it.
   *
   * It is reachable only by naming `stageRollbackPair` itself. `rollbackToSealedPair` is the
   * entrypoint every production caller uses — including this module's own CLI — and it takes
   * `ApplyOptions`, which has no such field, and calls `stageRollbackPair` with three arguments.
   * So no production path can open this window, whatever it is handed.
   */
  onMember?: (member: RollbackPairMember) => void;
}

/**
 * Validates a pair and then takes its own copy of every member.
 *
 * This is the whole answer to "validated, then something else opened the file". The bytes an
 * apply installs are the bytes hashed here, in this directory, after the copy — not bytes at a
 * path someone was told about. A member swapped between validation and install, or rewritten
 * through a hard-linked alias, changes the pair and not the stage, and the stage is what runs.
 */
export const stageRollbackPair = (
  pairRoot: string,
  expectation: RollbackPairExpectation,
  stageParent: string,
  options: StageOptions = {},
): StagedRollbackPair => {
  assertAbsolute(stageParent, "the stage parent");
  const validated = validateRollbackPair(
    pairRoot,
    expectation,
    options.replacementDatabase === undefined ? {} : { replacementDatabase: options.replacementDatabase },
  );
  mkdirSync(stageParent, { recursive: true, mode: 0o700 });
  const stageRoot = join(stageParent, `.rollback-stage-${validated.pairId}-${process.pid}-${randomUUID()}`);
  mkdirSync(stageRoot, { mode: 0o700 });
  chmodSync(stageRoot, 0o700);
  try {
    const pairMembers = join(stageRoot, "pair");
    // Directories first, every one of them. Copying the inventory alone reproduces only the files,
    // so an empty directory would reach the stage as nothing and the install would be missing it —
    // measured, and invisible to any census that counts files.
    mkdirSync(pairMembers, { recursive: true, mode: 0o700 });
    for (const directory of validated.manifest.directories) {
      mkdirSync(join(pairMembers, directory.path), { recursive: true, mode: 0o700 });
      chmodSync(join(pairMembers, directory.path), directory.mode);
    }
    for (const member of validated.manifest.inventory) {
      options.onMember?.(member);
      copyPrivateFile(join(validated.root, member.path), join(pairMembers, member.path));
    }
    // Re-verified as copies. Hashing the source again would prove nothing about what was copied.
    for (const member of validated.manifest.inventory) {
      const staged = join(pairMembers, member.path);
      const stat = lstatSync(staged);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
        throw acpError(ReasonCode.STATE_PATH_INSECURE, "a staged rollback member is not a private regular file", {
          stageRoot,
          member: member.path,
        });
      }
      const actual = hashFile(staged);
      if (actual !== member.sha256 || stat.size !== member.bytes) {
        throw acpError(ReasonCode.INTERNAL_ERROR, "a rollback member changed between validation and staging", {
          stageRoot,
          member: member.path,
          expected: member.sha256,
          actual,
        });
      }
      // The other half of the same sentence validation says: a digest says what the bytes are, it
      // says nothing about whether they can run. `copyMemberFile` chmods the copy to the *source's
      // current* mode and refuses only group- or world-writable, so a drift to 0600 inside the
      // window above is carried faithfully into the stage and on into the install — an executable
      // that arrives inert, with every digest, size and index agreeing that nothing happened.
      const stagedMode = stat.mode & 0o7777;
      if (stagedMode !== member.mode) {
        throw acpError(ReasonCode.INTERNAL_ERROR, "a staged rollback member is not at the mode its inventory records", {
          stageRoot,
          member: member.path,
          declared: member.mode.toString(8),
          actual: stagedMode.toString(8),
        });
      }
    }
    // The index and the manifest come into the stage too, and the index is then re-verified from
    // the copy against the digest retained outside the pair — not against the pair, and not by
    // trusting the earlier read. Everything installed below is checked against text this stage
    // holds, so a rewrite of the pair's index after validation changes nothing that runs.
    for (const member of [ROLLBACK_PAIR_MANIFEST_FILE, ROLLBACK_PAIR_INDEX_FILE]) {
      copyPrivateFile(join(validated.root, member), join(pairMembers, member));
      const stagedStat = lstatSync(join(pairMembers, member));
      if (!stagedStat.isFile() || stagedStat.isSymbolicLink() || stagedStat.nlink !== 1) {
        throw acpError(ReasonCode.STATE_PATH_INSECURE, "a staged pair artifact is not a private regular file", {
          stageRoot,
          member,
        });
      }
    }
    const stagedIndexBytes = readFileSync(join(pairMembers, ROLLBACK_PAIR_INDEX_FILE));
    const stagedIndexDigest = hashBytes(stagedIndexBytes);
    if (stagedIndexDigest !== expectation.indexDigest) {
      throw acpError(ReasonCode.INTERNAL_ERROR, "the staged index does not match the digest retained outside the pair", {
        stageRoot,
        expected: expectation.indexDigest,
        actual: stagedIndexDigest,
      });
    }
    // And the staged members are measured against the staged index, so the stage is internally
    // whole on its own terms rather than by inheritance from the pair it came from.
    const stagedEntries = parseIndex(stagedIndexBytes.toString("utf8"), stageRoot);
    const stagedDigests = new Map(stagedEntries.map((entry) => [entry.path, entry.sha256]));
    for (const member of validated.manifest.inventory) {
      if (stagedDigests.get(member.path) !== hashFile(join(pairMembers, member.path))) {
        throw acpError(ReasonCode.INTERNAL_ERROR, "a staged member does not match the staged index", {
          stageRoot,
          member: member.path,
        });
      }
    }

    const identity = validated.manifest.identity;
    assertGenerationBindings(
      identity,
      readFileSync(join(pairMembers, identity.service.plist), "utf8"),
      readFileSync(join(pairMembers, identity.service.launcher), "utf8"),
      stageRoot,
    );
    // The staged image has to satisfy the backup contract in its own right, not by inheritance.
    validateBackup(join(pairMembers, validated.manifest.database.member), { assertSchemaInvariants: false });

    // The replacement image, as a copy this stage owns. What validation measured was a private copy
    // made earlier; the copy that is installed has to be those same bytes, with the same source record.
    let stagedReplacement: string | undefined;
    if (options.replacementDatabase !== undefined && validated.replacement !== undefined) {
      stagedReplacement = copyReplacementImage(
        options.replacementDatabase,
        join(stageRoot, "replacement"),
        identity.database.targetPath,
      );
      validateBackup(stagedReplacement, { assertSchemaInvariants: false });
      const stagedSha256 = hashFile(stagedReplacement);
      const stagedRecord = readReplacementSource(replacementSourcePath(stagedReplacement));
      if (
        stagedSha256 !== validated.replacement.imageSha256 ||
        stagedRecord.imageSha256 !== validated.replacement.imageSha256 ||
        stagedRecord.sourceMainSha256 !== validated.replacement.sourceMainSha256
      ) {
        throw acpError(ReasonCode.INTERNAL_ERROR, "the replacement database changed between validation and staging", {
          stageRoot,
          expected: validated.replacement.imageSha256,
          actual: stagedSha256,
        });
      }
    }

    return {
      pairId: validated.pairId,
      stageRoot,
      manifest:
        validated.replacement === undefined
          ? validated.manifest
          : withReplacementHighWater(validated.manifest, validated.replacement),
      ...(validated.replacement === undefined ? {} : { replacement: validated.replacement }),
      databasePath: stagedReplacement ?? join(pairMembers, validated.manifest.database.member),
      plistPath: join(pairMembers, identity.service.plist),
      launcherPath: join(pairMembers, identity.service.launcher),
      runtimeRoot: join(pairMembers, "runtime"),
      stateAdminPath: join(pairMembers, "runtime", identity.runtime.stateAdmin),
      ...(validated.approvedMigration === undefined ? {} : { approvedMigration: validated.approvedMigration }),
    };
  } catch (error) {
    rmSync(stageRoot, { recursive: true, force: true });
    throw error;
  }
};



/**
 * A destination frozen on a held descriptor and an inode, not on a pathname.
 *
 * Verifying `dirname(dest)` and then writing to `dest` walks the directory twice. Renaming the
 * parent between the two, or replacing a component with a symlink, steers the second walk
 * somewhere the first never saw — and every pathname-based re-check agrees, because it walks the
 * new path too. So the parent is held open no-follow for the whole operation and its identity is
 * recorded; before each mutation the pathname is resolved again and required to still name that
 * exact object, and the leaf is required to still be the exact object planned.
 *
 * The remaining limit is stated rather than hidden: the copy itself still goes through the
 * pathname, because creating a file through a held descriptor would need a create-capable
 * `openat` on the primitive's surface and that surface is deliberately five operations wide. What
 * this closes is the steering *window*: a swap is detected immediately before and immediately
 * after each mutation and fails closed, rather than being installed silently.
 */
interface FrozenDestination {
  path: string;
  parent: RollbackParent;
  parentDev: bigint;
  parentIno: bigint;
  name: string;
  /** The leaf as it was at plan time, or null when it was absent. */
  identity: RollbackEntry | null;
}

const freezeDestination = (fs: RollbackFilesystem, path: string, what: string): FrozenDestination => {
  assertAbsolute(path, what);
  const parentPath = dirname(path);
  if (!existsSync(parentPath)) {
    throw acpError(ReasonCode.NOT_FOUND, `${what} has no directory to be installed into`, { path });
  }
  const parent = fs.openParent(parentPath);
  const name = basename(path);
  return { path, parent, parentDev: parent.dev, parentIno: parent.ino, name, identity: fs.stat(parent, name) };
};

/** Refuses unless the pathname still names the held parent and the leaf is still the same object. */
const assertDestinationIntact = (
  fs: RollbackFilesystem,
  destination: FrozenDestination,
  what: string,
): void => {
  const parentPath = dirname(destination.path);
  let live;
  try {
    // `bigint: true` because the default `stat` returns `dev`/`ino` as JavaScript numbers, which
    // are already collided above 53 bits — converting one to BigInt afterwards preserves the
    // collision rather than the identity.
    live = statSync(parentPath, { bigint: true });
  } catch {
    throw acpError(ReasonCode.STATE_PATH_INSECURE, `${what} no longer has the directory it was planned in`, {
      path: destination.path,
    });
  }
  if (BigInt(live.dev) !== destination.parentDev || BigInt(live.ino) !== destination.parentIno) {
    throw acpError(ReasonCode.STATE_PATH_INSECURE, `${what} now resolves to a different directory than the one verified`, {
      path: destination.path,
      planned: { dev: String(destination.parentDev), ino: String(destination.parentIno) },
      found: { dev: String(live.dev), ino: String(live.ino) },
    });
  }
  const now = fs.stat(destination.parent, destination.name);
  const planned = destination.identity;
  if (planned === null) {
    if (now !== null) {
      throw acpError(ReasonCode.STATE_PATH_INSECURE, `${what} was created by something else after it was planned`, {
        path: destination.path,
      });
    }
    return;
  }
  if (now === null || now.dev !== planned.dev || now.ino !== planned.ino || now.type !== planned.type) {
    throw acpError(ReasonCode.STATE_PATH_INSECURE, `${what} is no longer the object that was verified`, {
      path: destination.path,
      planned: { dev: String(planned.dev), ino: String(planned.ino), type: planned.type },
      found: now === null ? null : { dev: String(now.dev), ino: String(now.ino), type: now.type },
    });
  }
};

export interface AppliedRollbackPair {
  pairId: string;
  generation: string;
  runtimeRoot: string;
  plistPath: string;
  launcherPath: string;
  databasePath: string;
  /** Present when the database put back differed from the live one only by the approved migration. */
  approvedMigration?: ApprovedMigrationSinceSeal;
  /** SHA-256 of the replacement image that was installed, when one was. */
  replacementImageSha256?: string;
  /**
   * `null` on every successful return: the previous generation this copy held is deliberately
   * gone, and the sealed pair for it still exists under `pair_root` — that is what the sealed-pair
   * mechanism is for, so a second, unbounded copy beside `state.sqlite` would be redundant with it
   * rather than a safety net. The directory only ever survives a *failed* compensation, where it is
   * this rollback's one remaining proof the previous generation existed; that path never reaches
   * this return at all — it throws, with the surviving path in the thrown error's evidence instead.
   */
  recoveryRoot: string | null;
}

export interface ApplyOptions {
  /**
   * Test-only fault injection, named for the step it fires after. `"compensate"` is the one
   * exception to "after": it injects a real failure after the runtime step (so `compensate()` is
   * actually invoked) and *also* makes `compensate()` itself throw immediately, exercising
   * compensation's own failure path rather than the failure that triggers it.
   */
  failAfter?: "recovery" | "runtime" | "plist" | "launcher" | "restoreHelper" | "database" | "cleanup" | "compensate";
  /**
   * Test-only seam, fired immediately before a step re-verifies its destination.
   *
   * The window this exists to measure cannot be reached from outside: it opens after the plan is
   * frozen and closes when the step runs. Without a way to act inside it, the re-verification
   * before each mutation would be code nothing can fail.
   */
  onStep?: (step: "runtime" | "plist" | "launcher" | "database") => void;
}

/**
 * Installs one staged generation, or leaves the previous one exactly as it was.
 *
 * The caller stops the service before this and starts it after; everything between is here, in
 * one process, so there is no window in which a partly-installed generation is somebody else's
 * problem. The previous runtime, plist and launcher are copied into the stage before the first
 * mutation, and any failure — including the database restore, which runs last and through the
 * *sealed* state-admin under the *sealed* Node — puts all of them back.
 */
export const applyRollbackPair = (
  staged: StagedRollbackPair,
  options: ApplyOptions = {},
): AppliedRollbackPair => {
  const identity = staged.manifest.identity;
  const runtimeDestination = identity.runtime.installRoot;
  const plistDestination = identity.service.plistDestination;
  const launcherDestination = identity.service.launcherDestination;
  const databaseDestination = identity.database.targetPath;

  const fs = RollbackFilesystem.load();
  try {
    // Every destination frozen on a held descriptor and an inode before the first mutation, so a
    // wrong type is a refusal rather than a discovery made halfway through replacing a
    // generation — and so a rename or symlink swap afterwards is detected instead of followed.
    const plan = {
      runtime: freezeDestination(fs, runtimeDestination, "the runtime install root"),
      plist: freezeDestination(fs, plistDestination, "the plist destination"),
      launcher: freezeDestination(fs, launcherDestination, "the launcher destination"),
      database: freezeDestination(fs, databaseDestination, "the database destination"),
    };
    if (plan.runtime.identity !== null && plan.runtime.identity.type !== "dir") {
      throw acpError(ReasonCode.STATE_PATH_INSECURE, "the runtime install root is not a direct directory", {
        path: runtimeDestination,
      });
    }
    for (const [what, frozen] of [
      ["the plist destination", plan.plist],
      ["the launcher destination", plan.launcher],
      ["the database destination", plan.database],
    ] as const) {
      if (frozen.identity !== null && frozen.identity.type !== "file") {
        throw acpError(ReasonCode.STATE_PATH_INSECURE, `${what} is not a regular, non-symlink file`, {
          path: frozen.path,
        });
      }
    }
    const intact = (what: string): void => {
      assertDestinationIntact(fs, plan.runtime, "the runtime install root");
      assertDestinationIntact(fs, plan.plist, "the plist destination");
      assertDestinationIntact(fs, plan.launcher, "the launcher destination");
      assertDestinationIntact(fs, plan.database, "the database destination");
      void what;
    };
    intact("before securing recovery");
    /**
     * The live-database check, the same one at every call. With a replacement image it also holds
     * the staged copy to the bytes that passed validation, and the live file to the source the image
     * was converted from.
     */
    const checkLiveDatabase = (): ApprovedMigrationSinceSeal | null => {
      if (staged.replacement === undefined) {
        return assertLiveDatabaseAtSealOrApprovedMigration(staged.manifest, staged.stageRoot, staged.databasePath);
      }
      const stagedSha256 = hashFile(staged.databasePath);
      if (stagedSha256 !== staged.replacement.imageSha256) {
        throw acpError(ReasonCode.INTERNAL_ERROR, "the staged replacement database is not the image that was validated", {
          expected: staged.replacement.imageSha256,
          actual: stagedSha256,
        });
      }
      return assertLiveDatabaseAtReplacement(staged.manifest, staged.stageRoot, staged.databasePath, staged.replacement);
    };
    // Again, immediately before the first mutation. The validation staging ran is not enough on its
    // own: staging copies the whole closure, and a write that lands in that window is still a write
    // this rollback would discard. A refusal here has changed nothing.
    const approvedMigration = checkLiveDatabase();

    // A sibling of the stage parent, deliberately not nested under `staged.stageRoot`: the stage is
    // exactly what `rollbackToSealedPair`'s own `finally` removes once this call returns *or*
    // throws, and it is exactly what a caller's own failure handling (`install-launchd.sh`'s
    // `rollback` branch) `rm -rf`s wholesale when this call fails. A recovery copy nested under
    // either is deleted by the same cleanup its own failure is supposed to survive — measured: with
    // it nested there, a compensation that itself throws (full disk, a refused restore) leaves no
    // copy of the previous generation anywhere, which is not a smaller failure than the rollback it
    // was protecting against. `staged.stageRoot` is always `join(stageParent, ".rollback-stage-…")`
    // (see `stageRollbackPair`), so its grandparent is the directory the caller passed as
    // `stageParent` — one level above the whole staging tree either cleanup removes.
    const recoveryParent = dirname(dirname(staged.stageRoot));
    mkdirSync(recoveryParent, { recursive: true, mode: 0o700 });
    const recoveryRoot = join(recoveryParent, `.rollback-recovery-${staged.pairId}-${process.pid}-${randomUUID()}`);
    mkdirSync(recoveryRoot, { mode: 0o700 });
    chmodSync(recoveryRoot, 0o700);
    const hadRuntime = plan.runtime.identity !== null;
    const hadPlist = plan.plist.identity !== null;
    const hadLauncher = plan.launcher.identity !== null;
    const hadDatabase = plan.database.identity !== null;

    // The prior database is secured through the supported WAL-complete path, not copied. A file
    // copy of a live SQLite database is older than its last commit, so compensating from one
    // would put back a database that never existed — the same defect the sealed image avoids.
    const recoveryDatabase = join(recoveryRoot, `${basename(databaseDestination)}`);
    if (hadDatabase) captureRollbackPointSync(databaseDestination, recoveryDatabase);
    if (hadRuntime) copyPrivateTree(runtimeDestination, join(recoveryRoot, "runtime"));
    if (hadPlist) copyPrivateFile(plistDestination, join(recoveryRoot, "plist"));
    if (hadLauncher) copyPrivateFile(launcherDestination, join(recoveryRoot, "launcher"));

    /** Puts back every half of the previous generation, including its database. */
    const compensate = (): void => {
      // Test-only: the fault this row exists for is compensation itself failing (a full disk
      // during `copyPrivateTree`, a `restoreDatabase` refusal) — not the failure that triggered
      // compensation, which every other `failAfter` value already exercises. Thrown here, before
      // any of the puts-back below run, so the recovery copy this call would have consumed is still
      // exactly what was captured above.
      if (options.failAfter === "compensate") {
        throw acpError(ReasonCode.INTERNAL_ERROR, "injected failure inside compensate", {});
      }
      if (hadRuntime) {
        rmSync(runtimeDestination, { recursive: true, force: true });
        copyPrivateTree(join(recoveryRoot, "runtime"), runtimeDestination);
      } else rmSync(runtimeDestination, { recursive: true, force: true });
      // Unlink first, always. `copyFileSync` onto an existing name *follows* a symbolic link, so
      // a compensation that copied straight over the destination would write the recovered plist
      // through whatever link had replaced it — measured: the attacker's file received the old
      // plist while the deployment kept the intruder. Removing the name first unlinks the link
      // itself and never the thing it points at.
      rmSync(plistDestination, { force: true });
      if (hadPlist) {
        copyFileSync(join(recoveryRoot, "plist"), plistDestination);
        chmodSync(plistDestination, PRIVATE_FILE_MODE);
      }
      rmSync(launcherDestination, { force: true });
      if (hadLauncher) {
        copyFileSync(join(recoveryRoot, "launcher"), launcherDestination);
        chmodSync(launcherDestination, 0o700);
      }
      // The database last, and only when this call actually replaced it: restoring an image over
      // a database nothing touched would be a mutation performed by the compensation itself.
      if (hadDatabase && databaseReplaced) {
        restoreDatabase(databaseDestination, recoveryDatabase);
      }
    };

    let databaseReplaced = false;
    try {
      if (options.failAfter === "recovery") {
        throw acpError(ReasonCode.INTERNAL_ERROR, "injected failure after recovery", {});
      }

      options.onStep?.("runtime");
      intact("before installing the runtime");
      rmSync(runtimeDestination, { recursive: true, force: true });
      copyPrivateTree(staged.runtimeRoot, runtimeDestination);
      // `"compensate"` needs a real failure to reach `compensate()` at all — this point works
      // equally well for that, since compensation runs identically no matter which step triggered
      // it. The fault under test is inside `compensate()` itself, checked at its own top.
      if (options.failAfter === "runtime" || options.failAfter === "compensate") {
        throw acpError(ReasonCode.INTERNAL_ERROR, "injected failure after runtime", {});
      }

      options.onStep?.("plist");
      assertDestinationIntact(fs, plan.plist, "the plist destination");
      rmSync(plistDestination, { force: true });
      copyFileSync(staged.plistPath, plistDestination);
      chmodSync(plistDestination, PRIVATE_FILE_MODE);
      if (options.failAfter === "plist") {
        throw acpError(ReasonCode.INTERNAL_ERROR, "injected failure after plist", {});
      }

      options.onStep?.("launcher");
      assertDestinationIntact(fs, plan.launcher, "the launcher destination");
      rmSync(launcherDestination, { force: true });
      copyFileSync(staged.launcherPath, launcherDestination);
      chmodSync(launcherDestination, 0o700);
      if (options.failAfter === "launcher") {
        throw acpError(ReasonCode.INTERNAL_ERROR, "injected failure after launcher", {});
      }

      // The sealed generation restores its own database: its state-admin, under its Node. Running
      // the current build's restore here would be the defect this pair exists to prevent, one
      // layer down — pair A's image installed by generation B's code.
      //
      // The *resolved* path, and this is not tidiness. A Node entrypoint decides whether it is the
      // program being run by comparing `import.meta.url` — which is always the real path — against
      // `process.argv[1]` as given. Hand it a path that traverses a symlink and the comparison
      // fails, the CLI's main guard never fires, and the process exits 0 having done nothing.
      // Measured: `/var/...` versus `/private/var/...` on macOS produced a rollback that reported
      // success and restored no database at all.
      options.onStep?.("database");
      assertDestinationIntact(fs, plan.database, "the database destination");
      const installedRuntime = realpathSync(runtimeDestination);
      const installedStateAdmin = join(installedRuntime, identity.runtime.stateAdmin);
      const installedNode = join(installedRuntime, identity.runtime.nodeExecutable);
      if (options.failAfter === "restoreHelper") {
        throw acpError(ReasonCode.INTERNAL_ERROR, "injected failure after restoreHelper", {});
      }
      // A write during the runtime, plist and launcher copies is a write this database step would
      // discard. Only a replacement install repeats the check here: it is what has to show that no
      // write lies between the last comparison and the replacement. Nothing is replaced yet, so a
      // refusal compensates the three steps above and leaves the database as it is.
      //
      // Limit, stated rather than hidden: nothing is held from here to the rename inside the restore
      // child, so a write in that interval is not excluded by this process. The state lock cannot be
      // held across it, because the sealed state-admin restore refuses while any live process holds
      // `agentcpd.lock` (this one included), and that code is the sealed generation's, not ours to
      // change. What narrows the interval is outside this process: the installer has stopped the job,
      // and the restore re-checks the lock itself before it validates, copies and renames. The check
      // below includes a non-empty `-wal`, which the main-file hash alone cannot see.
      if (staged.replacement !== undefined) checkLiveDatabase();
      databaseReplaced = true;
      try {
        execFileSync(
          installedNode,
          [installedStateAdmin, "restore", staged.databasePath, "--database", databaseDestination, "--confirm-restore"],
          { encoding: "utf8", stdio: "pipe", timeout: RESTORE_TIMEOUT_MS, killSignal: "SIGKILL" },
        );
      } catch (restoreError) {
        // A restore that outlives its bound is a refusal, not a wait: the install ends here and the
        // handler below puts the previous generation back, the database from the recovery point.
        if ((restoreError as { code?: string }).code === "ETIMEDOUT") {
          throw acpError(
            ReasonCode.INTERNAL_ERROR,
            `the sealed state-admin restore did not finish within ${RESTORE_TIMEOUT_MS / 1000} seconds`,
            { databaseDestination, timeoutMs: RESTORE_TIMEOUT_MS },
          );
        }
        throw restoreError;
      }
      // Exit zero is a claim, not a result. Whatever the sealed state-admin did, the destination
      // now has to be the image that was staged, byte for byte, or this rollback did not happen.
      const restoredDigest = hashFile(databaseDestination);
      const stagedDigest = hashFile(staged.databasePath);
      if (restoredDigest !== stagedDigest || (staged.replacement !== undefined && restoredDigest !== staged.replacement.imageSha256)) {
        throw acpError(ReasonCode.INTERNAL_ERROR, "the restore reported success without installing the sealed image", {
          databaseDestination,
          expected: stagedDigest,
          actual: restoredDigest,
        });
      }
      if (options.failAfter === "database") {
        throw acpError(ReasonCode.INTERNAL_ERROR, "injected failure after database", {});
      }

      if (options.failAfter === "cleanup") {
        throw acpError(ReasonCode.INTERNAL_ERROR, "injected failure after cleanup", {});
      }

      // The recovery copy's only job was to let a *failed* compensation put the previous
      // generation back. It succeeded without needing to, so the copy is now redundant with the
      // sealed pair still sitting under `pair_root` — and, unlike that pair, it has no bound and no
      // owner once this call returns. Removed here, on the one path that reaches this line, rather
      // than left for a caller that was never told it existed.
      rmSync(recoveryRoot, { recursive: true, force: true });

      return {
        pairId: staged.pairId,
        generation: identity.service.generation,
        runtimeRoot: runtimeDestination,
        plistPath: plistDestination,
        launcherPath: launcherDestination,
        databasePath: databaseDestination,
        ...(approvedMigration === null ? {} : { approvedMigration }),
        ...(staged.replacement === undefined ? {} : { replacementImageSha256: staged.replacement.imageSha256 }),
        recoveryRoot: null,
      };
    } catch (error) {
      try {
        compensate();
      } catch (compensationError) {
        // The original error must not be replaced: whatever caused the rollback to fail is still
        // the reason a human needs, and losing it behind a generic "compensation also failed"
        // rethrow is how "behaving correctly while failing" — this module's whole justification —
        // stops being true right when it matters most. So the thrown error keeps the original's
        // reason code and message, and gains evidence naming the compensation failure and the
        // surviving recovery copy — moved outside the stage above specifically so it is still there
        // to name.
        const evidence: Record<string, unknown> = isAcpError(error) ? { ...error.evidence } : {};
        evidence["compensationFailed"] = true;
        evidence["recoveryRoot"] = recoveryRoot;
        evidence["compensationError"] = isAcpError(compensationError)
          ? { reasonCode: compensationError.reasonCode, message: compensationError.message, evidence: compensationError.evidence }
          : { message: compensationError instanceof Error ? compensationError.message : String(compensationError) };
        if (isAcpError(error)) {
          throw acpError(error.reasonCode, error.message, evidence);
        }
        throw acpError(ReasonCode.INTERNAL_ERROR, error instanceof Error ? error.message : String(error), evidence);
      }
      throw error;
    }
  } finally {
    fs.dispose();
  }
};

/**
 * A repeated flag is refused rather than resolved.
 *
 * `indexOf` takes the first occurrence, so `--expect-database A ... --expect-database B` would
 * quietly use A and ignore B. On this command that is the difference between rolling back the
 * database an operator named and one they corrected themselves out of, and nothing would say so.
 */
/**
 * The whole rollback, under one authority, in one process.
 *
 * There is deliberately no way to hand a caller a stage path and let them apply it later. A stage
 * directory named on a command line is an unauthenticated mutation authority: whoever can name it
 * can install whatever is in it, and whatever wrote `stage.json` decides what a later `apply`
 * believes it is installing. So validate, copy, re-verify, install and the post-condition all
 * happen inside this call, and the stage is created and destroyed within it.
 *
 * The caller stops the service before and starts it after; that is the only seam, because
 * launchctl is theirs to drive.
 */
export const rollbackToSealedPair = (
  pairRoot: string,
  expectation: RollbackPairExpectation,
  stageParent: string,
  options: ApplyOptions & { replacementDatabase?: string } = {},
): AppliedRollbackPair => {
  const { replacementDatabase, ...applyOptions } = options;
  const staged = stageRollbackPair(
    pairRoot,
    expectation,
    stageParent,
    replacementDatabase === undefined ? {} : { replacementDatabase },
  );
  try {
    return applyRollbackPair(staged, applyOptions);
  } finally {
    rmSync(staged.stageRoot, { recursive: true, force: true });
  }
};

const argumentValue = (argv: readonly string[], flag: string): string | undefined => {
  const occurrences = argv.reduce((count, entry) => (entry === flag ? count + 1 : count), 0);
  if (occurrences > 1) {
    throw acpError(ReasonCode.INVALID_ARGUMENT, "a flag was given more than once", { flag, occurrences });
  }
  const at = argv.indexOf(flag);
  if (at < 0) return undefined;
  return argv[at + 1];
};

const USAGE = `rollback-pair — seal, validate and roll back one exact sealed pair

  rollback-pair seal --pairs-root DIR --database FILE \\
    --runtime-root DIR --entrypoint REL --state-admin REL \\
    --node-executable REL --node-version vX.Y.Z \\
    --install-runtime-root DIR --install-plist FILE --install-launcher FILE \\
    --working-directory DIR \\
    --service-label LABEL --service-generation NAME --plist FILE --launcher FILE \\
    [--database-image IMAGE]

  rollback-pair validate|rollback --pair-root DIR --pair-id UUID \\
    --expected-index-digest sha256:HEX --expect-database FILE \\
    --expect-service-label LABEL --expect-working-directory DIR \\
    --expect-runtime-root DIR --expect-schema-version N \\
    --expect-service-generation NAME --expect-node-version vX.Y.Z \\
    [--stage-parent DIR, required by rollback] [--replacement-database IMAGE]

  rollback-pair record-replacement --pair-root DIR --pair-id UUID \\
    --expected-index-digest sha256:HEX --expect-database FILE \\
    --expect-service-label LABEL --expect-working-directory DIR \\
    --expect-runtime-root DIR --expect-schema-version N \\
    --expect-service-generation NAME --expect-node-version vX.Y.Z \\
    --source FILE --image IMAGE

  rollback-pair guards

seal states every identity rather than probing for it, so the same command seals the generation
being left and the one being moved to. --database-image seals IMAGE, a state-admin backup of --database
named as it is and carrying its manifest, instead of imaging the database again; the backup API takes it
consistently while the daemon runs. It prints the pair id and SHA256(SHA256SUMS); retain both
OUTSIDE the pair, because a pair cannot prove its own index.

validate mutates nothing. rollback does the whole operation under one authority — validate, a
private verified copy of every member, install of the runtime closure, plist, launcher and
database together, and the post-condition — or puts the previous generation back. There is no way
to hand out a stage and apply it later: a stage path on a command line is a mutation authority
anyone who can name it holds.

validate and rollback both refuse with ROLLBACK_PAIR_STALE_DATABASE unless the live database still
holds exactly what the pair's image holds, because restoring an older image discards every write
made since. A pair sealed before seals recorded that mark is refused the same way, and so is one whose
mark was recorded under a different database content definition than this build measures. The remedy
is always the same: stop the service, seal a fresh pair from the stopped current database and the
target generation's runtime closure, and roll back with that pair.

--replacement-database IMAGE installs IMAGE instead of the pair's own database image, for a pair whose
generation the live database has been converted past by an approved migration. IMAGE is a
state-admin backup image (with IMAGE.manifest.json) of the converted copy, plus IMAGE.source.json,
written by record-replacement and never by hand:

  { "format": "agent-control-plane.rollback-replacement/v1",
    "sourceMainSha256": "sha256:<hex of the stopped source main file>",
    "imageSha256": "sha256:<hex of IMAGE>" }

record-replacement takes the pair's identity flags, --source (the stopped live database, which must be
the pair's database), and --image. It requires the source to be quiescent (state lock free, no -journal,
an empty or absent -wal), shows the image is the pair's generation and exactly the source minus the
approved migration (the same replay validate runs), hashes the source main file, and only then writes
the record, mode 0600, never over an existing one. With the flag, validate and rollback run the same
live-database checks against IMAGE, refuse unless the approved-migration replay explains the live
database (the pair's own mark is checked first, as without the flag), and require the live main file
to still be that source and quiescent, again just before the database is replaced. The pair's runtime
closure, plist and launcher install as usual. Without the flag nothing changes.

guards prints ACP_ROLLBACK_DATABASE_HIGH_WATER=<definition> and changes nothing. A coordinator built
before the check prints no such line, so a caller holding one can refuse it before any rollback.
`;

const REQUIRED_SEAL_FLAGS = [
  "--pairs-root",
  "--database",
  "--runtime-root",
  "--entrypoint",
  "--state-admin",
  "--node-executable",
  "--node-version",
  "--install-runtime-root",
  "--install-plist",
  "--install-launcher",
  "--working-directory",
  "--service-label",
  "--service-generation",
  "--plist",
  "--launcher",
] as const;

const REQUIRED_USE_FLAGS = [
  "--pair-root",
  "--pair-id",
  "--expected-index-digest",
  "--expect-database",
  "--expect-service-label",
  "--expect-working-directory",
  "--expect-runtime-root",
  "--expect-schema-version",
  "--expect-service-generation",
  "--expect-node-version",
] as const;

const expectationFrom = (supplied: Map<string, string>): RollbackPairExpectation => {
  const schemaVersion = Number(supplied.get("--expect-schema-version"));
  if (!Number.isInteger(schemaVersion)) {
    throw acpError(ReasonCode.INVALID_ARGUMENT, "the expected schema version must be an integer", {
      value: supplied.get("--expect-schema-version"),
    });
  }
  return {
    pairId: supplied.get("--pair-id")!,
    indexDigest: supplied.get("--expected-index-digest")!,
    databaseTargetPath: supplied.get("--expect-database")!,
    serviceLabel: supplied.get("--expect-service-label")!,
    workingDirectory: supplied.get("--expect-working-directory")!,
    runtimeRoot: supplied.get("--expect-runtime-root")!,
    schemaVersion,
    serviceGeneration: supplied.get("--expect-service-generation")!,
    nodeVersion: supplied.get("--expect-node-version")!,
  };
};

const collect = (argv: readonly string[], flags: readonly string[]): Map<string, string> | null => {
  const supplied = new Map<string, string>();
  for (const flag of flags) {
    const value = argumentValue(argv, flag);
    if (!value) return null;
    supplied.set(flag, value);
  }
  return supplied;
};

const main = async (argv: readonly string[]): Promise<number> => {
  const command = argv[0];

  if (command === "guards") {
    // Asked before a rollback is handed to this coordinator, by a caller that may hold an older
    // one (deploy/install-launchd.sh). Reads nothing and changes nothing.
    process.stdout.write(`${DATABASE_HIGH_WATER_GUARD}=${DATABASE_CONTENT_FORMAT}\n`);
    process.stdout.write(`${REPLACEMENT_DATABASE_GUARD}=${REPLACEMENT_SOURCE_FORMAT}\n`);
    return 0;
  }

  if (command === "seal") {
    const supplied = collect(argv, REQUIRED_SEAL_FLAGS);
    if (!supplied) {
      process.stderr.write(USAGE);
      return 2;
    }
    const databaseImage = argumentValue(argv, "--database-image");
    const sealed = await sealRollbackPair(supplied.get("--pairs-root")!, {
      databasePath: supplied.get("--database")!,
      ...(databaseImage === undefined ? {} : { databaseImage }),
      runtimeRoot: supplied.get("--runtime-root")!,
      entrypoint: supplied.get("--entrypoint")!,
      stateAdmin: supplied.get("--state-admin")!,
      nodeExecutable: supplied.get("--node-executable")!,
      nodeVersion: supplied.get("--node-version")!,
      install: {
        runtimeRoot: supplied.get("--install-runtime-root")!,
        plistPath: supplied.get("--install-plist")!,
        launcherPath: supplied.get("--install-launcher")!,
        workingDirectory: supplied.get("--working-directory")!,
      },
      launchd: {
        label: supplied.get("--service-label")!,
        generation: supplied.get("--service-generation")!,
        plistPath: supplied.get("--plist")!,
        launcherPath: supplied.get("--launcher")!,
      },
    });
    process.stdout.write(
      [
        `ACP_PAIR_ID=${sealed.pairId}`,
        `ACP_PAIR_ROOT=${sealed.root}`,
        `ACP_PAIR_INDEX_DIGEST=${sealed.indexDigest}`,
        // `validate` requires the generation, and the independent verifier reads it from this
        // receipt rather than from the pair — a pair that misnamed its own generation would
        // otherwise vouch for that name itself. It was never printed, so the verifier's own
        // `validate` step ran with an empty value and could not reach PASS for any pair
        // (measured 2026-09-20 against 80581c97…: `validate FAIL exit 2`, every other row PASS).
        `ACP_PAIR_SERVICE_GENERATION=${sealed.manifest.identity.service.generation}`,
        "",
      ].join("\n"),
    );
    return 0;
  }

  if (command === "record-replacement") {
    const supplied = collect(argv, [...REQUIRED_USE_FLAGS, "--source", "--image"]);
    if (!supplied) {
      process.stderr.write(USAGE);
      return 2;
    }
    const recorded = recordReplacementSource(
      supplied.get("--pair-root")!,
      expectationFrom(supplied),
      supplied.get("--source")!,
      supplied.get("--image")!,
    );
    process.stdout.write(
      [
        `ACP_REPLACEMENT_SOURCE_RECORD=${recorded.sidecar}`,
        `ACP_REPLACEMENT_SOURCE_MAIN_SHA256=${recorded.sourceMainSha256}`,
        `ACP_REPLACEMENT_IMAGE_SHA256=${recorded.imageSha256}`,
        "",
      ].join("\n"),
    );
    return 0;
  }

  if (command === "validate" || command === "rollback") {
    const supplied = collect(argv, REQUIRED_USE_FLAGS);
    if (!supplied) {
      process.stderr.write(USAGE);
      return 2;
    }
    const expectation = expectationFrom(supplied);
    const replacementDatabase = argumentValue(argv, "--replacement-database");
    if (argv.includes("--replacement-database") && !replacementDatabase) {
      process.stderr.write(USAGE);
      return 2;
    }
    if (command === "validate") {
      const validated = validateRollbackPair(
        supplied.get("--pair-root")!,
        expectation,
        replacementDatabase === undefined ? {} : { replacementDatabase },
      );
      process.stdout.write(
        [
          `ACP_PAIR_ROOT=${validated.root}`,
          `ACP_PAIR_SCHEMA_VERSION=${validated.manifest.identity.schemaVersion}`,
          `ACP_PAIR_SERVICE_LABEL=${validated.manifest.identity.service.label}`,
          `ACP_PAIR_SERVICE_GENERATION=${validated.manifest.identity.service.generation}`,
          ...(validated.approvedMigration === undefined
            ? []
            : [`ACP_PAIR_APPROVED_MIGRATION=v${validated.approvedMigration.fromVersion}-v${validated.approvedMigration.toVersion}`]),
          ...(validated.replacement === undefined
            ? []
            : [`ACP_PAIR_REPLACEMENT_IMAGE_SHA256=${validated.replacement.imageSha256}`]),
          "",
        ].join("\n"),
      );
      return 0;
    }
    const stageParent = argumentValue(argv, "--stage-parent");
    if (!stageParent) {
      process.stderr.write(USAGE);
      return 2;
    }
    const applied = rollbackToSealedPair(
      supplied.get("--pair-root")!,
      expectation,
      stageParent,
      replacementDatabase === undefined ? {} : { replacementDatabase },
    );
    process.stdout.write(
      [
        `ACP_APPLIED_PAIR_ID=${applied.pairId}`,
        `ACP_APPLIED_GENERATION=${applied.generation}`,
        `ACP_APPLIED_RUNTIME_ROOT=${applied.runtimeRoot}`,
        `ACP_APPLIED_DATABASE=${applied.databasePath}`,
        ...(applied.approvedMigration === undefined
          ? []
          : [`ACP_APPLIED_APPROVED_MIGRATION=v${applied.approvedMigration.fromVersion}-v${applied.approvedMigration.toVersion}`]),
        ...(applied.replacementImageSha256 === undefined
          ? []
          : [`ACP_APPLIED_REPLACEMENT_IMAGE_SHA256=${applied.replacementImageSha256}`]),
        "",
      ].join("\n"),
    );
    return 0;
  }

  process.stdout.write(USAGE);
  return command === "--help" || command === "-h" || command === "help" ? 0 : 2;
};

/**
 * Whether this module is the process entrypoint, not merely importable from one.
 *
 * `import.meta.url` is always the realpath Node resolved the module through, but
 * `process.argv[1]` is whatever path the caller passed — including a symlink, such as
 * `<state root>/current` (#1052). Comparing the literal URL against a symlinked `argv[1]` never
 * matches, so running this CLI through that link silently exits 0 having done nothing — the same
 * failure the comment above `installedRuntime = realpathSync(runtimeDestination)` documents for
 * the sealed generation's own state-admin invocation. Resolving both sides to their realpath
 * keeps the check correct across symlinks; a path that cannot be resolved (missing, unreadable, a
 * dangling link) is treated as "not main" rather than thrown.
 */
const isMainModule = (): boolean => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
};

if (isMainModule()) {
  void main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      const body = isAcpError(error)
        ? { reasonCode: error.reasonCode, message: error.message, evidence: error.evidence }
        : { message: error instanceof Error ? error.message : String(error) };
      process.stderr.write(`${JSON.stringify(body, null, 2)}\n`);
      process.exit(1);
    });
}
