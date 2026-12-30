/**
 * What a holder is shown of one open step (docs/prd/FLOW_ENGINE_PRD.md §7, §9): the step, its item and project, the
 * brief's goal with the request, its done condition, only the values the node declares (`in`, `maybe`), what was tried
 * before when a plan is entered again, the time the item has taken, and the command lines that finish the step with its
 * id filled in. Pure: the caller reads the ledger and the brief file. At most `MAX_BRIEF_CHARACTERS`.
 */

export const MAX_BRIEF_CHARACTERS = 6_000;

/**
 * How the brief is made to fit, tried in this order: what was tried and the other values give way first and the request
 * last, since a holder who reads half a request builds half of it. What is cut names the command that shows the rest.
 */
const CUTS = [
  { value: 2_400, tried: 40, request: Infinity, section: Infinity },
  { value: 1_200, tried: 20, request: Infinity, section: Infinity },
  { value: 600, tried: 10, request: Infinity, section: Infinity },
  { value: 300, tried: 5, request: Infinity, section: Infinity },
  { value: 120, tried: 3, request: Infinity, section: 1_200 },
  { value: 120, tried: 3, request: 3_000, section: 480 },
  { value: 120, tried: 3, request: 1_500, section: 480 },
  { value: 120, tried: 3, request: 500, section: 300 },
] as const;

/** Values whose end says what matters: a log names its failure last. */
const KEEP_THE_END: ReadonlySet<string> = new Set(["ci_log", "run_log"]);

export interface StepBriefInput {
  step: { id: string; node: string };
  item: { id: number; title: string; projectId: string; flow: string; vars: Record<string, unknown>; pr: number | null; createdAt: string };
  projectName: string;
  /** Lines under the step's name: the repository and its checkout when not the project's own, a flow that stands in. */
  where?: readonly string[];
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

const cutFront = (text: string, limit: number, item: number): string =>
  text.length <= limit ? text : `(the last ${limit} of ${text.length} characters; the rest: agentctl work show w${item} --full) …${text.slice(-limit)}`;

const spent = (from: string, now: string): string => {
  const minutes = Math.max(0, Math.floor((Date.parse(now) - Date.parse(from)) / 60_000));
  const days = Math.floor(minutes / 1_440);
  const hours = Math.floor((minutes % 1_440) / 60);
  const rest = minutes % 60;
  return days > 0 ? `${days}d ${hours}h` : hours > 0 ? `${hours}h ${rest}m` : `${rest}m`;
};

const headOf = ({ step, item, projectName, where = [] }: StepBriefInput): string => [
  `[work step ${step.id}] ${item.title}`,
  `project ${projectName} (${item.projectId}) · flow ${item.flow} · node ${step.node}`,
  ...where,
].join("\n");

/** The brief's finishing lines, or the command lines for the node's outcomes when it has none. */
const finishOf = (input: StepBriefInput, sections: ReturnType<typeof sectionsOf> | null): string =>
  sections !== null && sections.finish !== ""
    ? `${sections.headings.finish}\n${sections.finish}`
    : ["commands", ...input.outcomes.map((outcome) => `- agentctl work done ${input.step.id} ${outcome}`),
      `- agentctl work wait ${input.step.id} --until <time> [--note "<what it waits for>"]`,
      `- agentctl work problem ${input.step.id} "<what does not work>"`].join("\n");

/**
 * The least of a step that still lets its holder act on it: its title, its request cut to `requestLimit`, and its finishing
 * lines. What a question about several quiet steps falls back to when their whole texts do not fit together.
 */
export const renderStepEssentials = (input: StepBriefInput, requestLimit: number): string => {
  const sections = input.brief === null ? null : sectionsOf(fill(input.brief, input.step.id, input.item.id));
  const request = input.item.vars["request"];
  return [
    headOf(input),
    request === undefined || request === null ? null : `request: ${cut(showValue(request), requestLimit, input.item.id)}`,
    finishOf(input, sections),
  ].filter((block): block is string => block !== null).join("\n\n");
};

export const renderStepBrief = (input: StepBriefInput): string => {
  const { step, item } = input;
  const sections = input.brief === null ? null : sectionsOf(fill(input.brief, step.id, item.id));
  const declared = [...input.declared.in, ...input.declared.maybe.filter((name) => !input.declared.in.includes(name))];
  const valueOf = (name: string): unknown => (name === "pr" ? item.pr : item.vars[name]);
  const present = (name: string): boolean => valueOf(name) !== undefined && valueOf(name) !== null;

  const head = headOf(input);

  const problem = input.problem === null ? null : [
    `This step cannot go on as it is: ${input.problem.text}`,
    `Move the item to a node of the flow: agentctl work move ${step.id} <node> [--why "<one line>"]` +
      (input.problem.nodes.length > 0 ? ` (nodes: ${input.problem.nodes.join(", ")})` : ""),
  ].join("\n");

  const notes = [
    ...(input.leadsToCi !== null && input.edited
      ? [`The request was edited before this step opened, so a new commit does not close it: when the PR does what the request now asks, write agentctl work done ${step.id} ${input.leadsToCi}`]
      : input.leadsToCi !== null && input.unseen
        ? [`The PR already had commits when this step opened and they are not its result: only a commit pushed after that closes it. If what is there already does it, write agentctl work done ${step.id} ${input.leadsToCi}`]
        : []),
  ];

  const finish = finishOf(input, sections);

  const render = ({ value: limit, tried: triedLines, request: requestLimit, section: sectionLimit }: (typeof CUTS)[number]): string => {
    const values = declared.filter((name) => name !== "request" && name !== "tried" && present(name))
      .map((name) => `- ${name}: ${(KEEP_THE_END.has(name) ? cutFront : cut)(showValue(valueOf(name)), limit, item.id)}`);
    const earlier = input.tried.length - triedLines;
    const tried = declared.includes("tried") && input.tried.length > 0 ? [
      "tried",
      ...(earlier > 0 ? [`- ${earlier} earlier: agentctl work show w${item.id}`] : []),
      ...input.tried.slice(-triedLines).map((line) => `- ${cut(line, limit, item.id)}`),
    ].join("\n") : null;
    const goal = sections !== null && sections.goal !== "" ? `${sections.headings.goal}\n${cut(sections.goal, sectionLimit, item.id)}` : null;
    const request = declared.includes("request") && present("request") ? `request: ${cut(showValue(valueOf("request")), requestLimit, item.id)}` : null;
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

  let text = "";
  for (const cuts of CUTS) {
    text = render(cuts);
    if (text.length <= MAX_BRIEF_CHARACTERS) return text;
  }
  // Still too long: the middle gives way, the step's name and its commands stay.
  const tail = `\n\n…\n\n${finish}`.slice(-Math.floor(MAX_BRIEF_CHARACTERS / 2));
  return `${text.slice(0, MAX_BRIEF_CHARACTERS - tail.length)}${tail}`;
};
