import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { resolveScope } from '../../shared/access/scope.ts';
import { giveawayChatMember } from '../../shared/giveaway/chat.ts';

// Posting in the live room. A member may post only once an MT5 access request is
// approved; the owner and any admin (group managers included) always may, using
// the same scope the owner and admin screens resolve, so an owner with no request
// record is allowed rather than read as pending. The check runs here, not only on
// the screen, so the send itself is never refused for them.
export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const payload = await req.json().catch(() => ({}));
    const text = String(payload?.body ?? '').trim();
    if (!text) return Response.json({ error: 'Message is empty' }, { status: 400 });
    if (text.length > 1000) return Response.json({ error: 'Message is too long' }, { status: 400 });

    const scope = await resolveScope(base44.asServiceRole, user);
    if (!scope.isAdmin) {
      const page = await base44.asServiceRole.entities.MTAccessRequest.filter(
        { user_id: user.id, status: 'approved' },
        { limit: 1 }
      ).catch(() => ({ items: [] }));
      // A member who opted in to a giveaway is in this same room through that
      // entry — no second room, no new message store, nothing posted for them.
      const inGiveawayChat = (page.items || []).length ? true : !!(await giveawayChatMember(base44.asServiceRole, user.id));
      if (!inGiveawayChat) {
        return Response.json(
          { error: 'Chat opens once your MT5 access request is approved.' },
          { status: 403 }
        );
      }
    }

    const saved = await base44.entities.ChatMessage.create({ body: text });
    return Response.json({ ok: true, message: saved });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}