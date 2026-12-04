import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { controlDenied, validateAccount, saveAccountDetails, removeAccountDetails, checkDedicatedAccount, savedMeta, resolveCredentials } from '../../shared/autoexec/account.ts';
import { accountGuard } from '../../shared/autoexec/broker.ts';
import { ensureSetting, readSetting } from '../../shared/autoexec/store.ts';
import { CHANNELS, CHANNEL_KEYS, type ChannelKey } from '../../shared/autoexec/channels.ts';

// Every owner action on auto execution. The owner gate at the top covers all of
// them — no action is read until it has passed, and nothing is returned to
// anyone else.
//
//   stop              → OFF immediately. Closes nothing; it only stops new
//                       entries from ever being considered again.
//   set_state         → off | dry | live. LIVE additionally requires the owner
//                       to type LIVE, the account details to be saved, and the
//                       account not to be one already on file anywhere else.
//   save_account      → the three details, validated and match-guarded here,
//                       then encrypted and stored. Forces the switch OFF.
//   remove_account    → deletes the saved details. Forces the switch OFF.
//   check_connection  → one read-only login to the dedicated account, balance
//                       read, nothing else touched. Never places an order.
//   set_channel       → the owner's switch for one signal topic (Session trades
//                       or Gold scalps): may the engine open NEW trades for it.
//                       It never closes, moves or changes an open trade.
//
// Saving, replacing and removing all require the switch to be OFF first, and
// none of them ever returns, logs or echoes a login, password or server.
export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    const svc = base44.asServiceRole;
    if (await controlDenied(svc, user)) {
      return Response.json({ error: 'Auto execution is not available on this account.' }, { status: 403 });
    }

    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || '');
    // readSetting merges any duplicate rows into one before anything acts.
    const setting = (await readSetting(svc)) || (await ensureSetting(svc));
    if (!setting?.id) {
      return Response.json({ error: 'The auto-execution setting row could not be written.' }, { status: 500 });
    }

    const who = user.email || user.full_name || user.id;
    const now = new Date().toISOString();
    const switchOff = String(setting?.state || 'off') === 'off';

    if (action === 'stop') {
      await svc.entities.AutoExecSetting.update(setting.id, {
        state: 'off',
        lock_at: null,
        lock_token: null,
        last_result: 'Stopped by the owner. No position was closed.',
        updated_by: who,
        updated_at: now,
      });
      return Response.json({ ok: true, state: 'off' });
    }

    if (action === 'save_account') {
      if (!switchOff) {
        return Response.json(
          { error: 'Switch auto execution off before changing the account details.' },
          { status: 400 },
        );
      }
      // Keeping the same broker server: the owner re-entered the login and
      // password only, so the server already on file stands in for a blank one.
      const input = { ...body };
      if (body?.keep_server === true && !String(input.server || '').trim()) {
        const saved = await resolveCredentials(svc);
        if (saved.ok) input.server = saved.server;
      }
      const checked = validateAccount(input);
      if (!checked.ok) {
        return Response.json(
          { error: 'Check the three fields and try again.', errors: checked.errors },
          { status: 400 },
        );
      }
      const guard = await accountGuard(svc, checked.values.login);
      if (!guard.ok) {
        return Response.json(
          { error: guard.error, errors: { login: 'This account number is already in use elsewhere in the app.' } },
          { status: 400 },
        );
      }
      const saved = await saveAccountDetails(svc, user, setting, checked.values);
      if (!saved.ok) return Response.json({ error: saved.error }, { status: 400 });
      return Response.json({ ok: true, state: 'off', details: await savedMeta(svc) });
    }

    if (action === 'remove_account') {
      if (!switchOff) {
        return Response.json(
          { error: 'Switch auto execution off before removing the account details.' },
          { status: 400 },
        );
      }
      const removed = await removeAccountDetails(svc, user, setting);
      if (!removed.ok) return Response.json({ error: removed.error }, { status: 400 });
      return Response.json({ ok: true, state: 'off', details: await savedMeta(svc) });
    }

    if (action === 'check_connection') {
      const result = await checkDedicatedAccount(base44, svc);
      return Response.json(result);
    }

    // ── The two channel switches ────────────────────────────────────────────
    // Which topics the engine may open a NEW trade for. Nothing here touches a
    // trade that is already open, and the engine's own on/off switch, the 120
    // pip limit, the daily halt and the guard are not involved.
    if (action === 'set_channel') {
      const channel = String(body?.channel || '');
      if (!CHANNEL_KEYS.includes(channel as any)) {
        return Response.json({ error: 'channel must be session_trade or gold_scalp' }, { status: 400 });
      }
      const on = body?.on !== false;
      const field = CHANNELS[channel as ChannelKey].field;
      await svc.entities.AutoExecSetting.update(setting.id, {
        [field]: on,
        updated_by: who,
        updated_at: now,
      });
      return Response.json({ ok: true, channel, on });
    }

    if (action !== 'set_state') {
      return Response.json({ error: 'Unknown action' }, { status: 400 });
    }

    const next = String(body?.state || '');
    if (!['off', 'dry', 'live'].includes(next)) {
      return Response.json({ error: 'state must be off, dry or live' }, { status: 400 });
    }

    if (next === 'live') {
      if (String(body?.confirm || '').trim().toUpperCase() !== 'LIVE') {
        return Response.json({ error: 'Type LIVE to confirm.' }, { status: 400 });
      }
      const credentials = await resolveCredentials(svc);
      if (!credentials.ok) {
        return Response.json(
          { error: 'The account details are missing — LIVE cannot be switched on yet.' },
          { status: 400 },
        );
      }
      const guard = await accountGuard(svc, credentials.login);
      if (!guard.ok) {
        return Response.json({ error: guard.error }, { status: 400 });
      }
    }

    const patch: any = {
      state: next,
      updated_by: who,
      updated_at: now,
      last_error: null,
    };
    if (next !== 'live') {
      patch.lock_at = null;
      patch.lock_token = null;
    }
    await svc.entities.AutoExecSetting.update(setting.id, patch);
    return Response.json({ ok: true, state: next });
  } catch (error) {
    return Response.json({ error: error?.message || 'Could not change auto execution' }, { status: 500 });
  }
}