// ── Auto execution: the two signal channels, and the owner's switch for each ──
//
// A signal's channel is the `source` field the desk ALREADY writes at ingest:
// the topic it arrived in, looked up once in Admin Control → Signal sources.
// Nothing here detects a topic a second way, and nothing here writes a source.
//
//   session_trade → "Session trades"   setting.session_trades_on
//   gold_scalp    → "Gold scalps"      setting.gold_scalps_on
//
// Both switches default to ON. A stored value is OFF only when it is exactly
// false, so a row written before these fields existed keeps trading exactly as
// it did — nothing changes until the owner switches one off.
//
// A signal with no source (an older one, or one from a topic that was never
// pinned) belongs to no channel and is never gated by either switch.

export type ChannelKey = 'session_trade' | 'gold_scalp';

export const CHANNELS: Record<ChannelKey, { label: string; field: string }> = {
  session_trade: { label: 'Session trades', field: 'session_trades_on' },
  gold_scalp: { label: 'Gold scalps', field: 'gold_scalps_on' },
};

export const CHANNEL_KEYS: ChannelKey[] = ['session_trade', 'gold_scalp'];

// The signal's own recorded channel, or null when it carries none.
export function channelKeyOf(signal: any): ChannelKey | null {
  const value = String(signal?.source || '').trim();
  return (CHANNEL_KEYS as string[]).includes(value) ? (value as ChannelKey) : null;
}

export function channelLabelOf(key: ChannelKey | null): string {
  return key ? CHANNELS[key].label : '';
}

// ON unless the stored row says exactly false. Absent means ON.
export function channelOn(setting: any, key: ChannelKey | null): boolean {
  if (!key) return true;
  return setting?.[CHANNELS[key].field] !== false;
}

// The one line written to the engine records when a switch is off, or null when
// the signal may be traded as it always was.
export function channelOffReason(setting: any, signal: any): string | null {
  const key = channelKeyOf(signal);
  if (!key || channelOn(setting, key)) return null;
  return `Channel off — ${CHANNELS[key].label}. No new trade was opened for this signal.`;
}