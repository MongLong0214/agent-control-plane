/**
 * The board (docs/prd/FLOW_ENGINE_PRD.md §9.1): one pure function from the ledger's rows to one structure, and the views
 * drawn from that structure alone — the terminal text, the Buzz canvas and the CEO's brief. Nobody edits a board; what it
 * shows is the ledger, so the views cannot disagree with it or with each other.
 */

export type ColumnKey = "planned" | "waiting" | "working" | "checking" | "deciding" | "done";

export const COLUMNS: readonly { key: ColumnKey; name: string }[] = [
  { key: "planned", name: "예정" },
  { key: "waiting", name: "대기" },
  { key: "working", name: "진행" },
  { key: "checking", name: "확인" },
  { key: "deciding", name: "결정 필요" },
  { key: "done", name: "완료" },
];

export const OFF_BOOK = "장부 밖";
/** How many finished items the board keeps, newest first. */
export const DONE_SHOWN = 10;
/** About what a Buzz canvas, and a brief, holds. */
export const TEXT_BUDGET = 6_000;

/** Free text on one line: a line break in a title must not draw a heading of its own. */
export const fold = (text: string): string => text.replace(/\s+/gu, " ").trim();

/** One shell word in single quotes, so a line pasted into a shell runs no backtick, `$( )` or `$NAME` that a title holds. */
export const shellWord = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

/** Why the stall rule finds a step stuck (`StallWatch.stuck`). */
export type StuckWhy = "quiet" | "unseen" | "gone";
const STUCK_TEXT: Record<StuckWhy, string> = { quiet: "물어본 뒤에도 답 없음", unseen: "질문이 보이지 않음", gone: "맡은 세션 없음" };

/** One item as the ledger has it, with the kind of node it is at. */
export interface BoardRowItem {
  id: number;
  title: string;
  state: "planned" | "open" | "done" | "dropped";
  node: string;
  /** The kind of `node` in the item's flow; null when the flow does not read or the node is gone. */
  nodeKind: string | null;
  step: { id: string; roleKey: string | null; startedAt: string; againAt: string | null; note: string | null } | null;
  pr: number | null;
  /** `owner/name` of the item's repository, for links. */
  github: string | null;
  dueAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** Items it comes after that are not done. */
  waitsFor: number[];
  parent: number | null;
  goal: string | null;
  rank: number | null;
  issue: number | null;
  /** `work problem` lines written on its open step. */
  problems: string[];
  /** What the stall rule finds of its open step; null when it is not stuck. */
  stuck: { why: StuckWhy; since: string } | null;
}

export interface BoardRows {
  now: string;
  project: { id: string; name: string };
  /** Every unfinished item, and the newest finished ones. */
  items: BoardRowItem[];
  goals: { name: string; dueAt: string | null; done: number; total: number }[];
  /**
   * The owner's open pull requests no item is linked to, as the pull request reader last read them; `why`, for one that names
   * an open item it cannot be linked to, and `high` when it is to be reviewed.
   */
  unlinked: { repository: string; github: string; number: number; title: string; draft: boolean; why?: string; high?: boolean }[];
  /** Since when the CTO's session has been working with no open step; null when it is not. */
  workingOffBook: string | null;
}

export interface BoardItem {
  id: number;
  ref: string;
  title: string;
  node: string;
  /** Where it is, in plain Korean. */
  nodeText: string;
  holder: string | null;
  pr: { number: number; url: string | null } | null;
  since: string;
  due: string | null;
  late: boolean;
  /** What it waits for, in plain Korean. */
  waitsFor: string | null;
  /** Nobody is asked about its open step before this (`work wait`). */
  againAt: string | null;
  parent: number | null;
  goal: string | null;
  issue: number | null;
  dropped: boolean;
  problems: string[];
  stuck: { why: StuckWhy; since: string } | null;
}

export interface Board {
  project: { id: string; name: string };
  now: string;
  goals: { name: string; due: string | null; late: boolean; done: number; total: number }[];
  columns: { key: ColumnKey; name: string; items: BoardItem[] }[];
  offBook: {
    pulls: { repository: string; github: string; number: number; title: string; draft: boolean; url: string; why?: string; high?: boolean }[];
    session: { since: string } | null;
  };
}

const NODE_TEXT: Record<string, string> = {
  triage: "분류", plan: "계획", parts: "하위 작업", build: "만드는 중", ci: "CI 대기", landing: "병합 대기", sync: "충돌 해결",
  review: "리뷰", merge: "병합", ceo: "CEO 판단", brief: "기획", repo: "저장소 만들기", cto: "CTO 만들기", base: "기반 코드",
  rest: "남은 일 등록", end: "끝", joined: "끝", answered: "답함",
};
const KIND_TEXT: Record<string, string> = {
  task: "작업", split: "하위 작업", wait: "기다림", switch: "갈림길", end: "끝", review: "리뷰", run: "명령 실행", merge: "병합", ask: "소유자 확인",
};

/** A node in plain Korean: its usual name, else what its kind does, with the node's own name. */
export const nodeKorean = (node: string, kind: string | null): string =>
  NODE_TEXT[node] ?? (kind !== null && KIND_TEXT[kind] !== undefined ? `${KIND_TEXT[kind]}(${node})` : node);

/** Who holds a step: its role, the owner for a question to them, the engine for what it waits on itself. */
export const holderKorean = (roleKey: string | null, kind: string | null): string | null =>
  roleKey?.startsWith("PRIMARY_CTO:") ? "CTO" : roleKey === "CEO" ? "CEO" : kind === "ask" ? "소유자"
    : kind === null ? null : "엔진";

const WAIT_TEXT: Record<string, string> = { wait: "GitHub", review: "리뷰 판정", run: "명령 종료", merge: "병합 결과" };

const columnOf = (item: BoardRowItem): ColumnKey => {
  if (item.state === "planned") return "planned";
  if (item.state !== "open") return "done";
  if (item.step === null || item.nodeKind === "split") return "waiting";
  if (item.step.roleKey?.startsWith("PRIMARY_CTO:")) return "working";
  if (item.step.roleKey === "CEO" || item.nodeKind === "ask") return "deciding";
  return "checking";
};

const waitText = (item: BoardRowItem, column: ColumnKey, now: number): string | null => {
  if (item.waitsFor.length > 0) return `${item.waitsFor.map((id) => `w${id}`).join(", ")} 끝나기`;
  if (column === "waiting") return item.nodeKind === "split" ? "하위 item" : null;
  if (column === "deciding") return item.step?.roleKey === "CEO" ? "CEO 판단" : "소유자 답";
  if (column === "checking") return item.node === "ci" ? "CI 결과" : item.node === "landing" ? "병합" : WAIT_TEXT[item.nodeKind ?? ""] ?? null;
  const again = item.step?.againAt;
  if (column === "working" && again && Date.parse(again) > now) return `${shortTime(again)}까지${item.step!.note ? ` (${fold(item.step!.note)})` : ""}`;
  return null;
};

/** The board of one project from its rows. Pure: reads no clock, database or network. */
export const buildBoard = (rows: BoardRows): Board => {
  const now = Date.parse(rows.now);
  const columns = COLUMNS.map(({ key, name }) => ({ key, name, items: [] as BoardItem[] }));
  const byKey = new Map(columns.map((column) => [column.key, column]));
  const order = new Map<number, number>();
  for (const item of rows.items) {
    const column = columnOf(item);
    const since = item.step?.startedAt ?? (item.state === "planned" ? item.createdAt : item.updatedAt);
    order.set(item.id, column === "planned" ? item.rank ?? Number.MAX_SAFE_INTEGER : column === "done" ? -Date.parse(item.updatedAt) : item.id);
    byKey.get(column)!.items.push({
      id: item.id,
      ref: `w${item.id}`,
      title: item.title,
      node: item.node,
      nodeText: item.state === "planned" ? "예정" : item.state === "done" ? "완료" : item.state === "dropped" ? "버려짐" : nodeKorean(item.node, item.nodeKind),
      holder: item.state === "open" && item.step ? holderKorean(item.step.roleKey, item.nodeKind) : null,
      pr: item.pr === null ? null : { number: item.pr, url: item.github === null ? null : `https://github.com/${item.github}/pull/${item.pr}` },
      since,
      due: item.dueAt,
      late: item.dueAt !== null && (item.state === "open" || item.state === "planned") && Date.parse(item.dueAt) < now,
      waitsFor: item.state === "open" || item.state === "planned" ? waitText(item, column, now) : null,
      againAt: item.state === "open" ? item.step?.againAt ?? null : null,
      parent: item.parent,
      goal: item.goal,
      issue: item.issue,
      dropped: item.state === "dropped",
      problems: item.state === "open" ? item.problems : [],
      stuck: item.state === "open" ? item.stuck : null,
    });
  }
  for (const column of columns) column.items.sort((a, b) => order.get(a.id)! - order.get(b.id)! || a.id - b.id);
  byKey.get("done")!.items.splice(DONE_SHOWN);
  const goals = rows.goals.map((goal) => ({
    name: goal.name,
    due: goal.dueAt,
    late: goal.dueAt !== null && goal.done < goal.total && Date.parse(goal.dueAt) < now,
    done: goal.done,
    total: goal.total,
  })).sort((a, b) => (a.due === null ? 1 : 0) - (b.due === null ? 1 : 0) || (a.due ?? "").localeCompare(b.due ?? "") || a.name.localeCompare(b.name));
  return {
    project: rows.project,
    now: rows.now,
    goals,
    columns,
    offBook: {
      pulls: rows.unlinked.map((pull) => ({ ...pull, url: `https://github.com/${pull.github}/pull/${pull.number}` }))
        .sort((a, b) => a.github.localeCompare(b.github) || a.number - b.number),
      session: rows.workingOffBook === null ? null : { since: rows.workingOffBook },
    },
  };
};

// ---- views --------------------------------------------------------------------------------------------------------

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** `MM-DD HH:MM` in this machine's time zone. */
export const shortTime = (iso: string): string => {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? iso : `${pad2(at.getMonth() + 1)}-${pad2(at.getDate())} ${pad2(at.getHours())}:${pad2(at.getMinutes())}`;
};

/** One item on one line: the same in the terminal, the canvas and the brief. */
export const itemLine = (item: BoardItem, links = true): string => [
  `${item.ref} ${fold(item.title)}`,
  item.nodeText,
  ...(item.holder ? [item.holder] : []),
  ...(item.pr ? [`PR #${item.pr.number}${links && item.pr.url ? ` ${item.pr.url}` : ""}`] : []),
  `${shortTime(item.since)}부터`,
  ...(item.due ? [`기한 ${shortTime(item.due)}${item.late ? " 지남" : ""}`] : []),
  ...(item.waitsFor ? [`기다림: ${item.waitsFor}`] : []),
  ...(item.parent !== null ? [`w${item.parent}의 하위`] : []),
  ...(item.goal ? [`목표 ${fold(item.goal)}`] : []),
  ...(item.issue !== null ? [`이슈 #${item.issue}`] : []),
  ...(item.stuck ? [`멈춤: ${STUCK_TEXT[item.stuck.why]}, ${shortTime(item.stuck.since)}부터 소식 없음`] : []),
  ...item.problems.map((problem) => `문제: ${fold(problem)}`),
].join(" · ");

const offBookLines = (board: Board): string[] => [
  ...board.offBook.pulls.map((pull) => `- PR #${pull.number} ${fold(pull.title)}${pull.draft ? " (초안)" : ""} · ${pull.github} · ${pull.url}${pull.why ? ` · ${pull.why}` : ""}`),
  ...(board.offBook.session ? [`- CTO 세션이 열린 step 없이 일하는 중 · ${shortTime(board.offBook.session.since)}부터`] : []),
];

const goalLine = (board: Board): string[] =>
  board.goals.length === 0 ? [] : [`목표: ${board.goals.map((goal) => `${fold(goal.name)} ${goal.done}/${goal.total}${goal.due ? ` 기한 ${shortTime(goal.due)}${goal.late ? " 지남" : ""}` : ""}`).join(" · ")}`];

/**
 * The board as Markdown sections. `keep` says how many items of a column are written; the rest is one line, "외 N개".
 * No time of writing: an unchanged board reads the same.
 */
const sections = (board: Board, keep: Partial<Record<ColumnKey, number>> = {}): string[] => [
  `# ${fold(board.project.name)} 보드`,
  ...goalLine(board),
  ...board.columns.flatMap((column) => {
    const shown = column.items.slice(0, keep[column.key] ?? column.items.length);
    const rest = column.items.length - shown.length;
    return ["", `## ${column.name} (${column.items.length})`, ...shown.map((item) => `- ${itemLine(item)}`), ...(rest > 0 ? [`- 외 ${rest}개`] : [])];
  }),
  "",
  `## ${OFF_BOOK} (${board.offBook.pulls.length + (board.offBook.session ? 1 : 0)})`,
  ...offBookLines(board),
];

/** The terminal's text: the canvas with the time it was drawn. */
export const boardText = (board: Board): string => [...sections(board), "", `(${shortTime(board.now)} 기준)`].join("\n");

/** Done and planned are shortened first, then the rest, one item at a time, until the canvas fits. */
const SHORTEN_FIRST: ColumnKey[] = ["done", "planned", "waiting", "checking", "deciding", "working"];

/** The Buzz canvas: at most about `TEXT_BUDGET` characters. */
export const boardCanvas = (board: Board, budget = TEXT_BUDGET): string => {
  const keep: Partial<Record<ColumnKey, number>> = {};
  let text = sections(board).join("\n");
  for (const key of SHORTEN_FIRST) {
    const items = board.columns.find((column) => column.key === key)!.items.length;
    for (let n = items - 1; n >= 0 && text.length > budget; n -= 1) {
      keep[key] = n;
      text = sections(board, keep).join("\n");
    }
  }
  return text;
};

/** One line per project, for `agentctl board` with no project. */
export const boardSummary = (board: Board): string =>
  `${fold(board.project.name)}  ${board.columns.map((column) => `${column.name} ${column.items.length}`).join(" · ")} · ${OFF_BOOK} ${board.offBook.pulls.length + (board.offBook.session ? 1 : 0)}`;

// ---- the CEO's brief ----------------------------------------------------------------------------------------------

export interface BriefProject {
  id: string;
  name: string;
  /** Each item once, under its most urgent heading: what waits for the CEO or the owner, what the stall rule finds stuck,
   * what runs and with whom, and the first two of the roadmap. Problems are on the items. */
  deciding: BoardItem[];
  stuck: BoardItem[];
  running: BoardItem[];
  roadmap: BoardItem[];
  offBook: { pulls: number; session: string | null };
}

export interface Brief {
  projects: BriefProject[];
  /** Lines left out to stay within the budget, least urgent first. */
  omitted: number;
  /** The newest change number: `work brief --since` with it gives what changes from now. */
  last: number;
}

/** The brief's data from the boards. Pure. */
export const briefOf = (boards: Board[]): BriefProject[] =>
  boards.map((board) => {
    const column = (key: ColumnKey): BoardItem[] => board.columns.find((one) => one.key === key)!.items;
    const open = [...column("working"), ...column("checking")];
    return {
      id: board.project.id,
      name: board.project.name,
      // A question to the owner first.
      deciding: [...column("deciding")].sort((a, b) => Number(b.holder === "소유자") - Number(a.holder === "소유자")),
      // A problem its holder wrote down stops an item as much as silence does; its line says which.
      stuck: open.filter((item) => item.stuck !== null || item.problems.length > 0),
      running: open.filter((item) => item.stuck === null && item.problems.length === 0),
      roadmap: column("planned").slice(0, 2),
      offBook: { pulls: board.offBook.pulls.length, session: board.offBook.session?.since ?? null },
    };
  });

const HEADINGS = [
  { key: "deciding", name: "결정 필요", urgency: 0 },
  { key: "stuck", name: "멈춤", urgency: 1 },
  { key: "running", name: "진행", urgency: 3 },
  { key: "roadmap", name: "다음", urgency: 4 },
] as const;

/** Longest a free text gets in the brief, and how many of an item's problems are quoted there. */
const BRIEF_TEXT = 200;
const BRIEF_PROBLEMS = 2;
const cut = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/**
 * An item's brief line: its number, and why it stands, always; its words shortened, so that no one line can push the item, or
 * the whole brief, out of the budget.
 */
const briefItemLine = (item: BoardItem): string => itemLine({
  ...item,
  title: cut(fold(item.title), BRIEF_TEXT / 2),
  waitsFor: item.waitsFor === null ? null : cut(item.waitsFor, BRIEF_TEXT),
  goal: item.goal === null ? null : cut(fold(item.goal), BRIEF_TEXT / 4),
  problems: [
    ...item.problems.slice(0, BRIEF_PROBLEMS).map((problem) => cut(fold(problem), BRIEF_TEXT)),
    ...(item.problems.length > BRIEF_PROBLEMS ? [`외 ${item.problems.length - BRIEF_PROBLEMS}건`] : []),
  ],
}, false);

/** One line per item, under its heading; off the book is one line between what is stuck and what runs. */
const briefLines = (project: BriefProject): { urgency: number; heading: string | null; text: string }[] => {
  const off = [
    ...(project.offBook.pulls > 0 ? [`PR ${project.offBook.pulls}개`] : []),
    ...(project.offBook.session ? [`열린 step 없이 일하는 CTO 세션 ${shortTime(project.offBook.session)}부터`] : []),
  ];
  const under = (headings: readonly (typeof HEADINGS)[number][]) =>
    headings.flatMap(({ key, name, urgency }) => project[key].map((item) => ({ urgency, heading: name as string, text: `- ${briefItemLine(item)}` })));
  return [
    ...under(HEADINGS.slice(0, 2)),
    ...(off.length > 0 ? [{ urgency: 2, heading: null, text: `${OFF_BOOK}: ${off.join(" · ")} (agentctl board ${shellWord(project.id)})` }] : []),
    ...under(HEADINGS.slice(2)),
  ];
};

/**
 * The brief of every project together within `budget` characters, the project with the most urgent line first; when there is
 * more, the least urgent lines go first and are counted.
 */
export const briefText = (projects: BriefProject[], budget = TEXT_BUDGET): { text: string; omitted: number } => {
  const lines = projects.map((project, at) => ({ at, name: fold(project.name), lines: briefLines(project) }))
    .filter((project) => project.lines.length > 0)
    .sort((a, b) => Math.min(...a.lines.map((l) => l.urgency)) - Math.min(...b.lines.map((l) => l.urgency)) || a.at - b.at);
  const all = lines.flatMap((project, p) => project.lines.map((line, n) => ({ ...line, p, n })));
  // Least urgent first, then the later project, then the later line.
  const dropOrder = [...all].sort((a, b) => b.urgency - a.urgency || b.p - a.p || b.n - a.n);
  const kept = new Set(all);
  const render = (): string => {
    const text = lines.flatMap((project, p) => {
      const own = all.filter((line) => line.p === p && kept.has(line));
      if (own.length === 0) return [];
      const out = [`## ${project.name}`];
      let heading: string | null = null;
      for (const line of own) {
        if (line.heading !== null && line.heading !== heading) out.push(line.heading);
        heading = line.heading;
        out.push(line.text);
      }
      return out;
    });
    const omitted = all.length - kept.size;
    return [...(text.length === 0 ? ["할 일도, 열린 일도 없음"] : text), ...(omitted > 0 ? [`외 ${omitted}개 (덜 급한 것)`] : [])].join("\n");
  };
  let text = render();
  for (const line of dropOrder) {
    if (text.length <= budget) break;
    kept.delete(line);
    text = render();
  }
  return { text, omitted: all.length - kept.size };
};

export interface BriefChange {
  id: number;
  at: string;
  item: string;
  project: string;
  line: string;
}

/** `work brief --since`: one line per change, oldest first, then the number to ask from next. */
export const changesText = (changes: BriefChange[], omitted: number, last: number): string => [
  ...changes.map((change) => `#${change.id} ${shortTime(change.at)} ${fold(change.line)}`),
  omitted > 0 ? `외 ${omitted}개: agentctl work brief --since ${last}` : `다음: agentctl work brief --since ${last}`,
].join("\n");
