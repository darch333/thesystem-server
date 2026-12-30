import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { resolveScope } from '../../shared/access/scope.ts';
import { isTesterEmail } from '../../shared/access/testers.ts';

// Who may use which interface design, decided on the server — and the app-wide
// switches that travel with the same answer, so a member's screen reads them once
// on load instead of asking again.
//
// The caller's account is the only input: its id is issued by the platform and
// cannot be forged by the browser. The saved design is returned for the app to
// apply through its one list, so an owner-only design sitting on a member's
// profile is simply not honoured. Nothing is written here — no profile data is
// changed or removed.
const STUDIO_SWITCH_KEY = 'studio_chart_for_members';

export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    // The owner's "Studio chart for members" switch, read from the app's own
    // settings record. A missing row means on — Studio is the default.
    const page = await base44.asServiceRole.entities.OwnerSetting
      .filter({ key: STUDIO_SWITCH_KEY }, { limit: 1 })
      .catch(() => ({ items: [] }));
    const row = (page?.items || [])[0];

    // Every design is open to an admin, exactly as to the owner. `is_owner` is
    // kept for the screens that already read it; `full_designs` is the same
    // answer under a name that says what it means.
    const scope = await resolveScope(base44.asServiceRole, user);

    // A named tester gets every design and starts on the newest one (Bank, which carries the System 2 look).
    const tester = isTesterEmail(user.email);
    const saved = typeof user.ui_design === 'string' ? user.ui_design : null;
    return Response.json({
      is_owner: scope.isAdmin || tester,
      full_designs: scope.isAdmin || tester,
      design: tester && (!saved || saved === 'classic') ? 'bank' : saved,
      studio_for_members: row ? row.studio_chart_for_members !== false : true,
    });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}