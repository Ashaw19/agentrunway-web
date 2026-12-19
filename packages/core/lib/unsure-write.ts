/**
 * A write tool that threw part way answers that its change "may still have
 * been saved" (apps/web lib/ai/tool-failure.ts unsureWrite). That answer is
 * written for the model. When the agent confirmed the change on a card, the
 * card reads the phrase here and says in its own words that it isn't sure,
 * rather than "done". Both apps' cards use it.
 */
export const UNSURE_WRITE_PHRASE = "it may still have been saved";

export function isUnsureWrite(result: string): boolean {
  return result.includes(UNSURE_WRITE_PHRASE);
}

/** What a card says when nobody knows whether the change saved. */
export const UNSURE_WRITE_COPY =
  "Agent Runway didn't get a clear answer, so this change may or may not be saved. Check AI activity before you ask for it again.";
