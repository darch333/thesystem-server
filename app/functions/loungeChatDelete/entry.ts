import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { resolveScope } from '../../shared/access/scope.ts';

// Deleting a chat message. The owner and any admin remove any message for
// everyone, permanently. A member may remove only their own message, and that
// removal is a hide, not a delete: the record keeps its text, is stamped
// deleted_scope "member", and from then on only the owner and admins can read
// it (see the ChatMessage read rule). Everything is decided here, not on the
// screen, so calling the function directly cannot delete another member's
// message or read one back.
export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const payload = await req.json().catch(() => ({}));
    const id = String(payload?.id ?? '').trim();
    if (!id) return Response.json({ error: 'Message id is required' }, { status: 400 });

    const scope = await resolveScope(base44.asServiceRole, user);
    const message = await base44.asServiceRole.entities.ChatMessage
      .get(id)
      .catch((e) => (e.status === 404 ? null : Promise.reject(e)));
    if (!message) return Response.json({ error: 'Message not found' }, { status: 404 });

    if (scope.isAdmin) {
      await base44.asServiceRole.entities.ChatMessage.delete(id);
      return Response.json({ ok: true, removed: true });
    }

    if (message.created_by_id !== user.id) {
      return Response.json({ error: 'You can only delete your own messages.' }, { status: 403 });
    }

    if (message.deleted_scope === 'member') return Response.json({ ok: true, hidden: true });

    await base44.asServiceRole.entities.ChatMessage.update(id, {
      deleted_at: new Date().toISOString(),
      deleted_by_id: user.id,
      deleted_by_member: true,
      deleted_scope: 'member',
    });
    return Response.json({ ok: true, hidden: true });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}