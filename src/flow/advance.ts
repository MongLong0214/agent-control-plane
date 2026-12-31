import { z } from "zod";

import {
  CEO, isEffectNode, maxOf, mergedTarget, nodeOf, requiredOf, type EffectNode, type EndNode, type Flow, type FlowNode, type SplitNode,
  type SwitchNode, type TaskNode, type WaitNode,
} from "./flow-file.ts";

export interface ItemState {
  id: number;
  flow: string;
  node: string;
  state: "open" | "done" | "dropped";
  /** The node the item started at: start, a split's child.at, or ci for an adopted PR. */
  began: string;
  /** Made by a split. */
  isChild: boolean;
  /** Declared values: request, paths, parts, answer, ci_log, ... */
  vars: Record<string, unknown>;
  visits: Record<string, number>;
  /** The request changed and no holder has finished reading it yet. */
  edited: boolean;
  /** The request changed and nothing has been built for it yet, read or not: a merge now does not carry it. */
  owed: boolean;
  pr: number | null;
  /** The PR head that was there when the open step opened; a task that leads to ci closes on a different one. */
  head: string | null;
  /** The PR was there when the open step opened, and its head has not been looked at since. */
  unseen: boolean;
  /** The ci wait the item last passed: where a pull request closed at a merge or review goes is that wait's `closed`. */
  passedCi?: string | null;
  /** How many steps the item has had. */
  steps: number;
  /** `id` is `w<item>.<n>`. */
  open: { id: string; node: string } | null;
  evidence: string | null;
}

export type Verdict = "merged" | "closed" | "conflict" | "fail" | "unstarted" | "pending" | "pass";

export type Input =
  | { type: "open" }
  /**
   * `engine` marks the result of a step the engine carried out (review, run, merge); `head` is the PR head that result is
   * about, which the next step starts from.
   */
  | { type: "result"; step: string; outcome: string; set?: Record<string, unknown>; note?: string; engine?: boolean; head?: string }
  /** `failed` names the checks that failed, kept on the closed step so later rounds can say how this one ended. */
  | { type: "pr"; pr: number; head: string; draft: boolean; verdict: Verdict; log?: string; failed?: readonly string[] }
  /** The item's pull request is not in its repository: back to `back`, where the number was given, saying `why`; the number stays. */
  | { type: "missing"; pr: number; back: string | null; why: string }
  | { type: "children"; outcome: "all_done" | "any_dropped"; evidence?: string }
  | { type: "move"; step: string; node: string; why?: string }
  | { type: "edit"; request: string }
  | { type: "drop"; why?: string };

export type EffectKind = "tell_done" | "tell_dropped" | "ask_owner" | "run" | "merge" | "review";

/** The effect that carries out a step of each kind the engine runs itself. */
export const EFFECT_OF: Record<EffectNode["kind"], EffectKind> = { ask: "ask_owner", run: "run", merge: "merge", review: "review" };

export interface Advance {
  item: ItemState;
  closed: { id: string; outcome: string; note: string | null } | null;
  /** `to` is who finishes the step: a role, the owner for an `ask`, or null for a step the engine carries out. */
  opened: { id: string; node: string; to: "cto" | "ceo" | "owner" | null } | null;
  /** An effect with `step` belongs to that step, the one it opened; one without belongs to the step it closed. */
  effects: { kind: EffectKind; step?: string; input: Record<string, unknown> }[];
  /** `after` holds indexes into `spawn`. */
  spawn: { title: string; request: string; paths: string[]; after: number[] }[];
  dropChildren: boolean;
  /** An edited request that a merged PR does not carry becomes a new item. */
  newItem: { request: string } | null;
}

/** `advance: null` means there is nothing to do. */
export type AdvanceResult = { ok: true; advance: Advance } | { ok: false; reason: string } | { ok: true; advance: null };

const NOTHING: AdvanceResult = { ok: true, advance: null };
const refuse = (reason: string): AdvanceResult => ({ ok: false, reason });

/**
 * One transition of one item. Pure: it reads no clock, database or network, and never changes its arguments.
 * A refusal changes nothing.
 */
export const advance = (flow: Flow, item: ItemState, input: Input): AdvanceResult => {
  if (item.state !== "open") {
    return input.type === "pr" && input.verdict === "merged" && input.pr === item.pr ? NOTHING : refuse(`w${item.id} is ${item.state}`);
  }
  return new Transition(flow, item).apply(input);
};

class Transition {
  private readonly item: ItemState;
  private closed: Advance["closed"] = null;
  private opened: Advance["opened"] = null;
  private readonly effects: Advance["effects"] = [];
  private spawn: Advance["spawn"] = [];
  private dropChildren = false;
  private newItem: Advance["newItem"] = null;

  constructor(private readonly flow: Flow, private readonly before: ItemState) {
    this.item = structuredClone(before);
  }

  apply(input: Input): AdvanceResult {
    switch (input.type) {
      case "open":
        if (this.item.open) return NOTHING;
        this.enterOrCeo(this.item.node);
        return this.done();
      case "result":
        return this.result(input);
      case "move":
        return this.move(input);
      case "pr":
        return this.pr(input);
      case "missing":
        if (this.item.pr !== input.pr || !this.item.open) return NOTHING;
        this.close("missing", input.why);
        // Not another round of the step it goes back to: only the number was wrong. It keeps the number, and no head was there
        // (""), so the pull request seen at a later read is that step's result.
        this.enterOrCeo(input.back ?? closedTarget(this.flow, this.item.passedCi ?? null), "", true);
        return this.done();
      case "children":
        return this.children(input);
      case "edit":
        return this.edit(input);
      case "drop":
        this.close("dropped", input.why ?? null);
        this.item.state = "dropped";
        this.dropChildren = true;
        if (!this.item.isChild) this.effects.push({ kind: "tell_dropped", input: { item: `w${this.item.id}`, why: input.why ?? null } });
        return this.done();
    }
  }

  private done(): AdvanceResult {
    return {
      ok: true,
      advance: {
        item: this.item,
        closed: this.closed,
        opened: this.opened,
        effects: this.effects,
        spawn: this.spawn,
        dropChildren: this.dropChildren,
        newItem: this.newItem,
      },
    };
  }

  /** The open step, or why `step` is not it. */
  private openStep(step: string): { id: string; node: string } | string {
    const open = this.item.open;
    if (open?.id === step) return open;
    return open ? `${step} is not open; the open step is ${open.id}` : `${step} is not open; w${this.item.id} has no open step`;
  }

  private result(input: Extract<Input, { type: "result" }>): AdvanceResult {
    const open = this.openStep(input.step);
    if (typeof open === "string") return refuse(open);
    const node = nodeOf(this.flow, open.node);
    if (!node) return refuse(`${open.node} is not a node of flow ${this.flow.flow}: use move`);
    if (node.kind === "ask") return this.answer(input, node);
    if (isEffectNode(node)) {
      // A result the engine did not read would say a merge, run or review happened when it may not have.
      if (input.engine !== true) return refuse(`${open.id} is carried out by the engine (${node.kind}); to go on without it: agentctl work move ${open.id} <node>`);
      return this.engineResult(input, node);
    }
    if (open.node === "ceo" || node.kind !== "task") return refuse(`${open.node} takes no result: use move`);
    if (!Object.hasOwn(node.next, input.outcome)) {
      return refuse(`${open.node} has no outcome ${input.outcome}; its outcomes are ${Object.keys(node.next).join(", ")}`);
    }
    const set = input.set ?? {};
    // Changed here, the request would not count as edited, and what it now asks for could be lost.
    if (Object.hasOwn(set, "request")) return refuse("a result does not change the request: use edit");
    const approval = this.approvalIn(set);
    if (approval !== null) return refuse(approval);
    if (Object.hasOwn(set, "pr") && !isPrNumber(set["pr"])) return refuse("pr must be a positive integer");

    this.close(input.outcome, input.note ?? null);
    for (const [key, value] of Object.entries(set)) {
      if (key === "pr") this.item.pr = value as number;
      // A high risk never sinks, whoever sets it: a review it asked for is not taken back.
      else if (key === "risk" && this.item.vars["risk"] === "high") continue;
      else this.item.vars[key] = structuredClone(value);
    }
    if (node.in.includes("request")) this.item.edited = false;
    this.built(node, input.outcome);
    const problem = this.enter(node.next[input.outcome]!);
    return problem === null ? this.done() : refuse(problem);
  }

  /**
   * The owner's answer to an `ask`. `good` makes the name in `sets` the very copy that was shown, which the caller passes in
   * `set`; `change` passes the owner's words, word for word, to the next node as `answer`. An answer is never refused for
   * where it leads: what cannot be entered goes to ceo.
   */
  private answer(input: Extract<Input, { type: "result" }>, node: Extract<FlowNode, { kind: "ask" }>): AdvanceResult {
    if (!Object.hasOwn(node.next, input.outcome)) return refuse(`${node.kind} has no outcome ${input.outcome}; its outcomes are good, change`);
    const approved = node.sets[0]!;
    if (input.outcome === "good" && !has({ ...this.item, vars: input.set ?? {} }, approved)) {
      return refuse(`${input.step} has no copy of what was shown to approve; it was not sent yet`);
    }
    if (input.outcome === "change" && (input.note === undefined || input.note.trim() === "")) {
      return refuse(`change needs the owner's words: --note "<what to change>"`);
    }
    this.close(input.outcome, input.note ?? null);
    if (input.outcome === "good") this.item.vars[approved] = structuredClone(input.set![approved]);
    else this.item.vars["answer"] = input.note;
    this.enterOrCeo(node.next[input.outcome]!);
    return this.done();
  }

  private approvalIn(set: Record<string, unknown>): string | null {
    return approvalIn(this.flow, set);
  }

  /** What the engine read of a step it carried out. `merged` is read from the pull request, as an observation. */
  private engineResult(input: Extract<Input, { type: "result" }>, node: EffectNode): AdvanceResult {
    if (!Object.hasOwn(node.next, input.outcome) || input.outcome === "merged") {
      return refuse(`${node.kind} takes no engine result ${input.outcome}`);
    }
    const set = input.set ?? {};
    if (Object.hasOwn(set, "request") || Object.hasOwn(set, "pr")) return refuse("an engine result changes neither the request nor the pr");
    const approval = this.approvalIn(set);
    if (approval !== null) return refuse(approval);
    this.close(input.outcome, input.note ?? null);
    for (const [key, value] of Object.entries(set)) {
      // The engine raises risk and never lowers it.
      if (key === "risk" && this.item.vars["risk"] === "high") continue;
      this.item.vars[key] = structuredClone(value);
    }
    this.enterOrCeo(node.next[input.outcome]!, input.head);
    return this.done();
  }

  private move(input: Extract<Input, { type: "move" }>): AdvanceResult {
    const open = this.openStep(input.step);
    if (typeof open === "string") return refuse(open);
    const target = nodeOf(this.flow, input.node);
    if (!target) return refuse(`${input.node} is not a node of flow ${this.flow.flow}`);
    const from = nodeOf(this.flow, open.node);
    if (from?.kind === "task" && from.in.includes("request")) {
      // Whoever moves the item on has read the request. What the CEO read, a CTO still has to: the node it goes to
      // may show it.
      if (open.node !== "ceo" || !(target.kind === "task" && target.in.includes("request"))) this.item.edited = false;
      // Moved on to a wait, a review, a merge or an end, the work is already there.
      if (["wait", "end", "switch", "review", "merge"].includes(target.kind)) this.item.owed = false;
    }
    this.close("moved", input.why ?? null);
    const problem = this.enter(input.node, { move: true });
    return problem === null ? this.done() : refuse(problem);
  }

  private pr(input: Extract<Input, { type: "pr" }>): AdvanceResult {
    const item = this.item;
    if (!isPrNumber(input.pr)) return refuse("pr must be a positive integer");
    if (item.pr !== null && item.pr !== input.pr) return refuse(`w${item.id} is linked to PR ${item.pr}, not ${input.pr}`);
    const linked = item.pr === null;
    item.pr = input.pr;
    const node = item.open ? nodeOf(this.flow, item.open.node) : undefined;
    if (input.verdict === "merged") {
      if (item.evidence === `pr:${input.pr}`) return NOTHING;
      // Built and merged between two looks: a commit newer than the step is in the merge.
      if (node?.kind === "task" && this.leadsToCi(node) !== undefined && !item.edited && !item.unseen && input.head !== item.head) {
        item.owed = false;
      }
      const target = mergedTarget(this.flow);
      if (target === undefined) return refuse(`flow ${this.flow.flow} has no node a merged PR leads to`);
      item.evidence = `pr:${input.pr}`;
      if (item.owed) {
        this.newItem = { request: String(item.vars["request"] ?? "") };
        item.owed = false;
        item.edited = false;
      }
      this.close("merged", null);
      this.enterOrCeo(target);
      return this.done();
    }
    if (node?.kind === "wait") {
      const outcome = waitOutcome(node, input);
      if (outcome !== null) {
        if (outcome === "closed") item.pr = null;
        if (outcome === "fail") {
          if (input.log === undefined) delete item.vars["ci_log"];
          else item.vars["ci_log"] = input.log;
        }
        if (outcome === "pass" && node.for === "github.checks") item.passedCi = item.open!.node;
        // The failed checks' names outlive the next ci_log: the rounds after it are told what failed in this one.
        this.close(outcome, outcome === "fail" && input.failed !== undefined && input.failed.length > 0 ? `failed: ${[...new Set(input.failed)].join(", ")}`
          : outcome === "closed" ? `PR #${input.pr} was closed` : null);
        this.enterOrCeo(node.next[outcome]!, input.head);
        return this.done();
      }
    } else if (input.verdict === "closed" && (node?.kind === "merge" || node?.kind === "review")) {
      // Closed while it was to be merged or reviewed: where the ci it passed sends a closed one.
      item.pr = null;
      this.close("closed", `PR #${input.pr} was closed`);
      this.enterOrCeo(closedTarget(this.flow, item.passedCi ?? null));
      return this.done();
    } else if (input.verdict === "closed") {
      item.pr = null;
      item.head = null;
      item.unseen = false;
    } else if (node?.kind === "task" && this.leadsToCi(node) !== undefined) {
      if (item.unseen && !linked) {
        // The commit that was there before this step opened is not its result.
        item.unseen = false;
        item.head = input.head;
      } else if (!input.draft && !item.edited && input.head !== item.head) {
        // A task that leads to ci needs no result: a new commit on a ready PR is its result. Not after an edit: the
        // commit may be older than the holder's reading of the new request, so only a result says it was read.
        const outcome = this.leadsToCi(node)!;
        this.close(outcome, null);
        this.built(node, outcome);
        this.enterOrCeo(node.next[outcome]!, input.head);
        return this.done();
      }
    }
    return item.pr === this.before.pr && item.unseen === this.before.unseen ? NOTHING : this.done();
  }

  private children(input: Extract<Input, { type: "children" }>): AdvanceResult {
    const node = this.item.open ? nodeOf(this.flow, this.item.open.node) : undefined;
    if (node?.kind !== "split") return refuse(`children are reported only at a split; w${this.item.id} is at ${this.item.node}`);
    if (input.outcome === "all_done") {
      this.item.evidence = input.evidence ? `children:${input.evidence}` : "children";
      this.item.owed = false;
    }
    this.close(input.outcome, null);
    this.enterOrCeo(node.next[input.outcome]);
    return this.done();
  }

  private edit(input: Extract<Input, { type: "edit" }>): AdvanceResult {
    const item = this.item;
    if (item.vars["request"] === input.request) return NOTHING;
    item.vars["request"] = input.request;
    // What the owner approved was for the old request.
    for (const name of approvals(this.flow).keys()) delete item.vars[name];
    // A blocked item has not been read by anyone yet.
    if (!item.open) return this.done();
    item.edited = true;
    item.owed = true;
    // What was tried for the old request does not count against the new one.
    item.visits = {};
    this.close("edited", null);
    const began = nodeOf(this.flow, item.began);
    const readsRequest = (began?.kind === "task" || began?.kind === "wait") && began.in.includes("request");
    this.enterOrCeo(readsRequest ? item.began : this.flow.start);
    return this.done();
  }

  /** The outcome by which a task hands its PR to ci. */
  private leadsToCi(node: TaskNode): string | undefined {
    return Object.keys(node.next).find((outcome) => {
      const to = nodeOf(this.flow, node.next[outcome]!);
      return to?.kind === "wait" && to.for === "github.checks";
    });
  }

  /** A task that hands its PR to ci after the request was read has built that request. */
  private built(node: TaskNode, outcome: string): void {
    if (outcome === this.leadsToCi(node) && !this.item.edited) this.item.owed = false;
  }

  private close(outcome: string, note: string | null): void {
    const open = this.item.open;
    if (!open) return;
    this.closed = { id: open.id, outcome, note };
    // Leaving a split by any way but all_done drops the children still running.
    if (nodeOf(this.flow, open.node)?.kind === "split" && outcome !== "all_done") this.dropChildren = true;
    this.item.open = null;
  }

  /** An observation cannot be refused: what it cannot enter goes to ceo, with the reason on the closed step. */
  private enterOrCeo(target: string, head?: string, move = false): void {
    const visits = { ...this.item.visits };
    const problem = this.enter(target, { head, move });
    if (problem === null) return;
    this.item.visits = visits;
    this.startStep("ceo", CEO, head);
    if (this.closed) this.closed = { ...this.closed, note: problem };
  }

  /**
   * Enters `target`, or says why it cannot be entered; on failure only `visits` may have changed. A move enters
   * the node it names even when its visits are used up. `head` is the PR head just observed, if that is the input.
   */
  private enter(target: string, { move = false, head }: { move?: boolean; head?: string | undefined } = {}): string | null {
    const item = this.item;
    let name = target;
    let divert = !move;
    for (;;) {
      const node = nodeOf(this.flow, name);
      if (!node) return `${name} is not a node of flow ${this.flow.flow}`;
      const counted = maxOf(node);
      if (divert && counted !== null && (item.visits[name] ?? 0) >= counted.max) {
        item.visits[name] = 0;
        name = counted.over;
        continue;
      }
      divert = true;
      switch (node.kind) {
        case "switch": {
          const next = switchTarget(node, item.vars);
          if (next === undefined) return `${name} has no way out for ${node.by} = ${JSON.stringify(item.vars[node.by] ?? null)}`;
          name = next;
          continue;
        }
        case "end":
          return this.finish(name, node);
        case "split":
          return this.split(name, node, head);
        default: {
          // A review and a merge are of the item's pull request, declared or not.
          const needs = node.kind === "review" || node.kind === "merge" ? [...new Set([...requiredOf(node), "pr"])] : requiredOf(node);
          const missing = needs.filter((value) => !has(item, value));
          if (missing.length > 0) return `${name} is missing ${missing.join(", ")}`;
          // Asked again, the owner has approved nothing yet.
          if (node.kind === "ask") delete item.vars[node.sets[0]!];
          this.startStep(name, node, head);
          if (isEffectNode(node)) this.effects.push({ kind: EFFECT_OF[node.kind], step: item.open!.id, input: this.effectInput(node) });
          return null;
        }
      }
    }
  }

  /** What the effect of a step just opened needs, read now: the engine carries it out later. */
  private effectInput(node: EffectNode): Record<string, unknown> {
    const item = this.item;
    const base = { item: `w${item.id}`, step: item.open!.id };
    // The item's own values only: an input named like an object member (constructor, __proto__) has none until it is set.
    const own = (name: string): unknown => (Object.hasOwn(item.vars, name) ? item.vars[name] : undefined);
    switch (node.kind) {
      case "ask":
        return { ...base, send: node.send, value: structuredClone(own(node.send)), sets: node.sets[0] };
      case "run":
        {
          // The values of `in`, then those of `maybe` that have one, in the order declared: `diff`, which is there for a merge or
          // a review whenever there is a pull request, has no value to hand a command, and is left out.
          const valued = (value: string): boolean => (value === "pr" ? item.pr !== null : own(value) !== undefined && own(value) !== null);
          const names = [...node.in, ...(node.maybe ?? []).filter((value) => !node.in.includes(value) && valued(value))];
          return { ...base, with: [...node.with], names, args: names.map((value) => (value === "pr" ? item.pr : structuredClone(own(value)))) };
        }
      case "merge":
        return { ...base, pr: item.pr, head: item.head };
      case "review":
        return { ...base, pr: item.pr, head: item.head, request: own("request") };
    }
  }

  private startStep(name: string, node: FlowNode, head: string | undefined): void {
    const item = this.item;
    item.head = item.pr === null ? null : head ?? null;
    item.unseen = item.pr !== null && head === undefined;
    item.visits[name] = (item.visits[name] ?? 0) + 1;
    item.steps += 1;
    item.node = name;
    item.open = { id: `w${item.id}.${item.steps}`, node: name };
    this.opened = { id: item.open.id, node: name, to: node.kind === "task" ? node.to : node.kind === "ask" ? "owner" : null };
  }

  private finish(name: string, node: EndNode): string | null {
    const item = this.item;
    const given = item.vars["answer"];
    const answer = typeof given === "string" || given === undefined || given === null ? given : JSON.stringify(given);
    const evidence =
      node.evidence === "merged_pr" ? (/^pr:\d+$/.test(item.evidence ?? "") ? item.evidence : null)
        : node.evidence === "children" ? (/^children(:|$)/.test(item.evidence ?? "") ? item.evidence : null)
          : typeof answer === "string" && answer.trim() !== "" ? `answer:${answer}` : null;
    if (evidence === null) {
      const needs = { merged_pr: "a merged PR", children: "every child done", answer: "an answer" }[node.evidence];
      return `${name} needs ${needs}`;
    }
    item.state = "done";
    item.node = name;
    item.evidence = evidence;
    if (node.tell === "owner" && !item.isChild) this.effects.push({ kind: "tell_done", input: { item: `w${item.id}`, evidence } });
    return null;
  }

  private split(name: string, node: SplitNode, head: string | undefined): string | null {
    const parts = planParts(this.item.vars[node.each]);
    if (typeof parts === "string") return `${name}: ${node.each} ${parts}`;
    this.spawn = parts;
    this.startStep(name, node, head);
    return null;
  }
}

/** The names the flow's asks set, each with the ask that sets it. */
const approvals = (flow: Flow): Map<string, string> =>
  new Map(Object.entries(flow.nodes).flatMap(([name, node]) => (node.kind === "ask" ? node.sets.map((value) => [value, name] as const) : [])));

/**
 * Why `set` may not be written by anything but an ask: it names what an ask sets when the owner says good (§6.3). A result, an
 * engine result and the values an item is added with are all refused it.
 */
export const approvalIn = (flow: Flow, set: Record<string, unknown>): string | null => {
  const asks = approvals(flow);
  const name = Object.keys(set).find((key) => asks.has(key));
  return name === undefined ? null
    : `${name} is set only by the ask ${asks.get(name)}, to the copy the owner said good to; nothing else may set it`;
};

/** Where a pull request closed goes: the `closed` outcome of the ci wait it passed, else of the flow's first, else ceo. */
const closedTarget = (flow: Flow, passed: string | null): string => {
  const checks = (node: FlowNode | undefined): node is WaitNode => node?.kind === "wait" && node.for === "github.checks";
  const wait = passed === null ? undefined : nodeOf(flow, passed);
  return (checks(wait) ? wait : Object.values(flow.nodes).find(checks))?.next["closed"] ?? "ceo";
};

const isPrNumber = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** `diff` is the pull request's own change, there whenever the item has one. */
const has = (item: ItemState, value: string): boolean =>
  value === "pr" || value === "diff" ? item.pr !== null
    : Object.hasOwn(item.vars, value) && item.vars[value] !== undefined && item.vars[value] !== null;

const waitOutcome = (node: WaitNode, input: Extract<Input, { type: "pr" }>): string | null => {
  const verdict = input.verdict;
  if (verdict === "unstarted" || verdict === "pending") return null;
  if (input.draft && verdict !== "closed" && verdict !== "conflict") return null;
  return Object.hasOwn(node.next, verdict) ? verdict : null;
};

const switchTarget = (node: SwitchNode, vars: Record<string, unknown>): string | undefined => {
  const given = Object.hasOwn(vars, node.by) ? vars[node.by] : undefined;
  // risk is low unless something set it.
  const value = given ?? (node.by === "risk" ? "low" : undefined);
  const key = typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : undefined;
  return key !== undefined && Object.hasOwn(node.next, key) ? node.next[key] : undefined;
};

const partList = z.array(z.object({
  title: z.string().min(1),
  request: z.string().min(1),
  paths: z.array(z.string().min(1)).optional(),
  after: z.array(z.string().min(1)).optional(),
})).min(1);

/** The parts of a split as children to make. They run at once, but for the ones a part is written to come after. */
const planParts = (value: unknown): Advance["spawn"] | string => {
  const parsed = partList.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    return `must be a non-empty list of parts, each with a title and a request (${issue.path.join(".") || "list"}: ${issue.message})`;
  }
  const parts = parsed.data;
  const index = new Map<string, number>();
  for (const [at, part] of parts.entries()) {
    if (index.has(part.title)) return `has two parts titled ${part.title}`;
    index.set(part.title, at);
  }
  const after: Set<number>[] = [];
  for (const part of parts) {
    const waits = new Set<number>();
    for (const title of part.after ?? []) {
      const at = index.get(title);
      if (at === undefined) return `has part ${part.title} after ${title}, which is not a part`;
      waits.add(at);
    }
    after.push(waits);
  }
  const waitsFor = (from: number, to: number): boolean => {
    const seen = new Set<number>();
    const stack = [from];
    while (stack.length > 0) {
      for (const next of after[stack.pop()!]!) {
        if (next === to) return true;
        if (!seen.has(next)) {
          seen.add(next);
          stack.push(next);
        }
      }
    }
    return false;
  };
  for (const [at, part] of parts.entries()) {
    if (waitsFor(at, at)) return `has part ${part.title} waiting for itself through after`;
  }
  return parts.map((part, at) => ({
    title: part.title,
    request: part.request,
    paths: part.paths ?? [],
    after: [...after[at]!].sort((a, b) => a - b),
  }));
};
