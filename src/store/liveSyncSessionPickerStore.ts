import { create } from 'zustand';

/**
 * Sichtbarkeit des Session-Picker-Sheets (Multi-Play-Sessions, PROTOCOL.md
 * v1.3). Muster wie sleepTimerStore/liveSyncSessionSheetStore — das Sheet wird
 * global in src/app/_layout.tsx gemountet.
 */
interface LiveSyncSessionPickerState {
  /** Whether the session picker sheet is visible. */
  sheetVisible: boolean;
  showSheet: () => void;
  hideSheet: () => void;
}

export const liveSyncSessionPickerStore = create<LiveSyncSessionPickerState>()((set) => ({
  sheetVisible: false,
  showSheet: () => set({ sheetVisible: true }),
  hideSheet: () => set({ sheetVisible: false }),
}));
