import "server-only";

/**
 * Tiny provider-agnostic text generation helper.
 * Uses the Anthropic Messages API over fetch when ANTHROPIC_API_KEY is set.
 * Returns null when no key is configured or the call fails, so callers fall back
 * to a deterministic template (the app must work fully offline).
 */
export function aiAvailable() {
  return Boolean(process.env.ANTHROPIC_API_KEY);
}

export async function generateText({ system, prompt, maxTokens = 8000 }: { system: string; prompt: string; maxTokens?: number }): Promise<string | null> {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return null;
  const model = process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5";
  try {
    const res = await fetch(process.env.ANTHROPIC_BASE_URL ? `${process.env.ANTHROPIC_BASE_URL}/v1/messages` : "https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model,
        max_tokens: maxTokens,
        system,
        messages: [{ role: "user", content: prompt }],
      }),
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) {
      console.error(`[ai] ${res.status} ${await res.text().catch(() => "")}`);
      return null;
    }
    const data = (await res.json()) as { stop_reason?: string; content?: { type: string; text?: string }[] };
    if (data.stop_reason === "refusal") return null;
    const text = (data.content ?? [])
      .filter((b) => b.type === "text" && b.text)
      .map((b) => b.text)
      .join("\n")
      .trim();
    return text || null;
  } catch (e) {
    console.error("[ai] request failed", e);
    return null;
  }
}
