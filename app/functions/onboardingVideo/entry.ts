import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { isOwnerId } from '../../shared/access/owner.ts';

// The onboarding video gate's own progress records — and nothing else.
//
// This function is a front-end wall's bookkeeping: it decides whether the wall
// should be shown, and records a member's progress through it. It touches no
// order, session, connection, keeper or access-request record.
//
// The three videos, in the only order they may be watched. The durations are the
// files' real lengths in seconds (measured from the files themselves), so the
// server can refuse a video "finished" in less time than it runs.
const VIDEOS = [
  { slot: 'scanners', seconds: 29.38 },
  { slot: 'signals', seconds: 32.28 },
  { slot: 'journal', seconds: 30.87 },
];
const SLOTS = VIDEOS.map((v) => v.slot);
const LAST = SLOTS[SLOTS.length - 1];
// The share of a video's real length the server insists on before it will mark
// it done. The player itself insists on more (95% actually watched).
const NEEDED = 0.9;

const nowIso = () => new Date().toISOString();

async function progressRow(svc: any, userId: string) {
  const page: any = await svc.entities.OnboardingVideoProgress
    .filter({ user_id: userId }, { limit: 1 })
    .catch(() => ({ items: [] }));
  return (page?.items || [])[0] || null;
}

async function ensureRow(svc: any, userId: string) {
  const row = await progressRow(svc, userId);
  if (row) return row;
  return svc.entities.OnboardingVideoProgress.create({ user_id: userId, skipped_by_admin: false });
}

async function settingRow(svc: any) {
  const page: any = await svc.entities.OnboardingSetting
    .filter({ key: 'onboarding' }, { limit: 1 })
    .catch(() => ({ items: [] }));
  return (page?.items || [])[0] || null;
}

// When this member's access was accepted: the moment their MT5 access request was
// approved, or their join was accepted — the two ways in the app already grants.
// The latest such decision is the one that counts.
async function acceptedAt(svc: any, userId: string) {
  const [approved, accepted]: any[] = await Promise.all([
    svc.entities.MTAccessRequest
      .filter({ user_id: userId, status: 'approved' }, { limit: 5 })
      .catch(() => ({ items: [] })),
    svc.entities.ClientRequest
      .filter({ user_id: userId, status: 'accepted' }, { limit: 5 })
      .catch(() => ({ items: [] })),
  ]);
  const stamps: number[] = [];
  for (const r of approved?.items || []) {
    const t = Date.parse(r?.reviewed_at || r?.updated_date || r?.created_date || '');
    if (Number.isFinite(t)) stamps.push(t);
  }
  for (const r of accepted?.items || []) {
    const t = Date.parse(r?.decided_at || r?.updated_date || r?.at || r?.created_date || '');
    if (Number.isFinite(t)) stamps.push(t);
  }
  return stamps.length ? new Date(Math.max(...stamps)).toISOString() : null;
}

function shape(row: any) {
  const completed: any = {};
  const started: any = {};
  for (const s of SLOTS) {
    completed[s] = row?.[`${s}_completed_at`] || null;
    started[s] = row?.[`${s}_started_at`] || null;
  }
  return {
    completed,
    started,
    completed_at: row?.completed_at || null,
    skipped: row?.skipped_by_admin === true,
  };
}

export default async function (req: any) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorised' }, { status: 401 });

    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || 'status');
    const svc = base44.asServiceRole;

    // ── The one answer the wall reads ────────────────────────────────────────
    if (action === 'status') {
      const setting = await settingRow(svc);
      const row = await progressRow(svc, user.id);
      const accepted = await acceptedAt(svc, user.id);
      const goLive = setting?.goLiveAt ? Date.parse(setting.goLiveAt) : NaN;
      const isStaff = String(user.role) === 'admin' || isOwnerId(user.id);
      const enabled = setting ? setting.enabled !== false : false;
      // Onboarding videos are switched off for everyone: members load straight in.
      const gated = false &&
        enabled &&
        !isStaff &&
        Number.isFinite(goLive) &&
        Boolean(accepted) &&
        Date.parse(accepted as string) > goLive &&
        !row?.completed_at &&
        row?.skipped_by_admin !== true;
      return Response.json({
        ok: true,
        enabled,
        go_live_at: setting?.goLiveAt || null,
        accepted_at: accepted,
        gated,
        progress: shape(row),
      });
    }

    // ── A video was started ──────────────────────────────────────────────────
    if (action === 'startVideo') {
      const slot = String(body?.slot || '');
      const idx = SLOTS.indexOf(slot);
      if (idx < 0) return Response.json({ error: 'Unknown video.' }, { status: 400 });
      // Out of order is refused BEFORE any record is written: a member with no
      // progress at all can only start the first video.
      const existing = await progressRow(svc, user.id);
      for (let i = 0; i < idx; i++) {
        if (!existing?.[`${SLOTS[i]}_completed_at`]) {
          return Response.json({ error: 'Watch the earlier videos first.' }, { status: 400 });
        }
      }
      const row = existing || (await ensureRow(svc, user.id));
      if (row?.[`${slot}_completed_at`]) return Response.json({ ok: true, progress: shape(row) });
      const updated = await svc.entities.OnboardingVideoProgress.update(row.id, {
        [`${slot}_started_at`]: nowIso(),
      });
      return Response.json({ ok: true, progress: shape(updated || row) });
    }

    // ── A video was watched through ──────────────────────────────────────────
    if (action === 'completeVideo') {
      const slot = String(body?.slot || '');
      const idx = SLOTS.indexOf(slot);
      if (idx < 0) return Response.json({ error: 'Unknown video.' }, { status: 400 });
      const row = await progressRow(svc, user.id);
      if (!row) return Response.json({ error: 'Start the video first.' }, { status: 400 });
      if (row?.[`${slot}_completed_at`]) return Response.json({ ok: true, progress: shape(row) });
      for (let i = 0; i < idx; i++) {
        if (!row?.[`${SLOTS[i]}_completed_at`]) {
          return Response.json({ error: 'Watch the earlier videos first.' }, { status: 400 });
        }
      }
      const started = Date.parse(row?.[`${slot}_started_at`] || '');
      if (!Number.isFinite(started)) {
        return Response.json({ error: 'Start the video first.' }, { status: 400 });
      }
      const need = VIDEOS[idx].seconds * 1000 * NEEDED;
      if (Date.now() - started < need) {
        return Response.json(
          { error: 'That was too quick — the video has to be watched almost all the way through.' },
          { status: 400 },
        );
      }
      const at = nowIso();
      const patch: any = { [`${slot}_completed_at`]: at };
      if (slot === LAST) patch.completed_at = at;
      const updated = await svc.entities.OnboardingVideoProgress.update(row.id, patch);
      return Response.json({ ok: true, progress: shape(updated || { ...row, ...patch }) });
    }

    // ── An owner or admin excused this member ────────────────────────────────
    if (action === 'skip') {
      if (String(user.role) !== 'admin') {
        return Response.json({ error: 'Only an admin can skip onboarding.' }, { status: 403 });
      }
      const targetId = String(body?.user_id || '').trim();
      if (!targetId) return Response.json({ error: 'Choose a client first.' }, { status: 400 });
      const row = await ensureRow(svc, targetId);
      const updated = await svc.entities.OnboardingVideoProgress.update(row.id, {
        skipped_by_admin: true,
        skipped_by: user.id,
        skipped_at: nowIso(),
      });
      return Response.json({ ok: true, progress: shape(updated || row) });
    }

    return Response.json({ error: 'Unknown action.' }, { status: 400 });
  } catch {
    return Response.json({ error: 'Onboarding check failed' }, { status: 500 });
  }
}