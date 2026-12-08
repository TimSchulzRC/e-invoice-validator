import { useSyncExternalStore } from "react";

/** Column widths the user dragged, in pixels, per column key. Kept in this browser only. */
export type ColumnWidths = Partial<Record<string, number>>;

const STORAGE_KEY = "dateiliste-spaltenbreiten";
const listeners = new Set<() => void>();
/** The stored JSON, read once. Also holds the widths where the browser blocks storage. */
let current: string | null = null;

function snapshot() {
  if (current === null) {
    try {
      current = localStorage.getItem(STORAGE_KEY) ?? "{}";
    } catch {
      current = "{}";
    }
  }
  return current;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function parse(json: string): ColumnWidths {
  try {
    const value: unknown = JSON.parse(json);
    return value && typeof value === "object" ? (value as ColumnWidths) : {};
  } catch {
    return {};
  }
}

/** The dragged widths, and a setter that takes `null` to go back to the default width. The server renders the defaults. */
export function useColumnWidths(): [ColumnWidths, (key: string, width: number | null) => void] {
  const json = useSyncExternalStore(subscribe, snapshot, () => "{}");
  const setWidth = (key: string, width: number | null) => {
    const next = { ...parse(snapshot()), [key]: width ?? undefined };
    current = JSON.stringify(next);
    try {
      localStorage.setItem(STORAGE_KEY, current);
    } catch {
      // Private windows may refuse; the widths then last until the page reloads.
    }
    listeners.forEach((listener) => listener());
  };
  return [parse(json), setWidth];
}
