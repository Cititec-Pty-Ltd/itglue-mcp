/**
 * Finds the document card in a get_document result, for the document card UI
 * (ui/document-card.ts). Kept here so it can be unit tested.
 *
 * The card is structuredContent._card. The text content is a summary line and
 * the record for the model, and leaves `_card` out. JSON text that does carry
 * `_card` is still accepted, for servers that send only text.
 */
export interface CardIdentity {
  id: string;
  name: string;
}

function cardIn(payload: unknown): CardIdentity | null {
  const card = (payload as { _card?: CardIdentity } | null | undefined)?._card;
  return card && typeof card.id === "string" && typeof card.name === "string" ? card : null;
}

export function documentCardFromResult<T extends CardIdentity>(result: unknown): T | null {
  const r = result as
    | { structuredContent?: unknown; content?: Array<{ type?: string; text?: string }> }
    | null
    | undefined;
  const structured = cardIn(r?.structuredContent);
  if (structured) return structured as T;
  for (const part of Array.isArray(r?.content) ? r.content : []) {
    if (part?.type !== "text" || !part.text) continue;
    try {
      const card = cardIn(JSON.parse(part.text));
      if (card) return card as T;
    } catch {
      /* prose, not JSON */
    }
  }
  return null;
}
