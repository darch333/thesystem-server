import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { runPortalAction } from '../../shared/ib/portal.ts';
import { ibRows } from '../../shared/access/ibnetwork.ts';
import { isOwnerId } from '../../shared/access/owner.ts';
import { resolveScope } from '../../shared/access/scope.ts';
import { proveCodeFlow } from '../../shared/ib/proveCodeFlow.ts';
import { proveGate } from '../../shared/access/proveGate.ts';
import { grantClientAccess } from '../../shared/access/grant.ts';
import { resolveAccessDecision } from '../../shared/access/gate.ts';
import { writeAudit } from '../../shared/audit/log.ts';
import { sendWebPush } from '../../shared/push/webpush.ts';

// PORTAL HEALTH — one button, every person, real data.
//
// It runs the IB portal's OWN logic (shared/ib/portal.ts) for every IB and every
// administrator on the platform, exactly as their own session would: their
// groups, their clients, their requests, their tree. Nothing is simulated and
// nothing is copied, so a pass here means the real screen works for that person.
//
// It is read-only. Broker reads are held to ONE per person (a real screen is
// given up to 24), so a full sweep is affordable and touches no session. It
// places no order, sends no message and changes no record: the only thing it
// writes is the failure log, and one push to the owner if anything failed.

const CHECKS: { action: string; payload: any; summary: (d: any) => string }[] = [
  {
    action: 'dashboard',
    payload: { action: 'dashboard', scope: 'mine', budget: 1 },
    summary: (d) =>
      `${d?.block?.stats?.clients ?? 0} clients · ${d?.block?.stats?.groups ?? 0} groups · ${
        d?.block?.stats?.sub_ibs ?? 0
      } sub IBs · ${d?.block?.stats?.pending ?? 0} pending`,
  },
  {
    action: 'clients',
    payload: { action: 'clients', scope: 'mine', limit: 5, offset: 0, budget: 1 },
    summary: (d) => `${d?.total ?? 0} clients in network, ${(d?.clients || []).length} on the first page`,
  },
  {
    action: 'requests',
    payload: { action: 'requests', scope: 'mine', status: 'new' },
    summary: (d) => `${d?.counts?.pending ?? 0} waiting · ${d?.counts?.accepted ?? 0} accepted`,
  },
  {
    action: 'history',
    payload: { action: 'history', scope: 'mine', budget: 1 },
    summary: (d) =>
      `${d?.positions_total ?? 0} positions · ${(d?.clients || []).length} clients · ${(d?.coverage?.live ?? 0)} live / ${
        d?.coverage?.last_known ?? 0
      } last known`,
  },
  {
    action: 'tree',
    payload: { action: 'tree' },
    // The first box is the person reading the tree — so the check names it, and a
    // sweep of everybody shows at a glance whose name sits at the top of whose
    // tree.
    summary: (d) =>
      `${d?.top ? `${d.top} at the top` : "no top box"} · ${d?.totals?.ibs ?? 0} IBs · ${d?.totals?.clients ?? 0} clients · ${d?.totals?.groups ?? 0} groups`,
  },
  {
    action: 'sub_ibs',
    payload: { action: 'sub_ibs', budget: 0 },
    summary: (d) => `${(d?.sub_ibs || []).length} sub IBs`,
  },
  {
    action: 'groups',
    payload: { action: 'groups' },
    summary: (d) => `${(d?.groups || []).length} groups · ${(d?.people || []).length} people`,
  },
];

async function runOne(svc: any, person: any, check: any) {
  const started = Date.now();
  try {
    // `health` keeps the sweep to the check's own reads: the per-client detail
    // pass is skipped, so a whole platform can still be walked in one budget.
    const res = await runPortalAction(svc, person.user, { ...check.payload, health: true });
    const data = await res.json().catch(() => ({}));
    const ok = res.status === 200 && data?.ok === true;
    return {
      action: check.action,
      ok,
      status: res.status,
      ms: Date.now() - started,
      error: ok ? '' : String(data?.error || `HTTP ${res.status}`).slice(0, 240),
      summary: ok ? check.summary(data) : '',
    };
  } catch (error: any) {
    return {
      action: check.action,
      ok: false,
      status: 0,
      ms: Date.now() - started,
      error: String(error?.message || error).slice(0, 240),
      summary: '',
    };
  }
}

async function checkPerson(svc: any, person: any) {
  const checks: any[] = [];
  for (const check of CHECKS) {
    checks.push(await runOne(svc, person, check));
  }
  return {
    user_id: person.userId,
    name: person.name,
    email: person.email,
    kind: person.kind,
    ok: checks.every((c) => c.ok),
    checks,
  };
}

// A plain member must be refused, and an IB must be refused "Everyone's". Both
// are proved by running them, not by asserting they are guarded.
async function proveGuards(svc: any, users: any[], ibList: any[]) {
  const out: any[] = [];
  const ibIds = new Set(ibList.map((r: any) => String(r.user_id)));
  const plain = users.find(
    (u: any) => u.role !== 'admin' && u.role !== 'ib' && !ibIds.has(String(u.id)) && u.id,
  );
  if (plain) {
    const res = await runPortalAction(svc, plain, { action: 'dashboard', scope: 'mine', budget: 0 });
    const data = await res.json().catch(() => ({}));
    out.push({
      guard: 'a plain member is refused the portal',
      who: plain.full_name || plain.email,
      passed: res.status === 403,
      status: res.status,
      detail: String(data?.error || '').slice(0, 160),
    });
    const adminTry = await runPortalAction(svc, plain, { action: 'groups' });
    out.push({
      guard: 'a plain member cannot read any group list',
      who: plain.full_name || plain.email,
      passed: adminTry.status === 403,
      status: adminTry.status,
      detail: 'groups action',
    });
  }
  const ibUser = users.find((u: any) => ibIds.has(String(u.id)) && !isOwnerId(u.id) && u.role !== 'admin');
  if (ibUser) {
    const res = await runPortalAction(svc, ibUser, { action: 'dashboard', scope: 'all', budget: 0 });
    const data = await res.json().catch(() => ({}));
    out.push({
      guard: "“Everyone’s” is refused to an IB",
      who: ibUser.full_name || ibUser.email,
      passed: res.status === 403,
      status: res.status,
      detail: String(data?.error || '').slice(0, 160),
    });
    const audit = await runPortalAction(svc, ibUser, { action: 'audit' });
    out.push({
      guard: 'the owner audit is refused to an IB',
      who: ibUser.full_name || ibUser.email,
      passed: audit.status === 403,
      status: audit.status,
      detail: 'audit action',
    });
  }
  const otherAdmin = users.find((u: any) => u.role === 'admin' && !isOwnerId(u.id));
  if (otherAdmin) {
    const res = await runPortalAction(svc, otherAdmin, { action: 'dashboard', scope: 'all', budget: 0 });
    out.push({
      guard: "“Everyone’s” is refused to a non-owner admin",
      who: otherAdmin.full_name || otherAdmin.email,
      passed: res.status === 403,
      status: res.status,
      detail: 'dashboard scope=all',
    });
  }
  return out;
}

async function pushOwner(svc: any, ownerId: string, failed: any[]) {
  if (!failed.length) return { sent: 0 };
  const page = await svc.entities.PushSubscription
    .filter({ owner_user_id: ownerId, active: true }, { limit: 6 })
    .catch(() => null);
  const subs = Array.isArray(page) ? page : page?.items || [];
  if (!subs.length) return { sent: 0, note: 'no device enabled for the owner' };
  const first = failed[0];
  const more = failed.length > 1 ? ` (+${failed.length - 1} more)` : '';
  let sent = 0;
  for (const sub of subs) {
    const out = await sendWebPush(
      { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth },
      {
        title: 'IB Portal health: a check failed',
        body: `${first.name}: ${first.action}${more}`,
        url: '/dashboard?section=settings',
        tag: 'portal-health',
      },
      { ttl: 3600 },
    );
    if (out?.ok) sent += 1;
  }
  return { sent };
}

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorised' }, { status: 401 });
    if (!isOwnerId(user.id)) return Response.json({ error: 'Owner only.' }, { status: 403 });

    const svc = base44.asServiceRole;
    const body = await req.json().catch(() => ({}));
    const notify = body?.notify === true;

    // The last 24 hours of failures, for the owner's screen. Read here because the
    // log itself is backend-only: no member can read or write it.
    if (String(body?.action || '') === 'log') {
      const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const page = await svc.entities.PortalHealthLog
        .filter({ created_date: { $gte: since } }, { sort: '-created_date', limit: 120 })
        .catch(() => null);
      const rows = Array.isArray(page) ? page : page?.items || [];
      return Response.json({
        ok: true,
        since,
        failures: rows.map((r: any) => ({
          at: r.at || r.created_date || null,
          kind: r.kind || 'check',
          name: r.name || '',
          email: r.email || '',
          member_kind: r.kind_of_member || r.kind || '',
          action: r.action || '',
          error: r.error || '',
        })),
      });
    }
    // ── Prove the access-code flow for one named IB or sub IB ────────────────
    // Owner only, and only ever against records named "ZZ TEST" that it creates
    // and deletes itself. It runs the real portal actions as that person, so a
    // pass is their own session's pass, not a copy of it.
    if (String(body?.action || '') === 'prove') {
      const targetId = String(body?.user_id || '');
      if (!targetId) return Response.json({ error: 'A user_id is required.' }, { status: 400 });
      const allPage = await svc.entities.User.list();
      const everyone = (Array.isArray(allPage) ? allPage : allPage?.items || []).filter((u: any) => u?.id);
      const target = everyone.find((u: any) => String(u.id) === targetId) || null;
      if (!target) return Response.json({ error: 'That member could not be found.' }, { status: 404 });
      const rows = await ibRows(svc);
      const ibRow = rows.find((r: any) => String(r.user_id) === targetId) || null;
      if (!ibRow && target.role !== 'ib') {
        return Response.json({ error: 'That member is not an IB or a sub IB.' }, { status: 400 });
      }
      const runAs = async (asUser: any, payload: any) => {
        const res = await runPortalAction(svc, asUser, payload);
        const data = await res.json().catch(() => ({}));
        return { status: res.status, data };
      };
      // A sub IB is one whose own parent line points at another IB; everyone else
      // here is an IB held by an admin or the owner.
      const parentIsIb = ibRow?.parent_user_id
        ? rows.some((r: any) => String(r.user_id) === String(ibRow.parent_user_id))
        : false;
      const out = await proveCodeFlow(
        svc,
        {
          userId: targetId,
          user: target,
          name: target.full_name || target.email || 'IB',
          email: target.email || '',
          kind: parentIsIb ? 'Sub IB' : 'IB',
        },
        runAs,
      );
      return Response.json({ ok: true, ...out });
    }

    // ── Read the gate's own answer for named people (read only) ─────────────
    // Owner only. This is the answer each of them gets from accessState, asked
    // through the same shared function: nothing is written and nothing is
    // simulated — it is what their next load will be told.
    if (String(body?.action || '') === 'gate') {
      const ids = (Array.isArray(body?.user_ids) ? body.user_ids : [body?.user_id])
        .map((v: any) => String(v || ''))
        .filter(Boolean)
        .slice(0, 50);
      if (!ids.length) return Response.json({ error: 'A user_id is required.' }, { status: 400 });
      const allPage = await svc.entities.User.list();
      const everyone = (Array.isArray(allPage) ? allPage : allPage?.items || []).filter((u: any) => u?.id);
      const byId = new Map(everyone.map((u: any) => [String(u.id), u]));
      const answers: any[] = [];
      for (const uid of ids) {
        const member = byId.get(uid) || null;
        if (!member) { answers.push({ user_id: uid, error: 'no member account' }); continue; }
        const answer = await resolveAccessDecision(base44, member).catch(() => null);
        answers.push({
          user_id: uid,
          name: member.full_name || member.email || '',
          email: member.email || '',
          allowed: answer?.allowed === true,
          via: answer?.via || null,
          status: answer?.status || null,
          access_status: member.access_status || null,
          group_id: member.group_id || null,
        });
      }
      return Response.json({ ok: true, answers });
    }

    // ── Prove the client's own side of the gate ──────────────────────────────
    // Owner only. It asks the REAL gate (the one accessState serves) for a
    // throwaway client before and after each accept path, and after a decline
    // and a remove. Every record it touches is named "ZZ TEST" and is deleted
    // before it returns.
    if (String(body?.action || '') === 'prove_gate') {
      const targetId = String(body?.user_id || '');
      if (!targetId) return Response.json({ error: 'A user_id is required.' }, { status: 400 });
      const allPage = await svc.entities.User.list();
      const everyone = (Array.isArray(allPage) ? allPage : allPage?.items || []).filter((u: any) => u?.id);
      const target = everyone.find((u: any) => String(u.id) === targetId) || null;
      if (!target) return Response.json({ error: 'That member could not be found.' }, { status: 404 });

      const groupsRes = await runPortalAction(svc, target, { action: 'groups' });
      const groupsData = await groupsRes.json().catch(() => ({}));
      const mine = (groupsData?.groups || []).find((g: any) => g.mine === true) || null;
      if (!mine) return Response.json({ error: 'That IB owns no group to accept into.' }, { status: 400 });

      const runAs = async (asUser: any, payload: any) => {
        const res = await runPortalAction(svc, asUser, payload);
        const data = await res.json().catch(() => ({}));
        return { status: res.status, data };
      };
      const out = await proveGate(svc, {
        ibUser: target,
        ibName: target.full_name || target.email || 'IB',
        adminUser: user,
        groupId: String(mine.id),
        groupName: mine.name || 'ZZ TEST group',
        runAs,
      });
      return Response.json({
        ok: true,
        person: { user_id: targetId, name: target.full_name || target.email },
        group: { id: mine.id, name: mine.name },
        ...out,
      });
    }

    // ── Repair: an accepted request really does mean access ──────────────────
    // Every client whose join was accepted by a real IB or admin, but who had no
    // approved MT5 request, sat behind the gate. The recorded accept is the
    // proof: the same shared accept action is replayed for them, which writes
    // their access status and clears the portal's cache. A member who was
    // revoked, or whose request is still waiting or declined, is left alone and
    // named with the reason. A dry run unless { apply: true }.
    if (String(body?.action || '') === 'repair_access') {
      const apply = body?.apply === true;
      const [crPage, usersPage, mtPage] = await Promise.all([
        svc.entities.ClientRequest.filter({ status: 'accepted' }, { limit: 500 }).catch(() => ({ items: [] })),
        svc.entities.User.list().catch(() => []),
        svc.entities.MTAccessRequest.filter({}, { sort: '-created_date', limit: 800 }).catch(() => ({ items: [] })),
      ]);
      const everyone = (Array.isArray(usersPage) ? usersPage : usersPage?.items || []).filter((u: any) => u?.id);
      const byId = new Map(everyone.map((u: any) => [String(u.id), u]));
      const byUser = new Map<string, any[]>();
      for (const r of mtPage?.items || []) {
        const key = String(r?.user_id || '');
        if (!key) continue;
        byUser.set(key, [...(byUser.get(key) || []), r]);
      }

      const repaired: any[] = [];
      const left: any[] = [];
      for (const row of crPage?.items || []) {
        const uid = String(row.user_id || '');
        const member = byId.get(uid) || null;
        const rows = byUser.get(uid) || [];
        const approved = rows.some((r: any) => r.status === 'approved');
        const label = { user_id: uid, name: row.name || member?.full_name || '', email: row.email || member?.email || '', group: row.group_name || '' };
        if (!member) { left.push({ ...label, reason: 'no member account on the platform' }); continue; }
        if (member.access_status === 'revoked') { left.push({ ...label, reason: 'access revoked by an admin' }); continue; }
        if (rows[0]?.status === 'revoked') { left.push({ ...label, reason: 'their MT5 request is revoked' }); continue; }
        if (approved) { left.push({ ...label, reason: 'already approved — nothing to do' }); continue; }
        if (!row.group_id) { left.push({ ...label, reason: 'the accepted request names no group' }); continue; }
        // The gate is asked as well: anyone it already lets in needs nothing, so
        // a second run of this repair reports an empty list.
        const answer = await resolveAccessDecision(base44, member).catch(() => null);
        if (answer?.allowed === true) {
          left.push({ ...label, reason: `already in the system (via ${answer.via})` });
          continue;
        }
        if (apply) {
          const out = await grantClientAccess(svc, { userId: uid, groupId: row.group_id }).catch(() => null);
          if (!out?.ok) { left.push({ ...label, reason: out?.error || 'could not be written' }); continue; }
          await writeAudit(svc, {
            actor: user,
            action: 'access_repair',
            targetType: 'member',
            targetId: uid,
            targetLabel: `${label.name} (${label.email})`,
            before: { access_status: member.access_status || null, approved_mt5: false },
            after: { access_status: 'active', group: label.group, via: 'accepted request' },
            detail: 'Access granted from a request an IB or an admin had already accepted.',
          }).catch(() => null);
        }
        repaired.push(label);
      }
      return Response.json({ ok: true, applied: apply, repaired, left, accepted: (crPage?.items || []).length });
    }

    // The sweep is sliced so one invocation always finishes inside its own time
    // budget and never parks on a rate limit: the screen walks the slices, and
    // the daily run walks them too.
    const offset = Math.max(0, Number(body?.offset) || 0);
    const limit = Math.min(Math.max(Number(body?.limit) || 5, 1), 30);

    const [usersPage, ibList] = await Promise.all([svc.entities.User.list(), ibRows(svc)]);
    const users = (Array.isArray(usersPage) ? usersPage : usersPage?.items || []).filter((u: any) => u?.id);
    const byId = new Map(users.map((u: any) => [String(u.id), u]));

    // Everyone who has a portal: every IB that still stands, then every
    // administrator — the owner first, so a failure at the top is seen first.
    const people: any[] = [];
    for (const row of ibList) {
      const u = byId.get(String(row.user_id));
      if (!u) continue;
      const scope = await resolveScope(svc, u).catch(() => null);
      people.push({
        userId: String(u.id),
        user: u,
        name: u.full_name || u.email || 'IB',
        email: u.email || '',
        kind: scope?.isIb ? 'IB' : 'IB (role not set)',
      });
    }
    const admins = users
      .filter((u: any) => u.role === 'admin')
      .sort((a: any, b: any) => Number(isOwnerId(b.id)) - Number(isOwnerId(a.id)));
    for (const u of admins) {
      people.push({
        userId: String(u.id),
        user: u,
        name: u.full_name || u.email || 'Admin',
        email: u.email || '',
        kind: isOwnerId(u.id) ? 'Owner' : 'Admin',
      });
    }

    const startedAt = Date.now();
    const slice = people.slice(offset, offset + limit);
    const results: any[] = [];
    // One person at a time: their seven checks share one network resolution, and
    // a quiet sequence is what keeps the whole sweep inside the read limit.
    for (const person of slice) {
      results.push(await checkPerson(svc, person));
    }
    const guards = offset === 0 ? await proveGuards(svc, users, ibList) : [];

    const failures: any[] = [];
    for (const person of results) {
      for (const check of person.checks) {
        if (!check.ok) {
          failures.push({ name: person.name, email: person.email, kind: person.kind, action: check.action, error: check.error });
        }
      }
    }
    for (const g of guards) {
      if (!g.passed) failures.push({ name: g.who || 'guard', email: '', kind: 'guard', action: g.guard, error: `HTTP ${g.status}` });
    }

    // The log is what the screen reads back for the last 24 hours. Only failures
    // are written, so a healthy platform writes nothing at all.
    if (failures.length) {
      const now = new Date().toISOString();
      await svc.entities.PortalHealthLog
        .bulkCreate(
          failures.map((f: any) => ({
            at: now,
            kind: 'check',
            user_id: '',
            name: f.name,
            email: f.email,
            kind_of_member: f.kind,
            action: f.action,
            ok: false,
            status: 0,
            error: f.error,
            summary: '',
          })),
        )
        .catch(() => null);
    }

    let push: any = null;
    if (notify) push = await pushOwner(svc, String(user.id), failures);

    return Response.json({
      ok: true,
      at: new Date().toISOString(),
      ms: Date.now() - startedAt,
      people: results,
      guards,
      failures,
      passed: failures.length === 0,
      checked: results.length,
      total: people.length,
      next_offset: offset + results.length < people.length ? offset + results.length : null,
      push,
    });
  } catch (error: any) {
    return Response.json({ error: String(error?.message || error) }, { status: 500 });
  }
}