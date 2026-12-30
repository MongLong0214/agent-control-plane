/**
 * What a holder is shown of one open step (docs/prd/FLOW_ENGINE_PRD.md §7, §9): the step, its item and project, the
 * brief's goal with the request, its done condition, only the values the node declares (`in`, `maybe`), what was tried
 * before when a plan is entered again, the time the item has taken, and the command lines that finish the step with its
 * id filled in. Pure: the caller reads the ledger and the brief file. At most `MAX_BRIEF_CHARACTERS`.
 */

export const MAX_BRIEF_CHARACTERS = 6_000;

/** A declared value longer than this is cut, and the command that shows the rest is named. Lowered until the brief fits. */
const VALUE_CUTS = [1_200, 600, 300, 120] as const;

export interface StepBriefInput {
  step: { id: string; node: string };
  item: { id: number; title: string; projectId: string; flow: string; vars: Record<string, unknown>; pr: number | null; createdAt: string };
  projectName: string;
  /** The node's declared values, `in` first; empty for a node the flow no longer has. */
  declared: { in: readonly string[]; maybe: readonly string[] };
  /** The node's outcomes, for the command lines when the brief names none. */
  outcomes: readonly string[];
  /** The brief file's text, or null for a node without one. */
  brief: string | null;
  /** `tried`, one line each, when the node declares it: earlier builds, and the parts of earlier splits. */
  tried: readonly string[];
  /** The outcome by which the step hands its PR to ci, when it is such a task; null otherwise. */
  leadsToCi: string | null;
  /** The request was edited and the step opened after that: only a result closes it. */
  edited: boolean;
  /** The PR was there when the step opened: only a later commit closes it. */
  unseen: boolean;
  /** Why the item cannot go on as it is (its node is gone, its flow is unavailable), with the nodes it may move to. */
  problem: { text: string; nodes: readonly string[] } | null;
  now: string;
}

interface Sections {
  goal: string;
  done: string;
  finish: string;
}

const HEADINGS: Record<string, keyof Sections | null> = {
  "목표": "goal",
  "완료 조건": "done",
  "입력": null,
  "남은 여유": null,
  "끝나면": "finish",
};

/** The brief's goal, done condition and finishing lines. Text before any heading, or a brief with none, is its goal. */
const sectionsOf = (brief: string): Sections & { headings: Record<keyof Sections, string> } => {
  const out: Sections = { goal: "", done: "", finish: "" };
  const headings: Record<keyof Sections, string> = { goal: "목표", done: "완료 조건", finish: "끝나면" };
  let at: keyof Sections | null = "goal";
  for (const line of brief.split("\n")) {
    if (/^#\s/.test(line)) continue;
    const heading = line.trim();
    if (Object.hasOwn(HEADINGS, heading)) {
      at = HEADINGS[heading]!;
      if (at !== null) headings[at] = heading;
      continue;
    }
    if (at !== null) out[at] += `${line}\n`;
  }
  return { goal: out.goal.trim(), done: out.done.trim(), finish: out.finish.trim(), headings };
};

const fill = (text: string, step: string, item: number): string =>
  text.replaceAll("<step>", step).replaceAll("w<id>", `w${item}`);

const showValue = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value));

const cut = (text: string, limit: number, item: number): string =>
  text.length <= limit ? text : `${text.slice(0, limit)}… (${limit} of ${text.length} characters; the rest: agentctl work show w${item} --full)`;

const spent = (from: string, now: string): string => {
  const minutes = Math.max(0, Math.floor((Date.parse(now) - Date.parse(from)) / 60_000));
  const days = Math.floor(minutes / 1_440);
  const hours = Math.floor((minutes % 1_440) / 60);
  const rest = minutes % 60;
  return days > 0 ? `${days}d ${hours}h` : hours > 0 ? `${hours}h ${rest}m` : `${rest}m`;
};

export const renderStepBrief = (input: StepBriefInput): string => {
  const { step, item } = input;
  const sections = input.brief === null ? null : sectionsOf(fill(input.brief, step.id, item.id));
  const declared = [...input.declared.in, ...input.declared.maybe.filter((name) => !input.declared.in.includes(name))];
  const valueOf = (name: string): unknown => (name === "pr" ? item.pr : item.vars[name]);
  const present = (name: string): boolean => valueOf(name) !== undefined && valueOf(name) !== null;

  const head = [
    `[work step ${step.id}] ${item.title}`,
    `project ${input.projectName} (${item.projectId}) · flow ${item.flow} · node ${step.node}`,
  ].join("\n");

  const problem = input.problem === null ? null : [
    `This step cannot go on as it is: ${input.problem.text}`,
    `Move the item to a node of the flow: agentctl work move ${step.id} <node> --why "<one line>"` +
      (input.problem.nodes.length > 0 ? ` (nodes: ${input.problem.nodes.join(", ")})` : ""),
  ].join("\n");

  const notes = [
    ...(input.leadsToCi !== null && input.edited
      ? [`The request was edited before this step opened, so a new commit does not close it: when the PR does what the request now asks, write agentctl work done ${step.id} ${input.leadsToCi}`]
      : input.leadsToCi !== null && input.unseen
        ? [`The PR already had commits when this step opened and they are not its result: only a commit pushed after that closes it. If what is there already does it, write agentctl work done ${step.id} ${input.leadsToCi}`]
        : []),
  ];

  const finish = sections !== null && sections.finish !== ""
    ? `${sections.headings.finish}\n${sections.finish}`
    : ["commands", ...input.outcomes.map((outcome) => `- agentctl work done ${step.id} ${outcome}`),
      `- agentctl work wait ${step.id} --until <time> --note "<what it waits for>"`,
      `- agentctl work problem ${step.id} "<what does not work>"`].join("\n");

  const render = (limit: number, sectionLimit: number): string => {
    const values = declared.filter((name) => name !== "request" && name !== "tried" && present(name))
      .map((name) => `- ${name}: ${cut(showValue(valueOf(name)), limit, item.id)}`);
    const tried = declared.includes("tried") && input.tried.length > 0 ? ["tried", ...input.tried.map((line) => `- ${cut(line, limit, item.id)}`)].join("\n") : null;
    const goal = sections !== null && sections.goal !== "" ? `${sections.headings.goal}\n${cut(sections.goal, sectionLimit, item.id)}` : null;
    const request = declared.includes("request") && present("request") ? `request: ${cut(showValue(valueOf("request")), limit, item.id)}` : null;
    const done = sections !== null && sections.done !== "" ? `${sections.headings.done}\n${cut(sections.done, sectionLimit, item.id)}` : null;
    return [
      head,
      problem,
      goal,
      request,
      done,
      values.length > 0 ? ["values", ...values].join("\n") : null,
      tried,
      `time spent on w${item.id} so far: ${spent(item.createdAt, input.now)}`,
      ...notes,
      finish,
    ].filter((block): block is string => block !== null && block !== "").join("\n\n");
  };

  for (const limit of VALUE_CUTS) {
    const text = render(limit, 4 * limit);
    if (text.length <= MAX_BRIEF_CHARACTERS) return text;
  }
  // Still too long: the middle gives way, the step's name and its commands stay.
  const text = render(VALUE_CUTS.at(-1)!, VALUE_CUTS.at(-1)!);
  if (text.length <= MAX_BRIEF_CHARACTERS) return text;
  const tail = `\n\n…\n\n${finish}`.slice(-Math.floor(MAX_BRIEF_CHARACTERS / 2));
  return `${text.slice(0, MAX_BRIEF_CHARACTERS - tail.length)}${tail}`;
};
