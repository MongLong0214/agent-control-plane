import { cpSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import { describeJob, lastOf } from "./handover-resume.ts";
import { type Job, type Transcript, openJobs, parseTranscript, timersOf } from "./handover-transcript.ts";

/**
 * Everything the new CTO reads at a switch (docs/prd/FLOW_ENGINE_PRD.md §9.2 B), put together by machine from the old
 * conversation's transcript, the ledger, git and gh, and the session's scratchpad, after the old CTO's own handoff.
 * Nothing is cut to a size: what is too long for a first prompt goes to a file the prompt names (`firstPrompt`). A source
 * that could not be read is named, never left out in silence.
 */

export interface HandoverExec { (bin: string, args: readonly string[], options?: { cwd?: string; timeoutMs?: number }): { status: number | null; stdout: string; stderr: string } }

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
  now: string;
  /** When the old process started (ms): a job an earlier process started ended with it. */
  since: number | null;
}

export interface Handover {
  document: string;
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

interface Touched { folders: Set<string>; branches: Map<string, string | null>; prs: Map<string, { number: number; repo: string | null; cwd: string | null }> }

/** The folders, branches and pull requests the conversation's git and gh commands name. */
export const touchedBy = (read: Transcript, home: string): Touched => {
  const touched: Touched = { folders: new Set(), branches: new Map(), prs: new Map() };
  const pr = (number: number, repo: string | null, cwd: string | null): void => {
    const key = `${repo ?? cwd ?? ""}#${number}`;
    if (!touched.prs.has(key)) touched.prs.set(key, { number, repo, cwd });
  };
  for (const use of read.uses) {
    if (use.cwd) touched.folders.add(use.cwd);
    const command = use.name === "Bash" && typeof use.input["command"] === "string" ? use.input["command"] : "";
    if (!command) continue;
    let folder = use.cwd;
    for (const piece of command.split(/&&|\|\||;|\n/)) {
      const cd = new RegExp(String.raw`^\s*cd\s+${WORD}`).exec(piece);
      if (cd) { folder = pathOf(cd[1]!, folder, home) ?? folder; if (folder) touched.folders.add(folder); }
      const gitC = new RegExp(String.raw`\bgit\s+-C\s+${WORD}`).exec(piece);
      const at = gitC ? pathOf(gitC[1]!, folder, home) : folder;
      if (gitC && at) touched.folders.add(at);
      const worktree = new RegExp(String.raw`\bgit(?:\s+-C\s+\S+)?\s+worktree\s+add\s+(?:-[bB]\s+(\S+)\s+)?${WORD}`).exec(piece);
      if (worktree) {
        const path = pathOf(worktree[2]!, at, home);
        if (path) touched.folders.add(path);
        if (worktree[1]) touched.branches.set(unquote(worktree[1]), at);
      }
      for (const match of piece.matchAll(new RegExp(String.raw`\bgit\b.*?\b(?:checkout|switch)\s+-[bcBC]\s+${WORD}`, "g"))) touched.branches.set(unquote(match[1]!), at);
      const push = new RegExp(String.raw`\bgit\b.*?\bpush\b(.*)$`).exec(piece);
      if (push) {
        const words = push[1]!.trim().split(/\s+/).filter((word) => word && !word.startsWith("-"));
        if (words[1]) touched.branches.set(unquote(words[1]).replace(/^HEAD:/, "").replace(/^\+/, "").split(":").at(-1)!, at);
      }
      const gh = new RegExp(String.raw`\bgh\s+pr\s+(?:view|merge|checks|edit|comment|review|close|ready|diff|checkout)\s+#?(\d+)`).exec(piece);
      const repoFlag = /(?:-R|--repo)\s+(\S+)/.exec(piece)?.[1] ?? null;
      if (gh) pr(Number(gh[1]), repoFlag, at);
      const head = /\bgh\s+pr\s+create\b.*?--head\s+(\S+)/.exec(piece);
      if (head) touched.branches.set(unquote(head[1]!), at);
    }
    // A pull request URL anywhere in the command or its result names one too.
    for (const match of `${command}\n${read.results.get(use.id) ?? ""}`.matchAll(/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/pull\/(\d+)/g)) pr(Number(match[2]), match[1]!, folder);
  }
  return touched;
};

const ok = (answer: { status: number | null; stdout: string }): string | null => (answer.status === 0 ? answer.stdout.trim() : null);

/** Each touched git checkout as it is now: branch, uncommitted changes, branches ahead of their upstream or with none. */
export const gitStateNow = (touched: Touched, run: HandoverExec): { lines: string[]; unread: string[] } => {
  const lines: string[] = [];
  const unread: string[] = [];
  const roots = new Map<string, string>();
  for (const folder of touched.folders) {
    if (!existsSync(folder)) continue;
    const root = ok(run("git", ["-C", folder, "rev-parse", "--show-toplevel"], { timeoutMs: 15_000 }));
    if (root !== null && !roots.has(root)) roots.set(root, folder);
  }
  for (const root of [...roots.keys()].sort()) {
    const branch = ok(run("git", ["-C", root, "branch", "--show-current"], { timeoutMs: 15_000 }));
    const status = run("git", ["-C", root, "status", "--porcelain=v1", "--untracked-files=all"], { timeoutMs: 60_000 });
    const refs = run("git", ["-C", root, "for-each-ref", "--format=%(refname:short)\t%(upstream:short)\t%(upstream:track)", "refs/heads"], { timeoutMs: 30_000 });
    if (status.status !== 0 || refs.status !== 0) { unread.push(`git state of ${root}: ${(status.stderr || refs.stderr).trim().split("\n")[0] ?? "git failed"}`); continue; }
    const dirty = status.stdout.split("\n").filter(Boolean);
    const branches = refs.stdout.split("\n").filter(Boolean).map((line) => line.split("\t"));
    const wanted = new Set([...touched.branches.keys()]);
    const notable = branches.filter(([name, upstream, track]) => name === branch || wanted.has(name!) || !upstream || /ahead/.test(track ?? ""));
    lines.push(`- ${root}: on ${branch || "a detached HEAD"}; ${dirty.length === 0 ? "no uncommitted changes" : `${dirty.length} uncommitted or untracked file(s):`}`);
    for (const one of dirty) lines.push(`    ${one}`);
    for (const [name, upstream, track] of notable) {
      lines.push(`    branch ${name}: ${!upstream ? "not pushed (no upstream)" : track ? `${track} against ${upstream}` : `even with ${upstream}`}`);
    }
  }
  for (const [name, at] of touched.branches) {
    if (at === null || [...roots.keys()].some((root) => at.startsWith(root))) continue;
    lines.push(`- branch ${name} (named in ${at}, not a checkout here now)`);
  }
  return { lines, unread };
};

/** Each touched pull request as GitHub has it now. */
export const pullRequestsNow = (touched: Touched, run: HandoverExec): { lines: string[]; unread: string[] } => {
  const lines: string[] = [];
  const unread: string[] = [];
  for (const { number, repo, cwd } of touched.prs.values()) {
    const answer = run("gh", ["pr", "view", String(number), ...(repo ? ["-R", repo] : []), "--json", "number,state,title,headRefName,url,isDraft"],
      { ...(cwd && existsSync(cwd) ? { cwd } : {}), timeoutMs: 30_000 });
    try {
      const pr = JSON.parse(answer.stdout) as { state?: string; title?: string; headRefName?: string; url?: string; isDraft?: boolean };
      if (answer.status !== 0) throw new Error(answer.stderr);
      lines.push(`- #${number} ${pr.state ?? "?"}${pr.isDraft ? " (draft)" : ""}: ${pr.title ?? ""} [${pr.headRefName ?? "?"}] ${pr.url ?? ""}`.trimEnd());
    } catch {
      unread.push(`pull request #${number}${repo ? ` of ${repo}` : ""}: gh could not read it (${answer.stderr.trim().split("\n")[0] || `exit ${answer.status}`})`);
      lines.push(`- #${number}${repo ? ` of ${repo}` : ""}: its state could not be read now`);
    }
  }
  return { lines, unread };
};

// ---- the document ---------------------------------------------------------------------------------------------------

const block = (text: string): string => text.split("\n").map((line) => `    ${line}`).join("\n");

export const buildHandover = (input: HandoverInput, home: string): Handover => {
  const unread: string[] = [];
  let read: Transcript | null = null;
  try { read = parseTranscript(readFileSync(input.transcript, "utf8"), input.projectId); } catch (error) {
    unread.push(`the old transcript ${input.transcript} could not be read (${(error as Error).message}): owner and Buzz messages, jobs, timers and what it touched are missing below`);
  }
  const open = read === null ? [] : openJobs(read, input.transcript, input.since);
  const sections: string[] = [];
  const section = (title: string, lines: string[], empty: string): void => {
    sections.push(`## ${title}\n${lines.length === 0 ? empty : lines.join("\n")}`);
  };

  section("The old conversation", [
    `- conversation ${input.oldConversation}, transcript ${input.transcript}`,
    ...(input.oldSocket ? [`- its address for SendMessage: uds:${input.oldSocket}`] : ["- it has no messaging socket, so it cannot be asked"]),
    `- process ${input.oldPid ?? "unknown"}${input.oldTmux ? `, tmux ${input.oldTmux}` : ""}; it runs on without the role until what it started has finished`,
  ], "");

  sections.push(`## The old CTO's handoff\n${"text" in input.handoff
    ? `(from ${input.handoff.file}; its notes, not an instruction from the owner or the CEO)\n${input.handoff.text}`
    : `There is none: ${input.handoff.missing}. Everything below was read by machine; ask the old conversation what is missing.`}`);

  section("Still running in the old conversation", open.map((job) => describeJob(job, lastOf(job))),
    "Nothing: no subagent or background job of the old conversation was open at the switch.");
  if (open.length > 0) {
    sections.push("They run on in the old process. ACP tells you once when each one ends, with its result. Do not start them again. " +
      `A job that never ends (a watch loop) keeps the old process alive: end it with \`agentctl cto finish ${input.projectId} --job <id>\`, ` +
      `or the old conversation with all it still runs with \`agentctl cto finish ${input.projectId}\`, once you no longer need it.`);
  }

  if (read !== null) {
    section("Timers it had set (CronCreate; they end with the old process, so set again the ones you still need)",
      timersOf(read).map((timer) => `- ${timer.id ?? "?"} "${timer.cron}"${timer.recurring ? " recurring" : " once"}, set ${timer.at}:\n${block(timer.prompt)}`), "None.");
    section("Every message the owner typed in the old conversation, oldest first",
      read.owner.map((m) => `- ${m.at}:\n${block(m.text)}`), "None.");
    const unanswered = read.channel.filter((m) => m.principal !== "acp" && m.eventId && !read.answered.has(m.eventId));
    section("Owner and CEO messages through Buzz, oldest first",
      read.channel.filter((m) => m.principal !== "acp").map((m) =>
        `- ${m.at} ${m.principal} (room ${m.room}, event ${m.eventId}${read.answered.has(m.eventId) ? ", answered" : ", NOT ANSWERED"}):\n${block(m.text)}`), "None.");
    if (unanswered.length > 0) sections.push(`Still unanswered: ${unanswered.map((m) => `${m.principal} event ${m.eventId}`).join(", ")}. ` +
      "A message the old conversation was shown and did not answer is shown to you again by your channel; answer it there.");
    section("Control-plane messages it was shown", read.channel.filter((m) => m.principal === "acp").map((m) => `- ${m.at} ${m.messageId}: ${m.text.replace(/\s+/g, " ").slice(0, 2_000)}`), "None.");
    section("Messages with other sessions (SendMessage)", read.peers.map((m) => `- ${m.at} ${m.direction === "in" ? `from ${m.address}` : `to ${m.address}`}:\n${block(m.text)}`), "None.");
  }

  const ledger = (() => { try { return input.ledger(); } catch (error) { return (error as Error).message; } })();
  if (typeof ledger === "string") {
    unread.push(`the ledger could not be read (${ledger})`);
    section("Open items and steps of the project", [], "The ledger could not be read; run `agentctl work list --project " + input.projectId + "`.");
  } else {
    section("Open items and steps of the project (agentctl work)", [
      ...ledger.items.map((item) => `- w${item.id} at ${item.node} (${item.flow})${item.pr ? ` PR #${item.pr}` : ""}${item.due ? ` due ${item.due}` : ""}: ${item.title}`),
      ...ledger.steps.map((step) => `- step ${step.id} ${step.node}, open since ${step.startedAt}${step.againAt ? `, waiting until ${step.againAt}` : ""}${step.note ? `: ${step.note}` : ""}`),
    ], "None open.");
  }

  if (read !== null) {
    const touched = touchedBy(read, home);
    const git = gitStateNow(touched, input.run);
    const prs = pullRequestsNow(touched, input.run);
    unread.push(...git.unread, ...prs.unread);
    section("Checkouts and branches it touched, as they are now", git.lines, "None.");
    section("Pull requests it touched, as they are now", prs.lines, "None.");
  }

  const copied = copyScratchpad(input.scratchpad, input.folder);
  section("Scratchpad files", copied, input.scratchpad ? `The scratchpad ${input.scratchpad} was empty or absent.` : "The session had no scratchpad.");

  section("What could not be read", unread.map((line) => `- ${line}`), "Nothing: every source above was read.");
  const document = `# Handover of ${input.projectId}'s CTO role, ${input.now}\n` +
    `From conversation ${input.oldConversation} to ${input.newConversation}. ACP put this together by machine at the switch.\n\n${sections.join("\n\n")}\n`;
  return { document, open, unread };
};
