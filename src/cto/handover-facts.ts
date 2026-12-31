import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { answeredAt, describeJob, lastOf, subagentInTurn, tailOf } from "./handover-resume.ts";
import { type Job, type Transcript, UNSURE_WHO, openJobs, parseTranscriptLines, timersOf, transcriptFileLines } from "./handover-transcript.ts";
import { type UnreadOwnerMessage, readTranscriptWithUnread, unreadOwnerLine } from "./handover-unread.ts";

/**
 * Everything the new CTO reads at a switch (docs/prd/FLOW_ENGINE_PRD.md §9.2 B), put together by machine from the old
 * conversation's transcript, the ledger, git and gh, and the session's scratchpad, after the old CTO's own handoff.
 * Nothing is left out, and it stays readable: one first file of about 40,000 characters at most holds what the new CTO
 * needs first (the handoff, what runs, every owner message whole, Buzz messages with the unanswered marked, open items and
 * steps, open pull requests, the checkouts it changed), and the rest goes to files beside it, each named there with what it
 * holds and its size. A source that could not be read is named, never left out in silence.
 */

export type ExecResult = { status: number | null; stdout: string; stderr: string };
export interface HandoverExec { (bin: string, args: readonly string[], options?: { cwd?: string; timeoutMs?: number }): ExecResult }
export interface HandoverExecAsync { (bin: string, args: readonly string[], options?: { cwd?: string; timeoutMs?: number }): Promise<ExecResult> }

export interface LedgerRead {
  items: Array<{ id: number; title: string; node: string; flow: string; pr: number | null; due: string | null }>;
  steps: Array<{ id: string; node: string; startedAt: string; againAt: string | null; note: string | null }>;
}

export interface HandoverInput {
  projectId: string;
  oldConversation: string;
  newConversation: string;
  transcript: string;
  /** The old CTO's handoff, or null with why there is none. */
  handoff: { text: string; file: string } | { missing: string };
  oldSocket: string | null;
  oldPid: number | null;
  oldTmux: string | null;
  /** `<state>/handover/<old conversation>`: where the scratchpad copy and a long handover go. */
  folder: string;
  /** The session's scratchpad, when it has one. */
  scratchpad: string | null;
  ledger: () => LedgerRead | string;
  run: HandoverExec;
  /** The same, without blocking: each repository's pull requests are read in one query, a few repositories at a time. */
  runAsync?: HandoverExecAsync;
  /** Earlier conversations of the role, oldest first, with when each held it: the first file names them all. */
  earlier?: Array<{ conversation: string; from: string | null; to: string | null }>;
  now: string;
  /** When the old process started (ms): a job an earlier process started ended with it. */
  since: number | null;
}

export interface Handover {
  /** The first file, at most FIRST_FILE_CHARS: what the new CTO reads before anything else. */
  document: string;
  /** The files written beside it in `folder`, whole, each named in the first one. */
  files: Array<{ name: string; about: string; entries: number; chars: number }>;
  /** Subagents and background jobs open at the switch, as the follower checks them. */
  open: Job[];
  /** What could not be read. */
  unread: string[];
}

const SCRATCHPAD_COPY_LIMIT = 200 * 1024 * 1024;

const sizeOf = (path: string): number => {
  const stat = statSync(path);
  if (!stat.isDirectory()) return stat.size;
  return readdirSync(path).reduce((sum, name) => sum + sizeOf(join(path, name)), 0);
};
const filesUnder = (path: string, prefix = ""): string[] => readdirSync(path).flatMap((name) => {
  const at = join(path, name);
  return statSync(at).isDirectory() ? filesUnder(at, `${prefix}${name}/`) : [`${prefix}${name}`];
});

/** Copies the scratchpad into the handover folder, file by file; what could not be copied, or all of it when too large, is named. */
export const copyScratchpad = (scratchpad: string | null, folder: string): string[] => {
  if (scratchpad === null || !existsSync(scratchpad)) return [];
  const to = join(folder, "scratchpad");
  let total: number;
  try { total = sizeOf(scratchpad); } catch (error) { return [`the scratchpad ${scratchpad} could not be read (${(error as Error).message}); its files stay there and are not copied`]; }
  if (total > SCRATCHPAD_COPY_LIMIT) {
    return [`the scratchpad ${scratchpad} holds ${Math.round(total / 1048576)} MB, over 200 MB, so it was not copied: read it there before the system empties /private/tmp`];
  }
  const lines: string[] = [];
  for (const file of filesUnder(scratchpad)) {
    try {
      cpSync(join(scratchpad, file), join(to, file), { force: true, preserveTimestamps: true });
      lines.push(`${join(to, file)} (from ${join(scratchpad, file)})`);
    } catch (error) {
      lines.push(`${join(scratchpad, file)}: not copied (${(error as Error).message}); read it there`);
    }
  }
  return lines;
};

// ---- git and gh: what the conversation touched, checked against now ------------------------------------------------

const WORD = String.raw`("[^"]*"|'[^']*'|[^\s;&|()]+)`;
const unquote = (word: string): string => word.replace(/^'(.*)'$/s, "$1").replace(/^"(.*)"$/s, "$1");
const pathOf = (word: string, cwd: string | null, home: string): string | null => {
  let path = unquote(word);
  if (path === "~" || path.startsWith("~/")) path = home + path.slice(1);
  path = path.replace(/\$\{?HOME\}?/g, home);
  if (/[$`*]/.test(path)) return null;
  return isAbsolute(path) ? path : cwd ? resolve(cwd, path) : null;
};
const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

/** One piece of a command: the folder it runs in after a `cd`, the one its git acts on (`git -C`), and the folders it names. */
const stepOf = (piece: string, folder: string | null, home: string): { folder: string | null; at: string | null; named: string[]; worktree: RegExpExecArray | null } => {
  const named: string[] = [];
  const cd = new RegExp(String.raw`^\s*cd\s+${WORD}`).exec(piece);
  if (cd) { folder = pathOf(cd[1]!, folder, home) ?? folder; if (folder) named.push(folder); }
  const gitC = new RegExp(String.raw`\bgit\s+-C\s+${WORD}`).exec(piece);
  const at = gitC ? pathOf(gitC[1]!, folder, home) : folder;
  if (gitC && at) named.push(at);
  const worktree = new RegExp(String.raw`\bgit(?:\s+-C\s+\S+)?\s+worktree\s+add\s+(?:-[bB]\s+(\S+)\s+)?${WORD}`).exec(piece);
  const path = worktree ? pathOf(worktree[2]!, at, home) : null;
  if (path) named.push(path);
  return { folder, at, named, worktree };
};
const PIECES = /&&|\|\||;|\n/;

/** The tools that change a file by the path they are given. */
const FILE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
/** The folder a file tool changed a file in: a worktree changed so, from any folder, is one the conversation worked in. */
const editedFolder = (name: string, input: Record<string, unknown>, cwd: string | null, home: string): string | null => {
  const file = FILE_TOOLS.has(name) ? input["file_path"] ?? input["notebook_path"] : undefined;
  const path = typeof file === "string" ? pathOf(file, cwd, home) : null;
  return path === null ? null : dirname(path);
};

export interface Touched {
  folders: Set<string>;
  /** Branches the conversation named, with the folder it named each in. */
  branches: Map<string, string | null>;
  /** Pull request numbers by the repository a result or flag gave, else by the folder the command ran in. */
  prs: Array<{ number: number; repo: string | null; cwd: string | null; fromResult: boolean }>;
}

/** The folders, branches and pull requests the conversation's git and gh commands name. */
export const touchedBy = (read: Transcript, home: string): Touched => {
  const touched: Touched = { folders: new Set(), branches: new Map(), prs: [] };
  for (const use of read.uses) {
    if (use.cwd) touched.folders.add(use.cwd);
    const edited = editedFolder(use.name, use.input, use.cwd, home);
    if (edited) touched.folders.add(edited);
    const command = use.name === "Bash" && typeof use.input["command"] === "string" ? use.input["command"] : "";
    if (!command) continue;
    let folder = use.cwd;
    for (const piece of command.split(PIECES)) {
      const step = stepOf(piece, folder, home);
      folder = step.folder;
      const at = step.at;
      for (const one of step.named) touched.folders.add(one);
      if (step.worktree?.[1]) touched.branches.set(unquote(step.worktree[1]), at);
      for (const match of piece.matchAll(new RegExp(String.raw`\bgit\b.*?\b(?:checkout|switch)\s+-[bcBC]\s+${WORD}`, "g"))) touched.branches.set(unquote(match[1]!), at);
      // A branch it stood on: `git checkout <name>` or `git switch <name>`, not a path or an option.
      const stood = /\bgit\b(?:\s+-C\s+\S+)?\s+(?:checkout|switch)\s+([A-Za-z0-9][\w./-]*)\s*$/.exec(piece.trim());
      if (stood && !stood[1]!.includes("..") && !touched.branches.has(stood[1]!)) touched.branches.set(stood[1]!, at);
      const push = new RegExp(String.raw`\bgit\b.*?\bpush\b(.*)$`).exec(piece);
      if (push) {
        const words = push[1]!.trim().split(/\s+/).filter((word) => word && !word.startsWith("-"));
        if (words[1]) touched.branches.set(unquote(words[1]).replace(/^HEAD:/, "").replace(/^\+/, "").split(":").at(-1)!, at);
      }
      const gh = new RegExp(String.raw`\bgh\s+pr\s+(?:view|merge|checks|edit|comment|review|close|ready|diff|checkout)\s+#?(\d+)`).exec(piece);
      const repoFlag = /(?:-R|--repo)\s+(\S+)/.exec(piece)?.[1] ?? null;
      if (gh) touched.prs.push({ number: Number(gh[1]), repo: repoFlag, cwd: at, fromResult: false });
      const head = /\bgh\s+pr\s+create\b.*?--head\s+(\S+)/.exec(piece);
      if (head) touched.branches.set(unquote(head[1]!), at);
    }
    // A pull request URL in a command's own output is a real one; one in the command text may be an example.
    for (const match of (read.results.get(use.id) ?? "").matchAll(/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/pull\/(\d+)/g)) {
      touched.prs.push({ number: Number(match[2]), repo: match[1]!, cwd: folder, fromResult: true });
    }
  }
  for (const url of read.prUrls) touched.prs.push({ number: url.number, repo: url.repo, cwd: null, fromResult: true });
  return touched;
};

const ok = (answer: ExecResult): string | null => (answer.status === 0 ? answer.stdout.trim() : null);

interface Branch { name: string; upstream: string; track: string }
interface Checkout {
  root: string; branch: string | null; dirty: string[]; branches: Branch[]; remotes: string[]; folders: string[];
  /** On a detached HEAD: its commits on no remote (no branch counts them). */
  detached: number;
}
/** A worktree of a touched repository that the conversation never named, with work in it that is nowhere else. */
interface Beside { root: string; branch: string | null; dirty: string[]; commits: number; bySubagent: boolean }

/**
 * Each touched folder that is a git checkout, read once by its root, with every GitHub repository it has as a remote; and
 * `beside`, the other worktrees of those repositories that hold uncommitted changes or commits on no remote. A subagent works
 * in a worktree its CTO may never name in a command, and that work must not be missed at a switch.
 */
export const checkoutsOf = async (
  touched: Touched,
  run: HandoverExec,
  /** Where else the conversation can have worked: folders its subagents named, and since when it ran (ms). */
  hints: { folders: ReadonlySet<string>; since: number | null } = { folders: new Set(), since: null },
  runAsync?: HandoverExecAsync,
): Promise<{ checkouts: Checkout[]; beside: Beside[]; unread: string[]; notLooked: number }> => {
  // Each worktree's own state, eight git processes at a time, each taking the next as one ends: on a loaded Mac one
  // `git status` takes from a tenth of a second to several.
  const git = (args: readonly string[], timeoutMs: number): Promise<ExecResult> =>
    runAsync ? runAsync("git", args, { timeoutMs }) : Promise.resolve(run("git", args, { timeoutMs }));
  const eightAtOnce = async <T, R>(items: readonly T[], one: (item: T) => Promise<R>): Promise<R[]> => {
    const results: R[] = new Array<R>(items.length);
    let next = 0;
    const worker = async (): Promise<void> => { for (let at = next++; at < items.length; at = next++) results[at] = await one(items[at]!); };
    await Promise.all(Array.from({ length: Math.min(8, items.length) }, worker));
    return results;
  };
  const roots = new Map<string, string[]>();
  const unread: string[] = [];
  // Shortest first, so a folder inside a checkout already found costs no git call.
  for (const folder of [...touched.folders].sort((a, b) => a.length - b.length)) {
    const known = [...roots.entries()].find(([root, folders]) => [root, ...folders].some((at) => folder === at || folder.startsWith(`${at}/`)));
    // A linked worktree or a nested clone inside a known checkout is a checkout of its own: it has a .git of its own on the way.
    const inner = (): boolean => {
      for (let dir = folder; dir.length > 1 && known !== undefined && ![known[0], ...known[1]].includes(dir); dir = dirname(dir)) if (existsSync(join(dir, ".git"))) return true;
      return false;
    };
    if (known && !inner()) { known[1].push(folder); continue; }
    if (!existsSync(folder)) continue;
    const root = ok(run("git", ["-C", folder, "rev-parse", "--show-toplevel"], { timeoutMs: 15_000 }));
    if (root !== null) roots.set(root, [...(roots.get(root) ?? []), folder]);
  }
  // Branches and remotes belong to the repository: read once for all of its worktrees, the repositories side by side.
  const sorted = [...roots.keys()].sort();
  const lists = await eightAtOnce(sorted, (root) => git(["-C", root, "worktree", "list", "--porcelain"], 15_000));
  const groups = new Map<string, { root: string; roots: string[]; worktrees: { root: string; branch: string | null }[] }>();
  for (const [n, root] of sorted.entries()) {
    const listed = ok(lists[n]!) ?? "";
    const worktrees = listed.split("\n\n").flatMap((entry) => {
      const at = /^worktree (.+)$/m.exec(entry)?.[1];
      return at === undefined || /^bare$/m.test(entry) ? [] : [{ root: at, branch: /^branch refs\/heads\/(.+)$/m.exec(entry)?.[1] ?? null }];
    });
    // Every worktree of one repository lists the same main one first.
    const key = /^worktree (.+)$/m.exec(listed)?.[1] ?? root;
    const group = groups.get(key);
    if (group) group.roots.push(root); else groups.set(key, { root, roots: [root], worktrees });
  }
  const reads = await eightAtOnce([...groups.values()], async ({ root }) => [
    await git(["-C", root, "for-each-ref", "--format=%(refname:short)\t%(upstream:short)\t%(upstream:track)", "refs/heads"], 30_000),
    await git(["-C", root, "remote", "-v"], 15_000),
  ] as const);
  const repositories = new Map<string, { worktrees: { root: string; branch: string | null }[]; refs: ExecResult; remotes: string[] }>();
  for (const [n, group] of [...groups.values()].entries()) {
    const [refs, remote] = reads[n]!;
    const remotes = (ok(remote) ?? "").split("\n").flatMap((line) => /github\.com[:/]([A-Za-z0-9-]+\/[A-Za-z0-9._-]+?)(?:\.git)?\s/.exec(`${line} `)?.[1] ?? []);
    const repository = { worktrees: group.worktrees, refs, remotes: [...new Set(remotes)] };
    for (const at of [...group.roots, ...group.worktrees.map((worktree) => worktree.root)]) repositories.set(at, repository);
  }
  const seen = new Set(roots.keys());
  let notLooked = 0;
  const looked: { root: string; branch: string | null; bySubagent: boolean }[] = [];
  for (const root of sorted) {
    for (const { root: at, branch } of repositories.get(root)!.worktrees) {
      if (seen.has(at) || !existsSync(at)) continue;
      seen.add(at);
      // Only a worktree this conversation or a subagent of it can have worked in costs a git call: one a subagent named, or
      // whose own git folder changed since the conversation began. A repository's worktrees are mostly other sessions'.
      const why = workedIn(at, hints);
      if (why === null) { notLooked += 1; continue; }
      looked.push({ root: at, branch, bySubagent: why === "subagent" });
    }
  }
  // One queue for every checkout and worktree, so that one slow status does not hold the others back. No optional locks: a
  // status here must never hold the index lock of a checkout another session is committing in. Every untracked file is
  // named, also inside a new folder: only worktrees the conversation or a subagent worked in are looked at.
  // A checkout on a detached HEAD is asked what the other worktrees are: its commits on no remote, which no branch counts.
  const detachedHead = (root: string): boolean => (repositories.get(root)?.worktrees.find((worktree) => worktree.root === root)?.branch ?? null) === null;
  const answers = await eightAtOnce([...sorted.map((root) => ({ root, beside: false })), ...looked.map((one) => ({ root: one.root, beside: true }))],
    async ({ root, beside }) => beside
      ? [await git(["--no-optional-locks", "-C", root, "status", "--porcelain=v1", "--untracked-files=all"], 60_000),
        await git(["-C", root, "rev-list", "--count", "HEAD", "--not", "--remotes"], 30_000)] as const
      : detachedHead(root)
        ? [await git(["--no-optional-locks", "-C", root, "status", "--porcelain=v1", "--untracked-files=all"], 60_000),
          await git(["-C", root, "rev-list", "--count", "HEAD", "--not", "--remotes"], 30_000)] as const
        : [await git(["--no-optional-locks", "-C", root, "status", "--porcelain=v1", "--untracked-files=all"], 60_000)] as const);
  const checkouts: Checkout[] = [];
  for (const [n, root] of sorted.entries()) {
    const { worktrees, refs, remotes } = repositories.get(root)!;
    const [status, commits] = answers[n]!;
    if (status.status !== 0 || refs.status !== 0) { unread.push(`git state of ${root}: ${(status.stderr || refs.stderr).trim().split("\n")[0] ?? "git failed"}`); continue; }
    if (commits !== undefined && commits.status !== 0) unread.push(`commits on the detached HEAD of ${root}: ${commits.stderr.trim().split("\n")[0] || "git failed"}`);
    checkouts.push({
      detached: commits !== undefined && commits.status === 0 ? Number(commits.stdout) || 0 : 0,
      root, branch: worktrees.find((worktree) => worktree.root === root)?.branch ?? null,
      dirty: status.stdout.split("\n").filter(Boolean),
      branches: refs.stdout.split("\n").filter(Boolean).map((line) => { const [name = "", upstream = "", track = ""] = line.split("\t"); return { name, upstream, track }; }),
      remotes, folders: roots.get(root) ?? [],
    });
  }
  const beside: Beside[] = [];
  for (const [n, { root: at, branch, bySubagent }] of looked.entries()) {
    const [status, commits] = answers[sorted.length + n]!;
    if (status.status !== 0 || commits === undefined || commits.status !== 0) { unread.push(`git state of ${at}: ${(status.stderr || commits?.stderr || "").trim().split("\n")[0] || "git failed"}`); continue; }
    const one = { root: at, branch, dirty: status.stdout.split("\n").filter(Boolean), commits: Number(commits.stdout), bySubagent };
    // A subagent's worktree is named even when clean: the new CTO learns where that work was done.
    if (one.dirty.length > 0 || one.commits > 0 || bySubagent) beside.push(one);
  }
  return { checkouts, beside, unread, notLooked };
};

/**
 * Whether a subagent named the worktree (or a folder in it), or its own git folder records work since `hints.since`: `HEAD`
 * written, or a `logs/HEAD` entry (a commit, checkout, reset) dated after it. Not file times of `index` or `logs/HEAD`:
 * any `git status` anywhere rewrites the one and reflog expiry the other, in every worktree at once (seen 2026-12-30: 215
 * of 253 worktrees of one repository the same minute).
 */
const workedIn = (worktree: string, hints: { folders: ReadonlySet<string>; since: number | null }): "subagent" | "git" | null => {
  for (const folder of hints.folders) if (folder === worktree || folder.startsWith(`${worktree}/`)) return "subagent";
  if (hints.since === null) return null;
  let gitDir = join(worktree, ".git");
  try {
    if (!statSync(gitDir).isDirectory()) gitDir = resolve(worktree, /^gitdir: (.+)$/m.exec(readFileSync(gitDir, "utf8"))?.[1]?.trim() ?? gitDir);
    if (statSync(join(gitDir, "HEAD")).mtimeMs >= hints.since) return "git";
  } catch { return null; }
  const last = (tailOf(join(gitDir, "logs", "HEAD"), 4096) ?? "").trimEnd().split("\n").at(-1) ?? "";
  const seconds = /> (\d+) [+-]\d{4}\t/.exec(last)?.[1];
  return seconds !== undefined && Number(seconds) * 1000 >= hints.since ? "git" : null;
};

/**
 * The folders the conversation's subagents worked in: each entry's cwd, the folders its commands `cd` to or name with
 * `git -C`, and those of the files its file tools changed. Every transcript is read whole, line by line, and only a line
 * that holds a path is looked into: a long subagent's early work counts as much as its last.
 */
const CWD_FIELD = /"cwd":"((?:[^"\\]|\\.)*)"/;
const PATH_TOOL = /"name":"(?:Edit|Write|MultiEdit|NotebookEdit|Bash)"/;
export const subagentFolders = (transcript: string, _projectId: string, home: string): Set<string> => {
  const folders = new Set<string>();
  const dir = join(dirname(transcript), basename(transcript, ".jsonl"), "subagents");
  let names: string[] = [];
  try { names = readdirSync(dir).filter((name) => name.endsWith(".jsonl")); } catch { return folders; }
  for (const name of names) {
    try {
      for (const line of transcriptFileLines(join(dir, name))) {
        const field = CWD_FIELD.exec(line)?.[1];
        let cwd: string | null = null;
        if (field !== undefined) { try { cwd = JSON.parse(`"${field}"`) as string; folders.add(cwd); } catch { /* not a path */ } }
        if (!line.includes('"tool_use"') || !PATH_TOOL.test(line)) continue;
        let entry: { message?: { content?: unknown } };
        try { entry = JSON.parse(line) as typeof entry; } catch { continue; }
        const content = entry?.message?.content;
        if (!Array.isArray(content)) continue;
        for (const use of content as Array<{ type?: unknown; name?: unknown; input?: unknown }>) {
          if (use?.type !== "tool_use" || typeof use.name !== "string" || use.input === null || typeof use.input !== "object") continue;
          const input = use.input as Record<string, unknown>;
          const edited = editedFolder(use.name, input, cwd, home);
          if (edited) folders.add(edited);
          if (use.name !== "Bash" || typeof input["command"] !== "string") continue;
          let folder = cwd;
          for (const piece of input["command"].split(PIECES)) {
            const step = stepOf(piece, folder, home);
            folder = step.folder;
            for (const one of step.named) folders.add(one);
          }
        }
      }
    } catch { /* one that cannot be read names nothing */ }
  }
  return folders;
};

/** Every changed file of a worktree beside, for the git side file, which holds it whole. */
const besideFiles = (one: Beside): string[] => one.dirty.map((file) => `    ${file}`);
const besideLine = (one: Beside): string =>
  `- ${one.root}: on ${one.branch ?? "a detached HEAD"}; ${one.dirty.length} uncommitted or untracked file(s), ${one.commits} commit(s) on no remote (a worktree of the same repository that the old conversation did not name itself: ${one.bySubagent ? "a subagent of it worked in it" : "a subagent's, or another session's"})`;
const branchLine = (one: Branch): string =>
  `branch ${one.name}: ${!one.upstream ? "not pushed (no upstream)" : one.track ? `${one.track} against ${one.upstream}` : `even with ${one.upstream}`}`;
const unpushed = (one: Branch): boolean => !one.upstream || /ahead/.test(one.track);
/** The branches of a checkout the conversation made, pushed or stood on. */
const ownBranches = (checkout: Checkout, named: ReadonlySet<string>): Branch[] => checkout.branches.filter((one) => one.name === checkout.branch || named.has(one.name));

/** A checkout with uncommitted or unpushed work, for the first file: its changes counted with the first twenty, and its own branches. */
const checkoutBrief = (checkout: Checkout, named: ReadonlySet<string>): string[] => [
  `- ${checkout.root}: on ${checkout.branch ?? "a detached HEAD"}; ${checkout.dirty.length === 0 ? "no uncommitted changes" : `${checkout.dirty.length} uncommitted or untracked file(s)${checkout.dirty.length > 20 ? ", the first 20:" : ":"}`}`,
  ...checkout.dirty.slice(0, 20).map((one) => `    ${one}`),
  ...ownBranches(checkout, named).filter(unpushed).map((one) => `    ${branchLine(one)}`),
  ...(checkout.detached > 0 ? [`    ${checkout.detached} commit(s) on the detached HEAD on no remote`] : []),
];
/** A checkout whole, for the git side file: every change, its own branches, and the others counted. */
const checkoutWhole = (checkout: Checkout, named: ReadonlySet<string>): string[] => {
  const own = ownBranches(checkout, named);
  const others = checkout.branches.filter((one) => !own.includes(one));
  return [
    `- ${checkout.root}: on ${checkout.branch ?? "a detached HEAD"}; remotes ${checkout.remotes.join(", ") || "none on GitHub"}; ${checkout.dirty.length} uncommitted or untracked file(s)`,
    ...checkout.dirty.map((one) => `    ${one}`),
    ...own.map((one) => `    ${branchLine(one)}`),
    ...(checkout.detached > 0 ? [`    ${checkout.detached} commit(s) on the detached HEAD on no remote`] : []),
    ...(others.length > 0 ? [`    and ${others.length} other local branch(es), ${others.filter((one) => !one.upstream).length} of them without an upstream`] : []),
  ];
};

/**
 * Each pull request the conversation touched, as GitHub has it now: one GraphQL query per repository for all its pull
 * requests, a few repositories at a time, and only repositories a touched checkout has as a remote, so a name from a test
 * string never leaves this Mac.
 */
export const pullRequestsNow = async (touched: Touched, checkouts: readonly Checkout[], run: HandoverExec, runAsync?: HandoverExecAsync) => {
  const real = new Set(checkouts.flatMap((one) => one.remotes));
  const originOf = (cwd: string | null): string | null => {
    if (cwd === null) return null;
    const checkout = checkouts.find((one) => one.folders.includes(cwd) || cwd === one.root || cwd.startsWith(`${one.root}/`));
    return checkout?.remotes[0] ?? null;
  };
  const byRepo = new Map<string, Set<number>>();
  for (const pr of touched.prs) {
    const repo = pr.repo ?? originOf(pr.cwd);
    if (repo === null || !REPO.test(repo) || !real.has(repo)) continue;
    byRepo.set(repo, (byRepo.get(repo) ?? new Set()).add(pr.number));
  }
  const ask = (repo: string, numbers: number[]): Promise<ExecResult> => {
    const [owner, name] = repo.split("/");
    const fields = numbers.map((n) => `p${n}: pullRequest(number: ${n}) { number state title headRefName url isDraft }`).join(" ");
    const args = ["api", "graphql", "-f", `query=query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`, "-F", `owner=${owner}`, "-F", `name=${name}`];
    return runAsync ? runAsync("gh", args, { timeoutMs: 60_000 }) : Promise.resolve(run("gh", args, { timeoutMs: 60_000 }));
  };
  const repos = [...byRepo.entries()].map(([repo, numbers]) => ({ repo, numbers: [...numbers].sort((a, b) => a - b) }));
  const answers: ExecResult[] = [];
  for (let at = 0; at < repos.length; at += 4) answers.push(...await Promise.all(repos.slice(at, at + 4).map((one) => ask(one.repo, one.numbers))));
  const open: string[] = [];
  const lines: string[] = [];
  const unread: string[] = [];
  repos.forEach(({ repo, numbers }, n) => {
    const answer = answers[n]!;
    let found: Record<string, { state?: string; title?: string; headRefName?: string; url?: string; isDraft?: boolean } | null> = {};
    let errors: Array<{ type?: unknown; path?: unknown; message?: unknown }> = [];
    try {
      const answered = JSON.parse(answer.stdout) as { data?: { repository?: typeof found }; errors?: typeof errors };
      found = answered.data?.repository ?? {};
      errors = Array.isArray(answered.errors) ? answered.errors : [];
    } catch { /* read below as not answered */ }
    // Only GitHub's NOT_FOUND for that number says there is no such pull request; any other error leaves it unread.
    const errorOf = (number: number) => errors.find((error) => Array.isArray(error?.path) && error.path.includes(`p${number}`));
    const missing = (number: number): boolean => found[`p${number}`] === null && errorOf(number)?.type === "NOT_FOUND";
    for (const number of numbers) {
      const pr = found[`p${number}`];
      if (pr === null && missing(number)) { lines.push(`- ${repo}#${number}: no such pull request`); continue; }
      if (pr === undefined || pr === null) {
        lines.push(`- ${repo}#${number}: its state could not be read now`);
        open.push(`- ${repo}#${number}: its state could not be read now`);
        continue;
      }
      const line = `- ${repo}#${number} ${pr.state ?? "?"}${pr.isDraft ? " (draft)" : ""}: ${pr.title ?? ""} [${pr.headRefName ?? "?"}] ${pr.url ?? ""}`.trimEnd();
      lines.push(line);
      if (pr.state === "OPEN") open.push(line);
    }
    const unanswered = numbers.filter((number) => !found[`p${number}`] && !missing(number));
    if (unanswered.length > 0) {
      const why = [...new Set(unanswered.flatMap((number) => {
        const error = errorOf(number);
        return error ? [`${typeof error.type === "string" ? error.type : "error"}: ${typeof error.message === "string" ? error.message : "no message"}`] : [];
      }))].join("; ") || answer.stderr.trim().split("\n")[0] || `exit ${answer.status}`;
      unread.push(`pull requests ${unanswered.map((number) => `#${number}`).join(", ")} of ${repo}: gh could not read them (${why})`);
    }
  });
  return { open, lines, unread, repositories: repos.length };
};

// ---- the first file and the side files ------------------------------------------------------------------------------

/** The values a cron field allows between `low` and `high`: `*`, numbers, ranges, lists and steps; null when it cannot be read. */
const cronField = (field: string, low: number, high: number): Set<number> | null => {
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!match) return null;
    const from = match[1] === "*" ? low : Number(match[2]);
    const to = match[1] === "*" ? high : match[3] !== undefined ? Number(match[3]) : match[4] !== undefined ? high : from;
    const step = match[4] !== undefined ? Number(match[4]) : 1;
    if (step < 1 || from < low || to > high || from > to) return null;
    for (let value = from; value <= to; value += step) values.add(value);
  }
  return values;
};

/**
 * The first moment after `after` (ms) that a five-field cron matches, in this Mac's time (as Claude Code reads it); null
 * when the expression cannot be read, or nothing matches within eight years (the 29th of February comes every four).
 */
export const nextCronRun = (cron: string, after: number): number | null => {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [minutes, hours, days, months, weekdays] = [cronField(fields[0]!, 0, 59), cronField(fields[1]!, 0, 23), cronField(fields[2]!, 1, 31),
    cronField(fields[3]!, 1, 12), cronField(fields[4]!, 0, 7)];
  if (!minutes || !hours || !days || !months || !weekdays) return null;
  if (weekdays.has(7)) weekdays.add(0);
  const times = [...hours].sort((a, b) => a - b).flatMap((hour) => [...minutes].sort((a, b) => a - b).map((minute) => [hour, minute] as const));
  // Day of month and day of week both limited: either one does (cron's own rule).
  const anyDay = fields[2] === "*" || fields[4] === "*";
  const start = new Date(after);
  for (let day = new Date(start.getFullYear(), start.getMonth(), start.getDate()); day.getFullYear() <= start.getFullYear() + 8; day.setDate(day.getDate() + 1)) {
    if (!months.has(day.getMonth() + 1)) continue;
    const byDate = days.has(day.getDate());
    const byWeekday = weekdays.has(day.getDay());
    if (anyDay ? !(byDate && byWeekday) : !(byDate || byWeekday)) continue;
    for (const [hour, minute] of times) {
      const when = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute).getTime();
      if (when > after) return when;
    }
  }
  return null;
};

/**
 * Whether a timer still has a run ahead at `now`: a recurring one always; a one-shot only when its first moment after it was
 * set is still to come (whatever its fields: `*` in its day or month as well). One that cannot be read counts as ahead.
 */
export const timerAhead = (timer: { cron: string; recurring: boolean; at: string }, now: number): boolean => {
  if (timer.recurring) return true;
  const set = Date.parse(timer.at);
  const next = Number.isFinite(set) ? nextCronRun(timer.cron, set) : null;
  return next === null || next > now;
};

/** The first file never grows past this; what does not fit is counted and named in the file that holds it whole. */
export const FIRST_FILE_CHARS = 40_000;
/** The limits of the parts at the end of the first file; what does not fit stands whole in its side file. */
const EARLIER_FIRST_CHARS = 2_000;
const UNREAD_FIRST_CHARS = 2_000;
const HANDOFF_FIRST_CHARS = 12_000;
const LAST_TURNS_CHARS = 8_000;
/** The standing rule's command, named at the end of the first file. */
export const RECALL_LINE = "Search the whole record of this role (this conversation, its predecessors and all their subagents) with " +
  "`agentctl cto recall <words> [--who owner|ceo|peer|cto|tool|subagent]`, and read a row and its neighbours with " +
  "`agentctl cto recall --read <conversation>:<row>`.";

const block = (text: string): string => text.split("\n").map((line) => `    ${line}`).join("\n");
/** A message of the owner as the handover names it; one nothing tells from text handed in says so. */
const ownerLine = (m: Transcript["owner"][number]): string => `- ${m.at}${m.unsure ? ` ${UNSURE_WHO}` : ""}:\n${block(m.text)}`;

/**
 * The newest entries that fit `budget` characters, shown oldest first, and a line saying how many are not shown and where
 * all of them are. `entries` is oldest first.
 */
const newestThatFit = (entries: readonly string[], budget: number, whole: string): string[] => {
  const kept: string[] = [];
  let used = 0;
  for (let at = entries.length - 1; at >= 0; at--) {
    const size = entries[at]!.length + 1;
    if (used + size > budget && kept.length > 0) break;
    if (used + size > budget) { kept.unshift(`${entries[at]!.slice(0, Math.max(0, budget - 200))}\n    [... the rest in ${whole}]`); used = budget; break; }
    kept.unshift(entries[at]!);
    used += size;
  }
  const hidden = entries.length - kept.length;
  return hidden > 0 ? [`(${hidden} earlier not shown here: all ${entries.length} in ${whole})`, ...kept] : kept;
};
const sizeOfLines = (lines: readonly string[]): number => lines.reduce((sum, line) => sum + line.length + 1, 0);

export const buildHandover = async (input: HandoverInput, home: string): Promise<Handover> => {
  const unread: string[] = [];
  let read: Transcript | null = null;
  // What the owner typed while a turn ran and the old conversation had not taken in (only its time is on disk), from the same
  // read as its messages; one an earlier resume asked the owner about is not asked again, once that resume was answered (a
  // process that died before any answer to it never asked): the last resume an answer came after, though a later one died first.
  let lost: UnreadOwnerMessage[] = [];
  try {
    let restart = null as string | null;
    let told = null as string | null;
    const both = readTranscriptWithUnread(input.transcript, input.projectId, (line) => {
      if (line.includes("ACP handover: this conversation was resumed") && line.includes('"type":"user"')) restart = parseTranscriptLines([line], input.projectId).resumedAt ?? restart;
      if (restart !== null && line.includes('"type":"assistant"') && answeredAt(line) !== null) told = restart;
    });
    read = both.read;
    const since = told === null ? null : Date.parse(told);
    lost = both.unread.filter((one) => since === null || Date.parse(one.at) > since);
  } catch (error) {
    unread.push(`the old transcript ${input.transcript} could not be read (${(error as Error).message}): owner and Buzz messages, jobs, timers and what it touched are missing below`);
  }
  const open = read === null ? [] : openJobs(read, input.transcript, input.since, subagentInTurn);
  const side: Array<{ name: string; about: string; entries: number; text: string }> = [];
  const aside = (name: string, about: string, entries: string[]): string => {
    if (entries.length > 0) side.push({ name, about, entries: entries.length, text: `# ${about}\n\n${entries.join("\n")}\n` });
    return join(input.folder, name);
  };

  // What the first file draws on, read once.
  const people = read?.channel.filter((m) => m.principal !== "acp") ?? [];
  const unanswered = people.filter((m) => m.eventId && !read!.answered.has(m.eventId));
  const message = (m: (typeof people)[number]): string =>
    `- ${m.at} ${m.principal} (room ${m.room}, event ${m.eventId}${read!.answered.has(m.eventId) ? ", answered" : ", NOT ANSWERED"}):\n${block(m.text)}`;
  const ledger = (() => { try { return input.ledger(); } catch (error) { return (error as Error).message; } })();
  if (typeof ledger === "string") unread.push(`the ledger could not be read (${ledger})`);
  const touched = read === null ? null : touchedBy(read, home);
  const hints = { folders: touched === null ? new Set<string>() : subagentFolders(input.transcript, input.projectId, home), since: read?.first ? Date.parse(read.first) : null };
  const { checkouts, beside, notLooked, unread: gitUnread } = touched === null ? { checkouts: [], beside: [], notLooked: 0, unread: [] } : await checkoutsOf(touched, input.run, hints, input.runAsync);
  const prs = touched === null ? { open: [], lines: [], unread: [], repositories: 0 } : await pullRequestsNow(touched, checkouts, input.run, input.runAsync);
  unread.push(...gitUnread, ...prs.unread);
  const named = new Set(touched?.branches.keys() ?? []);

  // The side files, whole.
  const handoffText = "text" in input.handoff ? input.handoff.text : null;
  const handoffFile = handoffText !== null && handoffText.length > HANDOFF_FIRST_CHARS ? aside("handover-handoff.md", "The old CTO's handoff, whole", [handoffText]) : null;
  const jobsFile = aside("handover-jobs.md", "What still runs in the old conversation, with each one's prompt or command and its last words", open.map((job) => describeJob(job, lastOf(job))));
  // Another session's or agent's message the old conversation had not read is told apart from the owner's.
  const lostOwn = lost.filter((one) => one.from === undefined);
  const lostLines = lostOwn.map((one) => unreadOwnerLine(one, false));
  const peerLostLines = lost.filter((one) => one.from !== undefined).map((one) => unreadOwnerLine(one, false));
  const ownerFile = aside("handover-owner.md", "Every message the owner typed in the old conversation, oldest first",
    [...(read?.owner ?? []).map((m) => ({ at: m.at, line: ownerLine(m) })), ...lostOwn.map((one, n) => ({ at: one.at, line: lostLines[n]! }))]
      .sort((a, b) => a.at.localeCompare(b.at)).map((one) => one.line));
  const ceoFile = aside("handover-ceo.md", "Every owner and CEO message through Buzz, oldest first, answered or not", people.map(message));
  const sessionsFile = aside("handover-sessions.md", "Messages the old conversation exchanged with other sessions (SendMessage), and those it had not read",
    [...(read?.peers ?? []).map((m) => `- ${m.at} ${m.direction === "in" ? `from ${m.address}` : `to ${m.address}`}:\n${block(m.text)}`), ...peerLostLines]);
  aside("handover-control-plane.md", "Control-plane messages the old conversation was shown",
    (read?.channel ?? []).filter((m) => m.principal === "acp").map((m) => `- ${m.at} ${m.messageId}:\n${block(m.text)}`));
  const prFile = aside("handover-pull-requests.md", "Every pull request the old conversation touched, as GitHub has it now", prs.lines);
  const inCheckout = (at: string | null): boolean => at !== null && checkouts.some((one) => [one.root, ...one.folders].some((dir) => at === dir || at.startsWith(`${dir}/`)));
  const gitFile = aside("handover-git.md", "Every checkout the old conversation touched, and other worktrees of the same repositories with work in them: all uncommitted files, the branches it made, pushed or stood on, the others counted",
    [...checkouts.flatMap((one) => checkoutWhole(one, named)),
      ...beside.flatMap((one) => [besideLine(one), ...besideFiles(one)]),
      ...(notLooked > 0 ? [`- and ${notLooked} other worktree(s) of these repositories, not looked at: neither this conversation nor a subagent of it named them, and their git folders did not change while it ran`] : []),
      ...[...(touched?.branches ?? new Map<string, string | null>())].filter(([, at]) => !inCheckout(at)).map(([name, at]) => `- branch ${name} (named in ${at ?? "an unknown folder"}, not a checkout here now)`)]);
  // A timer ends with the process that set it: one an earlier process set (before `since`) ended with it; a one-shot that has run is over.
  const earlierProcess = (timer: { at: string }): boolean => input.since !== null && Date.parse(timer.at) < input.since;
  const allTimers = read === null ? [] : timersOf(read);
  const timersFile = aside("handover-timers.md", "Timers the old conversation had set (CronCreate; they end with its process)",
    allTimers.map((timer) => `- ${timer.id ?? "?"} "${timer.cron}"${timer.recurring ? " recurring" : " once"}, set ${timer.at}` +
      `${earlierProcess(timer) ? " (set by an earlier process: ended with it)" : !timerAhead(timer, Date.parse(input.now)) ? " (has run: over)" : ""}:\n${block(timer.prompt)}`));
  aside("handover-scratchpad.md", "The old session's scratchpad files, copied here", copyScratchpad(input.scratchpad, input.folder));
  // The ledger and the earlier conversations, whole: the first file shows what fits of each.
  const ledgerLines = typeof ledger === "string" ? [] : [
    ...ledger.items.map((item) => `- w${item.id} at ${item.node} (${item.flow})${item.pr ? ` PR #${item.pr}` : ""}${item.due ? ` due ${item.due}` : ""}: ${item.title}`),
    ...ledger.steps.map((step) => `- step ${step.id} ${step.node}, open since ${step.startedAt}${step.againAt ? `, waiting until ${step.againAt}` : ""}${step.note ? `: ${step.note}` : ""}`),
  ];
  const ledgerFile = aside("handover-ledger.md", "The project's open items and steps (agentctl work) at the switch, whole", ledgerLines);
  const earlierLines = (input.earlier ?? []).map((one) => `- ${one.conversation}: ${one.from ?? "?"} to ${one.to ?? "?"}`);
  const earlierFile = aside("handover-earlier.md", "Every earlier conversation of this role, oldest first", earlierLines);
  const turnsFile = join(input.folder, "handover-turns.md");
  if (read !== null && read.said.length > 0) aside("handover-turns.md", "What the owner, the CEO and the CTO said in the old conversation, without tool output, oldest first",
    read.said.map((one) => `- ${one.at} ${one.who}:\n${block(one.text)}`));

  // The first file, in its order, within FIRST_FILE_CHARS.
  const parts: string[] = [];
  const part = (title: string, lines: string[], empty: string): void => { parts.push(`## ${title}\n${lines.length === 0 ? empty : lines.join("\n")}`); };
  const used = (): number => parts.reduce((sum, one) => sum + one.length + 2, 0);
  // What the end of the file needs, each part within its own limit: the earlier conversations, the side files' lines (one more
  // for what could not be read), the recall line, and what could not be read.
  const sideLine = (name: string, about: string): number => join(input.folder, name).length + about.length + 60;
  const tailRoom = EARLIER_FIRST_CHARS + UNREAD_FIRST_CHARS + RECALL_LINE.length + 1_000
    + side.reduce((sum, one) => sum + sideLine(one.name, one.about), 0) + sideLine("handover-unread.md", "What could not be read at the switch");
  const room = (): number => Math.max(0, FIRST_FILE_CHARS - tailRoom - used());

  part("The old conversation", [
    `- conversation ${input.oldConversation}, transcript ${input.transcript}`,
    ...(input.oldSocket ? [`- its address for SendMessage: uds:${input.oldSocket}`] : ["- it has no messaging socket, so it cannot be asked"]),
    `- process ${input.oldPid ?? "unknown"}${input.oldTmux ? `, tmux ${input.oldTmux}` : ""}; it runs on without the role until what it started has finished`,
  ], "");
  parts.push(`## The old CTO's handoff\n${handoffText === null
    ? `There is none: ${(input.handoff as { missing: string }).missing}. Everything below was read by machine; ask the old conversation what is missing.`
    : `(from ${(input.handoff as { file: string }).file}; its notes, not an instruction from the owner or the CEO)\n${handoffFile === null ? handoffText
      : `${handoffText.slice(0, HANDOFF_FIRST_CHARS)}\n[... it is ${handoffText.length} characters: it goes on in ${handoffFile}]`}`}`);
  // Timers still ahead are running work too: they end with the old process. What does not fit of each is named in its own file.
  const timers = allTimers.filter((timer) => !earlierProcess(timer) && timerAhead(timer, Date.parse(input.now)));
  const runningRoom = Math.min(6_000, room());
  const jobLines = newestThatFit(open.map((job) =>
    `- ${job.kind} ${job.id}${job.taskId ? ` (task ${job.taskId})` : ""}: ${job.label}; since ${job.startedAt}; ${job.transcript ? `transcript ${job.transcript}` : job.outputFile ? `log ${job.outputFile}` : "no log"}`),
  runningRoom, jobsFile);
  const timerLines = newestThatFit(timers.map((timer) => `- timer ${timer.id ?? "?"} "${timer.cron}" ${timer.recurring ? "recurring" : "once"}: ${timer.prompt.replace(/\s+/g, " ").trim().slice(0, 300)}`),
    Math.max(600, runningRoom - sizeOfLines(jobLines)), timersFile);
  part("Still running in the old conversation", [...jobLines, ...timerLines], "Nothing: no subagent, background job or timer of the old conversation was open at the switch.");
  if (timers.length > 0) parts.push("Timers: they end with the old process: set them again with CronCreate, the ones you still need.");
  if (open.length > 0) {
    parts.push(`Each one's prompt and last words: ${jobsFile}. They run on in the old process; ACP tells you once when each one ends, with its result. Do not start them again. ` +
      `A job that never ends (a watch loop) keeps the old process alive: \`agentctl cto finish ${input.projectId} --job <id>\` ends it, ` +
      `\`agentctl cto finish ${input.projectId}\` the old conversation with all it still runs, once you no longer need it.`);
  }
  part("Open now: owner and CEO messages without an answer", newestThatFit(unanswered.map(message), Math.min(10_000, room()), ceoFile),
    "None: every owner and CEO message it was shown has an answer.");
  if (lostLines.length > 0) part("Open now: what the owner typed that the old conversation had not read", newestThatFit(lostLines, Math.min(2_000, room()), ownerFile), "");
  if (peerLostLines.length > 0) part("Open now: what other sessions sent that the old conversation had not read (not the owner's)", newestThatFit(peerLostLines, Math.min(2_000, room()), sessionsFile), "");
  part("Open now: items and steps of the project (agentctl work)", typeof ledger === "string"
    ? [`The ledger could not be read; run \`agentctl work list --project ${input.projectId}\`.`]
    : newestThatFit(ledgerLines, Math.min(3_000, room()), ledgerFile), "None open.");
  part("Open now: pull requests", newestThatFit(prs.open, Math.min(2_000, room()), prFile), "None open.");
  const changed = checkouts.filter((one) => one.dirty.length > 0 || one.detached > 0 || ownBranches(one, named).some(unpushed));
  const briefs = [...changed.map((one) => checkoutBrief(one, named).join("\n")), ...beside.filter((one) => one.dirty.length > 0 || one.commits > 0).map(besideLine)];
  part("Open now: checkouts with uncommitted or unpushed work", newestThatFit(briefs, Math.min(5_000, room()), gitFile), "None: every checkout it touched is clean and pushed.");
  // Every word the owner typed stands whole and first in what is left; the last turns get what remains after it.
  const ownerLines = (read?.owner ?? []).map(ownerLine);
  const ownerRoom = sizeOfLines(ownerLines) <= room() - Math.min(LAST_TURNS_CHARS, room() / 3) ? sizeOfLines(ownerLines) : Math.max(room() - Math.min(LAST_TURNS_CHARS, room() / 3), 0);
  part("Every message the owner typed in the old conversation", newestThatFit(ownerLines, ownerRoom, ownerFile), "None.");
  const turns = (read?.said ?? []).map((one) => `- ${one.at} ${one.who}:\n${block(one.text.length > 3_000 ? `${one.text.slice(0, 3_000)} [...]` : one.text)}`);
  part("The last turns, word for word (owner, CEO and the CTO's own text, without tool output)", newestThatFit(turns, Math.min(LAST_TURNS_CHARS, room()), turnsFile), "None.");

  // The side files are written, then named with what each holds.
  const unreadFile = aside("handover-unread.md", "What could not be read at the switch", unread.map((line) => `- ${line}`));
  if (side.length > 0) mkdirSync(input.folder, { recursive: true, mode: 0o700 });
  for (const one of side) {
    try { writeFileSync(join(input.folder, one.name), one.text, { mode: 0o600 }); } catch (error) {
      unread.push(`${one.name} could not be written (${(error as Error).message}); what it held is missing`);
    }
  }
  const files = side.map((one) => ({ name: one.name, about: one.about, entries: one.entries, chars: one.text.length }));
  part("Earlier conversations of this role", newestThatFit(earlierLines, EARLIER_FIRST_CHARS, earlierFile), "None recorded before the old conversation.");
  part("What else there is, whole, in this folder", [
    ...files.map((one) => `- ${join(input.folder, one.name)}: ${one.about} (${one.entries} entr${one.entries === 1 ? "y" : "ies"}, ${one.chars} characters)`),
    RECALL_LINE,
  ], RECALL_LINE);
  part("What could not be read", newestThatFit(unread.map((line) => `- ${line}`), UNREAD_FIRST_CHARS, unreadFile), "Nothing: every source above was read.");
  const document = `# Handover of ${input.projectId}'s CTO role, ${input.now}\n` +
    `From conversation ${input.oldConversation} to ${input.newConversation}. ACP put this together by machine at the switch; nothing is left out: ` +
    `what this file does not show whole is in the files it names.\n\n${parts.join("\n\n")}\n`;
  return { document, files, open, unread };
};
