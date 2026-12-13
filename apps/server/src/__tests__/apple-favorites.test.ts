import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CanonicalTrack } from '@tunesync/shared';
import { AdapterRegistry, AppleMusicAdapter } from '../adapters/index.js';
import { buildServer } from '../app.js';
import { encryptJson, platformAccounts, playlistSnapshots, syncRules, syncTrackMappings } from '../db/index.js';

const credentials = {
  authMode: 'web_token' as const, developerToken: 'mock', mediaUserToken: 'mock',
  storefront: 'us', preferredLocale: 'en-US',
};
const apple = {
  id: 'apple', platform: 'apple_music' as const, displayName: 'Apple',
  storefront: 'us', authMode: 'web_token', credentials,
};

function mockApple() {
  const playlists = [
    { id: 'p.star', attributes: { name: 'Favorite Songs', canEdit: false, isPublic: false } },
    { id: 'p.mine', attributes: { name: 'Favorite Songs', canEdit: true, isPublic: false } },
    { id: 'p.other', attributes: { name: 'Favorite Songs', canEdit: false, isPublic: true } },
    { id: 'p.unknown', attributes: { name: 'Favorite Songs' } },
  ];
  const flags = new Map<string, boolean>();
  const posts: string[][] = [];
  const unexpected: string[] = [];
  const methods = {
    readError: 0,
    postError: undefined as { id: string; status: number; code: string; applied?: boolean } | undefined,
    read: (id: string) => flags.get(id),
    accept: (ids: string[]) => { for (const id of ids) flags.set(id, true); },
  };
  vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit) => {
    const { pathname, searchParams } = new URL(input);
    const method = init.method ?? 'GET';
    if (method === 'GET' && pathname === '/v1/me/library/songs') return Response.json({ data: [] });
    if (method === 'GET' && pathname === '/v1/me/library/playlists') return Response.json({ data: playlists });
    if (method === 'GET' && pathname.startsWith('/v1/me/library/playlists/')) {
      return Response.json({ data: playlists.filter((p) => pathname.endsWith(`/${p.id}`)) });
    }
    if (method === 'GET' && pathname === '/v1/catalog/us/songs' &&
        searchParams.get('fields[songs]')?.includes('inFavorites') && searchParams.get('relate') === 'library') {
      if (methods.readError) return new Response(null, { status: methods.readError });
      const ids = searchParams.get('ids')!.split(',');
      return Response.json({ data: ids.filter((id) => id !== '999').map((id) => ({
        id, attributes: { inFavorites: methods.read(id) },
      })) });
    }
    if (method === 'POST' && pathname === '/v1/me/favorites' && searchParams.has('ids[songs]')) {
      const ids = searchParams.get('ids[songs]')!.split(',');
      posts.push(ids);
      if (ids.length !== 1) return new Response('Please provide a single (1) id', { status: 400 });
      if (methods.postError && ids[0] === methods.postError.id) {
        const { status, code, applied } = methods.postError;
        if (applied) methods.accept(ids);
        return Response.json({ errors: [{ code, status: String(status) }] }, { status });
      }
      methods.accept(ids);
      return new Response(null, { status: 202 });
    }
    unexpected.push(`${method} ${pathname}`);
    return new Response(null, { status: 403 });
  }));
  return { flags, posts, unexpected, methods };
}

function song(id: string): CanonicalTrack {
  return { platform: 'spotify', trackId: id, title: `Song ${id}`, artists: ['Test Band'], durationMs: 200_000 };
}

async function fixture(mode = 'BIDIRECTIONAL', sourcePlatform: 'spotify' | 'netease' = 'spotify') {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunesync-favorites-'));
  const adapters = new AdapterRegistry();
  const source = adapters.get(sourcePlatform);
  const target = adapters.get('apple_music');
  const { app, syncService, ctx } = await buildServer({ dataDir, enableScheduler: false, adapters });
  const api = mockApple();
  const getSource = vi.spyOn(source, 'getPlaylistTracks').mockResolvedValue([]);
  const getTarget = vi.spyOn(target, 'getPlaylistTracks').mockResolvedValue([]);
  const remove = vi.fn(async () => {});
  source.removeTracks = remove;
  const reverse = vi.spyOn(source, 'addTracks').mockResolvedValue();
  const reverseFind = vi.spyOn(source, 'searchTracks').mockResolvedValue([]);
  const find = vi.spyOn(target, 'searchTracks').mockResolvedValue([]);
  for (const platform of ['apple_music', sourcePlatform]) {
    ctx.db.insert(platformAccounts).values({
      id: platform, platform, displayName: platform, createdAt: 1,
      credentialsEncrypted: encryptJson(platform === 'apple_music' ? credentials : {}, dataDir),
    }).run();
  }
  ctx.db.insert(syncRules).values({
    id: 'rule', name: 'Rule', createdAt: 1, sourceAccountId: sourcePlatform, sourcePlaylistId: 'src',
    targetAccountId: 'apple_music', targetPlaylistId: 'p.star', syncMode: mode, excludeKeywords: 'excluded',
  }).run();
  function seed(id: string, status = 'SYNCED') {
    ctx.db.insert(syncTrackMappings).values({
      id, ruleId: 'rule', sourceTrackKey: `${sourcePlatform}:${id}`, targetTrackKey: `apple_music:${id}`,
      status, lastSyncedAt: 1,
    }).run();
  }
  const statuses = () => Object.fromEntries(ctx.db.select().from(syncTrackMappings).all()
    .map((m) => [m.sourceTrackKey, m.status]));
  const snapshot = () => JSON.parse(ctx.db.select().from(playlistSnapshots).all()
    .find((s) => s.side === 'TARGET')!.trackIdsJson) as string[];
  const close = async () => {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    expect(api.unexpected).toEqual([]);
  };
  return { ...api, app, ctx, syncService, getSource, getTarget, remove, reverse, reverseFind, find, seed, statuses, snapshot, close };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('Apple Music Favorite Songs', () => {
  it('distinguishes editable namesakes and fails closed on ambiguous metadata and deletes', async () => {
    const { unexpected, posts } = mockApple();
    const adapter = new AppleMusicAdapter();
    const playlists = await adapter.listUserPlaylists(apple);
    expect(playlists.filter((p) => p.favoriteSongs).map((p) => p.id)).toEqual(['p.star']);
    expect(await adapter.getPlaylistAccess(apple, 'p.mine')).toBe('editable');
    for (const id of ['p.other', 'p.unknown', 'p.notFound']) {
      await expect(adapter.addTracks(apple, id, ['11'])).rejects.toThrow();
    }
    await expect(adapter.removeTracks(apple, 'p.star', ['11'])).rejects.toThrow(/收藏/);
    expect(posts).toEqual([]);
    expect(unexpected).toEqual([]);
  });

  it('accepts delayed confirmation but never treats 202, omitted flags or missing IDs as success', async () => {
    const { methods, flags, posts, unexpected } = mockApple();
    const adapter = new AppleMusicAdapter();
    flags.set('10', true);
    flags.set('11', false);
    let reads = 0;
    methods.accept = () => {};
    methods.read = (id) => id === '11' ? ++reads > 2 : flags.get(id);
    await adapter.addTracks(apple, 'p.star', ['10', '11', '11']);
    expect(reads).toBe(3);
    await expect(adapter.addTracks(apple, 'p.star', ['12', '999', 'i.local'])).rejects.toThrow(/3 首/);
    expect(posts).toEqual([['11']]);
    expect(unexpected).toEqual([]);
  });

  it.each([
    { status: 404, code: '40400' },
    { status: 500, code: '50001' },
  ])('leaves one song pending after Apple error $code and continues with other favorites', async (error) => {
    const f = await fixture('APPEND_ONLY');
    try {
      f.getSource.mockResolvedValue([song('1'), song('2'), song('3')]);
      for (const id of ['1', '2', '3']) {
        f.seed(id);
        f.flags.set(id, false);
      }
      f.methods.postError = { id: '2', ...error };
      expect(await f.syncService.runSyncRule('rule')).toMatchObject({ status: 'PARTIAL', addedCount: 2 });
      expect(f.statuses()).toEqual({ 'spotify:1': 'SYNCED', 'spotify:2': 'PENDING_FAVORITE', 'spotify:3': 'SYNCED' });
      expect(f.snapshot().sort()).toEqual(['1', '3']);
      f.methods.postError = undefined;
      expect(await f.syncService.runSyncRule('rule')).toMatchObject({ status: 'SUCCESS', addedCount: 1 });
      expect(f.posts).toEqual([['1'], ['2'], ['3'], ['2']]);
    } finally { await f.close(); }
  });

  it('checks ambiguous writes against Apple and still stops on unrelated server errors', async () => {
    const { methods, flags, posts } = mockApple();
    const adapter = new AppleMusicAdapter();
    flags.set('1', false);
    flags.set('2', false);
    flags.set('3', false);
    methods.postError = { id: '1', status: 500, code: '50001', applied: true };
    await adapter.addTracks(apple, 'p.star', ['1']);
    methods.postError = { id: '2', status: 500, code: '50000' };
    await expect(adapter.addTracks(apple, 'p.star', ['1', '2', '3'])).rejects.toThrow(/50000/);
    expect(posts).toEqual([['1'], ['2']]);
  });

  it('preserves confirmed batches if a later batch fails, then resumes without duplicating writes', async () => {
    const f = await fixture('APPEND_ONLY');
    try {
      const ids = Array.from({ length: 61 }, (_, i) => String(i + 1));
      f.getSource.mockResolvedValue(ids.map(song));
      for (const id of ids) {
        f.seed(id, 'PENDING_FAVORITE');
        f.flags.set(id, false);
      }
      f.methods.accept = (batch) => {
        for (const id of batch) f.flags.set(id, true);
        if (f.posts.length === 61) f.methods.readError = 403;
      };
      await expect(f.syncService.runSyncRule('rule')).rejects.toThrow(/403/);
      expect(f.posts.every((post) => post.length === 1)).toBe(true);
      expect(f.posts.flat().sort()).toEqual([...ids].sort());
      expect(Object.values(f.statuses()).filter((s) => s === 'SYNCED')).toHaveLength(60);
      f.methods.readError = 0;
      expect(await f.syncService.runSyncRule('rule')).toMatchObject({ addedCount: 0, status: 'SUCCESS' });
      expect(f.posts).toHaveLength(61);
      expect(f.snapshot()).toHaveLength(61);
    } finally { await f.close(); }
  });

  it.each([
    ['spotify', 'p.star'], ['netease', 'p.star'], ['spotify', 'apple_music:favorite_songs'],
  ] as const)('syncs verified favorites both ways with %s and %s without deleting or looping', async (platform, targetPlaylistId) => {
    const f = await fixture('BIDIRECTIONAL', platform);
    try {
      f.ctx.db.update(syncRules).set({ targetPlaylistId }).run();
      const source = (id: string) => ({ ...song(id), platform });
      const target = (id: string) => ({ ...song(id), platform: 'apple_music' as const });
      f.seed('1');
      f.getSource.mockResolvedValue([source('1')]);
      f.getTarget.mockResolvedValue([target('2'), target('2'), target('3'), target('4')]);
      f.flags.set('1', false);
      f.flags.set('2', true);
      f.flags.set('3', false);
      f.reverseFind.mockResolvedValue([source('2')]);
      for (const side of ['SOURCE', 'TARGET']) {
        f.ctx.db.insert(playlistSnapshots).values({ id: side, ruleId: 'rule', side,
          capturedAt: 1, fingerprint: 'old', trackIdsJson: '["1"]' }).run();
      }
      const preview = await f.syncService.runDryPreview('rule');
      expect(preview.summary.toRemove).toBe(0);
      expect(preview.items.map(i => i.sourceTrack.trackId)).toEqual(['1', '2']);
      expect(f.posts).toEqual([]);
      expect(f.reverse).not.toHaveBeenCalled();
      expect(await f.syncService.runSyncRule('rule')).toMatchObject({ addedCount: 2, removedCount: 0 });
      expect(f.posts).toEqual([['1']]);
      expect(f.reverse).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ platform }), 'src', ['2']);
      expect(f.statuses()).toEqual({ [`${platform}:1`]: 'SYNCED', [`${platform}:2`]: 'SYNCED' });
      f.getSource.mockResolvedValue([source('1'), source('2')]);
      f.getTarget.mockResolvedValue([target('1'), target('2')]);
      expect(await f.syncService.runSyncRule('rule')).toMatchObject({ addedCount: 0, removedCount: 0 });
      expect(f.reverse).toHaveBeenCalledTimes(1);
      expect(f.remove).not.toHaveBeenCalled();
      expect(f.find).not.toHaveBeenCalled();
    } finally { await f.close(); }
  });

  it('retries a rejected reverse favorite without saving a false success', async () => {
    const f = await fixture();
    try {
      f.getTarget.mockResolvedValue([{ ...song('2'), platform: 'apple_music' }]);
      f.flags.set('2', true);
      f.reverseFind.mockResolvedValue([song('2')]);
      f.reverse.mockRejectedValueOnce(new Error('write denied'));
      expect(await f.syncService.runSyncRule('rule')).toMatchObject({ status: 'PARTIAL', addedCount: 0 });
      expect(f.statuses()).toEqual({});
      expect(await f.syncService.runSyncRule('rule')).toMatchObject({ addedCount: 1, removedCount: 0 });
      expect(f.reverse).toHaveBeenCalledTimes(2);
      expect(f.statuses()).toEqual({ 'spotify:2': 'SYNCED' });
    } finally { await f.close(); }
  });

  it.each(['SYNCED', 'IGNORED', 'NEEDS_REVIEW'])('protects %s sources from a second Apple version', async (status) => {
    const f = await fixture();
    try {
      f.seed('1', status);
      f.getTarget.mockResolvedValue([{ ...song('1'), platform: 'apple_music', trackId: '2' }]);
      f.flags.set('1', true);
      f.flags.set('2', true);
      f.reverseFind.mockResolvedValue([song('1')]);
      expect((await f.syncService.runDryPreview('rule')).items).toEqual([]);
      expect(await f.syncService.runSyncRule('rule')).toMatchObject({ addedCount: 0, removedCount: 0 });
      expect(f.reverseFind).toHaveBeenCalled();
      expect(f.reverse).not.toHaveBeenCalled();
      expect(f.ctx.db.select().from(syncTrackMappings).all()).toMatchObject([
        { status, sourceTrackKey: 'spotify:1', targetTrackKey: 'apple_music:1' },
      ]);
    } finally { await f.close(); }
  });

  it('bounds new matches in each direction without losing historical or deferred work', async () => {
    const f = await fixture();
    try {
      const target = (id: string) => ({ ...song(id), platform: 'apple_music' as const });
      f.seed('1');
      f.getSource.mockResolvedValue([song('1'), song('2'), song('3')]);
      f.getTarget.mockResolvedValue([target('4'), target('5')]);
      for (const id of ['1', '2', '3', '4', '5']) f.flags.set(id, Number(id) > 3);
      f.find.mockResolvedValueOnce([target('2')]).mockResolvedValue([target('3')]);
      f.reverseFind.mockResolvedValueOnce([song('4')]).mockResolvedValue([song('5')]);
      const batch = (favoriteBatchSize: number) => f.app.inject({
        method: 'POST', url: '/api/rules/rule/sync', payload: { favoriteBatchSize },
      });
      expect((await batch(0)).statusCode).toBe(400);
      expect((await batch(1)).json()).toMatchObject({ status: 'PARTIAL', addedCount: 2, removedCount: 0 });
      expect(f.posts).toEqual([['2']]);
      expect(f.reverse).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'src', ['4']);
      expect(f.ctx.db.select().from(playlistSnapshots).all()).toEqual([]);
      f.getSource.mockResolvedValue([song('1'), song('2'), song('3'), song('4')]);
      expect(await f.syncService.runSyncRule('rule')).toMatchObject({ addedCount: 3, removedCount: 0 });
      expect(f.posts).toEqual([['2'], ['1'], ['3']]);
      expect(f.reverse).toHaveBeenLastCalledWith(expect.anything(), 'src', ['5']);
      expect(f.snapshot().sort()).toEqual(['1', '2', '3', '4', '5']);
    } finally { await f.close(); }
  });

  it('repairs eligible historical pairs without reverse writes or snapshot-based deletion in mirror mode', async () => {
    const f = await fixture('MIRROR');
    try {
      f.getSource.mockResolvedValue([song('1'), song('2'), song('3'), { ...song('5'), title: 'Excluded' }, song('6')]);
      f.getTarget.mockResolvedValue([{ ...song('9'), platform: 'apple_music' }]);
      for (const id of ['1', '2', '3', '4', '5', '6']) {
        f.seed(id, id === '2' ? 'DEGRADED' : id === '6' ? 'IGNORED' : 'SYNCED');
        if (id !== '3') f.flags.set(id, id === '1');
      }
      for (const side of ['SOURCE', 'TARGET']) {
        f.ctx.db.insert(playlistSnapshots).values({ id: side, ruleId: 'rule', side,
          capturedAt: 1, fingerprint: 'old', trackIdsJson: '["1","2","3","4"]' }).run();
      }
      const preview = await f.syncService.runDryPreview('rule');
      expect(preview.summary.toRemove).toBe(0);
      expect(preview.pendingCount).toBe(2);
      expect(preview.items.map((item) => item.status)).toEqual(['PENDING_FAVORITE_DEGRADED', 'PENDING_FAVORITE']);
      expect(f.statuses()['spotify:2']).toBe('DEGRADED');
      expect(f.posts).toEqual([]);
      const result = await f.syncService.runSyncRule('rule');
      expect(result).toMatchObject({ addedCount: 1, removedCount: 0, status: 'PARTIAL' });
      expect(f.posts).toEqual([['2']]);
      expect(f.statuses()).toEqual({ 'spotify:1': 'SYNCED', 'spotify:2': 'DEGRADED',
        'spotify:3': 'PENDING_FAVORITE', 'spotify:4': 'PENDING_FAVORITE',
        'spotify:5': 'PENDING_FAVORITE', 'spotify:6': 'IGNORED' });
      expect(f.snapshot().sort()).toEqual(['1', '2', '9']);
      expect(f.remove).not.toHaveBeenCalled();
      expect(f.reverse).not.toHaveBeenCalled();
      expect(f.find).not.toHaveBeenCalled();
    } finally { await f.close(); }
  });

  it('confirms a mixed batch per ID and retries duplicate pending pairs even on unchanged sources', async () => {
    const f = await fixture('APPEND_ONLY');
    try {
      f.getSource.mockResolvedValue([song('1'), song('2'), { ...song('2'), trackId: 'alias' }]);
      f.find.mockImplementation(async (_account, query) => [
        { ...song(query.title.endsWith('1') ? '1' : '2'), platform: 'apple_music' },
      ]);
      f.getTarget.mockResolvedValue([{ ...song('2'), platform: 'apple_music' }]);
      f.flags.set('1', false);
      f.flags.set('2', false);
      f.methods.accept = () => { f.flags.set('1', true); };
      expect(await f.syncService.runSyncRule('rule')).toMatchObject({ status: 'PARTIAL', addedCount: 1 });
      expect(f.posts).toEqual([['1'], ['2']]);
      expect(f.statuses()).toEqual({ 'spotify:1': 'SYNCED', 'spotify:2': 'PENDING_FAVORITE',
        'spotify:alias': 'PENDING_FAVORITE' });
      expect(f.snapshot()).toEqual(['1']);
      f.methods.accept = () => { f.flags.set('2', true); };
      expect(await f.syncService.runSyncRule('rule')).toMatchObject({ status: 'SUCCESS', addedCount: 1 });
      expect(new Set(Object.values(f.statuses()))).toEqual(new Set(['SYNCED']));
      expect((await f.syncService.runSyncRule('rule')).addedCount).toBe(0);
      expect(f.posts).toEqual([['1'], ['2'], ['2']]);
    } finally { await f.close(); }
  });

  it('retains a degraded mapping on readback failure and recovers without a second POST', async () => {
    const f = await fixture('MIRROR');
    try {
      f.seed('1', 'DEGRADED');
      f.getSource.mockResolvedValue([song('1')]);
      f.flags.set('1', false);
      f.methods.accept = () => {
        f.flags.set('1', true);
        f.methods.readError = 403;
      };
      await expect(f.syncService.runSyncRule('rule')).rejects.toThrow(/403/);
      expect(f.statuses()).toEqual({ 'spotify:1': 'PENDING_FAVORITE_DEGRADED' });
      f.methods.readError = 0;
      expect(await f.syncService.runSyncRule('rule')).toMatchObject({ addedCount: 0, removedCount: 0 });
      expect(f.statuses()).toEqual({ 'spotify:1': 'DEGRADED' });
      expect(f.posts).toEqual([['1']]);
      expect(f.find).not.toHaveBeenCalled();
    } finally { await f.close(); }
  });

  it('uses current eligible source tracks and verified flags for manual repairs', async () => {
    const f = await fixture();
    try {
      f.getSource.mockResolvedValue([song('1'), song('2'), { ...song('3'), title: 'Excluded' }, song('5')]);
      f.getTarget.mockResolvedValue([{ ...song('2'), platform: 'apple_music' }]);
      for (const id of ['1', '2', '3', '4', '5']) {
        f.seed(id, id === '2' ? 'PENDING_FAVORITE' : 'SYNCED');
        f.flags.set(id, id === '1');
      }
      const result = await f.syncService.resyncMissingTracks('rule', {
        mode: 'restore_mapped', sourceTrackIds: ['1', 'spotify:2', '3', '4'],
      });
      expect(result.restoredCount).toBe(1);
      expect(f.posts).toEqual([['2']]);
      expect(f.statuses()['spotify:2']).toBe('SYNCED');
      expect(f.syncService.isRuleRunning('rule')).toBe(false);
    } finally { await f.close(); }
  });

  it('does not issue a POST if stopped while checking a batch of historical favorites', async () => {
    const f = await fixture();
    try {
      f.getSource.mockResolvedValue([song('1')]);
      f.seed('1');
      f.methods.read = () => {
        f.syncService.cancelSyncRule('rule');
        return false;
      };
      expect(await f.syncService.runSyncRule('rule')).toMatchObject({ status: 'PARTIAL', addedCount: 0 });
      expect(f.posts).toEqual([]);
      expect(f.remove).not.toHaveBeenCalled();
    } finally { await f.close(); }
  });

  it('skips disabled rules for all, explicit IDs, and a pause during batch prefetch', async () => {
    const f = await fixture();
    try {
      const batch = async (payload: { ruleIds?: string[] }) => {
        const response = await f.app.inject({ method: 'POST', url: '/api/rules/sync-all', payload });
        expect(response.json()).toMatchObject({ started: 0, skipped: 1, results: [] });
      };
      f.ctx.db.update(syncRules).set({ enabled: false }).run();
      await batch({});
      await batch({ ruleIds: ['rule'] });
      expect(f.getSource).not.toHaveBeenCalled();
      f.ctx.db.update(syncRules).set({ enabled: true }).run();
      f.getSource.mockImplementationOnce(async () => {
        f.ctx.db.update(syncRules).set({ enabled: false }).run();
        return [song('1')];
      });
      await batch({});
      expect(f.getTarget).not.toHaveBeenCalled();
      expect(f.posts).toEqual([]);
    } finally { await f.close(); }
  });
});
