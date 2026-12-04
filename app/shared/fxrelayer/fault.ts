// One plain answer for an action that died inside our own function.
//
// Every order, stop, target and close function ends in a catch. A raw exception
// used to be flattened into "Stop change failed" at HTTP 500 — which the screen
// could only read as an HTTP code, and which said nothing about whether anything
// was sent. The real cause goes to the log; the member is told, in a sentence,
// that the action did not go through and nothing was sent.
//
// A spent read budget is the one case worth naming: the action never reached the
// broker, and it works again a moment later. It is answered as busy, never as a
// refusal, and never retried here.

export function actionFault(error: any, what: string): { status: number; error: string; detail: string } {
  const detail = String(error?.message || error || '').slice(0, 300);
  const limited = /rate.?limit|too many requests|\b429\b|quota/i.test(detail);
  return {
    status: limited ? 503 : 500,
    error: limited
      ? 'The desk is busy for a moment and nothing was sent. Try again in a moment.'
      : `That ${what} could not be completed and nothing was sent. Try again in a moment.`,
    detail,
  };
}