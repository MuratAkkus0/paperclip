import { useState } from "react";
import { Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

export interface PickerOption { value: string; label: string; hint?: string }

const CHIP_LIMIT = 8;
const inputClass = "h-8 w-full rounded-md border border-border bg-transparent px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring";

/**
 * Multi-select used across the governance policy form: the chosen values as removable chips, and a button that opens
 * a window with a search box, a checkbox per option and "Select all". Every tick changes the draft at once; nothing
 * is saved until the owner saves the policy. A value that is no longer offered stays listed so it can be removed.
 */
export function GovernancePicker({ title, description, ariaLabel, selected, options, onChange, allowCustom = false, emptyLabel = "None selected", chooseLabel = "Choose…", loading = false }: {
  /** Window title, for example "Skills agents may propose". */
  title: string; description?: string; ariaLabel: string; selected: string[]; options: PickerOption[];
  onChange: (next: string[]) => void;
  /** Lets the owner add a value the list does not offer (for example a model id). */
  allowCustom?: boolean;
  /** Shown instead of chips while nothing is selected (for example "Any agent"). */
  emptyLabel?: string; chooseLabel?: string; loading?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [custom, setCustom] = useState("");
  const [showAll, setShowAll] = useState(false);
  const labelOf = (value: string) => options.find(option => option.value === value)?.label ?? value;
  // Selected values the list no longer offers are still shown, first, so they can be unticked.
  const all: PickerOption[] = [
    ...selected.filter(value => !options.some(option => option.value === value)).map(value => ({ value, label: value, ...(options.length > 0 && !loading ? { hint: "Not in the list" } : {}) })),
    ...options,
  ];
  const needle = search.trim().toLowerCase();
  const visible = needle ? all.filter(option => `${option.label} ${option.value}`.toLowerCase().includes(needle)) : all;
  const allVisibleSelected = visible.length > 0 && visible.every(option => selected.includes(option.value));
  // Keeps the options' order, so the saved list reads the same however it was ticked.
  const ordered = (values: string[]) => [...all.map(option => option.value).filter(value => values.includes(value)),
    ...values.filter(value => !all.some(option => option.value === value))];
  const toggle = (value: string, on: boolean) => onChange(ordered(on ? [...selected, value] : selected.filter(item => item !== value)));
  function toggleAllVisible(on: boolean) {
    const values = visible.map(option => option.value);
    onChange(ordered(on ? [...new Set([...selected, ...values])] : selected.filter(item => !values.includes(item))));
  }
  function addCustom() {
    const value = custom.trim();
    if (value && !selected.includes(value)) onChange([...selected, value]);
    setCustom("");
  }
  const chips = showAll ? selected : selected.slice(0, CHIP_LIMIT);
  return (
    <div className="flex flex-col gap-1.5" role="group" aria-label={ariaLabel}>
      <div className="flex flex-wrap items-center gap-1.5">
        {selected.length === 0 && <span className="text-xs text-muted-foreground">{emptyLabel}</span>}
        {chips.map(value => (
          <span key={value} className="inline-flex max-w-full items-center gap-1 rounded-full bg-muted px-2.5 py-1 text-xs">
            <span className="truncate">{labelOf(value)}</span>
            <button type="button" aria-label={`Remove ${labelOf(value)}`} className="text-muted-foreground hover:text-foreground"
              onClick={() => onChange(selected.filter(item => item !== value))}>
              <X className="h-3 w-3" />
            </button>
          </span>
        ))}
        {selected.length > CHIP_LIMIT && (
          <button type="button" className="rounded-full px-2 py-1 text-xs text-muted-foreground underline-offset-2 hover:underline"
            onClick={() => setShowAll(!showAll)}>
            {showAll ? "Show fewer" : `+${selected.length - CHIP_LIMIT} more`}
          </button>
        )}
        <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => setOpen(true)}>
          <Plus className="h-3.5 w-3.5" /> {selected.length ? `Change (${selected.length})` : chooseLabel}
        </Button>
      </div>
      <Dialog open={open} onOpenChange={next => { setOpen(next); if (!next) { setSearch(""); setCustom(""); } }}>
        <DialogContent className="max-h-[85vh] grid-rows-[auto_auto_minmax(0,1fr)_auto] gap-3 sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description ?? "Tick what you want. Changes show in the form at once and are saved with the policy."}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2">
            {all.length > 6 && (
              <input className={inputClass} type="search" placeholder="Search…" aria-label="Search" value={search}
                onChange={event => setSearch(event.target.value)} />
            )}
            {visible.length > 1 && (
              <label className="flex items-center gap-2.5 border-b border-border pb-2 text-sm font-medium">
                <Checkbox aria-label="Select all" checked={allVisibleSelected} onCheckedChange={next => toggleAllVisible(next === true)} />
                Select all{needle ? " found" : ""} ({visible.length})
                <span className="ml-auto text-xs font-normal text-muted-foreground">{selected.length} selected</span>
              </label>
            )}
          </div>
          <div className="-mx-2 flex min-h-0 flex-col overflow-y-auto px-2">
            {loading && <p className="py-2 text-sm text-muted-foreground">Loading…</p>}
            {!loading && visible.length === 0 && (
              <p className="py-2 text-sm text-muted-foreground">{needle ? "Nothing matches the search." : "Nothing to choose from yet."}</p>
            )}
            {visible.map(option => (
              <label key={option.value} className={cn("flex cursor-pointer items-start gap-2.5 rounded-md px-1 py-1.5 text-sm hover:bg-accent/50")}>
                <Checkbox className="mt-0.5" aria-label={option.label} checked={selected.includes(option.value)}
                  onCheckedChange={next => toggle(option.value, next === true)} />
                <span className="flex min-w-0 flex-col">
                  <span className="break-words">{option.label}</span>
                  {option.hint && <span className="text-xs text-muted-foreground">{option.hint}</span>}
                </span>
              </label>
            ))}
          </div>
          <DialogFooter className="flex-col gap-2 sm:flex-col sm:items-stretch">
            {allowCustom && (
              <div className="flex items-center gap-2">
                <input className={inputClass} placeholder="Not in the list? Type it here" aria-label="Add a value that is not in the list" value={custom}
                  onChange={event => setCustom(event.target.value)}
                  onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); addCustom(); } }} />
                <Button type="button" size="sm" variant="outline" disabled={!custom.trim()} onClick={addCustom}>Add</Button>
              </div>
            )}
            <Button type="button" size="sm" className="sm:self-end" onClick={() => setOpen(false)}>Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
