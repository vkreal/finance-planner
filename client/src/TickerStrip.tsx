import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import { api, type ApiResponse } from "./api";
import type { Actions } from "../../server/src/actions";

const FIELDS = actionFields<typeof Actions>();

/* Ticker strip (every view): a thin, static row under the view
   switcher showing the strip's symbols with price and percent
   change vs the previous close, plus the current market session.
   Prices come from Alpaca with the user's own saved key pair —
   the same source and behaviour as the Overnight Watchlist Space
   (session feed by Eastern time, overnight headline the live
   indicative quote midpoint, day sessions the latest trade) —
   once the user saves keys in the Settings dialog (gear button).
   Until then the strip runs on the platform's managed finance
   feed, which carries no SPDR Dow ETF, so DIA shows as
   unavailable there rather than as a wrong price. The symbol
   list is this Space's own, persisted server-side; with keys
   saved, the Settings dialog edits it (drag reorder with grip
   handles, add, remove). Tapping a ticker opens its detail card.
   The strip can be hidden; the choice is remembered in this
   browser. */

type StripData = ApiResponse<typeof api, "getTickerStrip">;
type StripQuote = StripData["quotes"][number];

const HIDDEN_KEY = "fp.tickerStripHidden";
const CHANGE_MODE_KEY = "fp.tickerStripChangeMode";
const SCROLL_KEY = "fp.tickerStripScroll";

type ChangeMode = "dollars" | "percent" | "both";

function readHidden(): boolean {
  try {
    const raw = window.localStorage.getItem(HIDDEN_KEY);
    if (raw == null) return false;
    const parsed: unknown = JSON.parse(raw);
    return parsed === true;
  } catch {
    return false;
  }
}

function readScrollEnabled(): boolean {
  try {
    const raw = window.localStorage.getItem(SCROLL_KEY);
    if (raw == null) return true;
    const parsed: unknown = JSON.parse(raw);
    return parsed !== false;
  } catch {
    return true;
  }
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(() => {
    try {
      return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    } catch {
      return false;
    }
  });
  useEffect(() => {
    let mq: MediaQueryList | null = null;
    try {
      mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    } catch {
      return;
    }
    const onChange = (e: MediaQueryListEvent) => setReduced(e.matches);
    setReduced(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq?.removeEventListener("change", onChange);
  }, []);
  return reduced;
}

function readChangeMode(): ChangeMode {
  try {
    const raw = window.localStorage.getItem(CHANGE_MODE_KEY);
    if (raw == null) return "both";
    const parsed: unknown = JSON.parse(raw);
    if (parsed === "dollars" || parsed === "percent" || parsed === "both") {
      return parsed;
    }
    return "both";
  } catch {
    return "both";
  }
}

function formatChange(
  quote: StripQuote,
  mode: ChangeMode,
): string {
  if (mode === "dollars") return fmtSignedMoney(quote.change);
  if (mode === "percent") return fmtSignedPct(quote.changePct);
  return `${fmtSignedMoney(quote.change)} (${fmtSignedPct(quote.changePct)})`;
}

function fmtPrice(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return "—";
  return `$${n.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function fmtSignedMoney(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return "—";
  const sign = n > 0 ? "+" : n < 0 ? "−" : "";
  return `${sign}$${Math.abs(n).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function fmtSignedPct(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return "—";
  const sign = n > 0 ? "+" : n < 0 ? "−" : "";
  return `${sign}${Math.abs(n).toFixed(2)}%`;
}

function changeColor(n: number | null): string {
  if (n === null || n === 0) return "text-[var(--dim)]";
  return n > 0 ? "text-[var(--accent)]" : "text-[var(--bad)]";
}

function fmtPacificTime(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return null;
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  return `${fmt.format(d)} PT`;
}

function Sparkline({
  points,
  up,
  label,
}: {
  points: { t: string; c: number }[];
  up: boolean;
  label: string;
}) {
  if (points.length < 2) {
    return (
      <p className="py-6 text-center text-sm text-[var(--dim)]">
        No chart data yet for this window.
      </p>
    );
  }
  const W = 320;
  const H = 88;
  const PAD = 4;
  const closes = points.map((p) => p.c);
  let min = Math.min(...closes);
  let max = Math.max(...closes);
  if (max - min <= 0) {
    min -= 1;
    max += 1;
  }
  const coords = points.map((p, i) => {
    const x = PAD + (i / (points.length - 1)) * (W - PAD * 2);
    const y = PAD + (1 - (p.c - min) / (max - min)) * (H - PAD * 2);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const line = coords.join(" ");
  const area = `${PAD},${H - PAD} ${line} ${W - PAD},${H - PAD}`;
  const stroke = up ? "var(--accent)" : "var(--bad)";
  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      className="h-24 w-full"
      role="img"
      aria-label={label}
      preserveAspectRatio="none"
    >
      <polygon points={area} fill={stroke} fillOpacity={0.12} stroke="none" />
      <polyline
        points={line}
        fill="none"
        stroke={stroke}
        strokeWidth={1.8}
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

function priceKindLabel(quote: StripQuote, sessionName: string): string {
  if (quote.source === "quote") return "Indicative quote";
  if (quote.source === "trade") return "Latest trade";
  if (quote.source === "close") return "Last close";
  return sessionName === "overnight" ? "Indicative quote" : "Latest price";
}

function TickerDetail({
  quote,
  data,
  hasKeys,
  onClose,
  onOpenSettings,
}: {
  quote: StripQuote;
  data: StripData;
  hasKeys: boolean;
  onClose: () => void;
  onOpenSettings: () => void;
}) {
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const up = (quote.change ?? 0) >= 0;
  const quoteTime = fmtPacificTime(quote.timestamp);
  const isAlpaca = data.source === "alpaca";

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center">
      <button
        type="button"
        aria-label="Close ticker details"
        className="absolute inset-0 h-full w-full cursor-default bg-black/50"
        onClick={onClose}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`${quote.symbol} details`}
        className="relative mx-3 mb-3 w-full max-w-md rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-5 shadow-xl sm:mb-0"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="display text-2xl font-semibold">{quote.symbol}</h3>
            {quoteTime && (
              <p className="mt-0.5 text-xs text-[var(--dim)]">
                {priceKindLabel(quote, data.session.name)} · {quoteTime}
              </p>
            )}
          </div>
          <button
            type="button"
            aria-label="Close"
            autoFocus
            onClick={onClose}
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--radius)] border border-[var(--border)] text-[var(--text)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)]"
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 14 14"
              fill="none"
              aria-hidden="true"
            >
              <path
                d="M2 2l10 10M12 2L2 12"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
              />
            </svg>
          </button>
        </div>

        <p className="tnum mt-3 text-4xl font-semibold">
          {fmtPrice(quote.price)}
        </p>
        <p className={`tnum mt-1 text-base font-medium ${changeColor(quote.change)}`}>
          {fmtSignedMoney(quote.change)} ({fmtSignedPct(quote.changePct)})
        </p>
        <p className="tnum mt-1 text-sm text-[var(--dim)]">
          Prev close {fmtPrice(quote.prevClose)}
        </p>
        {quote.bid !== null && quote.ask !== null && (
          <p className="tnum mt-1 text-sm text-[var(--dim)]">
            Bid {fmtPrice(quote.bid)} · Ask {fmtPrice(quote.ask)}
          </p>
        )}

        <div className="mt-4">
          <Sparkline
            points={quote.sparkline}
            up={up}
            label={`${quote.symbol} price over the last 36 hours`}
          />
          <div className="mt-1 flex items-center justify-between text-xs text-[var(--dim)]">
            <span>Last ~36 hours · all sessions</span>
            <span className="tnum">{quote.sparkline.length} points</span>
          </div>
        </div>

        <p className="mt-4 text-xs text-[var(--dim)]">
          {data.session.label} · {isAlpaca ? "Alpaca, with your saved keys" : "Market data feed"}
          {data.session.note ? ` — ${data.session.note}` : "."}
        </p>
        {!isAlpaca && !hasKeys && (
          <p className="mt-2 text-xs text-[var(--dim)]">
            This feed has no SPDR Dow ETF, so DIA can't be priced here.{" "}
            <button
              type="button"
              onClick={onOpenSettings}
              className="font-medium text-[var(--accent)] underline underline-offset-2"
            >
              Add your Alpaca keys
            </button>{" "}
            for the same live data as the Overnight Watchlist, DIA included.
          </p>
        )}
      </div>
    </div>
  );
}

/* ---------------- Settings dialog ---------------- */

interface DragState {
  symbol: string;
  dy: number;
  from: number;
  to: number;
  slot: number;
}

function TickerSettings({
  symbols,
  changeMode,
  onChangeMode,
  scrollEnabled,
  onScrollChange,
  onClose,
}: {
  symbols: string[];
  changeMode: ChangeMode;
  onChangeMode: (mode: ChangeMode) => void;
  scrollEnabled: boolean;
  onScrollChange: (enabled: boolean) => void;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const settingsQuery = useQuery({
    queryKey: ["alpacaSettings"],
    queryFn: () => api.getAlpacaSettings({}),
    staleTime: 30_000,
  });
  const hasKeys = settingsQuery.data?.hasKeys ?? false;
  const maskedKeyId = settingsQuery.data?.maskedKeyId ?? null;

  const [keyId, setKeyId] = useState("");
  const [secretKey, setSecretKey] = useState("");
  const [keysError, setKeysError] = useState<string | null>(null);
  const [keysNote, setKeysNote] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [newSymbol, setNewSymbol] = useState("");

  const invalidateStrip = () => {
    void queryClient.invalidateQueries({ queryKey: ["tickerStrip"] });
    void queryClient.invalidateQueries({ queryKey: ["alpacaSettings"] });
  };

  const saveKeys = useMutation({
    mutationFn: async (vars: { keyId: string; secretKey: string }) =>
      await api.saveAlpacaKeys(vars),
    onSuccess: (res) => {
      if (!res.ok) {
        setKeysError(res.reason ?? "Alpaca rejected those keys. Nothing was saved.");
        setKeysNote(null);
        return;
      }
      setKeysError(null);
      setKeysNote(res.reason);
      setKeyId("");
      setSecretKey("");
      setConfirmClear(false);
      invalidateStrip();
    },
    onError: (err) => {
      setKeysError(err instanceof Error ? err.message : "Couldn't save the keys. Try again.");
    },
  });

  const clearKeys = useMutation({
    mutationFn: async () => await api.clearAlpacaKeys({}),
    onSuccess: () => {
      setConfirmClear(false);
      setKeysError(null);
      setKeysNote(null);
      invalidateStrip();
    },
    onError: (err) => {
      setKeysError(err instanceof Error ? err.message : "Couldn't clear the keys. Try again.");
    },
  });

  const addSymbol = useMutation({
    mutationFn: async (symbol: string) => await api.addTickerSymbol({ symbol }),
    onSuccess: () => {
      setNewSymbol("");
      setEditorError(null);
      invalidateStrip();
    },
    onError: (err) => {
      setEditorError(err instanceof Error ? err.message : "Couldn't add that ticker.");
    },
  });

  const removeSymbol = useMutation({
    mutationFn: async (symbol: string) => await api.removeTickerSymbol({ symbol }),
    onSuccess: () => {
      setEditorError(null);
      invalidateStrip();
    },
    onError: (err) => {
      setEditorError(err instanceof Error ? err.message : "Couldn't remove that ticker.");
    },
  });

  const reorderSymbols = useMutation({
    mutationFn: async (next: string[]) => await api.reorderTickerSymbols({ symbols: next }),
    onSuccess: () => {
      setEditorError(null);
      invalidateStrip();
    },
    onError: (err) => {
      setEditorError(err instanceof Error ? err.message : "Couldn't save that order.");
      setLocalSymbols(null);
    },
  });

  /* Drag reorder: `localSymbols` pins the visible order while a
     drag (or its save) is in flight so the 45-second strip
     refresh can't snap rows back mid-drag. Null = follow the
     server's order. */
  const [localSymbols, setLocalSymbols] = useState<string[] | null>(null);
  const [drag, setDrag] = useState<DragState | null>(null);
  const dragRef = useRef<{
    symbol: string;
    startY: number;
    slot: number;
    from: number;
    to: number;
  } | null>(null);
  const shownSymbols = localSymbols ?? symbols;

  const onHandlePointerDown = (
    e: ReactPointerEvent<HTMLButtonElement>,
    symbol: string,
    index: number,
  ) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const row = e.currentTarget.closest<HTMLElement>("[data-symbol-row]");
    const slot = row ? row.getBoundingClientRect().height + 6 : 42;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { symbol, startY: e.clientY, slot, from: index, to: index };
    setLocalSymbols(shownSymbols);
    setDrag({ symbol, dy: 0, from: index, to: index, slot });
  };

  const onHandlePointerMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const d = dragRef.current;
    if (!d) return;
    const dy = e.clientY - d.startY;
    const to = Math.max(
      0,
      Math.min(shownSymbols.length - 1, d.from + Math.round(dy / d.slot)),
    );
    d.to = to;
    setDrag({ symbol: d.symbol, dy, from: d.from, to, slot: d.slot });
  };

  const onHandlePointerUp = () => {
    const d = dragRef.current;
    dragRef.current = null;
    setDrag(null);
    if (!d) return;
    if (d.to === d.from) {
      setLocalSymbols(null);
      return;
    }
    const next = [...shownSymbols];
    const [moved] = next.splice(d.from, 1);
    if (moved === undefined) {
      setLocalSymbols(null);
      return;
    }
    next.splice(d.to, 0, moved);
    setLocalSymbols(next);
    reorderSymbols.mutate(next);
  };

  const moveByKeyboard = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= shownSymbols.length) return;
    const next = [...shownSymbols];
    const [moved] = next.splice(index, 1);
    if (moved === undefined) return;
    next.splice(target, 0, moved);
    setLocalSymbols(next);
    reorderSymbols.mutate(next);
  };

  const dragStyle = (symbol: string, index: number): CSSProperties => {
    if (!drag) return {};
    if (symbol === drag.symbol) {
      return {
        transform: `translateY(${drag.dy}px)`,
        zIndex: 20,
        position: "relative",
      };
    }
    let shift = 0;
    if (drag.from < index && index <= drag.to) shift = -drag.slot;
    else if (drag.to <= index && index < drag.from) shift = drag.slot;
    return shift !== 0
      ? { transform: `translateY(${shift}px)`, transition: "transform 120ms ease" }
      : {};
  };

  const submitKeys = () => {
    if (!keyId.trim()) {
      setKeysError("Enter the Alpaca key ID.");
      return;
    }
    if (!secretKey.trim()) {
      setKeysError("Enter the Alpaca secret key.");
      return;
    }
    setKeysError(null);
    saveKeys.mutate({ keyId: keyId.trim(), secretKey: secretKey.trim() });
  };

  const submitSymbol = () => {
    const symbol = newSymbol.trim().toUpperCase();
    if (!symbol) {
      setEditorError("Enter a ticker symbol first, like AAPL.");
      return;
    }
    setEditorError(null);
    addSymbol.mutate(symbol);
  };

  const inputCls =
    "w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--text)] outline-none focus:border-[var(--accent)]";

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center">
      <button
        type="button"
        aria-label="Close ticker settings"
        className="absolute inset-0 h-full w-full cursor-default bg-black/50"
        onClick={onClose}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Ticker settings"
        className="relative mx-3 mb-3 flex max-h-[88vh] w-full max-w-md flex-col overflow-y-auto rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-5 shadow-xl sm:mb-0"
      >
        <div className="flex items-start justify-between gap-3">
          <h3 className="display text-2xl font-semibold">Ticker settings</h3>
          <button
            type="button"
            aria-label="Close"
            autoFocus
            onClick={onClose}
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--radius)] border border-[var(--border)] text-[var(--text)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)]"
          >
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
              <path
                d="M2 2l10 10M12 2L2 12"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
              />
            </svg>
          </button>
        </div>

        <h4 className="mt-4 text-sm font-semibold">Display</h4>
        <p className="mt-1 text-xs text-[var(--dim)]">
          Choose how each ticker shows its change in the strip.
        </p>
        <div
          className="mt-2 flex items-center justify-between gap-3"
        >
          <div>
            <p className="text-xs font-medium">Scrolling ticker</p>
            <p className="mt-0.5 text-xs text-[var(--dim)]">
              Slowly scrolls the strip. Pauses when you touch or hover it.
            </p>
          </div>
          <div
            className="flex shrink-0 rounded-[var(--radius)] border border-[var(--border)] p-1"
            role="group"
            aria-label="Scrolling ticker"
          >
            {(
              [
                { value: true, label: "On" },
                { value: false, label: "Off" },
              ] as const
            ).map((opt) => {
              const active = scrollEnabled === opt.value;
              return (
                <button
                  key={String(opt.value)}
                  type="button"
                  aria-label={`Scrolling ${opt.label.toLowerCase()}`}
                  aria-pressed={active}
                  onClick={() => onScrollChange(opt.value)}
                  className={`rounded-[calc(var(--radius)-4px)] px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
                    active
                      ? "bg-[var(--accent)] text-[var(--on-accent)]"
                      : "text-[var(--dim)] hover:text-[var(--text)]"
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        <p className="mt-4 text-xs font-medium">Change display</p>
        <div
          className="mt-2 flex rounded-[var(--radius)] border border-[var(--border)] p-1"
          role="group"
          aria-label="Change display"
        >
          {(
            [
              { value: "dollars", label: "Dollars" },
              { value: "percent", label: "Percent" },
              { value: "both", label: "Dollars + percent" },
            ] as const
          ).map((opt) => {
            const active = changeMode === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                aria-label={`Show change as ${opt.label.toLowerCase()}`}
                aria-pressed={active}
                onClick={() => onChangeMode(opt.value)}
                className={`flex-1 rounded-[calc(var(--radius)-4px)] px-2 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
                  active
                    ? "bg-[var(--accent)] text-[var(--on-accent)]"
                    : "text-[var(--dim)] hover:text-[var(--text)]"
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>

        <h4 className="mt-6 text-sm font-semibold">Alpaca keys</h4>
        <p className="mt-1 text-xs text-[var(--dim)]">
          The same paper-account key pair as the Overnight Watchlist. Keys are saved
          on this Space's server, encrypted; the secret is never shown back — only
          the key ID's last 4 characters.
        </p>
        {settingsQuery.isPending ? (
          <p className="mt-3 text-sm text-[var(--dim)]">Loading…</p>
        ) : hasKeys ? (
          <div className="mt-3 flex items-center justify-between gap-3">
            <p className="tnum text-sm">
              Keys saved · key ID {maskedKeyId ?? "••••"}
            </p>
            {confirmClear ? (
              <button
                type="button"
                onClick={() => clearKeys.mutate()}
                disabled={clearKeys.isPending}
                className="shrink-0 rounded-[var(--radius)] border border-[var(--bad)] px-3 py-1.5 text-xs font-medium text-[var(--bad)] disabled:opacity-50"
              >
                {clearKeys.isPending ? "Clearing…" : "Tap again to clear"}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmClear(true)}
                className="shrink-0 rounded-[var(--radius)] border border-[var(--border)] px-3 py-1.5 text-xs font-medium text-[var(--text)] transition-colors hover:border-[var(--bad)] hover:text-[var(--bad)]"
              >
                Clear keys
              </button>
            )}
          </div>
        ) : (
          <p className="mt-3 text-sm text-[var(--dim)]">No keys saved yet.</p>
        )}

        <div className="mt-3 flex flex-col gap-2">
          <label className="text-xs font-medium text-[var(--dim)]" htmlFor="alpaca-key-id">
            {hasKeys ? "New key ID (replaces the saved pair)" : "Key ID"}
          </label>
          <input
            {...FIELDS.saveAlpacaKeys.keyId}
            id="alpaca-key-id"
            type="text"
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            placeholder="e.g. PK…"
            className={inputCls}
            value={keyId}
            onChange={(e) => setKeyId(e.target.value)}
          />
          <label className="text-xs font-medium text-[var(--dim)]" htmlFor="alpaca-secret-key">
            Secret key
          </label>
          <input
            {...FIELDS.saveAlpacaKeys.secretKey}
            id="alpaca-secret-key"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder="Secret key"
            className={inputCls}
            value={secretKey}
            onChange={(e) => setSecretKey(e.target.value)}
          />
          {keysError && (
            <p role="alert" className="text-xs text-[var(--bad)]">
              {keysError}
            </p>
          )}
          {keysNote && !keysError && (
            <p className="text-xs text-[var(--dim)]">{keysNote}</p>
          )}
          <button
            type="button"
            onClick={submitKeys}
            disabled={saveKeys.isPending}
            className="mt-1 self-start rounded-[var(--radius)] bg-[var(--accent)] px-4 py-2 text-sm font-medium text-[var(--on-accent)] disabled:opacity-50"
          >
            {saveKeys.isPending ? "Checking with Alpaca…" : hasKeys ? "Replace keys" : "Save keys"}
          </button>
        </div>

        {hasKeys && (
          <>
            <h4 className="mt-6 text-sm font-semibold">Tickers</h4>
            <p className="mt-1 text-xs text-[var(--dim)]">
              Drag the handle to reorder — the order is saved. Arrow keys on a
              handle move it too.
            </p>
            <div className={`mt-2 flex flex-col gap-1.5 ${drag ? "select-none" : ""}`}>
              {shownSymbols.map((symbol, index) => (
                <div
                  key={symbol}
                  data-symbol-row
                  style={dragStyle(symbol, index)}
                  className={`flex items-center gap-2 rounded-[var(--radius)] border px-2 py-1.5 ${
                    drag?.symbol === symbol
                      ? "border-[var(--accent)] bg-[var(--surface)] shadow-lg"
                      : "border-[var(--border)] bg-[var(--surface)]"
                  }`}
                >
                  <button
                    type="button"
                    aria-label={`Reorder ${symbol}: drag, or press arrow keys`}
                    title="Drag to reorder"
                    onPointerDown={(e) => onHandlePointerDown(e, symbol, index)}
                    onPointerMove={onHandlePointerMove}
                    onPointerUp={onHandlePointerUp}
                    onPointerCancel={onHandlePointerUp}
                    onKeyDown={(e: ReactKeyboardEvent<HTMLButtonElement>) => {
                      if (e.key === "ArrowUp") {
                        e.preventDefault();
                        moveByKeyboard(index, -1);
                      } else if (e.key === "ArrowDown") {
                        e.preventDefault();
                        moveByKeyboard(index, 1);
                      }
                    }}
                    className="flex h-8 w-7 shrink-0 cursor-grab touch-none items-center justify-center rounded text-[var(--dim)] transition-colors hover:text-[var(--accent)] active:cursor-grabbing"
                  >
                    <svg width="10" height="16" viewBox="0 0 10 16" fill="currentColor" aria-hidden="true">
                      <circle cx="2.5" cy="2.5" r="1.4" />
                      <circle cx="7.5" cy="2.5" r="1.4" />
                      <circle cx="2.5" cy="8" r="1.4" />
                      <circle cx="7.5" cy="8" r="1.4" />
                      <circle cx="2.5" cy="13.5" r="1.4" />
                      <circle cx="7.5" cy="13.5" r="1.4" />
                    </svg>
                  </button>
                  <span className="flex-1 text-sm font-semibold">{symbol}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${symbol}`}
                    onClick={() => removeSymbol.mutate(symbol)}
                    disabled={removeSymbol.isPending}
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded text-[var(--dim)] transition-colors hover:text-[var(--bad)] disabled:opacity-50"
                  >
                    <svg width="12" height="12" viewBox="0 0 14 14" fill="none" aria-hidden="true">
                      <path
                        d="M2 2l10 10M12 2L2 12"
                        stroke="currentColor"
                        strokeWidth="1.8"
                        strokeLinecap="round"
                      />
                    </svg>
                  </button>
                </div>
              ))}
            </div>
            <div className="mt-3 flex items-end gap-2">
              <div className="flex-1">
                <label className="text-xs font-medium text-[var(--dim)]" htmlFor="ticker-add-symbol">
                  Add a ticker
                </label>
                <input
                  {...FIELDS.addTickerSymbol.symbol}
                  id="ticker-add-symbol"
                  type="text"
                  autoComplete="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                  placeholder="e.g. AAPL"
                  className={`${inputCls} mt-1`}
                  value={newSymbol}
                  onChange={(e) => setNewSymbol(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      submitSymbol();
                    }
                  }}
                />
              </div>
              <button
                type="button"
                onClick={submitSymbol}
                disabled={addSymbol.isPending}
                className="shrink-0 rounded-[var(--radius)] bg-[var(--accent)] px-4 py-2 text-sm font-medium text-[var(--on-accent)] disabled:opacity-50"
              >
                {addSymbol.isPending ? "Adding…" : "Add"}
              </button>
            </div>
            {editorError && (
              <p role="alert" className="mt-2 text-xs text-[var(--bad)]">
                {editorError}
              </p>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/* ---------------- Strip ---------------- */

export function TickerStrip() {
  const [hidden, setHidden] = useState<boolean>(() => readHidden());
  const [changeMode, setChangeMode] = useState<ChangeMode>(() => readChangeMode());
  const [scrollEnabled, setScrollEnabled] = useState<boolean>(() => readScrollEnabled());
  const [marqueePaused, setMarqueePaused] = useState(false);
  const prefersReducedMotion = usePrefersReducedMotion();
  const [selected, setSelected] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);

  const query = useQuery({
    queryKey: ["tickerStrip"],
    queryFn: () => api.getTickerStrip({}),
    refetchInterval: 45_000,
    refetchIntervalInBackground: false,
    staleTime: 30_000,
    retry: 1,
  });
  const settingsQuery = useQuery({
    queryKey: ["alpacaSettings"],
    queryFn: () => api.getAlpacaSettings({}),
    staleTime: 60_000,
  });
  const hasKeys = settingsQuery.data?.hasKeys ?? false;

  const setHiddenPersisted = (next: boolean) => {
    setHidden(next);
    try {
      window.localStorage.setItem(HIDDEN_KEY, JSON.stringify(next));
    } catch {
      /* Storage unavailable: the choice stays session-only. */
    }
  };

  const setChangeModePersisted = (next: ChangeMode) => {
    setChangeMode(next);
    try {
      window.localStorage.setItem(CHANGE_MODE_KEY, JSON.stringify(next));
    } catch {
      /* Storage unavailable: the choice stays session-only. */
    }
  };

  const setScrollEnabledPersisted = (next: boolean) => {
    setScrollEnabled(next);
    try {
      window.localStorage.setItem(SCROLL_KEY, JSON.stringify(next));
    } catch {
      /* Storage unavailable: the choice stays session-only. */
    }
  };

  const cycleChangeMode = () => {
    const next: ChangeMode =
      changeMode === "both" ? "dollars" : changeMode === "dollars" ? "percent" : "both";
    setChangeModePersisted(next);
  };

  const data = query.data;
  const symbols = data?.quotes.map((q) => q.symbol) ?? [];
  const selectedQuote =
    selected !== null
      ? (data?.quotes.find((q) => q.symbol === selected) ?? null)
      : null;

  const session = data?.session;
  const dotColor =
    session?.name === "regular"
      ? "bg-[var(--accent)]"
      : session?.name === "closed"
        ? "bg-[var(--dim)]"
        : "bg-[var(--warn)]";
  const invalidKeys = data?.status === "invalid_keys";
  const showSetupHint = data?.source === "managed" && !hasKeys;
  // Marquee: to reverse direction, swap the keyframes below to
  // run from translateX(-<one set>%) back to translateX(0).
  const shouldScroll =
    scrollEnabled &&
    !prefersReducedMotion &&
    data?.status === "ok" &&
    data.quotes.length > 0;

  /* Marquee fill math: the track repeats the ticker set enough
     times that the copies beyond one full set always cover the
     visible region, so the loop never shows a dead gap before
     the fixed controls. Set width and region width are measured
     from the DOM (price digit counts change widths; viewports
     resize), the loop distance is exactly one set width, and
     every copy is the same flex row, so spacing stays uniform
     across the seam. */
  const marqueeViewportRef = useRef<HTMLDivElement | null>(null);
  const marqueeSetRef = useRef<HTMLDivElement | null>(null);
  const [marqueeLayout, setMarqueeLayout] = useState<{
    setWidth: number;
    repeats: number;
  }>({ setWidth: 0, repeats: 2 });

  useLayoutEffect(() => {
    if (!shouldScroll) return;
    const viewport = marqueeViewportRef.current;
    const set = marqueeSetRef.current;
    if (!viewport || !set) return;
    const measure = () => {
      const setWidth = set.getBoundingClientRect().width;
      const viewportWidth = viewport.clientWidth;
      if (setWidth <= 0 || viewportWidth <= 0) return;
      const repeats = Math.max(2, Math.ceil(viewportWidth / setWidth) + 1);
      setMarqueeLayout((prev) =>
        prev.setWidth === setWidth && prev.repeats === repeats
          ? prev
          : { setWidth, repeats },
      );
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(viewport);
    ro.observe(set);
    return () => ro.disconnect();
  }, [shouldScroll, data, changeMode]);

  /* Constant scroll speed (~32 px/s) keeps the slow pass feel
     whatever the set width; until the first measurement lands,
     fall back to the old per-ticker estimate. */
  const marqueeDuration =
    marqueeLayout.setWidth > 0
      ? Math.max(20, marqueeLayout.setWidth / 32)
      : Math.max(24, (data?.quotes.length ?? 6) * 6);
  const marqueeShiftPct = 100 / marqueeLayout.repeats;

  const renderTickerButton = (
    q: StripQuote,
    opts?: { duplicate?: boolean },
  ) => (
    <button
      key={`${opts?.duplicate ? "dup-" : ""}${q.symbol}`}
      type="button"
      aria-label={`${q.symbol} details, ${fmtPrice(q.price)}, ${formatChange(q, changeMode)} vs previous close`}
      aria-hidden={opts?.duplicate ? true : undefined}
      tabIndex={opts?.duplicate ? -1 : undefined}
      onClick={() => setSelected(q.symbol)}
      className="flex shrink-0 items-baseline gap-1.5 rounded px-2 py-1 whitespace-nowrap transition-colors hover:bg-[var(--surface-alt)]"
    >
      <span className="text-xs font-semibold">{q.symbol}</span>
      <span className="tnum text-xs">{fmtPrice(q.price)}</span>
      <span
        className={`tnum text-xs font-medium ${changeColor(changeMode === "dollars" ? q.change : q.changePct)}`}
      >
        {formatChange(q, changeMode)}
      </span>
    </button>
  );

  /* Hidden state: this early return must stay BELOW every hook
     in the component (the marquee refs/state/effect above). When
     it sat above them, clicking Hide flipped the hook count
     between renders, React threw "Rendered fewer hooks than
     expected", and the whole app unmounted to a blank page. */
  if (hidden) {
    return (
      <div className="mt-2 flex justify-end">
        <button
          type="button"
          aria-label="Show stock tickers"
          onClick={() => setHiddenPersisted(false)}
          className="px-2 py-1 text-xs font-medium text-[var(--dim)] transition-colors hover:text-[var(--accent)]"
        >
          Show tickers
        </button>
      </div>
    );
  }

  return (
    <div className="mt-3">
      <div className="flex items-center gap-1 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-2 py-1">
        {session && (
          <span className="flex shrink-0 items-center gap-1.5 pr-1 pl-1 whitespace-nowrap">
            <span
              aria-hidden="true"
              className={`h-1.5 w-1.5 rounded-full ${dotColor}`}
            />
            <span className="text-[11px] font-medium text-[var(--dim)]">
              {session.label}
            </span>
          </span>
        )}
        {shouldScroll && data?.status === "ok" ? (
          <div
            ref={marqueeViewportRef}
            className="relative min-w-0 flex-1 overflow-hidden"
            role="group"
            aria-label="Stock tickers"
            style={{
              maskImage:
                "linear-gradient(to right, transparent, black 20px, black calc(100% - 20px), transparent)",
              WebkitMaskImage:
                "linear-gradient(to right, transparent, black 20px, black calc(100% - 20px), transparent)",
            }}
            onMouseEnter={() => setMarqueePaused(true)}
            onMouseLeave={() => setMarqueePaused(false)}
            onPointerDown={() => setMarqueePaused(true)}
            onPointerUp={() => setMarqueePaused(false)}
            onPointerCancel={() => setMarqueePaused(false)}
            onPointerLeave={() => setMarqueePaused(false)}
          >
            <style>{`@keyframes fp-ticker-marquee { from { transform: translateX(0); } to { transform: translateX(-${marqueeShiftPct}%); } } @media (prefers-reduced-motion: reduce) { .fp-ticker-track { animation: none !important; } }`}</style>
            <div
              className="fp-ticker-track flex w-max items-center"
              style={{
                animation: `fp-ticker-marquee ${marqueeDuration}s linear infinite`,
                animationPlayState: marqueePaused ? "paused" : "running",
              }}
            >
              {Array.from({ length: marqueeLayout.repeats }, (_, copy) => (
                <div
                  key={copy}
                  ref={copy === 0 ? marqueeSetRef : undefined}
                  className="flex items-center"
                  aria-hidden={copy > 0 ? true : undefined}
                >
                  {data.quotes.map((q) =>
                    renderTickerButton(
                      q,
                      copy > 0 ? { duplicate: true } : undefined,
                    ),
                  )}
                </div>
              ))}
            </div>
          </div>
        ) : (
          <div
            className="flex min-w-0 flex-1 items-center overflow-x-auto"
            role="group"
            aria-label="Stock tickers"
          >
            {query.isPending && !data && (
              <span className="px-2 py-1 text-xs whitespace-nowrap text-[var(--dim)]">
                Loading prices…
              </span>
            )}
            {query.isError && !data && (
              <span className="flex items-center gap-2 px-2 py-1 whitespace-nowrap">
                <span className="text-xs text-[var(--bad)]">
                  Prices didn't load.
                </span>
                <button
                  type="button"
                  aria-label="Retry loading stock prices"
                  onClick={() => void query.refetch()}
                  className="text-xs font-medium text-[var(--accent)]"
                >
                  Retry
                </button>
              </span>
            )}
            {(data?.status === "error" || invalidKeys) && (
              <span className="flex items-center gap-2 px-2 py-1 whitespace-nowrap">
                <span className="text-xs text-[var(--bad)]">
                  {data.message ?? "Prices are unavailable right now."}
                </span>
                {invalidKeys ? (
                  <button
                    type="button"
                    aria-label="Open ticker settings to fix the Alpaca keys"
                    onClick={() => setSettingsOpen(true)}
                    className="text-xs font-medium text-[var(--accent)]"
                  >
                    Settings
                  </button>
                ) : (
                  <button
                    type="button"
                    aria-label="Retry loading stock prices"
                    onClick={() => void query.refetch()}
                    className="text-xs font-medium text-[var(--accent)]"
                  >
                    Retry
                  </button>
                )}
              </span>
            )}
            {data?.status === "ok" && data.quotes.map((q) => renderTickerButton(q))}
          </div>
        )}
        <button
          type="button"
          aria-label={`Change display: ${changeMode === "dollars" ? "dollars" : changeMode === "percent" ? "percent" : "dollars + percent"}. Tap to switch.`}
          title={
            changeMode === "dollars"
              ? "Showing dollars — tap for percent"
              : changeMode === "percent"
                ? "Showing percent — tap for dollars + percent"
                : "Showing dollars + percent — tap for dollars"
          }
          onClick={cycleChangeMode}
          className="tnum flex h-7 shrink-0 items-center justify-center rounded px-1.5 text-[11px] font-semibold text-[var(--dim)] transition-colors hover:text-[var(--accent)]"
        >
          {changeMode === "dollars" ? "$" : changeMode === "percent" ? "%" : "$+%"}
        </button>
        <button
          type="button"
          aria-label="Ticker settings"
          onClick={() => setSettingsOpen(true)}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded text-[var(--dim)] transition-colors hover:text-[var(--accent)]"
        >
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="3.2" />
            <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06A1.7 1.7 0 0 0 15 19.4a1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09A1.7 1.7 0 0 0 9 19.4a1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.51 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.4 9c.23.6.86 1 1.51 1H21a2 2 0 1 1 0 4h-.09c-.6 0-1.28.4-1.51 1Z" />
          </svg>
        </button>
        <button
          type="button"
          aria-label="Hide stock tickers"
          onClick={() => setHiddenPersisted(true)}
          className="shrink-0 px-2 py-1 text-xs font-medium text-[var(--dim)] transition-colors hover:text-[var(--accent)]"
        >
          Hide
        </button>
      </div>
      {showSetupHint && (
        <p className="mt-1.5 px-1 text-xs text-[var(--dim)]">
          Built-in feed — DIA isn't covered here.{" "}
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            className="font-medium text-[var(--accent)] underline underline-offset-2"
          >
            Add your Alpaca keys
          </button>{" "}
          for the same live data as the Overnight Watchlist.
        </p>
      )}
      {selectedQuote && data && (
        <TickerDetail
          quote={selectedQuote}
          data={data}
          hasKeys={hasKeys}
          onClose={() => setSelected(null)}
          onOpenSettings={() => {
            setSelected(null);
            setSettingsOpen(true);
          }}
        />
      )}
      {settingsOpen && (
        <TickerSettings
          symbols={symbols}
          changeMode={changeMode}
          onChangeMode={setChangeModePersisted}
          scrollEnabled={scrollEnabled}
          onScrollChange={setScrollEnabledPersisted}
          onClose={() => setSettingsOpen(false)}
        />
      )}
    </div>
  );
}
