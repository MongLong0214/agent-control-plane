/**
 * What runs under a CTO's claude process, read from the process table: the Bash tool's shells (their command lines name
 * Claude Code's shell snapshots) and every process under each. The handover follower reads it beside the transcript to
 * know whether anything of a finishing conversation still runs (docs/prd/FLOW_ENGINE_PRD.md §9.2), and `cto finish
 * --job` to find the processes of one job. The transcript side is `src/cto/handover-transcript.ts`.
 */

/** One Bash tool job under the old process: the shell the tool started, and every pid under it. */
export interface BashJob { pid: number; command: string; etime: string; pids: Array<{ pid: number }> }

const cut = (text: string, max: number): string => {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};

/** The user's command in a Bash tool shell: the single-quoted text after `eval`, its `'"'"'` and `'\''` joins undone. */
export const evalText = (command: string): string | null => {
  const at = command.indexOf(" eval '");
  if (at < 0) return null;
  let text = "";
  for (let i = at + 6; i < command.length;) {
    const c = command[i];
    const close = c === "'" || c === '"' ? command.indexOf(c, i + 1) : -1;
    if (close > 0) { text += command.slice(i + 1, close); i = close + 1; } else if (c === "\\" && i + 1 < command.length) { text += command[i + 1]; i += 2; } else break;
  }
  return text;
};

/**
 * The Bash tool's jobs under `root` in `ps -A -o pid=,ppid=,etime=,command=`: each shell whose command line names
 * shell-snapshots, with every process under it. Null when the text holds no process table at all.
 */
export const bashJobsUnder = (ps: string, root: number): BashJob[] | null => {
  const rows = ps.split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), etime: m[3]!, command: m[4]! }] : [];
  });
  if (rows.length === 0) return null;
  const children = new Map<number, typeof rows>();
  for (const row of rows) if (row.pid !== row.ppid) children.set(row.ppid, [...(children.get(row.ppid) ?? []), row]);
  const jobs: BashJob[] = [];
  const seen = new Set<number>([root]);
  const walk = (pid: number, job: BashJob | null): void => {
    for (const child of children.get(pid) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      let under = job;
      if (under) under.pids.push({ pid: child.pid });
      else if (child.command.includes("shell-snapshots")) {
        under = { pid: child.pid, command: cut(evalText(child.command) ?? child.command, 2_000), etime: child.etime, pids: [{ pid: child.pid }] };
        jobs.push(under);
      }
      walk(child.pid, under);
    }
  };
  walk(root, null);
  return jobs;
};
