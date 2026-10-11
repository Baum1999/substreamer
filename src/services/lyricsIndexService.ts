/**
 * Background crawler for the lyrics search index: walks the library songs that have no
 * `lyric_search` row yet, fetches each one's lyrics and stores them (which also writes the
 * index row — see `saveLyrics`). A song the server has no lyrics for gets an empty marker
 * row so it is never asked again.
 *
 * `getLyricsForTrack` swallows request errors and returns null, so a failed request is
 * indistinguishable from "no lyrics" and would leave a marker. The pass therefore re-checks
 * reachability before every batch and only runs on Wi-Fi/ethernet.
 */
import NetInfo from '@react-native-community/netinfo';

import { getLyricsForTrack } from './subsonicService';
import { countLyricIndex, listSongsToIndex, lyricIndexCommand, type SongToIndex } from '../db/repository/lyricSearch';
import { connectivityStore } from '../store/connectivityStore';
import { lyricsIndexStore } from '../store/lyricsIndexStore';
import { offlineModeStore } from '../store/offlineModeStore';
import { getDb } from '../store/persistence/db';
import { saveLyrics } from '../store/persistence/lyricsTable';
import { syncStatusStore } from '../store/syncStatusStore';
import { withTimeout } from '../utils/withTimeout';

const BATCH_SIZE = 3;
const FETCH_TIMEOUT_MS = 15_000;
/** A server that times out this many songs in a row is not coming back this pass. */
const MAX_CONSECUTIVE_FAILURES = 5;

let running = false;

function mayRun(): boolean {
  const { hasConnection, isServerReachable } = connectivityStore.getState();
  return (
    lyricsIndexStore.getState().enabled &&
    !offlineModeStore.getState().offlineMode &&
    hasConnection &&
    isServerReachable &&
    syncStatusStore.getState().songSyncComplete
  );
}

async function onUnmeteredNetwork(): Promise<boolean> {
  const { type } = await NetInfo.fetch();
  return type === 'wifi' || type === 'ethernet';
}

/** true = the server answered (with or without lyrics); false = timed out or threw. */
async function indexOne(song: SongToIndex): Promise<boolean> {
  const db = getDb();
  if (!db) return false;
  try {
    const lyrics = await withTimeout(
      async () => getLyricsForTrack(song.id, song.artist ?? undefined, song.title ?? undefined),
      FETCH_TIMEOUT_MS,
    );
    if (lyrics === 'timeout') return false;
    if (lyrics === null) {
      await db.runAtomicBatchAsync([lyricIndexCommand(song.id, [])]);
    } else {
      await saveLyrics(song.id, lyrics, song.title ?? undefined, song.artist ?? undefined);
    }
    return true;
  } catch {
    // Network or DB error for this song only — it stays unindexed and is retried next pass.
    return false;
  }
}

/** One crawl over every unindexed song. No-op while another pass runs. */
export async function runLyricsIndexPass(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const failed: string[] = [];
    let consecutiveFailures = 0;
    while (mayRun() && (await onUnmeteredNetwork())) {
      const db = getDb();
      if (!db) return;
      // eslint-disable-next-line no-await-in-loop
      const batch = await listSongsToIndex(db, BATCH_SIZE, failed);
      if (batch.length === 0) return;
      // eslint-disable-next-line no-await-in-loop
      const results = await Promise.all(batch.map(indexOne));
      results.forEach((ok, i) => {
        if (ok) {
          consecutiveFailures = 0;
        } else {
          failed.push(batch[i].id);
          consecutiveFailures++;
        }
      });
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) return;
    }
  } finally {
    running = false;
  }
}

/** Index progress for the settings card. */
export async function getLyricsIndexProgress(): Promise<{ indexed: number; total: number }> {
  const db = getDb();
  return db ? countLyricIndex(db) : { indexed: 0, total: 0 };
}

let teardown: (() => void) | null = null;

/**
 * Starts a pass now and again whenever something that gates it flips on (sync finished,
 * server reachable, offline mode off, setting enabled). Idempotent. Called from boot, not
 * at module scope, so importing this file in a test has no side effect.
 */
export function startLyricsIndexer(): () => void {
  if (teardown) return teardown;
  const kick = (): void => {
    if (mayRun()) void runLyricsIndexPass();
  };
  const unsubs = [
    syncStatusStore.subscribe((s, prev) => {
      if (s.songSyncComplete && !prev.songSyncComplete) kick();
    }),
    connectivityStore.subscribe((s, prev) => {
      if (s.isServerReachable && s.hasConnection && !(prev.isServerReachable && prev.hasConnection)) kick();
    }),
    offlineModeStore.subscribe((s, prev) => {
      if (!s.offlineMode && prev.offlineMode) kick();
    }),
    lyricsIndexStore.subscribe((s, prev) => {
      if (s.enabled && !prev.enabled) kick();
    }),
  ];
  teardown = () => {
    unsubs.forEach((u) => u());
    teardown = null;
  };
  kick();
  return teardown;
}
