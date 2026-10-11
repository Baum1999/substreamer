import i18n from '../i18n/i18n';
import { syncCachedItemTracks } from './musicCacheService';
import { addToPlaylist, getAlbum } from './subsonicService';
import { fetchPlaylistDetail } from './detailFetchService';
import { refreshPlaylistLibrary } from './normalizedLibrarySync';
import { type AddToPlaylistTarget } from '../store/addToPlaylistStore';
import { musicCacheStore } from '../store/musicCacheStore';
import { playlistActivityStore } from '../store/playlistActivityStore';
import { runWithOverlay } from '../store/processingOverlayStore';

/**
 * Resolve the song IDs to add from a target.
 * For songs this is immediate; for albums we fetch the full track list.
 */
export async function resolveSongIds(target: AddToPlaylistTarget): Promise<string[] | null> {
  if (target.type === 'song') return [target.item.id];
  if (target.type === 'queue') {
    if (target.songs.length === 0) return null;
    return target.songs.map((s) => s.id);
  }
  const full = await getAlbum(target.item.id);
  if (!full?.song?.length) return null;
  return full.song.map((s) => s.id);
}

/** Add a target's songs to an existing playlist behind the processing overlay, and record
 *  the playlist as the most recent add target. */
export async function addTargetToPlaylist(
  target: AddToPlaylistTarget,
  playlist: { id: string; name: string },
): Promise<void> {
  await runWithOverlay(
    async () => {
      const songIds = await resolveSongIds(target);
      if (!songIds) throw new Error('Could not resolve songs');

      const success = await addToPlaylist(playlist.id, songIds);
      if (!success) throw new Error('API returned false');

      playlistActivityStore.getState().markAdded(playlist.id, playlist.name);

      // Only downloaded playlists need a re-fetch here — to re-sync the on-disk
      // tracks with the added songs. Non-downloaded playlists re-fetch lazily when
      // their detail screen next opens (local-first).
      if (playlist.id in musicCacheStore.getState().cachedItems) {
        const updated = await fetchPlaylistDetail(playlist.id, { force: true });
        if (updated) syncCachedItemTracks(playlist.id, updated.entry ?? []);
      }

      void refreshPlaylistLibrary();
    },
    {
      loading: i18n.t('adding'),
      success: i18n.t('addedToPlaylist'),
      error: i18n.t('failedToAddToPlaylist'),
    },
  );
}
