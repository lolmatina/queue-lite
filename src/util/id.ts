/** Generate a unique identifier (UUID v4) for jobs, attempts, and schedules. */
export function newId(): string {
  return crypto.randomUUID();
}