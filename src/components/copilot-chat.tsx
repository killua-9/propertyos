"use client";
import { useRef, useState, useTransition } from "react";
import { askCopilotAction } from "@/app/app/copilot/actions";
import { cn, inputClass } from "./ui";

type Msg = { role: "user" | "assistant"; content: string; note?: string; mode?: "ai" | "fallback" };

const SUGGESTIONS = [
  "Which units at KWV are more than 60 days in arrears?",
  "What is the bank balance of Eros Park?",
  "Which invoices are waiting for trustee approval?",
  "Which compliance items are overdue?",
  "Draft a friendly arrears letter for Unit 7 at KWV",
  "Which leases expire in the next 60 days?",
];

export function CopilotChat() {
  const [messages, setMessages] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [pending, start] = useTransition();
  const endRef = useRef<HTMLDivElement>(null);

  function ask(q: string) {
    const question = q.trim();
    if (!question || pending) return;
    const history = messages.map(({ role, content }) => ({ role, content }));
    setMessages((m) => [...m, { role: "user", content: question }]);
    setInput("");
    start(async () => {
      try {
        const res = await askCopilotAction(question, history);
        setMessages((m) => [...m, { role: "assistant", content: res.answer, note: res.note, mode: res.mode }]);
      } catch {
        setMessages((m) => [...m, { role: "assistant", content: "Sorry, something went wrong. Please try again." }]);
      }
      requestAnimationFrame(() => endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" }));
    });
  }

  return (
    <div className="space-y-4">
      {messages.length === 0 && (
        <div className="flex flex-wrap gap-2">
          {SUGGESTIONS.map((s) => (
            <button key={s} type="button" onClick={() => ask(s)} className="rounded-full bg-white px-3 py-1.5 text-left text-sm text-neutral-700 ring-1 ring-inset ring-neutral-300 hover:bg-brand-50 hover:text-brand-700">
              {s}
            </button>
          ))}
        </div>
      )}
      <div className="space-y-3">
        {messages.map((m, i) => (
          <div key={i} className={cn("flex", m.role === "user" ? "justify-end" : "justify-start")}>
            <div className={cn("max-w-[90%] rounded-2xl px-4 py-3 text-sm shadow-sm", m.role === "user" ? "bg-brand-500 text-white" : "border border-neutral-200 bg-white")}>
              <div className="whitespace-pre-wrap">{m.content}</div>
              {m.note && <div className="mt-2 border-t border-neutral-100 pt-2 text-xs text-amber-700">{m.note}</div>}
              {m.role === "assistant" && m.mode === "ai" && <div className="mt-2 text-[11px] text-neutral-400">AI answer from a read-only snapshot. Check figures before acting.</div>}
            </div>
          </div>
        ))}
        {pending && <div className="text-sm text-neutral-500">Thinking...</div>}
        <div ref={endRef} />
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          ask(input);
        }}
        className="flex gap-2"
      >
        <input value={input} onChange={(e) => setInput(e.target.value)} placeholder="Ask about arrears, balances, invoices, compliance..." className={inputClass} maxLength={2000} aria-label="Question" />
        <button type="submit" disabled={pending || !input.trim()} className="rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white shadow-sm hover:bg-brand-600 disabled:opacity-50">
          Ask
        </button>
      </form>
    </div>
  );
}
