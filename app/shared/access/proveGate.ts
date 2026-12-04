// A PROOF, run on demand, of the client's own side of the gate.
//
// It creates throwaway records named "ZZ TEST" and asks the real gate the real
// question — resolveAccessDecision, the same function accessState serves to the
// app — for a throwaway client id. So the answer below is the answer that
// client's screen would get, not a description of it.
//
// It then walks each accept path on those records and asks the gate again, and
// finally takes the access away and asks once more. Everything it makes is
// deleted at the end; nothing real is read except the group and the two people
// who do the accepting.
import { resolveAccessDecision } from './gate.ts';
import { grantClientAccess } from './grant.ts';

const PREFIX = 'ZZTEST-GATE';
const idFor = (tag: string) => `${PREFIX}-${tag}`;
const person = (tag: string) => ({
  id: idFor(tag),
  role: 'user',
  full_name: 'ZZ TEST gate client',
  email: 'zz.test.gate@example.invalid',
  access_status: null,
});

async function cleanup(svc: any) {
  const ids = ['C1', 'C2', 'C3'].map(idFor);
  for (const entity of ['ClientRequest', 'MTAccessRequest']) {
    const page = await svc.entities[entity]
      .filter({ user_id: { $in: ids } }, { limit: 50 })
      .catch(() => ({ items: [] }));
    for (const row of page?.items || []) {
      await svc.entities[entity].delete(row.id).catch(() => null);
    }
  }
}

async function join(svc: any, personId: string, groupId: string, groupName: string) {
  // The application they submitted: still waiting, so their own screen shows
  // "access requested" until somebody accepts.
  await svc.entities.MTAccessRequest.create({
    user_id: personId,
    name: 'ZZ TEST gate client',
    group_id: groupId,
    mt5_server: 'ZZ TEST server',
    mt5_login: 'ZZTESTGATE',
    mt5_password: 'ZZ TEST',
    status: 'pending',
  });
  // The join they came in with, waiting on the group's own IB.
  const request = await svc.entities.ClientRequest.create({
    group_id: groupId,
    group_name: groupName,
    ib_user_id: '',
    user_id: personId,
    name: 'ZZ TEST gate client',
    email: 'zz.test.gate@example.invalid',
    access_code: 'ZZ TEST',
    status: 'new',
    at: new Date().toISOString(),
  });
  return request?.id || null;
}

const gate = (svc: any, p: any) => resolveAccessDecision({ asServiceRole: svc }, p);

export async function proveGate(
  svc: any,
  ctx: {
    ibUser: any;
    ibName: string;
    adminUser: any;
    groupId: string;
    groupName: string;
    runAs: (actor: any, payload: any) => Promise<{ status: number; data?: any }>;
  },
) {
  const steps: any[] = [];
  const add = (step: string, ok: boolean, detail: string) => steps.push({ step, ok, detail });
  const read = (answer: any) =>
    answer?.allowed
      ? `the system (allowed via ${answer.via})`
      : `"access requested" (status ${answer?.status || 'none'}, via ${answer?.via})`;

  await cleanup(svc);

  try {
    // ── IB Portal path ──────────────────────────────────────────────────────
    const c1 = person('C1');
    const r1 = await join(svc, c1.id, ctx.groupId, ctx.groupName);
    const before1 = await gate(svc, c1);
    add('1a. before accept, the client’s gate', before1.allowed === false, read(before1));

    const accept = await runDecide(ctx.ibUser, r1, 'accept');
    const afterAccept = await gate(svc, c1);
    add(
      `1b. after Accept in the IB Portal (${ctx.ibName})`,
      afterAccept.allowed === true,
      `${read(afterAccept)} · decide answered ${accept.status}`,
    );

    // ── Admin portal path: the owner accepting through their own portal ─────
    const c2 = person('C2');
    const r2 = await join(svc, c2.id, ctx.groupId, ctx.groupName);
    const before2 = await gate(svc, c2);
    add('2a. before the admin accepts, the client’s gate', before2.allowed === false, read(before2));
    const acceptAdmin = await runDecide(ctx.adminUser, r2, 'accept');
    const afterAdmin = await gate(svc, c2);
    add(
      '2b. after Accept by an administrator',
      afterAdmin.allowed === true,
      `${read(afterAdmin)} · decide answered ${acceptAdmin.status}`,
    );

    // ── The MT5 review board's approve, which now calls the same shared action
    const c3 = person('C3');
    await join(svc, c3.id, ctx.groupId, ctx.groupName);
    const before3 = await gate(svc, c3);
    add('3a. before the board approves, the client’s gate', before3.allowed === false, read(before3));
    const granted = await grantClientAccess(svc, {
      userId: c3.id,
      groupId: ctx.groupId,
      restore: true,
    });
    const afterBoard = await gate(svc, c3);
    add(
      '3b. after the MT5 review board’s approve action',
      afterBoard.allowed === true,
      `${read(afterBoard)} · the shared accept wrote ${granted.requests} request(s)`,
    );

    // ── Decline, and Remove from Accepted ───────────────────────────────────
    const declined = await runDecide(ctx.ibUser, r1, 'decline');
    const afterDecline = await gate(svc, c1);
    add(
      '4. after Decline, the client is behind the gate again',
      afterDecline.allowed === false,
      `${read(afterDecline)} · decide answered ${declined.status}`,
    );

    const removed = await runDecide(ctx.adminUser, r2, 'decline');
    const afterRemove = await gate(svc, c2);
    add(
      '5. after Remove (accepted → removed), the client is behind the gate again',
      afterRemove.allowed === false,
      `${read(afterRemove)} · decide answered ${removed.status}`,
    );

    return { steps, ok: steps.every((s) => s.ok) };
  } finally {
    await cleanup(svc);
  }

  // The accept and the decline run through the IB portal's OWN decide action, as
  // the person named — so this is the button each of them presses.
  async function runDecide(actor: any, requestId: string, decision: string) {
    if (!actor?.id || !requestId) return { status: 0 };
    const res = await ctx.runAs(actor, { action: 'decide', request_id: requestId, decision });
    return { status: res?.status || 0 };
  }
}