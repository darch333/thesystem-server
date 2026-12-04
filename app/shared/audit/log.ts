// The append-only admin log.
//
// One line per admin action, written by backend code only (the entity's own
// access rules refuse every create, update and delete from a signed-in user,
// admins included). Nothing here ever updates or removes a row: a correction is
// a new line.
//
// A failed write never blocks the action it describes — the action has already
// happened by the time this runs — so this swallows its own error. The caller
// still gets its normal answer.
export type AuditEntry = {
  actor?: any;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  targetLabel?: string | null;
  before?: any;
  after?: any;
  detail?: string | null;
};

const clip = (value: string | null | undefined, max: number) =>
  value ? String(value).slice(0, max) : null;

// The before/after pair, kept small enough for a row and never carrying a
// secret: only the fields the caller chose to pass are stored.
const shape = (value: any) => (value === undefined || value === null ? null : value);

export async function writeAudit(svc: any, entry: AuditEntry): Promise<void> {
  try {
    const actor = entry.actor || {};
    await svc.entities.AdminAuditLog.create({
      actor_user_id: actor.id || null,
      actor_name: actor.full_name || actor.email || "Admin",
      actor_email: actor.email || "",
      actor_role: actor.role || "",
      action: String(entry.action || "unknown").slice(0, 60),
      target_type: entry.targetType || null,
      target_id: entry.targetId || null,
      target_label: clip(entry.targetLabel, 160),
      before: shape(entry.before),
      after: shape(entry.after),
      detail: clip(entry.detail, 500),
      at: new Date().toISOString(),
    });
  } catch {
    /* the log must never break the action it records */
  }
}