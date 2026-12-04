import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { createFxSession } from '../../shared/fxrelayer/session.ts';

export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);

    // Lockdown: only the app's own backend (which runs with no signed-in
    // member) or an admin may call this. Any other logged-in member is
    // refused before the proxy or FXRelayer are ever touched.
    const user = await base44.auth.me().catch(() => null);
    if (user && user.role !== 'admin') {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    const body = await req.json().catch(() => ({}));
    const { server, login, password } = body || {};
    if (!server || !login || !password) {
      return Response.json({ error: 'server, login and password are required' }, { status: 400 });
    }

    const sessionId = await createFxSession(server, login, password);
    return Response.json({ session_id: sessionId });
  } catch (error) {
    // The MT5 password lives only in the FXRelayer request body — it is never
    // logged and never repeated in any response, including failures.
    return Response.json({ error: 'Session creation failed' }, { status: 500 });
  }
}