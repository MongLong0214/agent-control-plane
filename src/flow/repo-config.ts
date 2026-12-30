import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { ConfigEntry, Read } from "./github-state.ts";

/**
 * The last good copy of a GitHub repository's `.agent-control-plane/` on its default branch (docs/prd/FLOW_ENGINE_PRD.md §7,
 * §8), at `<state dir>/repo-config/<repository id>/`: `work.yaml`, `flows/*.yaml` and `flows/briefs/*.md`, and `ids.json`
 * with the blob id of each file kept and of each file that did not read. `FlowSource` and `ProjectSettings` read it in place
 * of the checkout, which may be old or stand on another branch. A copy is replaced whole or not at all: the new one is
 * written to a folder of its own and a link is swapped onto it, so a kill at any point leaves the old copy or the new one.
 */

const IDS = "ids.json";
const VERSIONS = ".versions";
const TOLD = ".told";

/** The files of `.agent-control-plane/` the engine reads. */
const WANTED = /^(?:work\.yaml|flows\/[^/]+\.yaml|flows\/briefs\/[^/]+\.md)$/u;

interface Ids {
  /** The blob id of each file in the copy. */
  files: Record<string, string>;
  /** The blob id of each file on the branch that does not read; its last good version, if any, is in `files`. */
  broken: Record<string, string>;
  /** Why each of `broken` does not read. */
  problems: Record<string, string>;
  /** Briefs gone from the branch that a flow the copy keeps still names: kept with it, so it reads. */
  held: string[];
}

export interface BrokenFile {
  path: string;
  oid: string;
  problem: string;
  /** Whether a last good version stays in the copy. */
  kept: boolean;
  /** First seen not reading at this sync: what is said once. */
  fresh: boolean;
}

/** `<state dir>/repo-config` for a database kept in a file; null for one in memory, whose engine reads checkouts only. */
export const defaultConfigDir = (db: { readonly file?: string }): string | null =>
  typeof db.file === "string" && !db.file.startsWith(":memory:") ? join(dirname(db.file), "repo-config") : null;

/** A repository id as a file name: as it is when it is a plain one, its hash otherwise. */
const fileName = (repositoryId: string): string =>
  /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/u.test(repositoryId) ? repositoryId : createHash("sha256").update(repositoryId).digest("hex");

/** Where a repository's copy is read; it exists once its first read was kept. */
export const copyPath = (configDir: string, repositoryId: string): string => join(configDir, fileName(repositoryId));

export const hasCopy = (configDir: string, repositoryId: string): boolean => existsSync(join(copyPath(configDir, repositoryId), IDS));

const readIds = (copy: string): Ids | null => {
  try {
    const ids = JSON.parse(readFileSync(join(copy, IDS), "utf8")) as Partial<Ids>;
    return { files: ids.files ?? {}, broken: ids.broken ?? {}, problems: ids.problems ?? {}, held: ids.held ?? [] };
  } catch {
    return null;
  }
};

const isFlow = (path: string): boolean => /^flows\/[^/]+\.yaml$/u.test(path);
const briefsOf = (paths: Iterable<string>): string => [...paths].filter((path) => path.startsWith("flows/briefs/")).sort().join("\n");

const brokenOf = (ids: Ids, fresh: ReadonlySet<string>): BrokenFile[] =>
  Object.entries(ids.broken).map(([path, oid]) => ({
    path, oid, problem: ids.problems[path] ?? "it does not read", kept: ids.files[path] !== undefined, fresh: fresh.has(path),
  }));

const readText = (path: string): string | null => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

/**
 * Brings the copy to `entries`, the files the default branch has now. Only a file whose id changed is fetched, and a flow
 * whose briefs were added or removed is checked again. One that does not read (`problem`) keeps its last good version, or
 * is left out when it has none; the briefs a kept flow names stay with it. A file gone from the branch goes from the copy.
 * A fetch that fails leaves the copy as it was. Every file that does not read is answered in `broken`, at every sync, so
 * what is to be done about it is done until it stands; `fresh` marks the ones first seen now.
 */
export const syncCopy = async ({ configDir, repositoryId, entries, fetch, problem, needs }: {
  configDir: string;
  repositoryId: string;
  entries: readonly ConfigEntry[];
  fetch: (oids: string[]) => Promise<Read<Map<string, string | null>>>;
  /** Why a file does not read, or null; `paths` are the files the branch has. */
  problem: (path: string, text: string | null, paths: ReadonlySet<string>) => string | null;
  /** The files of the copy a file needs to read: a flow's own briefs. */
  needs: (path: string, text: string) => string[];
}): Promise<Read<{ changed: boolean; broken: BrokenFile[] }>> => {
  const copy = copyPath(configDir, repositoryId);
  const wanted = entries.filter((entry) => WANTED.test(entry.path));
  const paths = new Set(wanted.map((entry) => entry.path));
  const current = readIds(copy);
  const held = new Set(current?.held ?? []);
  const briefsChanged = briefsOf([...Object.keys(current?.files ?? {}), ...Object.keys(current?.broken ?? {})].filter((path) => !held.has(path))) !== briefsOf(paths);
  const known = (entry: ConfigEntry): boolean => current !== null && (current.files[entry.path] === entry.oid || current.broken[entry.path] === entry.oid);
  if (current !== null && !briefsChanged && wanted.every(known) &&
    [...Object.keys(current.files), ...Object.keys(current.broken)].every((path) => paths.has(path) || held.has(path))) {
    return { ok: true, value: { changed: false, broken: brokenOf(current, new Set()) } };
  }
  // What the copy has already is taken from it; what it lacks, or cannot give back, is fetched.
  const kept = new Map<string, string>();
  for (const path of Object.keys(current?.files ?? {})) {
    const text = readText(join(copy, path));
    if (text !== null) kept.set(path, text);
    else if (current !== null) delete current.files[path];
  }
  const sameGood = (entry: ConfigEntry): boolean => current?.files[entry.path] === entry.oid && kept.has(entry.path);
  const sameBroken = (entry: ConfigEntry): boolean => current?.broken[entry.path] === entry.oid;
  // A flow that did not read is fetched again when the briefs changed: it may read now.
  const fetchFor = wanted.filter((entry) => !sameGood(entry) && !(sameBroken(entry) && !(briefsChanged && isFlow(entry.path))));
  let fetched = new Map<string, string | null>();
  if (fetchFor.length > 0) {
    const read = await fetch([...new Set(fetchFor.map((entry) => entry.oid))]);
    if (!read.ok) return read;
    fetched = read.value;
  }
  const next: Ids = { files: {}, broken: {}, problems: {}, held: [] };
  const texts = new Map<string, string>();
  const fresh = new Set<string>();
  const keepOld = (path: string): boolean => {
    const oid = current?.files[path];
    const text = kept.get(path);
    if (oid === undefined || text === undefined) return false;
    next.files[path] = oid;
    texts.set(path, text);
    return true;
  };
  const breakFile = (entry: ConfigEntry, why: string): void => {
    next.broken[entry.path] = entry.oid;
    next.problems[entry.path] = why;
    if (!sameBroken(entry)) fresh.add(entry.path);
    keepOld(entry.path);
  };
  // Settings and briefs first: a flow is checked against the briefs the branch has.
  for (const entry of [...wanted.filter((one) => !isFlow(one.path)), ...wanted.filter((one) => isFlow(one.path))]) {
    const text = sameGood(entry) ? kept.get(entry.path)! : fetched.get(entry.oid);
    if (text === undefined && sameBroken(entry)) {
      breakFile(entry, current!.problems[entry.path] ?? "it does not read");
      continue;
    }
    const why = isFlow(entry.path) || !sameGood(entry) ? problem(entry.path, text ?? null, paths) : null;
    if (why === null && typeof text === "string") {
      next.files[entry.path] = entry.oid;
      texts.set(entry.path, text);
    } else {
      breakFile(entry, why ?? "it does not read as text");
    }
  }
  // A flow kept as it was may name a brief the branch no longer has: the brief stays with it.
  for (const [path, text] of [...texts]) {
    if (!isFlow(path)) continue;
    for (const brief of needs(path, text)) {
      if (!texts.has(brief) && keepOld(brief)) next.held.push(brief);
    }
  }
  writeCopy(configDir, repositoryId, next, texts);
  return { ok: true, value: { changed: true, broken: brokenOf(next, fresh) } };
};

/** Writes a new version of the copy and swaps the link onto it; the version it replaced, and any a kill left, are removed. */
const writeCopy = (configDir: string, repositoryId: string, ids: Ids, texts: ReadonlyMap<string, string>): void => {
  const name = fileName(repositoryId);
  const versions = join(configDir, VERSIONS);
  mkdirSync(versions, { recursive: true, mode: 0o700 });
  const version = `${name}.${Date.now()}-${randomBytes(4).toString("hex")}`;
  const dir = join(versions, version);
  mkdirSync(join(dir, "flows", "briefs"), { recursive: true, mode: 0o700 });
  for (const [path, text] of texts) writeFileSync(join(dir, path), text, { mode: 0o600 });
  // The ids last: a version without them is not a copy.
  writeFileSync(join(dir, IDS), JSON.stringify(ids), { mode: 0o600 });
  const link = copyPath(configDir, repositoryId);
  const temporary = join(configDir, `.${name}.link-${randomBytes(4).toString("hex")}`);
  symlinkSync(join(VERSIONS, version), temporary);
  try {
    if (lstatSync(link).isDirectory()) rmSync(link, { recursive: true, force: true });
  } catch {
    // No copy yet.
  }
  renameSync(temporary, link);
  for (const old of readdirSync(versions)) {
    if (old.startsWith(`${name}.`) && old !== version) rmSync(join(versions, old), { recursive: true, force: true });
  }
};

/** The version folder the copy's link points at now, or null; for tests that look at what a swap left. */
export const copyVersion = (configDir: string, repositoryId: string): string | null => {
  try {
    return readlinkSync(copyPath(configDir, repositoryId));
  } catch {
    return null;
  }
};

/**
 * Whether `step` is the first step opened while the repository had no copy yet: the first one asked is written down and is
 * the only one answered yes, across restarts.
 */
export const firstWithoutCopy = (configDir: string, repositoryId: string, step: string): boolean => {
  const path = join(configDir, TOLD, fileName(repositoryId));
  const told = readText(path);
  if (told !== null) return told === step;
  try {
    mkdirSync(join(configDir, TOLD), { recursive: true, mode: 0o700 });
    writeFileSync(path, step, { mode: 0o600, flag: "wx" });
  } catch {
    // Written by another pass at the same time, or not writable: the one written wins; unwritable, a second line is better than none.
    return (readText(path) ?? step) === step;
  }
  return true;
};
