jest.mock('../subsonicService');
jest.mock('../../store/persistence/kvStorage', () => require('../../store/persistence/__mocks__/kvStorage'));
jest.mock('../imageCacheService', () => ({
  getCachedImageUri: jest.fn(),
  cacheAllSizes: jest.fn(),
}));

import type { Child } from 'subsonic-api';

import { getDb } from '../../store/persistence/db';
import { ensureNormalizedSchema } from '../../db/createNormalizedTables';
import { upsertSongs } from '../../db/repository/songs';
import { searchFullLibraryScored } from '../searchService';

const db = () => getDb()!;
const song = (id: string, title: string, artist: string): Child => ({
  id,
  title,
  artist,
  isDir: false,
});

const LIBRARY: Child[] = [
  song('1', 'Bohemian Rhapsody', 'Queen'),
  song('2', 'Stairway to Heaven', 'Led Zeppelin'),
  song('3', 'Creep', 'Radiohead'),
  song('4', 'Wish You Were Here', 'Pink Floyd'),
  song('5', 'Smoke on the Water', 'Deep Purple'),
  song('6', 'Wonderwall', 'Oasis'),
  song('7', 'Hotel California', 'Eagles'),
  song('8', 'Imagine', 'John Lennon'),
  song('9', 'Yesterday', 'The Beatles'),
  song('10', 'Like a Rolling Stone', 'Bob Dylan'),
  song('11', 'Smells Like Teen Spirit', 'Nirvana'),
  song('12', 'Enter Sandman', 'Metallica'),
  song('13', 'Hey Jude', 'The Beatles'),
  song('14', 'Paranoid Android', 'Radiohead'),
];

beforeAll(async () => {
  await ensureNormalizedSchema(db());
  await upsertSongs(db(), LIBRARY);
});

// [query typed with a mistake, id of the song that must come back in the top 3]
const CASES: Array<[string, string]> = [
  ['bohemian rapsody', '1'], // dropped letter
  ['bhoemian rhapsody', '1'], // transposition
  ['stairway to heven', '2'], // vowel swap
  ['radiohed', '3'], // artist, dropped letter
  ['fink floyd', '4'], // wrong first letter
  ['smoke on the watter', '5'], // doubled letter
  ['wonderwal', '6'], // dropped last letter
  ['hotle california', '7'], // transposition
  ['yestarday', '9'], // vowel swap
  ['lik a rolling stone', '10'], // dropped letter in a short word
  ['nirvanna', '11'], // artist, doubled letter
  ['metalica', '12'], // artist, doubled letter missing
  ['paranoyd android', '14'], // vowel swap
  ['crep', '3'], // short title, vowel dropped
  ['hey jud', '13'], // truncated last word
  ['beatels', '9'], // artist transposition
];

describe('typo tolerance of the full-library search', () => {
  it.each(CASES)('"%s" finds song %s in the top 3', async (query, expectedId) => {
    const { results } = await searchFullLibraryScored(query);
    const ids = results.songs.slice(0, 3).map((s) => s.id);
    expect(ids).toContain(expectedId);
  });
});
