import { ReliquaryTcError } from "@the-40-thieves/reliquary-tc-shared";

/** Once a route is selected, an unsuccessful acknowledgement is not proof of no effect. */
export async function runCommandAttempt<T>(
  send: () => Promise<T>,
  markEffectCommitted?: () => void,
): Promise<T> {
  markEffectCommitted?.();
  try {
    return await send();
  } catch (error) {
    throw new ReliquaryTcError(
      "indeterminate_outcome",
      "the command may already have run; verify its effect before requesting another execution",
      {
        effect_committed: true,
        ...(error instanceof ReliquaryTcError ? { cause_code: error.code } : {}),
      },
    );
  }
}
