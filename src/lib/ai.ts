import "server-only";
import Anthropic from "@anthropic-ai/sdk";

/**
 * Shared Claude helper. Used by meeting minutes and the staff copilot.
 * When ANTHROPIC_API_KEY is not set, aiAvailable() is false and callers fall back to
 * deterministic templates, so the app works fully offline.
 *
 * Model defaults to Claude Opus 5.5; override with ANTHROPIC_MODEL.
 * Server-side refusal fallbacks are enabled ("default" routing) so a declined request is
 * retried on a suitable model within the same call.
 */
export const DEFAULT_MODEL = "claude-opus-5-5";

let client: Anthropic | null = null;

export function aiAvailable() {
  return Boolean(process.env.ANTHROPIC_API_KEY);
}

function getClient() {
  client ??= new Anthropic({ timeout: 120_000, maxRetries: 2 });
  return client;
}

export type ChatTurn = { role: "user" | "assistant"; content: string };

export type AiResult = { ok: true; text: string } | { ok: false; reason: "unavailable" | "refused" | "error"; detail?: string };

/** Run one Claude request. Never throws: returns a typed result so callers can fall back. */
export async function chat(args: {
  system: string | { text: string; cache?: boolean }[];
  messages: ChatTurn[];
  maxTokens?: number;
  effort?: "low" | "medium" | "high";
}): Promise<AiResult> {
  if (!aiAvailable()) return { ok: false, reason: "unavailable" };
  const system =
    typeof args.system === "string"
      ? args.system
      : args.system.map((s) => ({ type: "text" as const, text: s.text, ...(s.cache ? { cache_control: { type: "ephemeral" as const } } : {}) }));
  try {
    const response = await getClient().beta.messages.create({
      model: process.env.ANTHROPIC_MODEL || DEFAULT_MODEL,
      max_tokens: args.maxTokens ?? 8000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: args.effort ?? "medium" },
      system,
      messages: args.messages,
    });
    if (response.stop_reason === "refusal") return { ok: false, reason: "refused" };
    const text = response.content
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
      .map((b) => b.text)
      .join("\n")
      .trim();
    return text ? { ok: true, text } : { ok: false, reason: "error", detail: "empty response" };
  } catch (e) {
    if (e instanceof Anthropic.APIError) {
      console.error(`[ai] API error ${e.status}: ${e.message}`);
      return { ok: false, reason: "error", detail: `API error ${e.status}` };
    }
    console.error("[ai] request failed", e);
    return { ok: false, reason: "error", detail: e instanceof Error ? e.message : String(e) };
  }
}

/** Single-prompt convenience wrapper. Returns null when AI is unavailable or fails. */
export async function generateText({ system, prompt, maxTokens = 8000 }: { system: string; prompt: string; maxTokens?: number }): Promise<string | null> {
  const r = await chat({ system, messages: [{ role: "user", content: prompt }], maxTokens });
  return r.ok ? r.text : null;
}
