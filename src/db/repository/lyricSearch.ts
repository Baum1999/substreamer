/**
 * The lyrics search index (`lyric_search`): write-side normalization, the whole-word /
 * prefix candidate query, and the bookkeeping the background indexer needs.
 *
 * Matching is deliberately simple: `norm_text` is the normalized lyric body padded with a
 * space on each side, so a token matches as a WHOLE word via `LIKE '% tok %'` (the last
 * token as a prefix, so results appear while typing). Typo tolerance is at phrase level —
 * a longer query only needs most of its words to hit (see {@link requiredHits}) — not
 * inside a word; the index holds no phonetic keys.
 */
import type { BatchCommand, InternalDb } from '../client';
import { normalize } from '../../services/searchMatch';
import { SONG_LIST_COLS, hydrateSongRows, type SongListRow } from './songs';

/** Shorter tokens ("a", "in", "to") match nearly every song and carry no signal. */
const MIN_TOKEN_LENGTH = 3;
const RESULT_LIMIT = 50;

/** Normalized, space-padded lyric body; '' for no lines (the "asked, none" marker). */
export function normalizeLyricText(lines: readonly string[]): string {
  const body = normalize(lines.join(' '));
  return body ? ` ${body} ` : '';
}

/** Upsert command for one song's index row — joins the caller's atomic batch. */
export function lyricIndexCommand(songId: string, lines: readonly string[]): BatchCommand {
  return [
    `INSERT INTO lyric_search (song_id, norm_text) VALUES (?, ?)
       ON CONFLICT(song_id) DO UPDATE SET norm_text = excluded.norm_text;`,
    [songId, normalizeLyricText(lines)],
  ];
}

/** How many distinct query words must appear: all of one or two, else 60% rounded up. */
function requiredHits(n: number): number {
  return n <= 2 ? n : Math.ceil(n * 0.6);
}

const escapeLike = (s: string): string => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * Song ids whose lyrics contain the query words, best first: more words hit, then the
 * words appearing as one phrase, then the shorter lyric. Only songs present in `songs`
 * are returned — a lyric row for a track outside the library has nothing to show.
 * Best-effort like the other search reads: an error yields no ids.
 */
export async function searchLyrics(db: InternalDb, tokens: readonly string[]): Promise<string[]> {
  const words = [...new Set(tokens.filter((t) => t.length >= MIN_TOKEN_LENGTH))];
  if (words.length === 0) return [];
  const last = words.length - 1;
  const patterns = words.map((w, i) => `% ${escapeLike(w)}${i === last ? '' : ' '}%`);
  const phrase = `% ${escapeLike(words.join(' '))}%`;
  const hit = (): string => "(l.norm_text LIKE ? ESCAPE '\\')";
  try {
    const rows = await db.getAllAsync<{ song_id: string }>(
      `SELECT song_id FROM (
         SELECT l.song_id AS song_id, length(l.norm_text) AS len,
                ${words.map(hit).join(' + ')} AS hits,
                ${hit()} AS phrase
           FROM lyric_search l JOIN songs s ON s.id = l.song_id
          WHERE l.norm_text <> ''
       )
       WHERE hits >= ?
       ORDER BY hits DESC, phrase DESC, len, song_id
       LIMIT ${RESULT_LIMIT}`,
      [...patterns, phrase, requiredHits(words.length)],
    );
    return rows.map((r) => r.song_id);
  } catch {
    return [];
  }
}

export interface SongToIndex {
  id: string;
  title: string | null;
  artist: string | null;
}

/** Library songs the indexer has not asked the server about yet. Title + artist ride
 *  along because the classic `getLyrics` fallback looks lyrics up by them. */
export async function listSongsToIndex(
  db: InternalDb,
  limit: number,
  skipIds: readonly string[] = [],
): Promise<SongToIndex[]> {
  const skip = skipIds.length ? `AND s.id NOT IN (${skipIds.map(() => '?').join(',')})` : '';
  return db.getAllAsync<SongToIndex>(
    `SELECT s.id AS id, s.title AS title, s.artist AS artist FROM songs s
      WHERE NOT EXISTS (SELECT 1 FROM lyric_search l WHERE l.song_id = s.id) ${skip}
      ORDER BY s.id LIMIT ?`,
    [...skipIds, limit],
  );
}

/** Index progress: songs asked about (with or without lyrics) vs songs in the library. */
export async function countLyricIndex(db: InternalDb): Promise<{ indexed: number; total: number }> {
  const row = await db.getFirstAsync<{ indexed: number; total: number }>(
    `SELECT (SELECT COUNT(*) FROM lyric_search l WHERE EXISTS (SELECT 1 FROM songs s WHERE s.id = l.song_id)) AS indexed,
            (SELECT COUNT(*) FROM songs) AS total`,
  );
  return { indexed: row?.indexed ?? 0, total: row?.total ?? 0 };
}

/** Song rows for `ids`, in the order given (ids not in the library are dropped). */
export async function listSongsByIds(db: InternalDb, ids: readonly string[]): Promise<SongListRow[]> {
  if (ids.length === 0) return [];
  const rows = await db.getAllAsync<SongListRow>(
    `SELECT ${SONG_LIST_COLS} FROM songs WHERE id IN (${ids.map(() => '?').join(',')})`,
    [...ids],
  );
  await hydrateSongRows(db, rows);
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}
