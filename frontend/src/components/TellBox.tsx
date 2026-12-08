import { FormEvent, useEffect, useState } from "react";
import { CheckCircle2, Loader2, MessageSquareText, X } from "lucide-react";
import { Category, TellParse, TellProposal, applyTell, getCategories, parseTell } from "../api/client";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const money = (n: number | null) =>
  n === null ? "—" : new Intl.NumberFormat("en-CA", { style: "currency", currency: "CAD" }).format(n);
const monthLabel = (ym: string) => `${MONTHS[parseInt(ym.slice(5, 7), 10) - 1]} ${ym.slice(0, 4)}`;

interface Row extends TellProposal {
  include: boolean;
  amountText: string;
}

interface Props {
  /** Month on screen (YYYY-MM); month words in the sentence win. */
  yearMonth?: string;
  /** Business on screen, used for shared lines. */
  entityId?: number | null;
  onApplied?: () => void;
  compact?: boolean;
}

/**
 * Type (or dictate) a sentence like "enbridge is 66.08 and elexicon is 120.01".
 * Shows what will change, lets you fix the line or amount, then saves.
 */
export default function TellBox({ yearMonth, entityId, onApplied, compact = false }: Props) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<TellParse | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [cats, setCats] = useState<Category[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  useEffect(() => {
    getCategories().then(setCats).catch(() => setCats([]));
  }, []);

  const preview = async (e: FormEvent) => {
    e.preventDefault();
    if (!text.trim()) return;
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const r = await parseTell(text, yearMonth, entityId);
      setResult(r);
      setRows(r.proposals.map((p) => ({ ...p, include: p.category_id !== null, amountText: p.amount.toFixed(2) })));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't read that");
    } finally {
      setBusy(false);
    }
  };

  const update = (i: number, patch: Partial<Row>) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  const chosen = rows.filter((r) => r.include && r.category_id !== null && parseFloat(r.amountText) >= 0);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await applyTell(
        chosen.map((r) => ({
          category_id: r.category_id as number,
          year_month: r.year_month,
          amount: Math.round(parseFloat(r.amountText) * 100) / 100,
          field: r.field,
          entity_id: r.entity_id,
        })),
      );
      const n = res.actuals_written + res.budgets_written;
      setDone(`Saved ${n} change${n === 1 ? "" : "s"}.`);
      setText("");
      setResult(null);
      setRows([]);
      onApplied?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't save");
    } finally {
      setBusy(false);
    }
  };

  const income = cats.filter((c) => c.kind === "income");
  const expense = cats.filter((c) => c.kind !== "income");

  return (
    <div className="bg-gray-800 rounded-xl border border-gray-700 p-4 space-y-3">
      <form onSubmit={preview} className="flex items-center gap-2">
        <MessageSquareText size={18} className="text-emerald-400 shrink-0 hidden sm:block" />
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={compact ? "e.g. enbridge is 66.08 and elexicon is 120.01" : "Tell Budget Buddy… e.g. enbridge is 66.08 and elexicon is 120.01"}
          className="flex-1 min-w-0 bg-gray-900 border border-gray-700 rounded-lg px-3 py-2.5 text-base sm:text-sm focus:outline-none focus:border-emerald-500"
          aria-label="Tell Budget Buddy"
        />
        <button type="submit" disabled={busy || !text.trim()}
          className="flex items-center gap-1.5 bg-gray-700 hover:bg-gray-600 disabled:opacity-40 rounded-lg px-3 py-2.5 text-sm shrink-0">
          {busy && !result ? <Loader2 size={15} className="animate-spin" /> : null} Preview
        </button>
      </form>

      {error && <p className="text-sm text-red-400">{error}</p>}
      {done && (
        <p className="flex items-center gap-2 text-sm text-emerald-400" role="status"><CheckCircle2 size={15} /> {done}</p>
      )}

      {result && (
        <div className="space-y-2">
          {result.warnings.map((w) => <p key={w} className="text-xs text-amber-300">{w}</p>)}
          {rows.length > 0 && (
            <div className="space-y-2">
              {rows.map((r, i) => (
                <div key={i} className={`rounded-lg border p-2.5 text-sm ${r.include ? "border-gray-600 bg-gray-900/50" : "border-gray-700/60 opacity-60"}`}>
                  <div className="flex items-center gap-2 flex-wrap">
                    <input type="checkbox" checked={r.include} disabled={r.category_id === null}
                      onChange={(e) => update(i, { include: e.target.checked })} aria-label="Include" />
                    <select
                      value={r.category_id ?? ""}
                      onChange={(e) => {
                        const id = e.target.value ? Number(e.target.value) : null;
                        update(i, { category_id: id, include: id !== null, line: cats.find((c) => c.id === id)?.name ?? null });
                      }}
                      className="bg-gray-900 border border-gray-700 rounded px-2 py-1.5 text-sm max-w-[14rem]"
                    >
                      <option value="">Pick a line…</option>
                      <optgroup label="Expenses">{expense.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</optgroup>
                      <optgroup label="Income">{income.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</optgroup>
                    </select>
                    <span className="text-gray-400">
                      {monthLabel(r.year_month)} {r.field === "expected" ? "budget" : "actual"}
                      {r.entity ? ` · ${r.entity}` : ""}
                    </span>
                    <span className="text-gray-500 ml-auto">{money(r.current)} →</span>
                    <input inputMode="decimal" value={r.amountText} onChange={(e) => update(i, { amountText: e.target.value })}
                      className="w-24 bg-gray-900 border border-gray-700 rounded px-2 py-1.5 text-right tabular-nums" aria-label="Amount" />
                  </div>
                  <p className="text-[11px] text-gray-500 mt-1">
                    from “{r.text}”{r.source === "ai" ? " · read by AI" : ""}
                    {r.note ? <span className="text-amber-300"> · {r.note}</span> : null}
                  </p>
                </div>
              ))}
            </div>
          )}
          <div className="flex items-center justify-end gap-2">
            <button onClick={() => { setResult(null); setRows([]); }} className="flex items-center gap-1 text-sm text-gray-400 hover:text-white px-2 py-1.5">
              <X size={14} /> Cancel
            </button>
            <button onClick={save} disabled={busy || chosen.length === 0}
              className="bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white rounded-lg px-4 py-2 text-sm font-medium">
              {busy ? "Saving…" : `Apply ${chosen.length} change${chosen.length === 1 ? "" : "s"}`}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
