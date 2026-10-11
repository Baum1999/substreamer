import type { Child } from 'subsonic-api';

import { getDb } from '../../../store/persistence/db';
import { ensureNormalizedSchema } from '../../createNormalizedTables';
import { upsertSongs } from '../songs';
import {
  countLyricIndex,
  listSongsByIds,
  listSongsToIndex,
  lyricIndexCommand,
  normalizeLyricText,
  searchLyrics,
} from '../lyricSearch';

const db = () => getDb()!;
const song = (id: string, title: string): Child => ({ id, title, isDir: false });

const index = (songId: string, lines: string[]) => db().runAtomicBatchAsync([lyricIndexCommand(songId, lines)]);

beforeAll(() => ensureNormalizedSchema(db()));
beforeEach(() => {
  db().runSync('DELETE FROM lyric_search');
  db().runSync('DELETE FROM songs');
});

describe('normalizeLyricText', () => {
  it('folds accents + case, drops [Chorus]-style markers and punctuation, pads with spaces', () => {
    expect(normalizeLyricText(['[Chorus]', "Don't stop, Café!", ''])).toBe(' dont stop cafe ');
  });

  it('is the checked-but-empty marker for no lines', () => {
    expect(normalizeLyricText([])).toBe('');
  });
});

describe('searchLyrics', () => {
  beforeEach(async () => {
    await upsertSongs(db(), [song('s1', 'One'), song('s2', 'Two'), song('s3', 'Three')]);
    await index('s1', ['Is this the real life', 'Is this just fantasy']);
    await index('s2', ['Caught in a landslide', 'No escape from reality']);
    await index('s3', ['Hello darkness my old friend']);
  });

  it('finds a song by an exact phrase', async () => {
    expect(await searchLyrics(db(), ['real', 'life'])).toEqual(['s1']);
  });

  it('matches whole words for every token but the last', async () => {
    // "rea" is not a word of "is this the real life", and it is not the last token
    expect(await searchLyrics(db(), ['rea', 'life'])).toEqual([]);
    // as the LAST token it is a prefix, so "real" also finds "reality"
    expect((await searchLyrics(db(), ['real'])).sort()).toEqual(['s1', 's2']);
  });

  it('treats the last token as a prefix so results appear while typing', async () => {
    expect((await searchLyrics(db(), ['no', 'escap'])).sort()).toEqual(['s2']);
  });

  it('tolerates one wrong word in a longer phrase', async () => {
    // "landslyde" matches nothing; "caught" and "escape" are 2 of 3 words, enough
    expect(await searchLyrics(db(), ['caught', 'landslyde', 'escape'])).toEqual(['s2']);
  });

  it('requires every token for one- and two-token queries', async () => {
    expect(await searchLyrics(db(), ['real', 'darkness'])).toEqual([]);
  });

  it('ranks a full phrase above a scattered match', async () => {
    await index('s3', ['life is real', 'the real thing', 'not like life']);
    const ids = await searchLyrics(db(), ['real', 'life', 'fantasy']);
    expect(ids[0]).toBe('s1');
  });

  it('ignores songs that were checked but have no lyrics', async () => {
    await index('s1', []);
    expect(await searchLyrics(db(), ['real', 'life'])).toEqual([]);
  });

  it('returns nothing for no tokens', async () => {
    expect(await searchLyrics(db(), [])).toEqual([]);
  });

  it('drops rows whose song is not in the library', async () => {
    await index('ghost', ['real life ghost']);
    expect(await searchLyrics(db(), ['ghost'])).toEqual([]);
  });

  it('survives a LIKE wildcard in the query', async () => {
    expect(await searchLyrics(db(), ['100%'])).toEqual([]);
  });
});

describe('index bookkeeping', () => {
  beforeEach(() => upsertSongs(db(), [song('a', 'A'), song('b', 'B'), song('c', 'C')]));

  it('lists library songs that have no index row yet', async () => {
    await index('b', ['x']);
    expect((await listSongsToIndex(db(), 10)).map((r) => r.id)).toEqual(['a', 'c']);
  });

  it('skips ids already tried this pass and carries title for the classic lookup', async () => {
    expect(await listSongsToIndex(db(), 10, ['a'])).toEqual([
      { id: 'b', title: 'B', artist: null },
      { id: 'c', title: 'C', artist: null },
    ]);
  });

  it('respects the limit', async () => {
    expect(await listSongsToIndex(db(), 2)).toHaveLength(2);
  });

  it('counts indexed vs total library songs', async () => {
    await index('a', ['x']);
    await index('b', []);
    expect(await countLyricIndex(db())).toEqual({ indexed: 2, total: 3 });
  });

  it('rewrites an existing row instead of duplicating it', async () => {
    await index('a', ['first']);
    await index('a', ['second']);
    const rows = db().getAllSync<{ norm_text: string }>("SELECT norm_text FROM lyric_search WHERE song_id='a'");
    expect(rows).toEqual([{ norm_text: ' second ' }]);
  });
});

describe('listSongsByIds', () => {
  it('returns rows in the requested order and drops unknown ids', async () => {
    await upsertSongs(db(), [song('x', 'X'), song('y', 'Y'), song('z', 'Z')]);
    expect((await listSongsByIds(db(), ['z', 'nope', 'x'])).map((r) => r.id)).toEqual(['z', 'x']);
  });

  it('returns [] for no ids', async () => {
    expect(await listSongsByIds(db(), [])).toEqual([]);
  });
});
