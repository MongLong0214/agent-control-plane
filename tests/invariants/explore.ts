/**
 * Bounded exhaustive exploration for the invariant tests in this folder.
 *
 * A world cannot be forked (its state is a database plus, for the outbox, promises parked in a transport), so every
 * (state, operation) pair is reached by replaying the shortest operation sequence that led to the state on a fresh
 * world. States are told apart by `key`, an abstraction of what the operations read; a state seen once is not expanded
 * again. Every prefix of a replayed sequence was itself checked when it was first reached, so checking the last state of
 * each replay checks every state reachable within `depth` operations.
 */
export interface Exploration<W> {
  readonly ops: readonly string[];
  readonly depth: number;
  fresh(): Promise<W> | W;
  apply(world: W, op: string): Promise<void> | void;
  key(world: W): string;
  /** Throws, naming the trace, when the invariant does not hold in `world`. */
  check(world: W, trace: readonly string[]): void;
  dispose?(world: W): void;
}

export interface Explored {
  /** Distinct abstract states reached, the initial one included. */
  readonly states: number;
  /** Operation sequences replayed. */
  readonly replays: number;
}

export const explore = async <W>(model: Exploration<W>): Promise<Explored> => {
  const initial = await model.fresh();
  model.check(initial, []);
  const seen = new Set([model.key(initial)]);
  model.dispose?.(initial);
  let frontier: string[][] = [[]];
  let replays = 0;
  for (let depth = 0; depth < model.depth && frontier.length > 0; depth++) {
    const next: string[][] = [];
    for (const path of frontier) {
      for (const op of model.ops) {
        const trace = [...path, op];
        const world = await model.fresh();
        try {
          for (const step of trace) await model.apply(world, step);
          replays += 1;
          model.check(world, trace);
          const key = model.key(world);
          if (!seen.has(key)) {
            seen.add(key);
            next.push(trace);
          }
        } finally {
          model.dispose?.(world);
        }
      }
    }
    frontier = next;
  }
  return { states: seen.size, replays };
};
