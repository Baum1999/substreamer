jest.mock('../subsonicService', () => ({
  __esModule: true,
  getLyricsForTrack: jest.fn(),
}));
jest.mock('@react-native-community/netinfo', () => ({
  __esModule: true,
  default: { fetch: jest.fn() },
}));
jest.mock('../../utils/withTimeout', () => ({
  withTimeout: jest.fn(jest.requireActual('../../utils/withTimeout').withTimeout),
}));
jest.mock('../../store/persistence/kvStorage', () => require('../../store/persistence/__mocks__/kvStorage'));

import NetInfo from '@react-native-community/netinfo';
import type { Child } from 'subsonic-api';

import { getLyricsForTrack, type LyricsData } from '../subsonicService';
import { getLyricsIndexProgress, runLyricsIndexPass, startLyricsIndexer } from '../lyricsIndexService';
import { ensureNormalizedSchema } from '../../db/createNormalizedTables';
import { upsertSongs } from '../../db/repository/songs';
import { connectivityStore } from '../../store/connectivityStore';
import { lyricsIndexStore } from '../../store/lyricsIndexStore';
import { offlineModeStore } from '../../store/offlineModeStore';
import { __setDbForTests, getDb } from '../../store/persistence/db';
import { syncStatusStore } from '../../store/syncStatusStore';
import { withTimeout } from '../../utils/withTimeout';

const db = () => getDb()!;
const mockLyrics = getLyricsForTrack as jest.MockedFunction<typeof getLyricsForTrack>;
const mockNetInfo = NetInfo.fetch as jest.Mock;
const mockWithTimeout = withTimeout as jest.Mock;
const song = (id: string): Child => ({ id, title: `Title ${id}`, artist: 'Artist', isDir: false });
const lyrics = (text: string): LyricsData => ({
  synced: false,
  lines: [{ startMs: 0, text }],
  offsetMs: 0,
  source: 'classic',
});
const indexText = (id: string): string | undefined =>
  db().getFirstSync<{ norm_text: string }>('SELECT norm_text FROM lyric_search WHERE song_id = ?', [id])?.norm_text;

beforeAll(() => ensureNormalizedSchema(db()));
beforeEach(async () => {
  jest.clearAllMocks();
  for (const t of ['lyric_search', 'lyrics', 'songs']) db().runSync(`DELETE FROM ${t}`);
  lyricsIndexStore.setState({ enabled: true });
  offlineModeStore.setState({ offlineMode: false });
  connectivityStore.setState({ hasConnection: true, isServerReachable: true });
  syncStatusStore.setState({ songSyncComplete: true });
  mockNetInfo.mockResolvedValue({ type: 'wifi' });
  await upsertSongs(db(), [song('a'), song('b'), song('c'), song('d')]);
});

describe('runLyricsIndexPass', () => {
  it('stores lyrics and an empty marker for songs the server has none for', async () => {
    mockLyrics.mockImplementation(async (id) => (id === 'b' ? null : lyrics(`words of ${id}`)));

    await runLyricsIndexPass();

    expect(indexText('a')).toBe(' words of a ');
    expect(indexText('b')).toBe('');
    expect(await getLyricsIndexProgress()).toEqual({ indexed: 4, total: 4 });
    // the classic fallback needs artist + title
    expect(mockLyrics).toHaveBeenCalledWith('a', 'Artist', 'Title a');
  });

  it('does not ask again for songs already indexed', async () => {
    mockLyrics.mockResolvedValue(lyrics('x'));
    await runLyricsIndexPass();
    mockLyrics.mockClear();

    await runLyricsIndexPass();

    expect(mockLyrics).not.toHaveBeenCalled();
  });

  it.each([
    ['disabled', () => lyricsIndexStore.setState({ enabled: false })],
    ['offline mode', () => offlineModeStore.setState({ offlineMode: true })],
    ['server unreachable', () => connectivityStore.setState({ isServerReachable: false })],
    ['song sync unfinished', () => syncStatusStore.setState({ songSyncComplete: false })],
  ])('does nothing while %s', async (_name, block) => {
    block();
    await runLyricsIndexPass();
    expect(mockLyrics).not.toHaveBeenCalled();
  });

  it('does nothing on a cellular connection', async () => {
    mockNetInfo.mockResolvedValue({ type: 'cellular' });
    await runLyricsIndexPass();
    expect(mockLyrics).not.toHaveBeenCalled();
  });

  it('leaves a song unindexed when the request throws, and moves on', async () => {
    mockLyrics.mockImplementation(async (id) => {
      if (id === 'a') throw new Error('boom');
      return lyrics(`words of ${id}`);
    });

    await runLyricsIndexPass();

    expect(indexText('a')).toBeUndefined();
    expect(indexText('b')).toBe(' words of b ');
    // 'a' was tried once, not retried in a loop within the pass
    expect(mockLyrics.mock.calls.filter(([id]) => id === 'a')).toHaveLength(1);
  });

  it('gives up after five failures in a row', async () => {
    await upsertSongs(db(), ['e', 'f', 'g', 'h', 'i', 'j'].map(song));
    mockLyrics.mockRejectedValue(new Error('down'));

    await runLyricsIndexPass();

    // batches of 3: the pass stops after the batch that reaches 5 consecutive failures
    expect(mockLyrics).toHaveBeenCalledTimes(6);
  });

  it('runs one pass at a time', async () => {
    mockLyrics.mockResolvedValue(lyrics('x'));
    await Promise.all([runLyricsIndexPass(), runLyricsIndexPass()]);
    expect(mockLyrics).toHaveBeenCalledTimes(4);
  });
});

describe('startLyricsIndexer', () => {
  it('starts a pass when the song sync finishes, and tears down cleanly', async () => {
    mockLyrics.mockResolvedValue(lyrics('x'));
    syncStatusStore.setState({ songSyncComplete: false });
    const stop = startLyricsIndexer();
    expect(startLyricsIndexer()).toBe(stop); // idempotent
    expect(mockLyrics).not.toHaveBeenCalled();

    syncStatusStore.setState({ songSyncComplete: true });
    await new Promise((r) => setTimeout(r, 50));
    expect(mockLyrics).toHaveBeenCalled();

    stop();
  });

  it.each([
    ['the server becomes reachable', () => connectivityStore.setState({ isServerReachable: true }), { isServerReachable: false }],
    ['offline mode is switched off', () => offlineModeStore.setState({ offlineMode: false }), { offlineMode: true }],
    ['the setting is switched on', () => lyricsIndexStore.getState().setEnabled(true), { enabled: false }],
  ])('starts a pass when %s', async (_name, flip, before) => {
    mockLyrics.mockResolvedValue(lyrics('x'));
    // Everything that gates the pass is open except the one thing about to flip.
    if ('isServerReachable' in before) connectivityStore.setState(before);
    if ('offlineMode' in before) offlineModeStore.setState(before);
    if ('enabled' in before) lyricsIndexStore.setState(before);
    const stop = startLyricsIndexer();
    expect(mockLyrics).not.toHaveBeenCalled();

    flip();
    await new Promise((r) => setTimeout(r, 50));

    expect(mockLyrics).toHaveBeenCalled();
    stop();
  });

  it('does not start a pass while the gate is shut', async () => {
    lyricsIndexStore.setState({ enabled: false });
    const stop = startLyricsIndexer();
    syncStatusStore.setState({ songSyncComplete: false });
    syncStatusStore.setState({ songSyncComplete: true });
    await new Promise((r) => setTimeout(r, 50));
    expect(mockLyrics).not.toHaveBeenCalled();
    stop();
  });
});

describe('without a database', () => {
  const real = getDb();
  afterEach(() => __setDbForTests(real));

  it('reports zero progress and indexes nothing', async () => {
    __setDbForTests(null);
    expect(await getLyricsIndexProgress()).toEqual({ indexed: 0, total: 0 });
    await runLyricsIndexPass();
    expect(mockLyrics).not.toHaveBeenCalled();
  });
});

describe('timeouts', () => {
  it('treats a request that never answers as a failure, not as "no lyrics"', async () => {
    mockLyrics.mockResolvedValue(lyrics('x'));
    mockWithTimeout.mockResolvedValueOnce('timeout');

    await runLyricsIndexPass();

    // 'a' timed out: no marker, so it is retried next pass; the others went through
    expect(indexText('a')).toBeUndefined();
    expect(indexText('b')).toBe(' x ');
  });
});
