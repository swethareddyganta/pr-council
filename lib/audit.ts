/**
 * Audit log: one JSON line per significant event, written to stdout where the
 * platform (Vercel, Docker, systemd) collects it. Never includes secrets, prompt
 * contents, or raw client addresses; clients appear as a salted hash.
 */
export function audit(event: string, fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), event, ...fields }));
}

export function newRunId(): string {
  return crypto.randomUUID().slice(0, 12);
}
