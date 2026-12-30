/** A CEO bound in the ledger with Buzz key `key`, as `readCeoRecord` reads it: what `cto create` makes the room's admin. */
export const seedCeo = (db: { run(sql: string, params?: unknown[]): unknown }, key: string): void => {
  db.run("INSERT INTO sessions (session_id, incarnation, provider, model, lifecycle, buzz_actor_id, created_at, updated_at) VALUES ('ceo-session', 'ceo-1', 'gpt', 'm', 'READY', ?, 't', 't')", [key]);
  db.run("INSERT INTO conversational_actors (actor_id, kind, current_session_id, current_session_incarnation, created_at) VALUES ('ceo-actor', 'CEO', 'ceo-session', 'ceo-1', 't')");
  db.run(`INSERT INTO assignments (assignment_id, role_key, role, actor_id, session_id, session_incarnation, binding_generation, mode, status, created_at)
          VALUES ('ceo-binding', 'CEO', 'CEO', 'ceo-actor', 'ceo-session', 'ceo-1', 1, 'PREFERRED', 'ACTIVE', 't')`);
};
