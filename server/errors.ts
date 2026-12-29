/** An error whose text is shown to the owner as it is. On its own, so the modules config.ts loads can use it too. */
export class UserError extends Error {
  ambiguous = false;
}
