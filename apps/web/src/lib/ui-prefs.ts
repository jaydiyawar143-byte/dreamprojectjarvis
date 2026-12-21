"use client";

// Small per-browser layout choices: how wide the right rail is, whether the
// sidebar is pinned open, which chats are pinned. Stored in localStorage and
// read defensively, because storage can be empty, blocked or hold junk.

import { create } from "zustand";

const KEY = "jarvis.ui.prefs.v1";

export const RAIL_MIN = 280;
export const RAIL_MAX = 560;
export const RAIL_DEFAULT = 320;

interface Persisted {
  railWidth: number;
  sidebarPinned: boolean;
  pinnedChats: string[];
}

function clampWidth(n: unknown): number {
  return typeof n === "number" && Number.isFinite(n)
    ? Math.min(RAIL_MAX, Math.max(RAIL_MIN, Math.round(n)))
    : RAIL_DEFAULT;
}

function read(): Persisted {
  const fallback: Persisted = { railWidth: RAIL_DEFAULT, sidebarPinned: false, pinnedChats: [] };
  try {
    const raw = typeof window === "undefined" ? null : window.localStorage.getItem(KEY);
    if (!raw) return fallback;
    const data = JSON.parse(raw) as Partial<Persisted>;
    return {
      railWidth: clampWidth(data.railWidth),
      sidebarPinned: data.sidebarPinned === true,
      pinnedChats: Array.isArray(data.pinnedChats)
        ? data.pinnedChats.filter((x): x is string => typeof x === "string").slice(0, 200)
        : [],
    };
  } catch {
    return fallback;
  }
}

function write(p: Persisted) {
  try {
    window.localStorage.setItem(KEY, JSON.stringify(p));
  } catch {
    /* storage unavailable: the choice lasts for this visit only */
  }
}

interface UiPrefs extends Persisted {
  /** Read once on the client, so server and first client render agree. */
  hydrated: boolean;
  hydrate: () => void;
  setRailWidth: (n: number) => void;
  resetRailWidth: () => void;
  setSidebarPinned: (v: boolean) => void;
  togglePinnedChat: (id: string) => void;
}

export const useUiPrefs = create<UiPrefs>((set, get) => {
  const save = () => {
    const { railWidth, sidebarPinned, pinnedChats } = get();
    write({ railWidth, sidebarPinned, pinnedChats });
  };
  return {
    railWidth: RAIL_DEFAULT,
    sidebarPinned: false,
    pinnedChats: [],
    hydrated: false,
    hydrate: () => {
      if (get().hydrated) return;
      set({ ...read(), hydrated: true });
    },
    setRailWidth: (n) => {
      set({ railWidth: clampWidth(n) });
      save();
    },
    resetRailWidth: () => {
      set({ railWidth: RAIL_DEFAULT });
      save();
    },
    setSidebarPinned: (v) => {
      set({ sidebarPinned: v });
      save();
    },
    togglePinnedChat: (id) => {
      const has = get().pinnedChats.includes(id);
      set({ pinnedChats: has ? get().pinnedChats.filter((x) => x !== id) : [id, ...get().pinnedChats] });
      save();
    },
  };
});
