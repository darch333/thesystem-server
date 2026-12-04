import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { isOwnerId } from '../../shared/access/owner.ts';
import { stateOf, windowOf, calculationLine, utcToDublin, r2 } from '../../shared/giveaway/rules.ts';
import { readBoard } from '../../shared/giveaway/board.ts';
import { staffBlock, accountState, NEEDS_ACCOUNT } from '../../shared/giveaway/access.ts';

// What a member's Giveaways tab reads.
//
//   list   → every giveaway that is on, with how many members joined and whether
//            this member is in it.
//   detail → one giveaway with its leaderboard.
//
// The board comes from the shared cached row (one computation a minute for the
// whole app), so opening the tab ten times costs ten cheap reads, not ten
// leaderboards. Only a display name, a percentage and a rank ever leave here —
// never an email, phone, MT5 login or balance — and the viewer's own row is
// marked as theirs instead of being identified by id.
export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const svc = base44.asServiceRole;
    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || 'list');
    const rowsOf = (p: any): any[] => (Array.isArray(p) ? p : p?.items || []);
    const owner = isOwnerId(user.id);
    const now = Date.now();

    const publicCard = (g: any, opted: number) => {
      const state = stateOf(g, now);
      const { startMs, endMs } = windowOf(g);
      return {
        id: g.id,
        name: g.name,
        prize: g.prize,
        cover_url: g.cover_url || '',
        cover_alt: g.cover_alt || '',
        description: g.description || '',
        rules: g.rules || '',
        starts_at: g.starts_at,
        ends_at: g.ends_at,
        starts_local: g.starts_local || utcToDublin(g.starts_at),
        ends_local: g.ends_local || utcToDublin(g.ends_at),
        min_trades: Number(g.min_trades || 0),
        // On: nobody joins — every member who closes a trade inside the window
        // is on the board. The screen uses this to leave the join button out.
        auto_enter: g.auto_enter === true,
        state,
        starts_ms: startMs,
        ends_ms: endMs,
        opted_in: opted,
        winner_name: g.winner_name || null,
        winner_confirmed_at: g.winner_confirmed_at || null,
        board_frozen_at: g.board_frozen_at || null,
      };
    };

    const giveaways = rowsOf(await svc.entities.Giveaway.list({ sort: 'starts_at', limit: 50 }))
      .filter((g: any) => g.active !== false || owner);

    // One read for every entry of this member, and one for the counts.
    const [minePage, allEntries] = await Promise.all([
      svc.entities.GiveawayEntry.filter({ user_id: user.id }, { limit: 50 }),
      svc.entities.GiveawayEntry.filter({ status: 'opted_in' }, { limit: 500 }),
    ]);
    const mine = new Map(rowsOf(minePage).map((e: any) => [String(e.giveaway_id), e]));
    const counts = new Map();
    for (const e of rowsOf(allEntries)) {
      const k = String(e.giveaway_id);
      counts.set(k, (counts.get(k) || 0) + 1);
    }

    const staffReason = await staffBlock(svc, user);

    if (action === 'list') {
      // A giveaway that has ended shows its winner on the card straight away.
      // The leader of the frozen final board stands in until the owner confirms
      // one, so a finished giveaway never reads as an empty "Finished".
      const finishedNoWinner = giveaways.filter((g: any) => stateOf(g, now) === 'finished' && !g.winner_name);
      const autoWinner = new Map<string, string>();
      if (finishedNoWinner.length) {
        const boards = rowsOf(
          await svc.entities.GiveawayBoard.filter(
            { giveaway_id: { $in: finishedNoWinner.map((g: any) => String(g.id)) } },
            { limit: 50 },
          ),
        );
        for (const b of boards) {
          const top = (Array.isArray(b.rows) ? b.rows : []).find((r: any) => Number(r.rank) === 1);
          if (top?.name) autoWinner.set(String(b.giveaway_id), String(top.name));
        }
      }

      return Response.json({
        giveaways: giveaways.map((g: any) => {
          const card = publicCard(g, counts.get(String(g.id)) || 0);
          return {
            ...card,
            winner_name: card.winner_name || autoWinner.get(String(g.id)) || null,
            mine: (() => {
              const entry = mine.get(String(g.id));
              return entry
                ? { status: entry.status, opted_in_at: entry.opted_in_at || null, chat_joined_at: entry.chat_joined_at || null }
                : null;
            })(),
          };
        }),
        is_owner: owner,
        staff_block: staffReason,
        account: await accountState(svc, user.id),
      });
    }

    const id = String(body?.giveaway_id || '');
    const g = giveaways.find((x: any) => String(x.id) === id);
    if (!g) return Response.json({ error: 'That giveaway is not available.' }, { status: 404 });

    const { board, computed, frozen } = await readBoard(svc, g, { force: body?.refresh === true });
    const entry = mine.get(String(g.id)) || null;
    const publicRows = (Array.isArray(board?.rows) ? board.rows : []).map((r: any) => ({
      rank: r.rank ?? null,
      name: r.name,
      gain_pct: r.gain_pct ?? null,
      // Where the opening balance came from, what was deposited inside the
      // window and the denominator the percentage was measured against — the
      // board says what a figure stands on, never a silent number. The
      // unadjusted reading (opening balance alone) stays on the owner's sheet.
      start_balance: r.start_balance ?? null,
      start_source: r.start_source || null,
      deposits_in_window: r.deposits_in_window ?? 0,
      denominator: r.denominator ?? null,
      adjusted_for_deposits: !!r.adjusted_for_deposits,
      cash_in_window: r.cash_in_window || null,
      trades: Number(r.trades || 0),
      wins: Number(r.wins || 0),
      below_min: !!r.below_min,
      // Exactly one state per entrant, with its own reason — never a zero from a
      // missing read, and never the old "waiting".
      state: r.state || "no_history",
      // An auto-entry board has no join step, so a member it could not confirm
      // is simply "Pending" — with no percentage at all, never a zero.
      state_label: g.auto_enter === true && r.state !== 'ranked'
        ? 'Pending'
        : (r.state_label || "No readable history"),
      reason: r.reason || null,
      last_known: !!r.last_known,
      as_of: r.as_of || null,
      tie: !!r.tie,
      over_100: !!r.over_100,
      you: String(r.user_id) === String(user.id),
    }));
    const viewerRow = publicRows.find((r: any) => r.you) || null;

    const state = stateOf(g, now);
    // Joining is open to every member, whatever state their account is in: an
    // unconnected or unreadable account only delays the counting, never the
    // entry. Only the people who run the giveaway are refused.
    const canOptIn = g.auto_enter === true ? false : (!staffReason && state !== 'finished');
    const account = await accountState(svc, user.id);
    // An auto-entry giveaway has nothing to connect for: a member who traded is
    // already in, so there is no "connect to join" notice on it.
    const needsAccount = g.auto_enter === true ? null : (account.readable ? null : NEEDS_ACCOUNT);

    const topRow = publicRows.find((r: any) => Number(r.rank) === 1) || null;
    const winnerPending = state === 'finished' && !g.winner_user_id && owner ? (topRow?.name || null) : null;

    // The result, the moment the window closes: the owner's confirmed name when
    // one exists, otherwise the leader of the frozen final board. Either way the
    // giveaway ends with a name on it and a congratulations, never a blank.
    const boardRows = Array.isArray(board?.rows) ? board.rows : [];
    const confirmedRow = g.winner_user_id
      ? boardRows.find((r: any) => String(r.user_id) === String(g.winner_user_id)) || null
      : null;
    // A giveaway whose top two finished level has no winner to show: the page
    // says "winner pending" instead of naming one of them.
    const winner = state === 'finished' && g.winner_pending !== true
      ? g.winner_name
        ? {
            name: String(g.winner_name),
            confirmed: true,
            gain_pct: confirmedRow?.gain_pct ?? null,
            trades: confirmedRow ? Number(confirmedRow.trades || 0) : null,
          }
        : topRow
          ? {
              name: String(topRow.name),
              confirmed: false,
              gain_pct: topRow.gain_pct ?? null,
              trades: Number(topRow.trades || 0),
            }
          : null
      : null;

    return Response.json({
      giveaway: publicCard(g, counts.get(String(g.id)) || 0),
      mine: entry
        ? {
            status: entry.status,
            opted_in_at: entry.opted_in_at || null,
            opted_out_at: entry.opted_out_at || null,
            chat_joined_at: entry.chat_joined_at || null,
          }
        : null,
      board: {
        at: board?.at || null,
        updated_at: board?.at || null,
        rows: publicRows,
        // One count per state, so an entrant who could not be read is reported
        // as exactly that, never as a zero.
        states: board?.states || null,
        flagged: Number(board?.flagged || 0),
        frozen: !!frozen || state === 'finished',
        just_computed: !!computed,
      },
      viewer: viewerRow
        ? {
            rank: viewerRow.rank,
            gain_pct: viewerRow.gain_pct,
            trades: viewerRow.trades,
            // Their own state and its reason, so their card can say in one plain
            // line what is happening with their account.
            state: viewerRow.state,
            state_label: viewerRow.state_label,
          }
        : null,
      calculation: viewerRow && !viewerRow.waiting
        ? calculationLine(
            r2(Number((board?.rows || []).find((r: any) => String(r.user_id) === String(user.id))?.profit || 0)),
            Number((board?.rows || []).find((r: any) => String(r.user_id) === String(user.id))?.start_balance ?? NaN),
            Number((board?.rows || []).find((r: any) => String(r.user_id) === String(user.id))?.deposits_in_window || 0),
          )
        : null,
      can_opt_in: canOptIn,
      staff_block: staffReason,
      needs_account: needsAccount,
      // What the Opt in panel needs to say after a tap — no account, an account
      // that does not read yet, or one that is being counted.
      account,
      giveaway_state: state,
      is_owner: owner,
      winner_name: g.winner_pending === true ? null : (g.winner_name || winner?.name || null),
      winner_pending: winnerPending,
      // Level on the ranking figure at the close: no winner was picked.
      winner_tie: g.winner_pending === true,
      winner_tie_names: g.winner_pending_names || null,
      winner,
      prize: g.prize || '',
    });
  } catch (error) {
    return Response.json({ error: String((error as any)?.message || error) }, { status: 500 });
  }
}