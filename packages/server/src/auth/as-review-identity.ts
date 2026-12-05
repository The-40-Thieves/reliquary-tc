/** Internal correlation identifiers, not credentials or authorization. */
export interface ReviewCallerIdentity {
  callerSub: string;
  clientId: string;
  grantId: string;
  vault: string;
  resource: string;
}
