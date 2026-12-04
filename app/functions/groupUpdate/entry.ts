import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { cleanCode, codeKey, codeTakenMessage, codesOfGroup, takenKeys, validateCodeShape } from '../../shared/groups/codes.ts';
import { writeAudit } from '../../shared/audit/log.ts';
import { isOwnerId } from '../../shared/access/owner.ts';
import { ibRows, networkIdsFrom } from '../../shared/access/ibnetwork.ts';

// Edit one group: its name, its signup code, whether the code still accepts new
// sign-ups, and who leads it.
//
// The owner may edit any group. Everyone else may edit only the group they
// lead — their own group's settings, never another group's. Turning a group
// inactive stops its code working for new sign-ups; it removes nobody, changes
// no member's group and touches no access, trade or session.
export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!user) return Response.json({ error: 'Unauthorised' }, { status: 401 });

    const body = await req.json().catch(() => ({}));
    const groupId = String(body?.group_id || '');
    if (!groupId) return Response.json({ error: 'group_id is required' }, { status: 400 });

    const svc = base44.asServiceRole;
    const group = await svc.entities.Group
      .get(groupId)
      .catch((e) => (e.status === 404 ? null : Promise.reject(e)));
    if (!group) return Response.json({ error: 'Group not found' }, { status: 404 });

    // Only the group's own owner (or the owner of the app) may write to it. An
    // app admin who does not own this group is refused here, whatever the screen
    // showed them: being an admin no longer reaches another person's group.
    const owner = isOwnerId(user.id);
    // A code nobody owns yet — the shelf code an admin created — is reachable by
    // an app admin, so it can be handed to a person from the group list.
    const shelfCode = !group.admin_user && user.role === 'admin';
    if (!owner && group.admin_user !== user.id && !shelfCode) {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    // Deleting a group is the owner's action alone, and it goes through the one
    // shared check: nothing may still depend on the group, and the owner must
    // type its exact name. Delegated here rather than repeated, so this old path
    // can never delete a group that still holds clients or requests.
    if (body?.delete === true) {
      const groups = await allGroups(svc).catch(() => [group]);
      const out = await deleteGroupNow(svc, user, group, body, { allGroups: groups });
      return Response.json(out.body, { status: out.status });
    }

    const patch: Record<string, any> = {};

    // The group's own owner may rename it, change its code and switch it off.
    // Handing it to somebody is narrower: the owner of the app names anybody,
    // while a group's own owner may hand it to themselves or to one of their own
    // IBs — never to a stranger and never upward.
    if (body?.lead_user_id !== undefined && !owner && !shelfCode) {
      const wanted = body.lead_user_id ? String(body.lead_user_id) : null;
      if (wanted && wanted !== String(user.id)) {
        const ibList = await ibRows(svc);
        if (!networkIdsFrom(ibList, String(user.id)).includes(wanted)) {
          return Response.json(
            { error: 'You can only hand a group to yourself or to one of your own IBs.' },
            { status: 400 }
          );
        }
      }
    }

    if (body?.name !== undefined) {
      const name = String(body.name || '').trim().slice(0, 80);
      if (!name) return Response.json({ error: 'A group needs a name.' }, { status: 400 });
      patch.name = name;
    }

    // A group's EXISTING code can only be changed by the owner of the app, and
    // the change is audited below like every other group edit. An IB cannot
    // rewrite it — people may already have signed up with it, so it stays put;
    // an IB adds another code beside it instead.
    if (body?.code !== undefined) {
      const newCode = cleanCode(body.code);
      const shape = validateCodeShape(newCode);
      if (shape) return Response.json({ error: shape }, { status: 400 });
      if (codeKey(newCode) !== codeKey(group.code_key || group.code)) {
        if (!owner) {
          return Response.json(
            { error: 'Only the owner can change a group’s existing access code. Add another code beside it instead.' },
            { status: 403 }
          );
        }
        const groupPage = await svc.entities.Group.filter({}, { sort: 'created_date', limit: 500 });
        const groups = groupPage.items || [];
        if (takenKeys(groups, group.id).has(codeKey(newCode))) {
          const clash = groups.find(
            (g) => g.id !== group.id && codesOfGroup(g).some((e) => e.key === codeKey(newCode))
          );
          return Response.json(
            { error: codeTakenMessage(clash?.name, true) },
            { status: 400 }
          );
        }
        patch.code = newCode;
        patch.code_key = codeKey(newCode);
      }
    }

    if (body?.active !== undefined) patch.active = body.active === true;

    if (body?.lead_user_id !== undefined) {
      const next = body.lead_user_id ? String(body.lead_user_id) : null;
      if (next) {
        const lead = await svc.entities.User
          .get(next)
          .catch((e) => (e.status === 404 ? null : Promise.reject(e)));
        if (!lead) return Response.json({ error: 'That member could not be found.' }, { status: 400 });
        patch.admin_user = lead.id;
        // One group per lead: clear them from any other group they led, so a
        // lead is only ever named on the group just saved.
        const heldPage = await svc.entities.Group
          .filter({ admin_user: lead.id }, { limit: 50 })
          .catch(() => ({ items: [] }));
        for (const other of (heldPage.items || [])) {
          if (other.id !== group.id) {
            await svc.entities.Group.update(other.id, { admin_user: null }).catch(() => null);
          }
        }
      } else {
        patch.admin_user = null;
      }
    }

    // The rest of a group's own settings: its Telegram room and signal channel,
    // the admin name and handle members' handoffs use, and which signal
    // channels the group receives.
    if (body?.telegram_url !== undefined) {
      patch.telegram_url = String(body.telegram_url || '').trim() || null;
    }
    if (body?.telegram_chat_id !== undefined) {
      const chat = String(body.telegram_chat_id || '').trim();
      patch.telegram_chat_id = chat || null;
    }
    if (body?.admin_display_name !== undefined) {
      patch.admin_display_name = String(body.admin_display_name || '').trim().slice(0, 60) || null;
    }
    if (body?.admin_instagram !== undefined) {
      const handle = String(body.admin_instagram || '').trim().slice(0, 120);
      patch.admin_instagram = handle || null;
    }
    if (body?.signal_channels !== undefined) {
      if (!Array.isArray(body.signal_channels)) {
        return Response.json({ error: 'signal_channels must be a list.' }, { status: 400 });
      }
      patch.signal_channels = body.signal_channels.map((c: any) => String(c)).filter(Boolean).slice(0, 50);
    }

    if (!Object.keys(patch).length) {
      return Response.json({ ok: true, unchanged: true });
    }

    const updated = await svc.entities.Group.update(group.id, patch);

    // A changed code is re-read: if another group already holds it, this edit
    // is undone rather than leaving two groups on one code.
    if (patch.code_key) {
      const after = await svc.entities.Group.filter({}, { sort: 'created_date', limit: 500 });
      const holders = (after.items || [])
        .filter((g) => codeKey(g.code_key || g.code) === patch.code_key)
        .sort((a, b) => String(a.created_date || '').localeCompare(String(b.created_date || '')));
      if (holders.length > 1 && holders[0]?.id !== group.id) {
        await svc.entities.Group.update(group.id, {
          code: group.code,
          code_key: codeKey(group.code_key || group.code),
        }).catch(() => null);
        return Response.json(
          { error: `That code is already used by ${holders[0]?.name || 'another group'}.` },
          { status: 400 }
        );
      }
    }

    await writeAudit(svc, {
      actor: user,
      action: 'group_update',
      targetType: 'group',
      targetId: group.id,
      targetLabel: updated.name || group.name,
      before: {
        name: group.name,
        code: group.code,
        active: group.active !== false,
        lead_user_id: group.admin_user || null,
      },
      after: patch,
    });

    return Response.json({
      ok: true,
      group: {
        id: updated.id,
        name: updated.name,
        code: updated.code,
        code_key: updated.code_key || codeKey(updated.code),
        active: updated.active !== false,
        lead_user_id: updated.admin_user || null,
      },
    });
  } catch {
    return Response.json({ error: 'Could not save the group' }, { status: 500 });
  }
}