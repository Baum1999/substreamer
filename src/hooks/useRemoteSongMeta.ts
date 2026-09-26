/**
 * Remote-Song-Metadaten für die Live-Sync-Session-Ansicht: Das Relay
 * transportiert nur trackIds — jede Seite holt sich Titel/Artist/Cover selbst
 * von ihrem Server (gleiches Muster wie resumeRemoteSession im Service).
 */

import { useEffect, useState } from 'react';

import { getApi } from '../services/subsonicService';
import type { Child } from '../services/subsonicService';

const CHUNK_SIZE = 8;

/** Modul-Cache: trackId → Child; null = angefragt, aber nicht in der Bibliothek. */
const songCache = new Map<string, Child | null>();
const inFlight = new Set<string>();

function snapshot(ids: string[]): Record<string, Child | null> {
  const out: Record<string, Child | null> = {};
  for (const id of ids) {
    if (songCache.has(id)) out[id] = songCache.get(id)!;
  }
  return out;
}

/**
 * Lädt die Metadaten zu den gegebenen trackIds (einmalig pro ID, Modul-weit
 * geteilt) und gibt den aktuell bekannten Stand zurück. Die IDs werden als
 * Join-Key verglichen, nicht als Array-Identität.
 */
export function useRemoteSongMeta(trackIds: string[]): Record<string, Child | null> {
  const idsKey = trackIds.join('\u0000');
  const [songs, setSongs] = useState<Record<string, Child | null>>(() =>
    snapshot(idsKey ? idsKey.split('\u0000') : []),
  );

  useEffect(() => {
    const ids = idsKey ? idsKey.split('\u0000') : [];
    setSongs(snapshot(ids));
    const missing = ids.filter((id) => !songCache.has(id) && !inFlight.has(id));
    if (missing.length === 0) return;

    let cancelled = false;
    void (async () => {
      for (let i = 0; i < missing.length; i += CHUNK_SIZE) {
        const chunk = missing.slice(i, i + CHUNK_SIZE);
        const api = getApi();
        if (!api) {
          // Offline / nicht eingeloggt — nichts cachen, beim nächsten Effect
          // (z. B. Reconnect) erneut versuchen.
          return;
        }
        chunk.forEach((id) => inFlight.add(id));
        const results = await Promise.allSettled(
          chunk.map(async (id) => {
            const response = await api.getSong({ id });
            return response.status === 'ok' ? response.song : null;
          }),
        );
        chunk.forEach((id) => inFlight.delete(id));
        if (cancelled) return;
        results.forEach((result, j) => {
          songCache.set(chunk[j], result.status === 'fulfilled' ? result.value : null);
        });
        setSongs(snapshot(ids));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [idsKey]);

  return songs;
}
