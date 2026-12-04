// ONE BROKER ONLY.
//
// Every MT5 login in this app must be a StarTrader account: our copy trading and
// risk tooling are calibrated to that broker's servers, symbols and contract
// specifications, so an account from anywhere else would trade on rules the
// platform was never built for. The rule is enforced on the server, at every
// point where a member supplies credentials, and never trusts the browser.

export const STARTRADER_ONLY_MESSAGE =
  'Only StarTrader MT5 accounts can be connected. Use the server name StarTrader gives you, e.g. STARTRADERFinancial-Live4.';

// The server name as the broker writes it, reduced to letters and digits:
// STARTRADERFinancial-Live4, startrader-financiallive3, MT5STARTRADERFinancialLive3
// and StarTraderLive3 are all the same broker, so punctuation, case and spacing
// can never be used to slip another server past the check.
const simplify = (server: string) => String(server || '').toLowerCase().replace(/[^a-z0-9]/g, '');

export function isStarTraderServer(server: string): boolean {
  return simplify(server).includes('startrader');
}

// The form-shaped refusal, or null when the server is StarTrader's.
export function brokerIssue(server: string): { field: string; error: string } | null {
  if (isStarTraderServer(server)) return null;
  return { field: 'server', error: STARTRADER_ONLY_MESSAGE };
}