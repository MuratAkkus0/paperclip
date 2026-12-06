import { useState, type ReactNode } from "react";
import { ChevronDown, RefreshCw, Search, type LucideIcon } from "lucide-react";
import type { GovernancePerformanceRate } from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { brandChipBadge, type BrandChipColor } from "@/lib/status-colors";
import { cn } from "@/lib/utils";

/** Shared building blocks of the Organization and Improvement tabs, so both read as one design. */

export const Unknown = () => <span className="text-muted-foreground">Unknown</span>;

export function percent(value: number) {
  return `${Math.round(value * 100)}%`;
}

/** A rate as a short percentage with its sample; unknown (never zero) when nothing was observed. */
export function RateText({ rate }: { rate: GovernancePerformanceRate }) {
  if (rate.value === null) return <Unknown />;
  return (
    <span className="tabular-nums"
      title={`${rate.numerator} of ${rate.denominator}${rate.lower !== null && rate.upper !== null ? `, 95% interval ${percent(rate.lower)}–${percent(rate.upper)}` : ""}`}>
      {percent(rate.value)} <span className="text-xs text-muted-foreground">({rate.numerator}/{rate.denominator})</span>
    </span>
  );
}

/** A status chip. The label always carries the meaning; color only reinforces it. */
export function StatusChip({ color, children, className }: { color: BrandChipColor; children: ReactNode; className?: string }) {
  return <Badge variant="outline" className={cn(brandChipBadge[color], className)}>{children}</Badge>;
}

/** Shortens a long id or key; the full value stays in the tooltip. */
export function ShortId({ value, length = 8 }: { value: string; length?: number }) {
  return <span className="font-mono text-xs text-muted-foreground" title={value}>{value.length > length ? value.slice(0, length) : value}</span>;
}

/** One titled card with a one-sentence explanation; the optional action sits next to the title. */
export function TabBlock({ title, description, icon: Icon, action, count, children, className }: {
  title: string; description?: ReactNode; icon?: LucideIcon; action?: ReactNode; count?: number; children: ReactNode; className?: string;
}) {
  return (
    <Card elevation="low" className={cn("min-w-0 gap-3 px-5 py-4", className)} role="region" aria-label={title}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            {Icon && <Icon className="h-4 w-4 text-muted-foreground" aria-hidden="true" />}
            {title}
            {count !== undefined && <span className="text-xs font-normal tabular-nums text-muted-foreground">{count}</span>}
          </h2>
          {description && <p className="text-sm text-muted-foreground">{description}</p>}
        </div>
        {action}
      </div>
      {children}
    </Card>
  );
}

/** A visible read error with a retry button. */
export function ErrorBanner({ what, error, onRetry }: { what: string; error: unknown; onRetry: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm">
      <span className="min-w-0 flex-1 text-destructive">Could not load {what}. {describeError(error).body}</span>
      <Button size="sm" variant="outline" type="button" onClick={onRetry}>
        <RefreshCw className="h-3.5 w-3.5" /> Try again
      </Button>
    </div>
  );
}

/**
 * Loading skeleton, visible error with retry, or the content. Loaded data always stays on screen: when a refresh fails
 * the error shows as a banner above it; only a block with no data yet is replaced by the error.
 */
export function QueryState({ what, isPending, hasData, error, onRetry, children }: {
  what: string; isPending: boolean; hasData: boolean; error: unknown; onRetry: () => void; children: ReactNode;
}) {
  if (hasData) {
    return (
      <>
        {error ? <ErrorBanner what={what} error={error} onRetry={onRetry} /> : null}
        {children}
      </>
    );
  }
  if (error) return <ErrorBanner what={what} error={error} onRetry={onRetry} />;
  if (isPending) {
    return (
      <div role="status" aria-label={`Loading ${what}`} className="flex flex-col gap-2">
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-8 w-5/6" />
        <Skeleton className="h-8 w-2/3" />
        <span className="sr-only">Loading {what}…</span>
      </div>
    );
  }
  return <>{children}</>;
}

/** An empty state that says what will appear here and how it comes about. */
export function EmptyNote({ children }: { children: ReactNode }) {
  return <p className="rounded-md border border-dashed border-border px-3 py-4 text-sm text-muted-foreground">{children}</p>;
}

/** Reference detail that stays tucked away until the owner asks for it. */
export function Disclosure({ title, hint, defaultOpen = false, children }: {
  title: string; hint?: string; defaultOpen?: boolean; children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className="flex w-full items-center gap-2 rounded-md text-left text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <ChevronDown className={cn("h-4 w-4 shrink-0 text-muted-foreground transition-transform", !open && "-rotate-90")} aria-hidden="true" />
        {title}
        {hint && <span className="text-xs font-normal text-muted-foreground">{hint}</span>}
      </CollapsibleTrigger>
      <CollapsibleContent className="pt-3">{children}</CollapsibleContent>
    </Collapsible>
  );
}

/** A labelled search box for lists that can grow. */
export function SearchBox({ value, onChange, label, placeholder }: {
  value: string; onChange: (value: string) => void; label: string; placeholder: string;
}) {
  return (
    <div className="relative w-full min-w-0 sm:w-auto sm:max-w-xs sm:flex-1">
      <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
      <Input type="search" aria-label={label} placeholder={placeholder} value={value} className="h-8 pl-8"
        onChange={event => onChange(event.target.value)} />
    </div>
  );
}

/** Row of toggle buttons used as a state filter; each shows how many items it holds. */
export function FilterChips<T extends string>({ label, value, onChange, options }: {
  label: string; value: T; onChange: (value: T) => void; options: Array<{ value: T; label: string; count?: number }>;
}) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-1.5">
      {options.map(option => (
        <Button key={option.value} type="button" size="sm" variant={value === option.value ? "secondary" : "outline"}
          aria-pressed={value === option.value} onClick={() => onChange(option.value)}>
          {option.label}
          {option.count !== undefined && <span className="tabular-nums text-muted-foreground">{option.count}</span>}
        </Button>
      ))}
    </div>
  );
}

/** Scrolls a wide table inside its card so the page itself never scrolls sideways. */
export function TableScroll({ children }: { children: ReactNode }) {
  return (
    <>
      <p className="text-xs text-muted-foreground sm:hidden">Swipe the table sideways to see more columns.</p>
      <div className="-mx-1 overflow-x-auto px-1">{children}</div>
    </>
  );
}

export const thClass = "py-1.5 pr-3 text-left text-xs font-medium text-muted-foreground";
export const thRightClass = "py-1.5 pr-3 text-right text-xs font-medium text-muted-foreground";
