import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { PlaylistListView, type PlaylistLayout } from '../components/PlaylistListView';
import { useFetchOnHydrated } from '../hooks/useFetchOnHydrated';
import { onPullToRefresh } from '../services/dataSyncService';
import {
  countPlaylists,
  listAllPlaylistRows,
  playlistListRowToPlaylist,
  type PlaylistListRow,
} from '../db/repository/playlists';
import { listDownloadedPlaylists } from '../db/repository/downloads';
import { getDb } from '../store/persistence/db';
import { musicCacheStore } from '../store/musicCacheStore';
import { offlineModeStore } from '../store/offlineModeStore';
import { playlistActivityStore, sortPlaylistsByRecent } from '../store/playlistActivityStore';
import { refreshPlaylistLibrary } from '../services/normalizedLibrarySync';
import { syncStatusStore } from '../store/syncStatusStore';
import { type IoniconsName } from '../utils/iconNames';

interface EmptyProps {
  emptyIcon?: IoniconsName;
  emptyMessage?: string;
  emptySubtitle?: string;
}

/** Most recently played or changed first — re-sorts live as playback marks a playlist. */
function useRecentOrder(rows: PlaylistListRow[]): PlaylistListRow[] {
  const lastUsedAt = playlistActivityStore((s) => s.lastUsedAt);
  return useMemo(() => sortPlaylistsByRecent(rows, lastUsedAt), [rows, lastUsedAt]);
}

/**
 * Main playlist browse — reads every row of the normalized `playlists` table. Playlists
 * fetch on demand (`refreshPlaylistLibrary`); on a fresh library the table is empty on
 * first browse, so we trigger the fetch and reload when it lands (via the store's
 * `lastFetchedAt`).
 */
function LibraryPlaylistList({
  layout,
  contentInsetTop,
  emptyProps,
}: {
  layout: PlaylistLayout;
  contentInsetTop: number;
  emptyProps: EmptyProps;
}) {
  const [rows, setRows] = useState<PlaylistListRow[]>([]);
  const [initialLoading, setInitialLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const sorted = useRecentOrder(rows);

  const loadAll = useCallback(async () => {
    try {
      const db = getDb();
      if (!db) return;
      setRows(await listAllPlaylistRows(db));
    } finally {
      setInitialLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // Fetch-on-browse (once, post-hydration): if the normalized table is empty and
  // nothing is in flight, pull playlists from the server (which dual-writes normalized
  // + bumps lastFetchedAt → the reload effect below repaints the list).
  useFetchOnHydrated(syncStatusStore, () => {
    void (async () => {
      const db = getDb();
      if (db && !syncStatusStore.getState().playlistLibraryLoading && (await countPlaylists(db)) === 0) {
        void refreshPlaylistLibrary();
      }
    })();
  });

  // Reload when a fetch lands. Skip the initial (persisted) value so this only fires on
  // a genuine post-mount fetch completion.
  const lastFetchedAt = syncStatusStore((s) => s.playlistLibraryLastFetchedAt);
  const fetchLoading = syncStatusStore((s) => s.playlistLibraryLoading);
  const seenFetchRef = useRef(lastFetchedAt);
  useEffect(() => {
    if (lastFetchedAt === seenFetchRef.current) return;
    seenFetchRef.current = lastFetchedAt;
    void loadAll();
  }, [lastFetchedAt, loadAll]);

  // Spinner (not empty placeholder) until we have a DEFINITIVE result: the first
  // read, a fetch in flight, or a library never fetched yet.
  const showLoading =
    initialLoading || (rows.length === 0 && (fetchLoading || lastFetchedAt == null));

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await onPullToRefresh('playlists');
      await loadAll();
    } finally {
      setRefreshing(false);
    }
  }, [loadAll]);

  return (
    <PlaylistListView
      items={sorted}
      toPlaylist={playlistListRowToPlaylist}
      layout={layout}
      loading={showLoading}
      onRefresh={handleRefresh}
      refreshing={refreshing}
      scrollToTopTrigger="library"
      contentInsetTop={contentInsetTop}
      {...emptyProps}
    />
  );
}

/** Downloaded filter reads the BOUNDED download tables straight from SQL
 *  (`cached_items` ⋈ `cached_playlists`, never-reaped and offline-safe), not the
 *  library, in the same recency order. No partial gate: playlists download atomically. */
function FilteredPlaylistList({
  layout,
  contentInsetTop,
  emptyProps,
}: {
  layout: PlaylistLayout;
  contentInsetTop: number;
  emptyProps: EmptyProps;
}) {
  // `revision` is the download tables' change signal: SQL has no Zustand subscription, so
  // without it a download completing under the user leaves this list silently stale.
  const revision = musicCacheStore((s) => s.revision);

  const [rows, setRows] = useState<PlaylistListRow[]>([]);
  const [loadedRevision, setLoadedRevision] = useState<number | null>(null);
  const sorted = useRecentOrder(rows);
  // DERIVED, not seeded — see the note in `album-library-list.tsx`. The read is
  // asynchronous, so a mount-time seed leaves one empty-and-not-loading frame that
  // flashes the "no playlists" placeholder.
  const loading = loadedRevision !== revision;
  useEffect(() => {
    let alive = true;
    void (async () => {
      const db = getDb();
      const list = db ? await listDownloadedPlaylists(db) : [];
      if (alive) {
        setRows(list);
        setLoadedRevision(revision);
      }
    })();
    return () => {
      alive = false;
    };
  }, [revision]);

  const [refreshing, setRefreshing] = useState(false);
  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await onPullToRefresh('playlists');
    } finally {
      setRefreshing(false);
    }
  }, []);

  return (
    <PlaylistListView
      items={sorted}
      toPlaylist={playlistListRowToPlaylist}
      layout={layout}
      loading={loading}
      onRefresh={handleRefresh}
      refreshing={refreshing}
      scrollToTopTrigger="downloaded"
      contentInsetTop={contentInsetTop}
      {...emptyProps}
    />
  );
}

export function PlaylistListScreen({
  layout = 'list',
  downloadedOnly = false,
  contentInsetTop = 0,
}: {
  layout?: PlaylistLayout;
  downloadedOnly?: boolean;
  contentInsetTop?: number;
}) {
  const { t } = useTranslation();
  const offlineMode = offlineModeStore((s) => s.offlineMode);

  // Three states, most specific first. Offline keeps its own copy (it explains the mode,
  // not the chip); the Downloaded chip on its own says the filter emptied the list; with
  // no filter the list view's "No playlists / from your server" copy is correct.
  const emptyProps: EmptyProps = offlineMode
    ? {
        emptyIcon: 'cloud-offline-outline',
        emptyMessage: t('noDownloadedPlaylists'),
        emptySubtitle: t('noDownloadedPlaylistsSubtitle'),
      }
    : downloadedOnly
      ? {
          emptyMessage: t('noMatchesForFilters'),
          emptySubtitle: t('tryAdjustingFilters'),
        }
      : {};

  return (
    <View style={styles.container}>
      {downloadedOnly ? (
        <FilteredPlaylistList
          layout={layout}
          contentInsetTop={contentInsetTop}
          emptyProps={emptyProps}
        />
      ) : (
        <LibraryPlaylistList
          layout={layout}
          contentInsetTop={contentInsetTop}
          emptyProps={emptyProps}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
});
