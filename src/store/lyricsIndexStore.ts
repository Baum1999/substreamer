import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

import { kvStorage } from './persistence';

interface LyricsIndexState {
  /** Whether the background indexer may crawl lyrics for the search index. */
  enabled: boolean;
  setEnabled: (enabled: boolean) => void;
}

export const lyricsIndexStore = create<LyricsIndexState>()(
  persist(
    (set) => ({
      enabled: true,
      setEnabled: (enabled) => set({ enabled }),
    }),
    {
      name: 'substreamer-lyrics-index',
      storage: createJSONStorage(() => kvStorage),
      partialize: (state) => ({ enabled: state.enabled }),
    },
  ),
);
