import { useState, type ReactNode, type RefObject } from "react";
import { ChevronsUpDown, SlidersHorizontal, X } from "lucide-react";
import type { FilterOperator } from "@kanvil/contracts";
import { formatList, t } from "@kanvil/contracts/i18n";
import { Button, ErrorNotice, IconButton, fieldClass } from "../ui.tsx";
import { Popover, PopoverTrigger, PopoverContent, PopoverTitle } from "@/components/ui/popover";
import {
  Command,
  CommandInput,
  CommandList,
  CommandItem,
  CommandEmpty,
} from "@/components/ui/command";
import { Field, FieldLabel } from "@/components/ui/field";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { cn } from "@/lib/utils";

// The filter controls every list shares: one icon button that opens the pickers, and the chips of
// the filters in use.
export function FilterPopover({
  active,
  open,
  onOpenChange,
  initialFocus,
  onReset,
  children,
}: {
  // How many filters are in use.
  active: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialFocus?: RefObject<HTMLElement | null>;
  onReset: () => void;
  children: ReactNode;
}) {
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger
        render={
          <IconButton
            label={
              active ? t("ticket.filter.filtersActive", { active }) : t("ticket.filter.filters")
            }
            className={cn("relative", active > 0 && "text-primary")}
          />
        }
      >
        <SlidersHorizontal />
        {active > 0 && (
          <span
            aria-hidden="true"
            className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] leading-none text-primary-foreground tabular-nums"
          >
            {active}
          </span>
        )}
      </PopoverTrigger>
      <PopoverContent
        align="end"
        {...(initialFocus ? { initialFocus } : {})}
        className="w-[min(20rem,calc(100vw-2rem))] p-4"
      >
        <PopoverTitle>{t("ticket.filter.filters")}</PopoverTitle>
        {children}
        <Button
          variant="ghost"
          onClick={() => {
            onReset();
            onOpenChange(false);
          }}
        >
          {t("ticket.filter.reset")}
        </Button>
      </PopoverContent>
    </Popover>
  );
}
export function FilterChips({
  label,
  onClear,
  children,
}: {
  label: string;
  onClear: () => void;
  children: ReactNode;
}) {
  return (
    <div
      className="active-filters mb-4 flex flex-wrap items-center gap-2 animate-in fade-in-0 slide-in-from-top-1 duration-150 [&_[data-slot=button]]:text-xs"
      aria-label={label}
    >
      {children}
      <Button variant="ghost" size="sm" onClick={onClear}>
        {t("ticket.filter.clear")}
      </Button>
    </div>
  );
}
// One filter in use, removed by a click. Its values wrap inside the chip when they outgrow the row.
export function FilterChip({ onRemove, children }: { onRemove: () => void; children: ReactNode }) {
  return (
    <Button
      variant="secondary"
      size="sm"
      className="h-auto min-h-7 max-w-full shrink text-left whitespace-normal"
      onClick={onRemove}
    >
      <span className="flex min-w-0 flex-wrap items-center gap-1 wrap-anywhere">{children}</span>
      <X className="size-3" />
    </Button>
  );
}

export type FilterChoice = {
  value: string;
  text: string;
  node?: ReactNode;
  keywords?: string[];
  count?: number;
};
// A searchable multi-select for one filter field. "Is" keeps tickets with any chosen value;
// "Is not" keeps tickets with none of them.
export function FilterPicker({
  label,
  anyText,
  searchText,
  included,
  excluded,
  choices,
  onChange,
  loading = false,
  error = null,
}: {
  label: string;
  // The choice that clears the filter, and the name of the search box.
  anyText: string;
  searchText: string;
  included: string[];
  // Left out for a filter that can only include values.
  excluded?: string[];
  choices: FilterChoice[];
  onChange: (operator: FilterOperator, values: string[]) => void;
  loading?: boolean;
  error?: unknown;
}) {
  const [open, setOpen] = useState(false),
    // The chosen operator before any value is picked; once values exist the URL decides.
    [mode, setMode] = useState<FilterOperator>("any");
  const operator: FilterOperator = excluded?.length ? "none" : included.length ? "any" : mode;
  const selected: string[] = operator === "none" ? (excluded ?? []) : included;
  const names = selected.map(
    (value) => choices.find((choice) => choice.value === value)?.text ?? value,
  );
  return (
    <Field className={fieldClass}>
      <FieldLabel>{label}</FieldLabel>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <Button
              variant="outline"
              role="combobox"
              aria-label={label}
              aria-expanded={open}
              className="h-8 w-full justify-between font-normal"
            />
          }
        >
          <span className="truncate">
            {names.length
              ? operator === "none"
                ? t("ticket.filter.notValues", { values: formatList(names) })
                : formatList(names)
              : anyText}
          </span>
          <ChevronsUpDown className="shrink-0" />
        </PopoverTrigger>
        <PopoverContent align="start" className="w-[min(20rem,calc(100vw-3rem))] p-0">
          {excluded && (
            <ToggleGroup
              aria-label={t("ticket.filter.match", { label })}
              value={[operator]}
              onValueChange={(next) => {
                const chosen = next[0];
                if (chosen !== "any" && chosen !== "none") return;
                setMode(chosen);
                if (selected.length) onChange(chosen, selected);
              }}
              variant="outline"
              size="sm"
              spacing={0}
              className="w-full p-2 pb-0 *:flex-1"
            >
              <ToggleGroupItem value="any">{t("ticket.filter.is")}</ToggleGroupItem>
              <ToggleGroupItem value="none">{t("ticket.filter.isNot")}</ToggleGroupItem>
            </ToggleGroup>
          )}
          <Command>
            <CommandInput
              aria-label={searchText}
              placeholder={t("ticket.filter.searchPlaceholder", {
                search: searchText,
              })}
            />
            <CommandList>
              <CommandItem
                value={anyText}
                data-checked={!selected.length}
                aria-checked={!selected.length}
                onSelect={() => {
                  onChange(operator, []);
                  setOpen(false);
                }}
              >
                {anyText}
              </CommandItem>
              {choices.map((choice) => {
                const checked = selected.includes(choice.value);
                return (
                  <CommandItem
                    key={choice.value}
                    value={`choice:${choice.value}`}
                    keywords={[choice.text, ...(choice.keywords ?? [])]}
                    data-checked={checked}
                    aria-checked={checked}
                    aria-label={choice.text}
                    onSelect={() =>
                      onChange(
                        operator,
                        checked
                          ? selected.filter((value) => value !== choice.value)
                          : [...selected, choice.value],
                      )
                    }
                  >
                    {choice.node ?? <span className="truncate">{choice.text}</span>}
                    {choice.count !== undefined && (
                      <span className="ml-auto text-xs text-muted-foreground tabular-nums">
                        {choice.count}
                      </span>
                    )}
                  </CommandItem>
                );
              })}
              <CommandEmpty>
                {loading ? t("common.state.loading") : t("ticket.property.noMatches")}
              </CommandEmpty>
            </CommandList>
          </Command>
          <ErrorNotice error={error} />
        </PopoverContent>
      </Popover>
    </Field>
  );
}
