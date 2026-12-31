// What the rules inspector (RulesModal.tsx) says. Pure, so test/ can pin it.

/** How a setup's extra instruction reaches the model: the server's own words (server/crew.ts setupNote; test/rules-preview.test.ts holds the two equal). */
export const setupNote = (prompt: string) => `Extra instruction for this chat. The owner saved it with the setup this chat was started from. The owner's standing rules win wherever the two differ.\n\n${prompt}`;
/** The sheet with a setup's extra instruction after it, as a Gemini or Codex chat gets them (server/provider.ts). A blank instruction adds nothing. */
export const withSetup = (rules: string, prompt: string) => (prompt.trim() ? `${rules}\n\n${setupNote(prompt.trim())}` : rules);
export const baseName = (file: string) => file.slice(file.lastIndexOf('/') + 1);
