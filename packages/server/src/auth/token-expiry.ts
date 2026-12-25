// When a verified token stops being accepted. A request needs only the check itself; a connection that
// outlives the request that opened it (a board's wake stream) has to close at this time, which
// `JwtIdentity.expiresAt` carries.

/** When a token stops being accepted, in seconds since the Unix epoch: its `exp`, or the first second
 *  it is older than `maxAgeSeconds` (the check in `identityFrom`), whichever comes first. Undefined for
 *  a payload with neither; every verify path requires `exp`. */
export function expiryOf(
  payload: Record<string, unknown>,
  maxAgeSeconds: number | undefined,
): number | undefined {
  const ends: number[] = [];
  if (typeof payload.exp === "number") ends.push(payload.exp);
  if (maxAgeSeconds !== undefined && typeof payload.iat === "number")
    ends.push(Math.floor(payload.iat + maxAgeSeconds) + 1);
  return ends.length === 0 ? undefined : Math.min(...ends);
}
