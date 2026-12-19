import { SlidersHorizontal, X } from "lucide-react";
import { t } from "@kanvil/contracts/i18n";
import { Badge } from "@kanvil/ui/badge";
import { Button } from "@kanvil/ui/button";
import { IconButton } from "@kanvil/ui/icon-button";
import { Input } from "@kanvil/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@kanvil/ui/popover";
import { COMMUNITY_INPUT_LIMITS } from "../../convex/policy.ts";
import {
  feedbackKinds,
  feedbackStatuses,
  normalizeCategoryKey,
  sanitizeBoardSearchInput,
  type BoardFilterState,
} from "../lib/filters.ts";
import { kindStyles, statusStyles } from "./status-badge.tsx";

export function hasActiveBoardFilters(filter: BoardFilterState): boolean {
  return Boolean(filter.q || filter.status || filter.itemKind || filter.category);
}

export function BoardFilterPopover({
  filter,
  categories,
  hasActive,
  open,
  onOpenChange,
  onChange,
}: {
  filter: BoardFilterState;
  categories: readonly string[];
  hasActive: boolean;
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
  onChange: (next: BoardFilterState) => void;
}) {
  return (
    <Popover {...(open !== undefined ? { open } : {})} {...(onOpenChange ? { onOpenChange } : {})}>
      <PopoverTrigger
        render={
          <IconButton
            label={t("community.feedback.filters")}
            className={hasActive ? "relative text-primary" : "relative"}
          />
        }
      >
        <SlidersHorizontal />
        {hasActive && (
          <span
            aria-hidden="true"
            className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-primary"
          />
        )}
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 gap-3.5 p-3.5">
        <Input
          type="search"
          aria-label={t("community.feedback.searchPlaceholder")}
          placeholder={t("community.feedback.searchPlaceholder")}
          maxLength={COMMUNITY_INPUT_LIMITS.searchQueryMax}
          value={filter.q}
          onChange={(event) =>
            onChange({ ...filter, q: sanitizeBoardSearchInput(event.target.value) })
          }
        />
        <div className="flex flex-col gap-1.5">
          <span className="text-[10.5px] font-medium tracking-[0.08em] text-muted-foreground uppercase">
            {t("community.feedback.kindLabel")}
          </span>
          <div className="flex flex-wrap gap-1">
            <Button
              size="xs"
              variant={filter.itemKind === null ? "secondary" : "ghost"}
              onClick={() => onChange({ ...filter, itemKind: null })}
            >
              {t("community.feedback.allKinds")}
            </Button>
            {feedbackKinds.map((kind) => {
              const { icon: Icon, tone } = kindStyles[kind];
              return (
                <Button
                  key={kind}
                  size="xs"
                  variant={filter.itemKind === kind ? "secondary" : "ghost"}
                  onClick={() =>
                    onChange({ ...filter, itemKind: filter.itemKind === kind ? null : kind })
                  }
                >
                  <Icon className={`size-3 ${tone}`} aria-hidden="true" />
                  {t(`community.feedback.kind.${kind}`)}
                </Button>
              );
            })}
          </div>
        </div>
        <div className="flex flex-col gap-1.5">
          <span className="text-[10.5px] font-medium tracking-[0.08em] text-muted-foreground uppercase">
            {t("community.feedback.statusLabel")}
          </span>
          <div className="flex flex-wrap gap-1">
            <Button
              size="xs"
              variant={filter.status === null ? "secondary" : "ghost"}
              onClick={() => onChange({ ...filter, status: null })}
            >
              {t("community.feedback.allStatuses")}
            </Button>
            {feedbackStatuses.map((status) => (
              <Button
                key={status}
                size="xs"
                variant={filter.status === status ? "secondary" : "ghost"}
                onClick={() =>
                  onChange({ ...filter, status: filter.status === status ? null : status })
                }
              >
                <span
                  className={`size-1.5 rounded-full ${statusStyles[status].dot}`}
                  aria-hidden="true"
                />
                {t(`community.feedback.status.${status}`)}
              </Button>
            ))}
          </div>
        </div>
        {categories.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <span className="text-[10.5px] font-medium tracking-[0.08em] text-muted-foreground uppercase">
              {t("community.feedback.categoryLabel")}
            </span>
            <div className="flex flex-wrap gap-1">
              <Button
                size="xs"
                variant={filter.category === null ? "secondary" : "ghost"}
                onClick={() => onChange({ ...filter, category: null })}
              >
                {t("community.feedback.allCategories")}
              </Button>
              {categories.map((category) => {
                const selected =
                  filter.category !== null &&
                  normalizeCategoryKey(filter.category) === normalizeCategoryKey(category);
                return (
                  <Button
                    key={category}
                    size="xs"
                    variant={selected ? "secondary" : "ghost"}
                    onClick={() =>
                      onChange({
                        ...filter,
                        category: selected ? null : category,
                      })
                    }
                  >
                    {category}
                  </Button>
                );
              })}
            </div>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

export function BoardActiveFilterChips({
  filter,
  onChange,
}: {
  filter: BoardFilterState;
  onChange: (next: BoardFilterState) => void;
}) {
  if (!hasActiveBoardFilters(filter)) return null;
  return (
    <div className="mb-4 flex flex-wrap items-center gap-1.5">
      {filter.itemKind && (
        <Badge variant="secondary" className="gap-1 pr-1">
          <span>{t(`community.feedback.kind.${filter.itemKind}`)}</span>
          <button
            type="button"
            aria-label={t("community.feedback.removeFilter", {
              label: t("community.feedback.kindLabel"),
            })}
            onClick={() => onChange({ ...filter, itemKind: null })}
            className="rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
          >
            <X className="size-3" aria-hidden="true" />
          </button>
        </Badge>
      )}
      {filter.status && (
        <Badge variant="secondary" className="gap-1 pr-1">
          <span>{t(`community.feedback.status.${filter.status}`)}</span>
          <button
            type="button"
            aria-label={t("community.feedback.removeFilter", {
              label: t("community.feedback.statusLabel"),
            })}
            onClick={() => onChange({ ...filter, status: null })}
            className="rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
          >
            <X className="size-3" aria-hidden="true" />
          </button>
        </Badge>
      )}
      {filter.category && (
        <Badge variant="secondary" className="gap-1 pr-1">
          <span>{filter.category}</span>
          <button
            type="button"
            aria-label={t("community.feedback.removeFilter", {
              label: t("community.feedback.categoryLabel"),
            })}
            onClick={() => onChange({ ...filter, category: null })}
            className="rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
          >
            <X className="size-3" aria-hidden="true" />
          </button>
        </Badge>
      )}
      {filter.q && (
        <Badge variant="secondary" className="gap-1 pr-1">
          <span>{filter.q}</span>
          <button
            type="button"
            aria-label={t("community.feedback.removeFilter", {
              label: t("common.action.search"),
            })}
            onClick={() => onChange({ ...filter, q: "" })}
            className="rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
          >
            <X className="size-3" aria-hidden="true" />
          </button>
        </Badge>
      )}
      <IconButton
        size="icon-xs"
        label={t("community.feedback.clearFilters")}
        onClick={() => onChange({ ...filter, q: "", status: null, itemKind: null, category: null })}
      >
        <X />
      </IconButton>
    </div>
  );
}
