import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

import { kvStorage } from './persistence';

/** How long after adding to a playlist the "Add to <playlist>" shortcut stays offered. */
export const RECENT_ADD_WINDOW_MS = 30 * 60 * 1000;

export interface RecentPlaylistAdd {
  id: string;
  name: string;
  at: number;
}

export interface PlaylistActivityState {
  /** Epoch ms of the last local play from / add to each playlist. Subsonic has no
   *  per-playlist play time, so this is the only record of "last played". */
  lastUsedAt: Record<string, number>;
  /** The playlist most recently added to, for the quick-add shortcut. */
  lastAdded: RecentPlaylistAdd | null;
  markUsed: (id: string) => void;
  markAdded: (id: string, name: string) => void;
}

const PERSIST_KEY = 'substreamer-playlist-activity';

export const playlistActivityStore = create<PlaylistActivityState>()(
  persist(
    (set) => ({
      lastUsedAt: {},
      lastAdded: null,

      markUsed: (id) =>
        set((state) => ({ lastUsedAt: { ...state.lastUsedAt, [id]: Date.now() } })),

      markAdded: (id, name) => {
        const at = Date.now();
        set((state) => ({
          lastUsedAt: { ...state.lastUsedAt, [id]: at },
          lastAdded: { id, name, at },
        }));
      },
    }),
    {
      name: PERSIST_KEY,
      storage: createJSONStorage(() => kvStorage),
      partialize: (state) => ({ lastUsedAt: state.lastUsedAt, lastAdded: state.lastAdded }),
    },
  ),
);

/** The recent add still inside the shortcut window, or null. */
export function recentPlaylistAdd(
  lastAdded: RecentPlaylistAdd | null,
  now: number = Date.now(),
): RecentPlaylistAdd | null {
  return lastAdded && now - lastAdded.at < RECENT_ADD_WINDOW_MS ? lastAdded : null;
}

/**
 * Most recently played or changed first: the later of the local play/add time and the
 * server's `changed` (epoch ms). The sort is stable, so ties — including playlists with
 * neither — keep the input's order (the SQL reads hand it over A–Z).
 */
export function sortPlaylistsByRecent<T extends { id: string; changed?: number | null }>(
  items: readonly T[],
  lastUsedAt: Record<string, number>,
): T[] {
  const keyOf = (p: T) => Math.max(lastUsedAt[p.id] ?? 0, p.changed ?? 0);
  return [...items].sort((a, b) => keyOf(b) - keyOf(a));
}
