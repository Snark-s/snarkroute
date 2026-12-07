export type GatewayObservation = {available:number; required:number; observedAt:string};

export type EmberCreditRefusal = { required:number; available:number };

/** Parse an explicit pre-reservation refusal, including signed gateway credit.
 * It is a gateway observation, not a verified current account balance. */
export function parseEmberCreditRefusal(e: unknown): EmberCreditRefusal | null {
  const message = e instanceof Error ? e.message : String(e);
  const matched = /Ember rejected:\s*insufficient site credit:\s*this request may hold up to\s*(\d+)\s*sub,\s*only\s*(-?\d+)\s*sub available(?:\s|$)/i.exec(message);
  if (!matched) return null;
  const required = Number(matched[1]);
  const available = Number(matched[2]);
  return Number.isSafeInteger(required) && required >= 0 && Number.isSafeInteger(available)
    ? {required, available} : null;
}

export function gatewayCreditFromError(e:unknown, now = new Date()): GatewayObservation | null {
  const parsed = parseEmberCreditRefusal(e);
  return parsed ? {...parsed, observedAt:now.toISOString()} : null;
}
