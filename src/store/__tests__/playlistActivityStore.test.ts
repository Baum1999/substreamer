jest.mock('../persistence/kvStorage', () => require('../persistence/__mocks__/kvStorage'));

import {
  playlistActivityStore,
  recentPlaylistAdd,
  RECENT_ADD_WINDOW_MS,
  sortPlaylistsByRecent,
} from '../playlistActivityStore';

beforeEach(() => {
  playlistActivityStore.setState({ lastUsedAt: {}, lastAdded: null });
});

describe('playlistActivityStore', () => {
  it('markUsed stamps the playlist without touching the recent add', () => {
    playlistActivityStore.getState().markUsed('p1');
    const s = playlistActivityStore.getState();
    expect(s.lastUsedAt.p1).toEqual(expect.any(Number));
    expect(s.lastAdded).toBeNull();
  });

  it('markAdded stamps the playlist AND records it as the recent add', () => {
    playlistActivityStore.getState().markAdded('p1', 'Mix');
    const s = playlistActivityStore.getState();
    expect(s.lastAdded).toEqual({ id: 'p1', name: 'Mix', at: s.lastUsedAt.p1 });
  });
});

describe('recentPlaylistAdd', () => {
  const add = { id: 'p1', name: 'Mix', at: 1_000_000 };

  it('returns the add inside the window', () => {
    expect(recentPlaylistAdd(add, add.at + RECENT_ADD_WINDOW_MS - 1)).toBe(add);
  });

  it('returns null once the window has passed, or with no add', () => {
    expect(recentPlaylistAdd(add, add.at + RECENT_ADD_WINDOW_MS)).toBeNull();
    expect(recentPlaylistAdd(null)).toBeNull();
  });
});

describe('sortPlaylistsByRecent', () => {
  const rows = [
    { id: 'a', changed: 100 },
    { id: 'b', changed: 300 },
    { id: 'c', changed: 200 },
    { id: 'd', changed: null },
  ];

  it('orders by server `changed`, newest first, unknown last', () => {
    expect(sortPlaylistsByRecent(rows, {}).map((r) => r.id)).toEqual(['b', 'c', 'a', 'd']);
  });

  it('a local play newer than every change moves the playlist to the top', () => {
    expect(sortPlaylistsByRecent(rows, { d: 400 }).map((r) => r.id)).toEqual(['d', 'b', 'c', 'a']);
  });

  it('an older local play does not demote a newer server change', () => {
    expect(sortPlaylistsByRecent(rows, { b: 50 }).map((r) => r.id)).toEqual(['b', 'c', 'a', 'd']);
  });

  it('keeps the input order for ties and does not mutate the input', () => {
    const tied = [
      { id: 'y', changed: null },
      { id: 'x', changed: null },
    ];
    const sorted = sortPlaylistsByRecent(tied, {});
    expect(sorted.map((r) => r.id)).toEqual(['y', 'x']);
    expect(sorted).not.toBe(tied);
  });
});
