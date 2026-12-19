import { UNSURE_WRITE_PHRASE } from "@agent-runway/core/lib/unsure-write";

/**
 * What a write tool tells the model when it threw part way and can't say
 * whether the change was saved.
 *
 * "Please try again" reads as a clean failure, and the model then repeats the
 * write under a new tool call id (vercel/ai #26220). A tester saw Claude
 * Haiku 5.5 repeat a refund 8 times in 8 after that wording, and 0 times in
 * 20 after the real error. So an unknown outcome says it is unknown and sends
 * the model to look before it writes again. The connector's bridge says the
 * same after a timeout (mcp-server/bridge-client.ts).
 *
 * `action` finishes "while trying to …": "log the expense", "create the client".
 * A failure the database reported is not this case: return its own message.
 */
export function unsureWrite(action: string): string {
  return (
    `Something went wrong while trying to ${action}, and ${UNSURE_WRITE_PHRASE}. ` +
    "Do not repeat it yet. Look for it first (search for the record, or read AI activity at /ai-activity), " +
    "tell the agent what you found, and repeat it only if it is not there."
  );
}
