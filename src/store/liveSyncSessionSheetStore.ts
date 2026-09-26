import { create } from 'zustand';

interface LiveSyncSessionSheetState {
  /** Whether the Live Sync session sheet is visible. */
  sheetVisible: boolean;
  showSheet: () => void;
  hideSheet: () => void;
}

export const liveSyncSessionSheetStore = create<LiveSyncSessionSheetState>()((set) => ({
  sheetVisible: false,
  showSheet: () => set({ sheetVisible: true }),
  hideSheet: () => set({ sheetVisible: false }),
}));
