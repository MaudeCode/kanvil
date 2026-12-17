import { brandMark } from "@kanvil/contracts/theme";

export function Brand({ label = "Kanvil", badge }: { label?: string; badge?: string }) {
  return (
    <>
      <svg
        className="brand-mark h-5 w-7 shrink-0 text-primary"
        viewBox={brandMark.viewBox}
        aria-hidden="true"
      >
        <path d={brandMark.path} fill="currentColor" />
      </svg>
      <span className="brand-word text-sm font-semibold tracking-tight group-data-[collapsible=icon]:hidden">
        {label}
      </span>
      {badge && (
        <span className="rounded-md bg-secondary px-1.5 py-0.5 text-[10.5px] font-medium tracking-[0.04em] text-secondary-foreground group-data-[collapsible=icon]:hidden">
          {badge}
        </span>
      )}
    </>
  );
}
