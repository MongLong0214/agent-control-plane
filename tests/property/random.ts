/**
 * A seeded generator for the property tests in this directory: no dependency, and a failing case names the seed that
 * reproduces it. `ACP_PROPERTY_SEED=<n>` runs that one seed; `ACP_PROPERTY_RUNS=<n>` changes how many seeds a property
 * tries (each file keeps its own default small so the suite stays fast).
 */
export interface Random {
  readonly seed: number;
  /** A float in [0, 1). */
  next(): number;
  /** An integer in [min, max], both ends included. */
  int(min: number, max: number): number;
  bool(probability?: number): boolean;
  pick<T>(items: readonly T[]): T;
  shuffle<T>(items: readonly T[]): T[];
  /** `length` characters drawn from `alphabet`. */
  string(alphabet: string, length: number): string;
}

/** mulberry32: a 32-bit state, enough to reproduce a case from its seed. */
export const random = (seed: number): Random => {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const int = (min: number, max: number): number => min + Math.floor(next() * (max - min + 1));
  return {
    seed,
    next,
    int,
    bool: (probability = 0.5) => next() < probability,
    pick: (items) => {
      if (items.length === 0) throw new Error("pick from an empty list");
      return items[int(0, items.length - 1)]!;
    },
    shuffle: (items) => {
      const out = [...items];
      for (let i = out.length - 1; i > 0; i -= 1) {
        const j = int(0, i);
        [out[i], out[j]] = [out[j]!, out[i]!];
      }
      return out;
    },
    string: (alphabet, length) => Array.from({ length }, () => alphabet[int(0, alphabet.length - 1)]).join(""),
  };
};

const envInt = (name: string): number | null => {
  const raw = process.env[name];
  if (raw === undefined || !/^\d+$/.test(raw)) return null;
  return Number(raw);
};

/** The seeds a property runs: `runs` consecutive ones from a fixed base, or the one `ACP_PROPERTY_SEED` names. */
export const seeds = (runs: number, base = 1): number[] => {
  const only = envInt("ACP_PROPERTY_SEED");
  if (only !== null) return [only];
  const count = envInt("ACP_PROPERTY_RUNS") ?? runs;
  return Array.from({ length: count }, (_, i) => base + i);
};

/** Runs `body` once per seed; a failure is rethrown naming the seed, so `ACP_PROPERTY_SEED` replays exactly it. */
export const forAll = async (
  runs: number,
  body: (rng: Random) => void | Promise<void>,
  base = 1,
): Promise<void> => {
  for (const seed of seeds(runs, base)) {
    try {
      await body(random(seed));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const wrapped = new Error(`property failed for seed ${seed} (replay with ACP_PROPERTY_SEED=${seed}): ${message}`);
      if (error instanceof Error && error.stack) wrapped.stack = `${wrapped.message}\n${error.stack}`;
      throw wrapped;
    }
  }
};
