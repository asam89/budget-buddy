import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Plus, Maximize2, Trash2, Check, X, Copy, Download, Upload } from "lucide-react";
import {
  ActualCell,
  ActualLine,
  Entity,
  MonthOverview,
  YearGrid,
  bulkActuals,
  createCategory,
  deleteActual,
  deleteCategory,
  exportBudgetExcel,
  fillForwardBudget,
  getActualsYear,
  getEntities,
  getMonthOverview,
  updateCategory,
  upsertActual,
  upsertBudget,
} from "../api/client";
import ExcelImportModal from "../components/budget/ExcelImportModal";
import BudgetBreakdownModal from "../components/budget/BudgetBreakdownModal";
import TellBox from "../components/TellBox";
import { varianceColor } from "../lib/varianceColor";
import EditableAmountCell from "../components/budget/EditableAmountCell";
import EditableNoteCell from "../components/budget/EditableNoteCell";
import LineBreakdown from "../components/budget/LineBreakdown";
import EntityBadge from "../components/EntityBadge";
import { entityColor } from "../lib/entityColors";

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

function fmt(n: number) {
  return new Intl.NumberFormat("en-CA", { style: "currency", currency: "CAD" }).format(n);
}

function ym(year: number, monthIdx: number) {
  return `${year}-${String(monthIdx + 1).padStart(2, "0")}`;
}

function parseRow(text: string): number[] {
  return text
    .split(/[\t\n\r]+/)
    .map((s) => parseFloat(s.replace(/[$,]/g, "").trim()))
    .filter((n) => !isNaN(n) && n >= 0);
}

interface Props {
  kind: "expense" | "income";
  title?: string;
  budgetLabel: string;
  actualLabel: string;
}

function readStored(key: string, fallback: number): number {
  const raw = sessionStorage.getItem(key);
  const n = raw === null ? NaN : parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

// Entity selection is shared across the Expenses and Income grids.
const ENTITY_KEY = "grid.entity";

export default function BudgetGridPage({ kind, title, budgetLabel, actualLabel }: Props) {
  const now = new Date();
  const yearKey = `grid.${kind}.year`;
  const monthKey = `grid.${kind}.month`;

  const [year, setYear] = useState(() => readStored(yearKey, now.getFullYear()));
  const [monthIdx, setMonthIdx] = useState(() => readStored(monthKey, now.getMonth()));
  const [entities, setEntities] = useState<Entity[]>([]);
  // Capture the stored choice once at mount; the persistence effect below must
  // not read it back after it may have written a premature "all".
  const storedEntityRaw = useRef(sessionStorage.getItem(ENTITY_KEY));
  const [entityId, setEntityId] = useState<number | null>(() => {
    const raw = storedEntityRaw.current;
    if (raw === "all") return null;
    const n = raw === null ? NaN : parseInt(raw, 10);
    return Number.isFinite(n) ? n : null;
  });
  // null entityId means either "All" (explicitly chosen) or "not yet defaulted";
  // don't persist until entities load and the default is resolved.
  const [entityReady, setEntityReady] = useState(false);
  const [editingEntityRow, setEditingEntityRow] = useState<number | null>(null);
  const [newEntityId, setNewEntityId] = useState<number | null>(null);

  useEffect(() => {
    getEntities()
      .then((all) => {
        const active = all.filter((e) => e.is_active);
        setEntities(active);
        // Preselect the default business for editing, unless the user has an
        // explicit stored choice (a business id, or "all").
        setEntityId((cur) => {
          if (cur !== null && active.some((e) => e.id === cur)) return cur;
          if (storedEntityRaw.current === "all") return null;
          const def = active.find((e) => e.is_default) ?? active[0];
          return def ? def.id : null;
        });
      })
      .catch(() => setEntities([]))
      .finally(() => setEntityReady(true));
  }, []);

  useEffect(() => {
    if (!entityReady) return;
    sessionStorage.setItem(ENTITY_KEY, entityId === null ? "all" : String(entityId));
  }, [entityId, entityReady]);

  useEffect(() => {
    sessionStorage.setItem(yearKey, String(year));
  }, [year, yearKey]);
  useEffect(() => {
    sessionStorage.setItem(monthKey, String(monthIdx));
  }, [monthIdx, monthKey]);
  const [grid, setGrid] = useState<YearGrid | null>(null);
  const [overview, setOverview] = useState<MonthOverview | null>(null);
  const [breakdownOpen, setBreakdownOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [openCatId, setOpenCatId] = useState<number | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [deleting, setDeleting] = useState<number | null>(null);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [editName, setEditName] = useState("");

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      setGrid(await getActualsYear(year, entityId));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    } finally {
      setLoading(false);
    }
  };

  const refreshTotals = async () => {
    try {
      setOverview(await getMonthOverview(ym(year, monthIdx), entityId));
    } catch {
      setOverview(null);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [year, entityId]);

  useEffect(() => {
    refreshTotals();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [year, monthIdx, entityId]);

  const lines: ActualLine[] = (grid?.lines ?? []).filter((l) => l.kind === kind);
  // Excel-style planning grid: show every line of this kind (including empty
  // ones you just added) so you can enter budget/actual and add/remove rows.
  const qualifying = [...lines].sort((a, b) =>
    a.category_name.localeCompare(b.category_name),
  );

  const patchCell = (catId: number, mIdx: number, patch: Partial<ActualCell>) => {
    setGrid((g) =>
      g
        ? {
            ...g,
            lines: g.lines.map((l) =>
              l.category_id === catId
                ? { ...l, cells: l.cells.map((c, i) => (i === mIdx ? { ...c, ...patch } : c)) }
                : l,
            ),
          }
        : g,
    );
  };

  const commitActual = async (catId: number, mIdx: number, amount: number) => {
    const cell = await upsertActual({ category_id: catId, year_month: ym(year, mIdx), amount, entity_id: entityId });
    patchCell(catId, mIdx, {
      effective: cell.effective,
      source: cell.source,
      transaction_sum: cell.transaction_sum,
      manual_amount: cell.manual_amount,
    });
    if (mIdx === monthIdx) refreshTotals();
  };

  const commitBudget = async (catId: number, mIdx: number, amount: number) => {
    await upsertBudget({ category_id: catId, year_month: ym(year, mIdx), monthly_limit: amount, entity_id: entityId });
    patchCell(catId, mIdx, { budget: amount });
    if (mIdx === monthIdx) refreshTotals();
  };

  const clearActual = async (catId: number, mIdx: number) => {
    await deleteActual(catId, ym(year, mIdx), entityId);
    await load();
    refreshTotals();
  };

  // Copy the selected month's budgets and manual actuals into the next month,
  // then move to it so repeated clicks chain forward (July -> Aug -> Sep).
  // December rolls over into January of the next year.
  const nextMonthIdx = (monthIdx + 1) % 12;
  const nextMonthYear = monthIdx === 11 ? year + 1 : year;
  const nextMonthLabel = monthIdx === 11 ? `${MONTHS[0]} ${year + 1}` : MONTHS[nextMonthIdx];

  const copyToNextMonth = async () => {
    const from = monthIdx;
    const to = nextMonthIdx;
    const toYear = nextMonthYear;
    setError(null);
    try {
      for (const l of qualifying) {
        const b = l.cells[from].budget;
        if (b != null) {
          await upsertBudget({ category_id: l.category_id, year_month: ym(toYear, to), monthly_limit: b, entity_id: entityId });
        }
      }
      const actualEntries = qualifying
        .filter((l) => l.cells[from].manual_amount != null)
        .map((l) => ({ category_id: l.category_id, year_month: ym(toYear, to), amount: l.cells[from].manual_amount as number }));
      if (actualEntries.length) await bulkActuals(actualEntries, entityId);
      if (toYear !== year) {
        // Switching the year reloads the grid for it.
        setYear(toYear);
      } else {
        await load();
      }
      setMonthIdx(to);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not copy to next month");
    }
  };

  const fillForward = async (catId: number, mIdx: number, amount: number) => {
    await fillForwardBudget({ category_id: catId, from_year_month: ym(year, mIdx), monthly_limit: amount, entity_id: entityId });
    await load();
    refreshTotals();
  };

  const pasteBudgets = async (catId: number, text: string) => {
    const vals = parseRow(text).slice(0, 12);
    for (let i = 0; i < vals.length; i++) {
      await upsertBudget({ category_id: catId, year_month: ym(year, i), monthly_limit: vals[i], entity_id: entityId });
    }
    await load();
    refreshTotals();
  };

  const pasteActuals = async (catId: number, text: string) => {
    const vals = parseRow(text).slice(0, 12);
    await bulkActuals(vals.map((v, i) => ({ category_id: catId, year_month: ym(year, i), amount: v })), entityId);
    await load();
    refreshTotals();
  };

  const handleAdd = async () => {
    const name = newName.trim();
    if (!name) return;
    try {
      await createCategory({ name, kind, entity_id: newEntityId });
      setNewName("");
      setAddOpen(false);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not add");
    }
  };

  const commitNote = async (catId: number, note: string) => {
    await updateCategory(catId, { notes: note });
    setGrid((g) =>
      g
        ? {
            ...g,
            lines: g.lines.map((l) =>
              l.category_id === catId ? { ...l, notes: note || null } : l,
            ),
          }
        : g,
    );
  };

  const assignLineEntity = async (catId: number, ownerId: number | null) => {
    setEditingEntityRow(null);
    try {
      await updateCategory(catId, { entity_id: ownerId });
      await load();
      refreshTotals();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not reassign");
    }
  };

  const startEdit = (catId: number, name: string) => {
    setEditingId(catId);
    setEditName(name);
    setError(null);
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditName("");
  };

  const saveEdit = async (catId: number) => {
    const name = editName.trim();
    if (!name) return;
    try {
      await updateCategory(catId, { name });
      cancelEdit();
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not rename");
    }
  };

  const handleDelete = async (catId: number, name: string) => {
    if (!window.confirm(`Remove "${name}"? This clears its budgets and actuals.`))
      return;
    setDeleting(catId);
    setError(null);
    try {
      await deleteCategory(catId);
      await load();
      refreshTotals();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not remove");
    } finally {
      setDeleting(null);
    }
  };

  // month totals for the summary strip (this kind only)
  const budgetTotal = qualifying.reduce((s, l) => s + (l.cells[monthIdx].budget ?? 0), 0);
  const actualTotal = qualifying.reduce((s, l) => s + (l.cells[monthIdx].effective ?? 0), 0);
  // Like-for-like: only lines that have an actual are compared with their budget.
  const kindOv = overview ? (kind === "income" ? overview.income : overview.expense) : null;
  const diff = kindOv?.variance ?? 0;

  const openLine = openCatId !== null ? lines.find((l) => l.category_id === openCatId) : undefined;

  // Show the business column/tags only when there's more than one entity.
  const showEntityCol = entities.length > 1;
  // The unscoped "All" view rolls up every business, so cells are read-only.
  // Only ever lock editing when there are multiple businesses AND All is the
  // active view — a single-entity (or not-yet-loaded) user is always editable.
  const readOnly = entityId === null && entities.length > 1;
  const colCount = showEntityCol ? 7 : 6;
  const entityById = (id: number | null) =>
    id === null ? null : entities.find((e) => e.id === id) ?? null;

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between flex-wrap gap-3">
        {title ? <h2 className="text-2xl font-bold">{title}</h2> : <span />}
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-1 bg-gray-800 rounded-lg border border-gray-700">
            <button onClick={() => setYear((y) => y - 1)} className="p-2 hover:text-emerald-400" aria-label="Previous year">
              <ChevronLeft size={16} />
            </button>
            <span className="px-2 font-semibold">{year}</span>
            <button onClick={() => setYear((y) => y + 1)} className="p-2 hover:text-emerald-400" aria-label="Next year">
              <ChevronRight size={16} />
            </button>
          </div>
          <select
            value={monthIdx}
            onChange={(e) => setMonthIdx(parseInt(e.target.value))}
            className="bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm"
          >
            {MONTHS.map((m, i) => (
              <option key={m} value={i}>{m}</option>
            ))}
          </select>
          <button
            onClick={copyToNextMonth}
            title={`Copy ${MONTHS[monthIdx]}'s budgets and actuals into ${nextMonthLabel}`}
            className="flex items-center gap-2 bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm hover:border-emerald-500 disabled:opacity-40 disabled:hover:border-gray-700"
          >
            <Copy size={15} />
            Copy to {nextMonthLabel}
          </button>
          <button
            onClick={() => exportBudgetExcel(year, kind)}
            title={`Download ${year}'s expected and actual values for every business as an Excel file`}
            className="flex items-center gap-2 bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm hover:border-emerald-500"
          >
            <Download size={15} /> Export
          </button>
          <button
            onClick={() => setImportOpen(true)}
            title="Update values from an edited export"
            className="flex items-center gap-2 bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm hover:border-emerald-500"
          >
            <Upload size={15} /> Import
          </button>
          <button
            onClick={() => {
              if (!addOpen) setNewEntityId(entityId);
              setAddOpen(!addOpen);
            }}
            className="flex items-center gap-2 bg-emerald-600 hover:bg-emerald-500 text-white px-3 py-2 rounded-lg text-sm"
          >
            <Plus size={16} /> Add {kind === "income" ? "Income Line" : "Category"}
          </button>
        </div>
      </div>

      {entities.length > 1 && (
        <div className="flex items-center gap-2 flex-wrap">
          <button
            onClick={() => setEntityId(null)}
            className={`px-3 py-1.5 rounded-full text-sm border transition-colors ${
              entityId === null
                ? "border-transparent bg-gray-200 text-gray-900 font-medium"
                : "border-gray-700 text-gray-300 hover:border-gray-500"
            }`}
          >
            All
          </button>
          {entities.map((e) => {
            const active = e.id === entityId;
            const color = entityColor(e);
            return (
              <button
                key={e.id}
                onClick={() => setEntityId(e.id)}
                className={`flex items-center gap-2 px-3 py-1.5 rounded-full text-sm border transition-colors ${
                  active
                    ? "border-transparent text-white font-medium"
                    : "border-gray-700 text-gray-300 hover:border-gray-500"
                }`}
                style={active ? { backgroundColor: color } : undefined}
              >
                <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: color }} />
                {e.name}
              </button>
            );
          })}
        </div>
      )}

      {entityId === null && entities.length > 1 && (
        <p className="text-xs text-gray-500">
          All businesses — combined totals, read-only. Pick a business above to edit its values.
        </p>
      )}

      {addOpen && (
        <div className="bg-gray-800 rounded-xl p-4 border border-gray-700 flex gap-3">
          <input
            autoFocus
            placeholder={kind === "income" ? "Income line name (e.g. Salary)" : "Category name"}
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && handleAdd()}
            className="flex-1 bg-gray-700 border border-gray-600 rounded-lg px-3 py-2 text-sm"
          />
          {entities.length > 0 && (
            <select
              value={newEntityId ?? ""}
              onChange={(e) => setNewEntityId(e.target.value ? Number(e.target.value) : null)}
              className="bg-gray-700 border border-gray-600 rounded-lg px-3 py-2 text-sm"
              title="Which business owns this line"
            >
              <option value="">Shared (all)</option>
              {entities.map((e) => (
                <option key={e.id} value={e.id}>{e.name}</option>
              ))}
            </select>
          )}
          <button onClick={handleAdd} className="bg-emerald-600 hover:bg-emerald-500 text-white px-4 py-2 rounded-lg text-sm">
            Create
          </button>
        </div>
      )}

      <TellBox
        yearMonth={ym(year, monthIdx)}
        entityId={entityId}
        onApplied={() => {
          load();
          refreshTotals();
        }}
      />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <button
          onClick={() => setBreakdownOpen(true)}
          className="text-left bg-gray-800 rounded-xl p-4 border border-gray-700 hover:border-emerald-600 transition-colors"
          title={`See which lines make up ${MONTHS[monthIdx]}'s ${budgetLabel.toLowerCase()}`}
        >
          <p className="text-xs text-gray-400">{budgetLabel} ({MONTHS[monthIdx]})</p>
          <p className="text-xl font-bold">{fmt(budgetTotal)}</p>
          <p className="text-[11px] text-emerald-400/80 mt-0.5">See breakdown →</p>
        </button>
        <div className="bg-gray-800 rounded-xl p-4 border border-gray-700">
          <p className="text-xs text-gray-400">{actualLabel} ({MONTHS[monthIdx]})</p>
          <p className="text-xl font-bold">{fmt(actualTotal)}</p>
          {kindOv && kindOv.lines > 0 && (
            <p className="text-[11px] text-gray-500 mt-0.5">
              {kindOv.entered} of {kindOv.lines} lines entered
            </p>
          )}
        </div>
        <div className="bg-gray-800 rounded-xl p-4 border border-gray-700">
          <p className="text-xs text-gray-400">{kind === "income" ? "Over/Under Expected" : "Over/Under Budget"}</p>
          {kindOv && kindOv.entered > 0 ? (
            <>
              <p className={`text-xl font-bold ${varianceColor(kind, diff)}`}>{fmt(diff)}</p>
              <p className="text-[11px] text-gray-500 mt-0.5">
                on the {kindOv.entered} line{kindOv.entered === 1 ? "" : "s"} entered (vs {fmt(kindOv.compared_budget)})
              </p>
            </>
          ) : (
            <>
              <p className="text-xl font-bold text-gray-500">No actuals yet</p>
              <p className="text-[11px] text-gray-500 mt-0.5">Compares each line once you enter its actual</p>
            </>
          )}
        </div>
        <div className="bg-gray-800 rounded-xl p-4 border border-gray-700">
          <p className="text-xs text-gray-400">Saved so far ({MONTHS[monthIdx]})</p>
          {overview ? (
            <>
              <p className={`text-xl font-bold ${overview.saved_so_far < 0 ? "text-red-400" : "text-emerald-400"}`}>
                {fmt(overview.saved_so_far)}
              </p>
              <p className="text-[11px] text-gray-500 mt-0.5">
                projected {fmt(overview.saved_projected)}
                {overview.expense.missing + overview.income.missing > 0 &&
                  ` · ${overview.expense.missing + overview.income.missing} lines not entered`}
              </p>
            </>
          ) : (
            <p className="text-xl font-bold text-gray-500">—</p>
          )}
        </div>
      </div>

      {error && (
        <div className="bg-red-900/40 border border-red-700 rounded-lg p-3 text-red-300 text-sm flex items-center justify-between">
          <span>{error}</span>
          <button onClick={load} className="underline">Retry</button>
        </div>
      )}
      {loading && <p className="text-gray-500">Loading…</p>}

      <div className="bg-gray-800 rounded-xl border border-gray-700 overflow-hidden">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-gray-400 border-b border-gray-700 text-xs">
              <th className="text-left font-medium px-4 py-3">
                {kind === "income" ? "Income Line" : "Category"}
              </th>
              {showEntityCol && (
                <th className="text-left font-medium px-4 py-3 w-40">Business</th>
              )}
              <th className="text-right font-medium px-4 py-3 w-40">{budgetLabel}</th>
              <th className="text-right font-medium px-4 py-3 w-40">{actualLabel}</th>
              <th className="text-right font-medium px-4 py-3 w-32">Variance</th>
              <th className="text-left font-medium px-4 py-3 w-56">Note</th>
              <th className="px-2 py-3 w-20"></th>
            </tr>
          </thead>
          <tbody>
            {qualifying.map((l) => {
              const cell = l.cells[monthIdx];
              const variance =
                cell.effective !== null && cell.budget !== null
                  ? cell.effective - cell.budget
                  : null;
              return (
                <tr key={l.category_id} className="border-b border-gray-700/60 last:border-0 hover:bg-gray-700/20">
                  <td className="px-4 py-2 font-medium">
                    {editingId === l.category_id ? (
                      <div className="flex items-center gap-1">
                        <input
                          autoFocus
                          value={editName}
                          onChange={(e) => setEditName(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") saveEdit(l.category_id);
                            if (e.key === "Escape") cancelEdit();
                          }}
                          className="flex-1 bg-gray-700 border border-gray-600 rounded px-2 py-1 text-sm"
                        />
                        <button
                          onClick={() => saveEdit(l.category_id)}
                          className="p-1 text-gray-400 hover:text-emerald-400"
                          aria-label="Save name"
                        >
                          <Check size={15} />
                        </button>
                        <button
                          onClick={cancelEdit}
                          className="p-1 text-gray-400 hover:text-red-400"
                          aria-label="Cancel rename"
                        >
                          <X size={15} />
                        </button>
                      </div>
                    ) : (
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => startEdit(l.category_id, l.category_name)}
                          aria-label={`Rename ${l.category_name}`}
                          title="Click to rename"
                          className="text-left rounded border border-transparent px-1 -mx-1 hover:border-gray-600"
                        >
                          {l.category_name}
                        </button>
                        {cell.source === "manual" && (
                          <span className="text-[10px] text-gray-500">manual</span>
                        )}
                        {cell.source === "transactions" && (
                          <span className="text-[10px] text-gray-500">txns</span>
                        )}
                      </div>
                    )}
                  </td>
                  {showEntityCol && (
                    <td className="px-4 py-2">
                      {editingEntityRow === l.category_id ? (
                        <select
                          autoFocus
                          value={l.entity_id ?? ""}
                          onChange={(e) =>
                            assignLineEntity(
                              l.category_id,
                              e.target.value ? Number(e.target.value) : null,
                            )
                          }
                          onBlur={() => setEditingEntityRow(null)}
                          className="bg-gray-700 border border-gray-600 rounded px-2 py-1 text-xs"
                        >
                          <option value="">Shared (all)</option>
                          {entities.map((e) => (
                            <option key={e.id} value={e.id}>{e.name}</option>
                          ))}
                        </select>
                      ) : l.entity_id === null ? (
                        <span
                          onClick={() => setEditingEntityRow(l.category_id)}
                          title="Assign this line to a business"
                          className="inline-flex items-center text-xs px-2 py-0.5 rounded-full border border-gray-700 text-gray-500 cursor-pointer hover:border-gray-500"
                        >
                          Shared
                        </span>
                      ) : (
                        <EntityBadge
                          entity={entityById(l.entity_id)}
                          onClick={() => setEditingEntityRow(l.category_id)}
                          title="Change owning business"
                        />
                      )}
                    </td>
                  )}
                  <td className="px-4 py-2">
                    <EditableAmountCell
                      value={cell.budget}
                      readOnly={readOnly}
                      ariaLabel={`${l.category_name} ${budgetLabel}`}
                      onCommit={(amt) => commitBudget(l.category_id, monthIdx, amt)}
                      onPaste={(t) => pasteBudgets(l.category_id, t)}
                    />
                  </td>
                  <td className="px-4 py-2">
                    <EditableAmountCell
                      value={cell.effective}
                      readOnly={readOnly}
                      ariaLabel={`${l.category_name} ${actualLabel}`}
                      onCommit={(amt) => commitActual(l.category_id, monthIdx, amt)}
                      onPaste={(t) => pasteActuals(l.category_id, t)}
                    />
                  </td>
                  <td className="px-4 py-2 text-right">
                    {variance === null ? (
                      <span className="text-gray-600">—</span>
                    ) : (
                      <span className={varianceColor(kind, variance)}>
                        {fmt(variance)}
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-2">
                    <EditableNoteCell
                      value={l.notes}
                      ariaLabel={`${l.category_name} note`}
                      onCommit={(note) => commitNote(l.category_id, note)}
                    />
                  </td>
                  <td className="px-2 py-2">
                    <div className="flex items-center justify-end gap-1">
                      <button
                        onClick={() => setOpenCatId(l.category_id)}
                        className="p-1.5 text-gray-500 hover:text-emerald-400"
                        aria-label={`Open 12-month breakdown for ${l.category_name}`}
                      >
                        <Maximize2 size={15} />
                      </button>
                      <button
                        onClick={() => handleDelete(l.category_id, l.category_name)}
                        disabled={deleting === l.category_id}
                        className="p-1.5 text-gray-500 hover:text-red-400 disabled:opacity-40"
                        aria-label={`Remove ${l.category_name}`}
                      >
                        <Trash2 size={15} />
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
            {!loading && qualifying.length === 0 && (
              <tr>
                <td colSpan={colCount} className="text-gray-500 text-center py-8">
                  No {kind === "income" ? "income lines" : "expense categories"} for {year} yet — add one with the
                  {" "}<span className="text-emerald-400">Add {kind === "income" ? "Income Line" : "Category"}</span>{" "}
                  button above.
                </td>
              </tr>
            )}
          </tbody>
          {qualifying.length > 0 && (
            <tfoot>
              <tr className="border-t border-gray-700 font-semibold">
                <td className="px-4 py-3">Total</td>
                {showEntityCol && <td className="px-4 py-3"></td>}
                <td className="px-4 py-3 text-right">{fmt(budgetTotal)}</td>
                <td className="px-4 py-3 text-right">{fmt(actualTotal)}</td>
                <td
                  className={`px-4 py-3 text-right ${kindOv && kindOv.entered > 0 ? varianceColor(kind, diff) : "text-gray-600"}`}
                  title="Only lines with an actual are compared"
                >
                  {kindOv && kindOv.entered > 0 ? fmt(diff) : "—"}
                </td>
                <td></td>
                <td></td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>

      {openLine && (
        <LineBreakdown
          line={openLine}
          year={year}
          budgetLabel={budgetLabel}
          actualLabel={actualLabel}
          onCommitBudget={(i, amt) => commitBudget(openLine.category_id, i, amt)}
          onCommitActual={(i, amt) => commitActual(openLine.category_id, i, amt)}
          onClearActual={(i) => clearActual(openLine.category_id, i)}
          onFillForward={(i, amt) => fillForward(openLine.category_id, i, amt)}
          onPasteBudgets={(t) => pasteBudgets(openLine.category_id, t)}
          onPasteActuals={(t) => pasteActuals(openLine.category_id, t)}
          onClose={() => setOpenCatId(null)}
        />
      )}

      {breakdownOpen && (
        <BudgetBreakdownModal
          title={budgetLabel}
          monthLabel={`${MONTHS[monthIdx]} ${year}`}
          lines={qualifying}
          monthIdx={monthIdx}
          onOpenLine={(id) => {
            setBreakdownOpen(false);
            setOpenCatId(id);
          }}
          onClose={() => setBreakdownOpen(false)}
        />
      )}

      {importOpen && (
        <ExcelImportModal
          onClose={() => setImportOpen(false)}
          onApplied={(y) => (y === year ? load() : setYear(y))}
        />
      )}
    </div>
  );
}
