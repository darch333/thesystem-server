import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { cleanCode, codeKey, codeTakenMessage, codesOfGroup, takenKeys, validateCodeShape } from '../../shared/groups/codes.ts';
import { writeAudit } from '../../shared/audit/log.ts';
import { isOwnerId } from '../../shared/access/owner.ts';
import { ibProfileOf, ibRows, networkIdsFrom } from '../../shared/access/ibnetwork.ts';

// Create a group. Any app admin or IB may; only the owner may delete one.
//
// The access code is TYPED IN by whoever creates the group — it is their own
// rebate number from the IB deal — and nothing here ever generates one. A group
// with no code is refused and nothing is written. A typed code is accepted only
// when no other group answers to it (its own code or any extra code), compared
// on the same key sign-up matches on. Because the entity layer has no unique
// constraint, the code is re-read after the write: if a group holding that key
// got there first, the row created here deletes itself and the creator is told
// the code is taken. That keeps two groups from ever sharing a code.
//
// Picking a group lead writes them onto the group as its admin_user, which is
// the only thing that grants group-only rights. Nobody's app role changes.
export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!user) return Response.json({ error: 'Unauthorised' }, { status: 401 });
    // An app admin or an IB may create a group; the creator owns it unless a
    // lead is named. Nobody else does.
    // An app admin, an IB role, or a member holding an active IB row may create
    // a group; the creator owns it unless a lead is named. Nobody else does.
    const svc = base44.asServiceRole;
    const isIb = user.role !== 'admin' && Boolean(await ibProfileOf(svc, user.id));
    if (user.role !== 'admin' && user.role !== 'ib' && !isIb) {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    const body = await req.json().catch(() => ({}));
    const name = String(body?.name || '').trim().slice(0, 80);
    if (!name) return Response.json({ error: 'A group needs a name.' }, { status: 400 });

    // Only the owner and app admins are ever told which group holds a code.
    const showGroupName = user.role === 'admin' || isOwnerId(user.id);

    // The code the person typed. Saved exactly as typed apart from its outer
    // spaces; never generated, and never defaulted to anything.
    const wanted = cleanCode(body?.code);
    if (!wanted) {
      return Response.json(
        { error: 'Type the access code for this group — it is the code your members will join with.' },
        { status: 400 }
      );
    }
    const shape = validateCodeShape(wanted);
    if (shape) return Response.json({ error: shape }, { status: 400 });

    const groupPage = await svc.entities.Group.filter({}, { sort: 'created_date', limit: 500 });
    const groups = groupPage.items || [];
    const taken = takenKeys(groups);
    if (taken.has(codeKey(wanted))) {
      const clash = groups.find((g) => codesOfGroup(g).some((e) => e.key === codeKey(wanted)));
      return Response.json({ error: codeTakenMessage(clash?.name, showGroupName) }, { status: 400 });
    }

    // An optional lead: an existing member, whatever their app role. An app admin
    // or the owner may name anybody; an IB may only hand a group to themselves or
    // to an IB beneath them.
    let leadUserId: string | null = null;
    // A code with nobody on it: an admin's shelf code, ready to be handed to a
    // person later from the group list. Only an admin may create one.
    const unassigned = body?.unassigned === true;
    if (unassigned && user.role !== 'admin') {
      return Response.json({ error: 'Only an admin can create a code with no owner.' }, { status: 403 });
    }
    if (body?.lead_user_id) {
      const lead = await svc.entities.User
        .get(String(body.lead_user_id))
        .catch((e) => (e.status === 404 ? null : Promise.reject(e)));
      if (!lead) return Response.json({ error: 'That member could not be found.' }, { status: 400 });
      if (user.role !== 'admin') {
        const rows = await ibRows(svc);
        if (!networkIdsFrom(rows, String(user.id)).includes(String(lead.id))) {
          return Response.json(
            { error: 'You can only give a group to yourself or to one of your own IBs.' },
            { status: 400 }
          );
        }
      }
      leadUserId = lead.id;
    }

    const code = wanted;

    // Whoever creates the group owns it unless a lead is named, so an admin or
    // IB who creates one immediately sees it — and only it — in My groups.
    const created = await svc.entities.Group.create({
      name,
      description: String(body?.description || '').trim().slice(0, 240),
      code,
      code_key: codeKey(code),
      active: true,
      admin_user: unassigned ? null : leadUserId || user.id,
      // Only an admin's group appears on the landing page. A group created by
      // an IB gives them a network to run and a code to share — it never
      // becomes a public listing on somebody else's word.
      landing_listed: user.role === 'admin',
    });

    // Convergence on uniqueness: the oldest group holding this key stands; any
    // row created here that is not it removes itself.
    const after = await svc.entities.Group.filter({}, { sort: 'created_date', limit: 500 });
    const holders = (after.items || [])
      .filter((g) => codeKey(g.code_key || g.code) === codeKey(code))
      .sort((a, b) => String(a.created_date || '').localeCompare(String(b.created_date || '')));
    if (holders.length > 1 && holders[0]?.id !== created.id) {
      await svc.entities.Group.delete(created.id).catch(() => null);
      return Response.json(
        { error: codeTakenMessage(holders[0]?.name, showGroupName) },
        { status: 400 }
      );
    }

    await writeAudit(svc, {
      actor: user,
      action: 'group_create',
      targetType: 'group',
      targetId: created.id,
      targetLabel: created.name,
      before: null,
      after: { name: created.name, code: created.code, active: true, lead_user_id: leadUserId },
    });

    return Response.json({
      ok: true,
      group: {
        id: created.id,
        name: created.name,
        code: created.code,
        code_key: created.code_key,
        active: created.active !== false,
        lead_user_id: created.admin_user || null,
        unassigned: !created.admin_user,
        created_date: created.created_date || null,
      },
    });
  } catch {
    return Response.json({ error: 'Could not create the group' }, { status: 500 });
  }
}