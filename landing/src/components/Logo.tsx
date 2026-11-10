type LogoProps = {
  compact?: boolean;
  className?: string;
};

/*
  Brand mark — Convat Brand Identity v1.0, 03 / LOGO.
  Open frame facing right, stroke 6 / gap 6 / square 16 on a 48 grid.
  The square is always Signal and never rotates or changes colour.
*/
export function LogoMark({ className = "size-8" }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 48 48"
      fill="none"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      <path d="M41 7H7V41H41" stroke="currentColor" strokeWidth="6" />
      <rect className="animate-signal" x="16" y="16" width="16" height="16" fill="#FFB224" />
    </svg>
  );
}

export function Logo({ compact = false, className = "" }: LogoProps) {
  return (
    <span className={`inline-flex items-center gap-2.5 ${className}`}>
      <LogoMark className="size-8 text-paper-50" />
      {!compact && (
        <span className="flex items-baseline gap-2">
          <span className="text-[1.05rem] font-semibold tracking-[-0.03em] text-paper-50">convat</span>
          <span className="hidden rounded border border-line bg-ink-850 px-1.5 py-0.5 font-mono text-[0.58rem] text-paper-400 sm:inline">
            v1.0
          </span>
        </span>
      )}
    </span>
  );
}
