import { fail } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";

/**
 * Lifecycle columns that several modules move, each with its one table of legal moves. Every write of
 * one of these columns goes through `transition`, which refuses a move its table does not list and
 * moves only rows that are in one of the named source states, so no row takes an edge outside the
 * table.
 */
export interface Lifecycle<S extends string> {
  readonly table: string;
  readonly column: string;
  /** The state every row starts in. */
  readonly initial: S;
  readonly moves: Readonly<Record<S, readonly S[]>>;
}

const lifecycle = <S extends string>(definition: Lifecycle<S>): Lifecycle<S> => {
  for (const targets of Object.values<readonly S[]>(definition.moves)) Object.freeze(targets);
  Object.freeze(definition.moves);
  return Object.freeze(definition);
};

export type OutboxStatus = "PENDING" | "IN_FLIGHT" | "SENT" | "ACKED" | "REJECTED" | "EXPIRED";

export const OUTBOX_LIFECYCLE = lifecycle<OutboxStatus>({
  table: "outbox",
  column: "status",
  initial: "PENDING",
  moves: {
    // PENDING → SENT/ACKED: a send settled without a claim; PENDING → ACKED is also an in-band read or ACK.
    PENDING: ["IN_FLIGHT", "SENT", "ACKED", "REJECTED", "EXPIRED"],
    // IN_FLIGHT → PENDING: a released, reclaimed or retried claim.
    IN_FLIGHT: ["PENDING", "SENT", "ACKED", "REJECTED", "EXPIRED"],
    // SENT -> EXPIRED: the owner's one-off expiry of handed-over mail with proof it was received
    // (`agentcpd-state expire-stale`); nothing automatic takes this edge.
    SENT: ["ACKED", "REJECTED", "EXPIRED"],
    ACKED: [],
    REJECTED: [],
    EXPIRED: [],
  },
});

/** A write that leaves a row in the state it is in is not a move, so it is always allowed. */
export const canMove = <S extends string>(lifecycle: Lifecycle<S>, from: S, to: S): boolean =>
  from === to || lifecycle.moves[from]?.includes(to) === true;

export interface Move<S extends string> {
  /** The states a row may be moved from; each must have a legal move to `to`. */
  readonly from: readonly S[];
  readonly to: S;
  /** Further assignments written in the same statement, e.g. `updated_at = ?`. */
  readonly set?: string;
  readonly setParams?: readonly unknown[];
  /** Which rows; the source-state filter is added to it. */
  readonly where: string;
  readonly params: readonly unknown[];
}

interface SqlRunner {
  run(sql: string, params?: unknown[]): { changes: number | bigint };
}

/** Moves the matching rows that are in `move.from` to `move.to`; returns how many moved. */
export const transition = <S extends string>(db: SqlRunner, lifecycle: Lifecycle<S>, move: Move<S>): number => {
  const illegal = move.from.filter((from) => !canMove(lifecycle, from, move.to));
  if (move.from.length === 0 || illegal.length > 0) {
    fail(ReasonCode.INTERNAL_ERROR, `${lifecycle.table}.${lifecycle.column}: ${illegal.join(", ") || "(no source)"} -> ${move.to} is not a legal move`, {
      table: lifecycle.table,
      from: move.from,
      to: move.to,
    });
  }
  const set = move.set === undefined ? "" : `, ${move.set}`;
  const sources = move.from.map(() => "?").join(", ");
  return Number(db.run(
    `UPDATE ${lifecycle.table} SET ${lifecycle.column} = ?${set} WHERE ${lifecycle.column} IN (${sources}) AND (${move.where})`,
    [move.to, ...(move.setParams ?? []), ...move.from, ...move.params],
  ).changes);
};
