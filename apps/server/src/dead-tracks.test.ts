import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  CanonicalTrack,
  DeadTrackAlternativesDto,
  DeadTrackFindingDto,
  DeadTrackMonitorStatusDto,
  DeadTrackReplaceResultDto,
  DeadTrackScanRecord,
  Platform,
  PlaylistSummary,
} from '@tunesync/shared';
import {
  AdapterRegistry,
  AppleMusicAdapter,
  mapAmSong,
  mapNetEaseSong,
  mapQQSong,
  mapSpotifyTrack,
  parseMusicResponsiveItem,
  SpotifyAdapter,
  type AccountContext,
  type AppleMusicCredentials,
  type AuthHealth,
  type MusicPlatformAdapter,
  type PlatformCredentials,
  type SearchQuery,
  type SpotifyCredentials,
} from './adapters/index.js';
import { buildServer } from './app.js';
import { matchTrackAcrossPlatforms } from './core/matcher.js';

class MockMonitorAdapter implements MusicPlatformAdapter<PlatformCredentials> {
  readonly addedLog: Array<{ playlistId: string; trackIds: string[] }> = [];
  readonly removedLog: Array<{ playlistId: string; trackIds: string[] }> = [];
  failRemove = false;

  constructor(
    readonly platform: Platform,
    readonly playlists: Record<string, CanonicalTrack[]>,
    readonly catalog: CanonicalTrack[],
  ) {}

  async checkAuthHealth(): Promise<AuthHealth> {
    return { status: 'ACTIVE', message: 'mock ok', storefront: 'us' };
  }

  async listUserPlaylists(): Promise<PlaylistSummary[]> {
    return Object.entries(this.playlists).map(([id, tracks]) => ({
      id,
      name: `Playlist ${id}`,
      trackCount: tracks.length,
      editable: true,
    }));
  }

  async getPlaylistFingerprint(_acc: AccountContext, playlistId: string): Promise<string | null> {
    return (this.playlists[playlistId] ?? []).map((t) => t.trackId).join(',');
  }

  async getPlaylistTracks(_acc: AccountContext, playlistId: string): Promise<CanonicalTrack[]> {
    return [...(this.playlists[playlistId] ?? [])];
  }

  async searchByIsrc(
    _acc: AccountContext,
    isrcs: string[],
  ): Promise<Map<string, CanonicalTrack[]>> {
    const map = new Map<string, CanonicalTrack[]>();
    const wanted = new Set(isrcs.map((s) => s.toUpperCase()));
    for (const track of this.catalog) {
      if (track.isrc && wanted.has(track.isrc.toUpperCase())) {
        const key = track.isrc.toUpperCase();
        map.set(key, [...(map.get(key) ?? []), track]);
      }
    }
    return map;
  }

  async searchTracks(_acc: AccountContext, query: SearchQuery): Promise<CanonicalTrack[]> {
    const tokens = `${query.rawQuery ?? ''} ${query.title} ${query.artists.join(' ')}`
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length > 0);
    if (tokens.length === 0) return [...this.catalog];

    return this.catalog.filter((track) => {
      const hay = [
        track.title,
        ...Object.values(track.localizedTitles ?? {}),
        ...track.artists,
        track.album ?? '',
      ]
        .join(' ')
        .toLowerCase();
      return tokens.some((tok) => hay.includes(tok));
    });
  }

  async addTracks(_acc: AccountContext, playlistId: string, trackIds: string[]): Promise<void> {
    this.addedLog.push({ playlistId, trackIds: [...trackIds] });
    const list = this.playlists[playlistId] ?? [];
    for (const id of trackIds) {
      const found = this.catalog.find((c) => c.trackId === id);
      if (found) {
        list.push(found);
      }
    }
    this.playlists[playlistId] = list;
  }

  async removeTracks(_acc: AccountContext, playlistId: string, trackIds: string[]): Promise<void> {
    if (this.failRemove) {
      throw new Error('simulated removeTracks API failure');
    }
    this.removedLog.push({ playlistId, trackIds: [...trackIds] });
    const removeSet = new Set(trackIds);
    this.playlists[playlistId] = (this.playlists[playlistId] ?? []).filter(
      (t) => !removeSet.has(t.trackId),
    );
  }

  async createPlaylist(
    _acc: AccountContext,
    params: { name: string; description?: string; isPublic?: boolean },
  ): Promise<PlaylistSummary> {
    const id = `created-${Object.keys(this.playlists).length + 1}`;
    this.playlists[id] = [];
    return { id, name: params.name, description: params.description, trackCount: 0, editable: true };
  }
}

// =============================================================================
// 1. Platform Availability Mappers (All 5 Platforms)
// =============================================================================
describe('Phase 2.2: Platform Availability Mappers', () => {
  describe('QQ Music (mapQQSong)', () => {
    it('flags copyright-removed, region-restricted, status=2, and unplayable switch bits as UNAVAILABLE', () => {
      const switchZero = mapQQSong({
        mid: 'qq-sw0',
        name: '已下架歌曲',
        singer: [{ name: '测试歌手' }],
        action: { switch: 0, msg: 0 },
      });
      expect(switchZero?.availability).toBe('UNAVAILABLE');
      expect(switchZero?.unavailableReason).toBe('COPYRIGHT_REMOVED');

      const msg3 = mapQQSong({
        mid: 'qq-msg3',
        name: '版权受限曲目',
        singer: [{ name: '测试歌手' }],
        action: { switch: 16891713, msg: 3 },
      });
      expect(msg3?.availability).toBe('UNAVAILABLE');
      expect(msg3?.unavailableReason).toBe('COPYRIGHT_REMOVED');

      const msg13 = mapQQSong({
        mid: 'qq-msg13',
        name: '地区受限曲目',
        singer: [{ name: '测试歌手' }],
        action: { switch: 16891713, msg: 13 },
      });
      expect(msg13?.availability).toBe('UNAVAILABLE');
      expect(msg13?.unavailableReason).toBe('REGION_RESTRICTED');

      const bitZeroNoVip = mapQQSong({
        mid: 'qq-bit0',
        name: '无播放权限曲目',
        singer: [{ name: '测试歌手' }],
        action: { switch: 636, msg: 0 },
        pay: { payplay: 0 },
      });
      expect(bitZeroNoVip?.availability).toBe('UNAVAILABLE');
      expect(bitZeroNoVip?.unavailableReason).toBe('COPYRIGHT_REMOVED');

      const status2 = mapQQSong({
        mid: 'qq-st2',
        name: '状态2下架曲目',
        singer: [{ name: '测试歌手' }],
        status: 2,
        action: { switch: 16891713, msg: 0 },
      });
      expect(status2?.availability).toBe('UNAVAILABLE');
      expect(status2?.unavailableReason).toBe('COPYRIGHT_REMOVED');
    });

    it('keeps normal playable songs and VIP payplay songs AVAILABLE with zero false positives', () => {
      const normal = mapQQSong({
        mid: 'qq-ok',
        name: '晴天',
        singer: [{ name: '周杰伦' }],
        status: 0,
        action: { switch: 16891713, msg: 0 },
        pay: { payplay: 0 },
      });
      expect(normal?.availability).toBe('AVAILABLE');
      expect(normal?.unavailableReason).toBeUndefined();

      const vipPayplay = mapQQSong({
        mid: 'qq-vip-1',
        name: '七里香',
        singer: [{ name: '周杰伦' }],
        status: 0,
        action: { switch: 636, msg: 0 },
        pay: { payplay: 1 },
      });
      expect(vipPayplay?.availability).toBe('AVAILABLE');
      expect(vipPayplay?.unavailableReason).toBeUndefined();

      const vipPayPlaySnake = mapQQSong({
        mid: 'qq-vip-2',
        name: '稻香',
        singer: [{ name: '周杰伦' }],
        action: { switch: 4096, msg: 0 },
        pay: { pay_play: 1 },
      });
      expect(vipPayPlaySnake?.availability).toBe('AVAILABLE');
      expect(vipPayPlaySnake?.unavailableReason).toBeUndefined();

      const minimal = mapQQSong({
        mid: 'qq-min',
        name: '无 action 字段曲目',
        singer: [{ name: '歌手' }],
      });
      expect(minimal?.availability).toBe('AVAILABLE');
    });
  });

  describe('NetEase Cloud Music (mapNetEaseSong)', () => {
    it('flags st=-200, noCopyrightRcmd, and pl=0 & fee=0 as UNAVAILABLE', () => {
      const stNeg = mapNetEaseSong(
        { id: 1001, name: '灰色下架曲', ar: [{ name: '林俊杰' }] },
        { id: 1001, st: -200, pl: 0, fee: 0 },
      );
      expect(stNeg?.availability).toBe('UNAVAILABLE');
      expect(stNeg?.unavailableReason).toBe('COPYRIGHT_REMOVED');

      const noCopy = mapNetEaseSong(
        {
          id: 1002,
          name: '无版权推荐替代曲',
          ar: [{ name: '周杰伦' }],
          noCopyrightRcmd: { type: 1, typeDesc: '无版权' },
        },
        { id: 1002, st: 0, pl: 0, fee: 0 },
      );
      expect(noCopy?.availability).toBe('UNAVAILABLE');
      expect(noCopy?.unavailableReason).toBe('COPYRIGHT_REMOVED');

      const plZeroFree = mapNetEaseSong(
        { id: 1003, name: '不可播放免费曲', ar: [{ name: '陈奕迅' }] },
        { id: 1003, st: 0, pl: 0, fee: 0 },
      );
      expect(plZeroFree?.availability).toBe('UNAVAILABLE');
      expect(plZeroFree?.unavailableReason).toBe('UNPLAYABLE');
    });

    it('keeps normal songs, VIP songs (fee=1, st=0), paid albums (fee=4, st=0), and cloud songs (cs=true) AVAILABLE', () => {
      const normal = mapNetEaseSong(
        { id: 2001, name: '正常播放', ar: [{ name: '陈奕迅' }] },
        { id: 2001, st: 0, pl: 320000, fee: 0 },
      );
      expect(normal?.availability).toBe('AVAILABLE');
      expect(normal?.unavailableReason).toBeUndefined();

      const vipSong = mapNetEaseSong(
        { id: 2002, name: 'VIP 专属曲', ar: [{ name: '周杰伦' }], fee: 1 },
        { id: 2002, st: 0, pl: 0, fee: 1 },
      );
      expect(vipSong?.availability).toBe('AVAILABLE');
      expect(vipSong?.unavailableReason).toBeUndefined();

      const paidAlbumSong = mapNetEaseSong(
        { id: 2003, name: '数字专辑曲', ar: [{ name: '林俊杰' }], fee: 4 },
        { id: 2003, st: 0, pl: 0, fee: 4 },
      );
      expect(paidAlbumSong?.availability).toBe('AVAILABLE');

      const cloudSong = mapNetEaseSong(
        {
          id: 2004,
          name: '个人云盘上传曲',
          ar: [{ name: '周杰伦' }],
          noCopyrightRcmd: { type: 1 },
        },
        { id: 2004, st: -200, pl: 0, fee: 0, cs: true },
      );
      expect(cloudSong?.availability).toBe('AVAILABLE');
      expect(cloudSong?.unavailableReason).toBeUndefined();
    });
  });

  describe('Spotify (mapSpotifyTrack)', () => {
    it('flags is_playable=false, restrictions.reason=market/product, and is_local=true as UNAVAILABLE', () => {
      const notPlayable = mapSpotifyTrack({
        id: 'sp-dead-1',
        name: 'Unavailable Track',
        artists: [{ name: 'Artist A' }],
        is_playable: false,
      });
      expect(notPlayable?.availability).toBe('UNAVAILABLE');
      expect(notPlayable?.unavailableReason).toBe('COPYRIGHT_REMOVED');

      const marketRestricted = mapSpotifyTrack({
        id: 'sp-market-1',
        name: 'Region Locked Track',
        artists: [{ name: 'Artist B' }],
        is_playable: false,
        restrictions: { reason: 'market' },
      });
      expect(marketRestricted?.availability).toBe('UNAVAILABLE');
      expect(marketRestricted?.unavailableReason).toBe('REGION_RESTRICTED');

      const productRestricted = mapSpotifyTrack({
        id: 'sp-product-1',
        name: 'Tier Locked Track',
        artists: [{ name: 'Artist C' }],
        restrictions: { reason: 'product' },
      });
      expect(productRestricted?.availability).toBe('UNAVAILABLE');
      expect(productRestricted?.unavailableReason).toBe('UNPLAYABLE');

      const localTrack = mapSpotifyTrack({
        id: null,
        uri: 'spotify:local:Artist:Album:Local+Song:210',
        name: 'Local Song',
        artists: [{ name: 'Artist' }],
        is_local: true,
      });
      expect(localTrack?.trackId).toBe('spotify:local:Artist:Album:Local+Song:210');
      expect(localTrack?.availability).toBe('UNAVAILABLE');
      expect(localTrack?.unavailableReason).toBe('UNPLAYABLE');
    });

    it('keeps normal playable tracks AVAILABLE', () => {
      const ok = mapSpotifyTrack({
        id: 'sp-ok-1',
        name: 'Sunny Day',
        artists: [{ name: 'Jay Chou' }],
        is_playable: true,
        is_local: false,
        duration_ms: 269000,
      });
      expect(ok?.availability).toBe('AVAILABLE');
      expect(ok?.unavailableReason).toBeUndefined();
    });
  });

  describe('Apple Music (mapAmSong & removeTracks)', () => {
    it('detects dead library-songs without catalog match or playParams and keeps catalog-linked songs AVAILABLE', () => {
      const noPlayParams = mapAmSong({
        id: 'i.deadLib001',
        type: 'library-songs',
        attributes: {
          name: '已下架资料库歌曲',
          artistName: '陈奕迅',
          albumName: '旧专辑',
          durationInMillis: 245000,
        },
      });
      expect(noPlayParams).not.toBeNull();
      expect(noPlayParams?.trackId).toBe('i.deadLib001');
      expect(noPlayParams?.availability).toBe('UNAVAILABLE');
      expect(noPlayParams?.unavailableReason).toBe('COPYRIGHT_REMOVED');

      const noCatalogMatch = mapAmSong({
        id: 'i.deadLib002',
        type: 'library-songs',
        attributes: {
          name: '无目录匹配曲目',
          artistName: '周杰伦',
          playParams: { id: 'i.deadLib002' },
        },
      });
      expect(noCatalogMatch).not.toBeNull();
      expect(noCatalogMatch?.trackId).toBe('i.deadLib002');
      expect(noCatalogMatch?.availability).toBe('UNAVAILABLE');
      expect(noCatalogMatch?.unavailableReason).toBe('NO_CATALOG_MATCH');

      const linkedCatalog = mapAmSong(
        {
          id: 'i.liveLib003',
          type: 'library-songs',
          attributes: {
            name: 'Sunny Day',
            artistName: 'Jay Chou',
            playParams: { id: 'i.liveLib003', catalogId: '1440806723' },
          },
          relationships: {
            catalog: {
              data: [
                {
                  id: '1440806723',
                  type: 'songs',
                  attributes: { name: '晴天', artistName: '周杰伦', durationInMillis: 269000 },
                },
              ],
            },
          },
        },
        'zh-Hans-CN',
      );
      expect(linkedCatalog?.trackId).toBe('1440806723');
      expect(linkedCatalog?.availability).toBe('AVAILABLE');
      expect(linkedCatalog?.unavailableReason).toBeUndefined();

      const directCatalog = mapAmSong({
        id: '99887766',
        type: 'songs',
        attributes: { name: '七里香', artistName: '周杰伦' },
      });
      expect(directCatalog?.trackId).toBe('99887766');
      expect(directCatalog?.availability).toBe('AVAILABLE');
    });

    it('supports removing dead Apple Music library-songs directly by library raw.id', async () => {
      const adapter = new AppleMusicAdapter();
      const deleteUrls: string[] = [];
      const originalFetch = globalThis.fetch;

      globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'GET' && url.endsWith('/me/library/playlists/p.pl1')) {
          return Response.json({ data: [{ id: 'p.pl1', attributes: { canEdit: true } }] });
        }
        if (method === 'GET' && url.includes('/me/library/playlists/p.pl1/tracks')) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: 'i.deadRawId99',
                  type: 'library-songs',
                  attributes: { name: 'Dead Song' },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (method === 'DELETE') {
          deleteUrls.push(url);
          return new Response(null, { status: 204 });
        }
        return new Response('unexpected', { status: 500 });
      }) as typeof fetch;

      try {
        const acc: AccountContext<AppleMusicCredentials> = {
          id: 'am-test',
          platform: 'apple_music',
          displayName: 'AM Test',
          storefront: 'us',
          authMode: 'web_token',
          credentials: {
            authMode: 'web_token',
            developerToken: 'dev-jwt',
            mediaUserToken: 'mut-token',
            storefront: 'us',
            preferredLocale: 'en-US',
          },
        };
        await adapter.removeTracks(acc, 'p.pl1', ['i.deadRawId99']);
        expect(deleteUrls).toHaveLength(1);
        expect(deleteUrls[0]).toContain('ids[library-songs]=i.deadRawId99');
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  describe('YouTube Music (parseMusicResponsiveItem)', () => {
    it('detects GREY_OUT display policy and Deleted/Private video titles as UNAVAILABLE', () => {
      const greyOutWithSetVideoIdOnly = parseMusicResponsiveItem({
        musicItemRendererDisplayPolicy: 'MUSIC_ITEM_RENDERER_DISPLAY_POLICY_GREY_OUT',
        playlistItemData: {
          playlistSetVideoId: 'SET_VID_GREY_01',
        },
        flexColumns: [
          {
            musicResponsiveListItemFlexColumnRenderer: {
              text: { runs: [{ text: 'Greyed Out Track' }] },
            },
          },
          {
            musicResponsiveListItemFlexColumnRenderer: {
              text: { runs: [{ text: 'Some Artist' }] },
            },
          },
        ],
      });
      expect(greyOutWithSetVideoIdOnly).not.toBeNull();
      expect(greyOutWithSetVideoIdOnly?.track.trackId).toBe('SET_VID_GREY_01');
      expect(greyOutWithSetVideoIdOnly?.track.availability).toBe('UNAVAILABLE');
      expect(greyOutWithSetVideoIdOnly?.track.unavailableReason).toBe('DELETED_OR_PRIVATE');

      const deletedVideo = parseMusicResponsiveItem({
        playlistItemData: { videoId: 'vid-deleted-1', playlistSetVideoId: 'set-1' },
        flexColumns: [
          {
            musicResponsiveListItemFlexColumnRenderer: {
              text: { runs: [{ text: 'Deleted video' }] },
            },
          },
        ],
      });
      expect(deletedVideo?.track.availability).toBe('UNAVAILABLE');
      expect(deletedVideo?.track.unavailableReason).toBe('DELETED_OR_PRIVATE');

      const privateVideo = parseMusicResponsiveItem({
        playlistItemData: { videoId: 'vid-private-2', playlistSetVideoId: 'set-2' },
        flexColumns: [
          {
            musicResponsiveListItemFlexColumnRenderer: {
              text: { runs: [{ text: 'Private video' }] },
            },
          },
        ],
      });
      expect(privateVideo?.track.availability).toBe('UNAVAILABLE');
      expect(privateVideo?.track.unavailableReason).toBe('DELETED_OR_PRIVATE');
    });

    it('keeps normal playable YouTube Music rows AVAILABLE', () => {
      const playable = parseMusicResponsiveItem({
        playlistItemData: { videoId: 'dQw4w9WgXcQ', playlistSetVideoId: 'set-ok' },
        flexColumns: [
          {
            musicResponsiveListItemFlexColumnRenderer: {
              text: {
                runs: [
                  {
                    text: 'Never Gonna Give You Up',
                    navigationEndpoint: { watchEndpoint: { videoId: 'dQw4w9WgXcQ' } },
                  },
                ],
              },
            },
          },
          {
            musicResponsiveListItemFlexColumnRenderer: {
              text: {
                runs: [
                  {
                    text: 'Rick Astley',
                    navigationEndpoint: {
                      browseEndpoint: {
                        browseEndpointContextSupportedConfigs: {
                          browseEndpointContextMusicConfig: {
                            pageType: 'MUSIC_PAGE_TYPE_ARTIST',
                          },
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        ],
        fixedColumns: [
          {
            musicResponsiveListItemFixedColumnRenderer: {
              text: { runs: [{ text: '3:33' }] },
            },
          },
        ],
      });
      expect(playable).not.toBeNull();
      expect(playable?.track.trackId).toBe('dQw4w9WgXcQ');
      expect(playable?.track.availability).toBe('AVAILABLE');
      expect(playable?.track.unavailableReason).toBeUndefined();
      expect(playable?.track.durationMs).toBe(213_000);
    });
  });
});

// =============================================================================
// 2. DeadTrackMonitorService & Fastify API End-to-End Tests
// =============================================================================
describe('Phase 2.2: DeadTrackMonitorService & Fastify API E2E', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists monitor settings and computes scheduler nextRunAt for disabled, daily, and weekly schedules', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunesync-dtm-settings-'));
    tempDirs.push(tmpDir);

    const { app } = await buildServer({
      dataDir: tmpDir,
      adapters: new AdapterRegistry({
        qqmusic: new MockMonitorAdapter('qqmusic', {}, []),
      }),
      enableScheduler: false,
      envPassword: '',
    });

    try {
      const initialRes = await app.inject({ method: 'GET', url: '/api/dead-tracks/status' });
      expect(initialRes.statusCode).toBe(200);
      const initial = initialRes.json() as DeadTrackMonitorStatusDto;
      expect(initial.settings.enabled).toBe(false);
      expect(initial.settings.frequency).toBe('weekly');
      expect(initial.settings.scanScope).toBe('RULE_PLAYLISTS');
      expect(initial.nextRunAt).toBeNull();
      expect(initial.running).toBe(false);
      expect(initial.lastScan).toBeNull();
      expect(initial.summary).toEqual({
        open: 0,
        replaced: 0,
        ignored: 0,
        recovered: 0,
        total: 0,
        byPlatform: {},
      });

      // Invalid timeOfDay rejected with 400
      const badRes = await app.inject({
        method: 'PUT',
        url: '/api/dead-tracks/settings',
        payload: {
          enabled: true,
          frequency: 'daily',
          timeOfDay: '99:99',
          dayOfWeek: 0,
          scanScope: 'RULE_PLAYLISTS',
          notifyOnNewDeadTracks: true,
        },
      });
      expect(badRes.statusCode).toBe(400);

      // Enable daily schedule -> nextRunAt must be in the future
      const nowBeforeDaily = Date.now();
      const dailyRes = await app.inject({
        method: 'PUT',
        url: '/api/dead-tracks/settings',
        payload: {
          enabled: true,
          frequency: 'daily',
          timeOfDay: '04:30',
          dayOfWeek: 0,
          scanScope: 'ALL_PLAYLISTS',
          notifyOnNewDeadTracks: false,
        },
      });
      expect(dailyRes.statusCode).toBe(200);
      const dailyStatus = dailyRes.json() as DeadTrackMonitorStatusDto;
      expect(dailyStatus.settings.enabled).toBe(true);
      expect(dailyStatus.settings.frequency).toBe('daily');
      expect(dailyStatus.settings.timeOfDay).toBe('04:30');
      expect(dailyStatus.settings.scanScope).toBe('ALL_PLAYLISTS');
      expect(dailyStatus.settings.notifyOnNewDeadTracks).toBe(false);
      expect(dailyStatus.nextRunAt).not.toBeNull();
      expect(dailyStatus.nextRunAt!).toBeGreaterThan(nowBeforeDaily);

      // Switch to weekly schedule -> nextRunAt remains a valid future timestamp
      const weeklyRes = await app.inject({
        method: 'PUT',
        url: '/api/dead-tracks/settings',
        payload: {
          enabled: true,
          frequency: 'weekly',
          timeOfDay: '06:15',
          dayOfWeek: 3,
          scanScope: 'RULE_PLAYLISTS',
          notifyOnNewDeadTracks: true,
        },
      });
      expect(weeklyRes.statusCode).toBe(200);
      const weeklyStatus = weeklyRes.json() as DeadTrackMonitorStatusDto;
      expect(weeklyStatus.settings.frequency).toBe('weekly');
      expect(weeklyStatus.settings.dayOfWeek).toBe(3);
      expect(weeklyStatus.nextRunAt).not.toBeNull();
      expect(weeklyStatus.nextRunAt!).toBeGreaterThan(Date.now());

      // Disable again -> nextRunAt becomes null
      const disabledRes = await app.inject({
        method: 'PUT',
        url: '/api/dead-tracks/settings',
        payload: {
          enabled: false,
          frequency: 'weekly',
          timeOfDay: '06:15',
          dayOfWeek: 3,
          scanScope: 'RULE_PLAYLISTS',
          notifyOnNewDeadTracks: true,
        },
      });
      expect(disabledRes.statusCode).toBe(200);
      expect((disabledRes.json() as DeadTrackMonitorStatusDto).nextRunAt).toBeNull();
    } finally {
      await app.close();
    }
  });

  it('scans RULE_PLAYLISTS and explicit playlists, deduplicates, preserves IGNORED, marks RECOVERED, and dispatches webhook notifications', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunesync-dtm-scan-'));
    tempDirs.push(tmpDir);

    const qqDead1: CanonicalTrack = {
      platform: 'qqmusic',
      trackId: 'qq-dead-1',
      title: '晴天',
      artists: ['周杰伦'],
      album: '叶惠美',
      durationMs: 269_000,
      isrc: 'TWK970300103',
      availability: 'UNAVAILABLE',
      unavailableReason: 'COPYRIGHT_REMOVED',
      unavailableDetail: 'QQ 音乐版权下架 (action.switch=0)',
    };
    const qqDead2: CanonicalTrack = {
      platform: 'qqmusic',
      trackId: 'qq-dead-2',
      title: '夜曲',
      artists: ['周杰伦'],
      album: '十一月的萧邦',
      durationMs: 226_000,
      availability: 'UNAVAILABLE',
      unavailableReason: 'REGION_RESTRICTED',
      unavailableDetail: 'QQ 音乐地区/版权受限 (action.msg=13)',
    };
    const qqAlive: CanonicalTrack = {
      platform: 'qqmusic',
      trackId: 'qq-ok-1',
      title: '七里香',
      artists: ['周杰伦'],
      durationMs: 299_000,
      availability: 'AVAILABLE',
    };
    const qqExtraDead: CanonicalTrack = {
      platform: 'qqmusic',
      trackId: 'qq-extra-dead',
      title: '额外歌单下架曲',
      artists: ['陈奕迅'],
      durationMs: 240_000,
      availability: 'UNAVAILABLE',
      unavailableReason: 'COPYRIGHT_REMOVED',
    };

    const spDead1: CanonicalTrack = {
      platform: 'spotify',
      trackId: 'sp-dead-1',
      title: 'Region Locked Song',
      artists: ['Jay Chou'],
      durationMs: 250_000,
      availability: 'UNAVAILABLE',
      unavailableReason: 'REGION_RESTRICTED',
      unavailableDetail: 'Spotify 当前地区不可播放 (restrictions.reason=market)',
    };

    const qqAdapter = new MockMonitorAdapter(
      'qqmusic',
      {
        'qq-pl-1': [qqDead1, qqDead2, qqAlive],
        'qq-pl-extra': [qqExtraDead],
      },
      [],
    );
    const spAdapter = new MockMonitorAdapter('spotify', { 'sp-pl-1': [spDead1] }, []);

    const { app } = await buildServer({
      dataDir: tmpDir,
      adapters: new AdapterRegistry({ qqmusic: qqAdapter, spotify: spAdapter }),
      enableScheduler: false,
      envPassword: '',
    });

    const webhookCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      webhookCalls.push({
        url,
        body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
      });
      return new Response('ok', { status: 200 });
    });

    try {
      // Configure notification webhook so scan dispatch is verified
      const notifRes = await app.inject({
        method: 'PUT',
        url: '/api/settings/notifications',
        payload: {
          enabled: true,
          provider: 'webhook',
          webhookUrl: 'https://hooks.example.test/tunesync-dead-tracks',
          onSyncFinished: false,
          onlyNotifyWhenChanged: true,
          onAuthExpired: true,
          onSyncError: true,
        },
      });
      expect(notifRes.statusCode).toBe(200);

      // Create QQ & Spotify accounts and a rule connecting qq-pl-1 -> sp-pl-1
      const qqAcc = (
        await app.inject({
          method: 'POST',
          url: '/api/accounts/qqmusic',
          payload: { displayName: 'QQ Main', mode: 'public_only' },
        })
      ).json() as { id: string };

      const spAcc = (
        await app.inject({
          method: 'POST',
          url: '/api/accounts/spotify',
          payload: { displayName: 'Spotify Main', clientId: 'client-id-123456' },
        })
      ).json() as { account: { id: string } };

      const ruleRes = await app.inject({
        method: 'POST',
        url: '/api/rules',
        payload: {
          name: 'QQ -> Spotify Rule',
          sourceAccountId: qqAcc.id,
          sourcePlaylistId: 'qq-pl-1',
          sourcePlaylistName: '我喜欢',
          targetAccountId: spAcc.account.id,
          targetPlaylistId: 'sp-pl-1',
          targetPlaylistName: 'Spotify Favorites',
          versionPolicy: 'PREFER_STUDIO',
          pollIntervalMinutes: 30,
          enabled: true,
        },
      });
      expect(ruleRes.statusCode).toBe(201);

      // 1. Initial RULE_PLAYLISTS scan detects 3 dead tracks across 2 rule playlists and fires 1 webhook notification
      const scan1Res = await app.inject({
        method: 'POST',
        url: '/api/dead-tracks/scan',
        payload: { scope: 'RULE_PLAYLISTS' },
      });
      expect(scan1Res.statusCode).toBe(200);
      const scan1Body = scan1Res.json() as {
        scan: DeadTrackScanRecord;
        status: DeadTrackMonitorStatusDto;
      };
      expect(scan1Body.scan.status).toBe('SUCCESS');
      expect(scan1Body.scan.playlistsScanned).toBe(2);
      expect(scan1Body.scan.tracksScanned).toBe(4);
      expect(scan1Body.scan.deadFoundCount).toBe(3);
      expect(scan1Body.scan.newDeadCount).toBe(3);
      expect(scan1Body.scan.recoveredCount).toBe(0);

      expect(scan1Body.status.summary).toEqual({
        open: 3,
        replaced: 0,
        ignored: 0,
        recovered: 0,
        total: 3,
        byPlatform: { qqmusic: 2, spotify: 1 },
      });
      expect(scan1Body.status.history).toHaveLength(1);
      expect(scan1Body.status.lastScan?.id).toBe(scan1Body.scan.id);

      // Verify webhook notification fired with summary of the 3 new dead tracks
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(webhookCalls[0]?.url).toBe('https://hooks.example.test/tunesync-dead-tracks');
      expect(String(webhookCalls[0]?.body.title)).toContain('3');
      expect(String(webhookCalls[0]?.body.message)).toContain('晴天');

      // 2. Re-scanning immediately deduplicates findings (newDeadCount=0) and does NOT fire another notification
      const scan2Res = await app.inject({
        method: 'POST',
        url: '/api/dead-tracks/scan',
        payload: { scope: 'RULE_PLAYLISTS' },
      });
      expect(scan2Res.statusCode).toBe(200);
      const scan2Body = scan2Res.json() as {
        scan: DeadTrackScanRecord;
        status: DeadTrackMonitorStatusDto;
      };
      expect(scan2Body.scan.deadFoundCount).toBe(3);
      expect(scan2Body.scan.newDeadCount).toBe(0);
      expect(scan2Body.scan.recoveredCount).toBe(0);
      expect(scan2Body.status.summary.total).toBe(3);
      expect(scan2Body.status.history).toHaveLength(2);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // 3. Mark qq-dead-2 as IGNORED, restore qq-dead-1 to AVAILABLE, then re-scan
      const listRes = await app.inject({ method: 'GET', url: '/api/dead-tracks' });
      const allFindings = listRes.json() as DeadTrackFindingDto[];
      expect(allFindings).toHaveLength(3);

      const findingQq1 = allFindings.find((f) => f.trackId === 'qq-dead-1')!;
      const findingQq2 = allFindings.find((f) => f.trackId === 'qq-dead-2')!;
      expect(findingQq1).toBeDefined();
      expect(findingQq2).toBeDefined();

      const ignoreRes = await app.inject({
        method: 'PATCH',
        url: `/api/dead-tracks/${findingQq2.id}/status`,
        payload: { status: 'IGNORED' },
      });
      expect(ignoreRes.statusCode).toBe(200);
      expect((ignoreRes.json() as DeadTrackFindingDto).status).toBe('IGNORED');

      // Make qq-dead-1 playable again in source playlist
      qqAdapter.playlists['qq-pl-1'] = [
        { ...qqDead1, availability: 'AVAILABLE', unavailableReason: undefined, unavailableDetail: undefined },
        qqDead2,
        qqAlive,
      ];

      const scan3Res = await app.inject({
        method: 'POST',
        url: '/api/dead-tracks/scan',
        payload: { scope: 'RULE_PLAYLISTS' },
      });
      expect(scan3Res.statusCode).toBe(200);
      const scan3Body = scan3Res.json() as {
        scan: DeadTrackScanRecord;
        status: DeadTrackMonitorStatusDto;
      };
      expect(scan3Body.scan.newDeadCount).toBe(0);
      expect(scan3Body.scan.recoveredCount).toBe(1);
      expect(scan3Body.status.summary).toEqual({
        open: 1,
        replaced: 0,
        ignored: 1,
        recovered: 1,
        total: 3,
        byPlatform: { spotify: 1 },
      });

      const afterScan3 = (
        await app.inject({ method: 'GET', url: '/api/dead-tracks' })
      ).json() as DeadTrackFindingDto[];
      expect(afterScan3.find((f) => f.id === findingQq2.id)?.status).toBe('IGNORED');
      const recoveredFinding = afterScan3.find((f) => f.id === findingQq1.id)!;
      expect(recoveredFinding.status).toBe('RECOVERED');
      expect(recoveredFinding.resolvedAt).not.toBeNull();

      // 4. Explicit single-playlist scan scans ONLY qq-pl-extra and detects qq-extra-dead
      const targetedRes = await app.inject({
        method: 'POST',
        url: '/api/dead-tracks/scan',
        payload: {
          accountId: qqAcc.id,
          playlistId: 'qq-pl-extra',
          playlistName: '额外歌单',
        },
      });
      expect(targetedRes.statusCode).toBe(200);
      const targetedBody = targetedRes.json() as {
        scan: DeadTrackScanRecord;
        status: DeadTrackMonitorStatusDto;
      };
      expect(targetedBody.scan.playlistsScanned).toBe(1);
      expect(targetedBody.scan.tracksScanned).toBe(1);
      expect(targetedBody.scan.newDeadCount).toBe(1);
      expect(targetedBody.status.summary.open).toBe(2);
      expect(targetedBody.status.summary.byPlatform).toEqual({ qqmusic: 1, spotify: 1 });
      // New dead track found -> webhook fires a second time
      expect(fetchSpy).toHaveBeenCalledTimes(2);

      // 5. Filtering by status, platform, and search keyword
      const filteredQqOpen = (
        await app.inject({
          method: 'GET',
          url: `/api/dead-tracks?status=OPEN&platform=qqmusic&search=${encodeURIComponent('额外')}`,
        })
      ).json() as DeadTrackFindingDto[];
      expect(filteredQqOpen).toHaveLength(1);
      expect(filteredQqOpen[0]?.trackId).toBe('qq-extra-dead');

      const badQueryRes = await app.inject({
        method: 'GET',
        url: '/api/dead-tracks?status=INVALID_STATUS',
      });
      expect(badQueryRes.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('finds same-platform & cross-platform playable alternatives, performs in-place & cross-platform replacement, and supports status/batch/delete', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunesync-dtm-replace-'));
    tempDirs.push(tmpDir);

    const deadSong1: CanonicalTrack = {
      platform: 'qqmusic',
      trackId: 'qq-dead-orig',
      title: '晴天',
      artists: ['周杰伦'],
      album: '叶惠美',
      durationMs: 269_000,
      isrc: 'TWK970300103',
      availability: 'UNAVAILABLE',
      unavailableReason: 'COPYRIGHT_REMOVED',
    };
    const deadSong2: CanonicalTrack = {
      platform: 'qqmusic',
      trackId: 'qq-dead-rescue',
      title: '富士山下',
      artists: ['陈奕迅'],
      album: "What's Going On...?",
      durationMs: 257_000,
      isrc: 'HKUM70600001',
      availability: 'UNAVAILABLE',
      unavailableReason: 'COPYRIGHT_REMOVED',
    };
    const deadSong3: CanonicalTrack = {
      platform: 'qqmusic',
      trackId: 'qq-dead-batch-a',
      title: '红豆',
      artists: ['王菲'],
      durationMs: 258_000,
      availability: 'UNAVAILABLE',
      unavailableReason: 'UNPLAYABLE',
    };
    const deadSong4: CanonicalTrack = {
      platform: 'qqmusic',
      trackId: 'qq-dead-batch-b',
      title: '匆匆那年',
      artists: ['王菲'],
      durationMs: 241_000,
      availability: 'UNAVAILABLE',
      unavailableReason: 'UNPLAYABLE',
    };

    const qqCatalog: CanonicalTrack[] = [
      // Exact same dead track ID (must be filtered out)
      deadSong1,
      // Another unavailable candidate (must be filtered out)
      {
        platform: 'qqmusic',
        trackId: 'qq-alt-unavail',
        title: '晴天',
        artists: ['周杰伦'],
        durationMs: 269_000,
        availability: 'UNAVAILABLE',
        unavailableReason: 'COPYRIGHT_REMOVED',
      },
      // Playable studio reissue (should rank #1)
      {
        platform: 'qqmusic',
        trackId: 'qq-alt-studio',
        title: '晴天',
        artists: ['周杰伦'],
        album: '叶惠美 (重制版)',
        durationMs: 269_500,
        isrc: 'TWK970300103',
        availability: 'AVAILABLE',
      },
      // Playable live version (should rank lower than studio match)
      {
        platform: 'qqmusic',
        trackId: 'qq-alt-live',
        title: '晴天 (Live)',
        artists: ['周杰伦'],
        album: '地表最强演唱会',
        durationMs: 315_000,
        availability: 'AVAILABLE',
      },
    ];

    const spCatalog: CanonicalTrack[] = [
      {
        platform: 'spotify',
        trackId: 'sp-fushi-dead',
        title: '富士山下',
        artists: ['Eason Chan'],
        durationMs: 257_000,
        availability: 'UNAVAILABLE',
        unavailableReason: 'REGION_RESTRICTED',
      },
      {
        platform: 'spotify',
        trackId: 'sp-fushi-ok',
        title: '富士山下',
        artists: ['Eason Chan'],
        album: "What's Going On...?",
        durationMs: 257_100,
        isrc: 'HKUM70600001',
        availability: 'AVAILABLE',
      },
    ];

    const qqAdapter = new MockMonitorAdapter(
      'qqmusic',
      { 'qq-src-pl': [deadSong1, deadSong2, deadSong3, deadSong4] },
      qqCatalog,
    );
    const spAdapter = new MockMonitorAdapter('spotify', { 'sp-rescue-pl': [] }, spCatalog);

    const { app } = await buildServer({
      dataDir: tmpDir,
      adapters: new AdapterRegistry({ qqmusic: qqAdapter, spotify: spAdapter }),
      enableScheduler: false,
      envPassword: '',
    });

    try {
      const qqAcc = (
        await app.inject({
          method: 'POST',
          url: '/api/accounts/qqmusic',
          payload: { displayName: 'QQ Account', mode: 'public_only' },
        })
      ).json() as { id: string };

      const spAcc = (
        await app.inject({
          method: 'POST',
          url: '/api/accounts/spotify',
          payload: { displayName: 'Spotify Rescue', clientId: 'client-id-123456' },
        })
      ).json() as { account: { id: string } };

      // Targeted scan on qq-src-pl
      const scanRes = await app.inject({
        method: 'POST',
        url: '/api/dead-tracks/scan',
        payload: {
          accountId: qqAcc.id,
          playlistId: 'qq-src-pl',
          playlistName: '华语经典',
        },
      });
      expect(scanRes.statusCode).toBe(200);

      const findings = (
        await app.inject({ method: 'GET', url: '/api/dead-tracks' })
      ).json() as DeadTrackFindingDto[];
      expect(findings).toHaveLength(4);

      const f1 = findings.find((f) => f.trackId === 'qq-dead-orig')!;
      const f2 = findings.find((f) => f.trackId === 'qq-dead-rescue')!;
      const f3 = findings.find((f) => f.trackId === 'qq-dead-batch-a')!;
      const f4 = findings.find((f) => f.trackId === 'qq-dead-batch-b')!;

      // 1. Same-platform alternative search filters out dead track ID & unavailable candidates and ranks studio first
      const altSameRes = await app.inject({
        method: 'POST',
        url: `/api/dead-tracks/${f1.id}/alternatives`,
        payload: {},
      });
      expect(altSameRes.statusCode).toBe(200);
      const altSame = altSameRes.json() as DeadTrackAlternativesDto;
      expect(altSame.targetAccountId).toBe(qqAcc.id);
      expect(altSame.targetPlatform).toBe('qqmusic');
      expect(altSame.candidates.map((c) => c.track.trackId)).toEqual([
        'qq-alt-studio',
        'qq-alt-live',
      ]);
      expect(altSame.candidates[0]!.score).toBeGreaterThan(altSame.candidates[1]!.score);

      // 2. Reject replacing with an UNAVAILABLE track
      const badReplaceRes = await app.inject({
        method: 'POST',
        url: `/api/dead-tracks/${f1.id}/replace`,
        payload: {
          replacementTrack: qqCatalog[1],
          removeDeadTrack: true,
        },
      });
      expect(badReplaceRes.statusCode).toBe(400);

      // 3. Same-platform in-place replacement adds replacement, removes dead track, and marks REPLACED
      const replaceSameRes = await app.inject({
        method: 'POST',
        url: `/api/dead-tracks/${f1.id}/replace`,
        payload: {
          replacementTrack: altSame.candidates[0]!.track,
          removeDeadTrack: true,
        },
      });
      expect(replaceSameRes.statusCode).toBe(200);
      const replaceSame = replaceSameRes.json() as DeadTrackReplaceResultDto;
      expect(replaceSame.removedOriginal).toBe(true);
      expect(replaceSame.warning).toBeUndefined();
      expect(replaceSame.finding.status).toBe('REPLACED');
      expect(replaceSame.finding.replacementTrack?.trackId).toBe('qq-alt-studio');
      expect(replaceSame.finding.replacementAccountId).toBe(qqAcc.id);
      expect(replaceSame.finding.replacementPlaylistId).toBe('qq-src-pl');
      expect(replaceSame.finding.resolvedAt).not.toBeNull();

      expect(qqAdapter.addedLog).toEqual([{ playlistId: 'qq-src-pl', trackIds: ['qq-alt-studio'] }]);
      expect(qqAdapter.removedLog).toEqual([{ playlistId: 'qq-src-pl', trackIds: ['qq-dead-orig'] }]);
      expect(qqAdapter.playlists['qq-src-pl']?.map((t) => t.trackId)).toContain('qq-alt-studio');
      expect(qqAdapter.playlists['qq-src-pl']?.map((t) => t.trackId)).not.toContain('qq-dead-orig');

      // 4. Cross-platform alternative search on Spotify account finds playable sp-fushi-ok (filters out sp-fushi-dead)
      const altCrossRes = await app.inject({
        method: 'POST',
        url: `/api/dead-tracks/${f2.id}/alternatives`,
        payload: { targetAccountId: spAcc.account.id },
      });
      expect(altCrossRes.statusCode).toBe(200);
      const altCross = altCrossRes.json() as DeadTrackAlternativesDto;
      expect(altCross.targetAccountId).toBe(spAcc.account.id);
      expect(altCross.targetPlatform).toBe('spotify');
      expect(altCross.candidates.map((c) => c.track.trackId)).toEqual(['sp-fushi-ok']);

      // Cross-platform replacement without targetPlaylistId returns 400
      const badCrossRes = await app.inject({
        method: 'POST',
        url: `/api/dead-tracks/${f2.id}/replace`,
        payload: {
          targetAccountId: spAcc.account.id,
          replacementTrack: altCross.candidates[0]!.track,
        },
      });
      expect(badCrossRes.statusCode).toBe(400);

      // Cross-platform rescue writes to sp-rescue-pl WITHOUT touching source QQ playlist
      const replaceCrossRes = await app.inject({
        method: 'POST',
        url: `/api/dead-tracks/${f2.id}/replace`,
        payload: {
          targetAccountId: spAcc.account.id,
          targetPlaylistId: 'sp-rescue-pl',
          targetPlaylistName: 'Spotify 救援歌单',
          replacementTrack: altCross.candidates[0]!.track,
        },
      });
      expect(replaceCrossRes.statusCode).toBe(200);
      const replaceCross = replaceCrossRes.json() as DeadTrackReplaceResultDto;
      expect(replaceCross.removedOriginal).toBe(false);
      expect(replaceCross.finding.status).toBe('REPLACED');
      expect(replaceCross.finding.replacementTrack?.trackId).toBe('sp-fushi-ok');
      expect(replaceCross.finding.replacementAccountId).toBe(spAcc.account.id);
      expect(replaceCross.finding.replacementPlaylistId).toBe('sp-rescue-pl');
      expect(replaceCross.finding.replacementPlaylistName).toBe('Spotify 救援歌单');

      expect(spAdapter.addedLog).toEqual([{ playlistId: 'sp-rescue-pl', trackIds: ['sp-fushi-ok'] }]);
      // Source QQ playlist was NOT touched by cross-platform rescue
      expect(qqAdapter.removedLog).toHaveLength(1);
      expect(qqAdapter.playlists['qq-src-pl']?.map((t) => t.trackId)).toContain('qq-dead-rescue');

      // 5. Same-platform replace with non-fatal removeTracks failure records warning instead of failing
      qqAdapter.failRemove = true;
      const warnReplaceRes = await app.inject({
        method: 'POST',
        url: `/api/dead-tracks/${f3.id}/replace`,
        payload: {
          replacementTrack: altSame.candidates[0]!.track,
          removeDeadTrack: true,
        },
      });
      expect(warnReplaceRes.statusCode).toBe(200);
      const warnReplace = warnReplaceRes.json() as DeadTrackReplaceResultDto;
      expect(warnReplace.removedOriginal).toBe(false);
      expect(warnReplace.warning).toContain('移除原下架曲目失败');
      expect(warnReplace.finding.status).toBe('REPLACED');
      qqAdapter.failRemove = false;

      // 6. Status update (OPEN <-> IGNORED), batch status update, and delete
      const patchIgnore = await app.inject({
        method: 'PATCH',
        url: `/api/dead-tracks/${f4.id}/status`,
        payload: { status: 'IGNORED' },
      });
      expect(patchIgnore.statusCode).toBe(200);
      expect((patchIgnore.json() as DeadTrackFindingDto).status).toBe('IGNORED');
      expect((patchIgnore.json() as DeadTrackFindingDto).resolvedAt).not.toBeNull();

      const patchReopen = await app.inject({
        method: 'PATCH',
        url: `/api/dead-tracks/${f4.id}/status`,
        payload: { status: 'OPEN' },
      });
      expect(patchReopen.statusCode).toBe(200);
      expect((patchReopen.json() as DeadTrackFindingDto).status).toBe('OPEN');
      expect((patchReopen.json() as DeadTrackFindingDto).resolvedAt).toBeNull();

      const batchIgnoreRes = await app.inject({
        method: 'POST',
        url: '/api/dead-tracks/batch-status',
        payload: { ids: [f3.id, f4.id], status: 'IGNORED' },
      });
      expect(batchIgnoreRes.statusCode).toBe(200);
      expect(batchIgnoreRes.json()).toEqual({ updated: 2, status: 'IGNORED' });

      const afterBatch = (
        await app.inject({ method: 'GET', url: '/api/dead-tracks?status=IGNORED' })
      ).json() as DeadTrackFindingDto[];
      expect(afterBatch.map((f) => f.id).sort()).toEqual([f3.id, f4.id].sort());

      const deleteRes = await app.inject({
        method: 'DELETE',
        url: `/api/dead-tracks/${f4.id}`,
      });
      expect(deleteRes.statusCode).toBe(200);
      expect(deleteRes.json()).toEqual({ deleted: true, id: f4.id });

      const deleteAgainRes = await app.inject({
        method: 'DELETE',
        url: `/api/dead-tracks/${f4.id}`,
      });
      expect(deleteAgainRes.statusCode).toBe(404);

      const finalStatus = (
        await app.inject({ method: 'GET', url: '/api/dead-tracks/status' })
      ).json() as DeadTrackMonitorStatusDto;
      expect(finalStatus.summary.total).toBe(3);
      expect(finalStatus.summary.replaced).toBe(2);
      expect(finalStatus.summary.ignored).toBe(1);
      expect(finalStatus.summary.open).toBe(0);
    } finally {
      await app.close();
    }
  });

  it('filters UNAVAILABLE candidates in matcher, handles Spotify local URIs in removeTracks, respects raw.fee in NetEase, and does version-aware dedup with normalized ISRC', async () => {
    // 1. NetEase raw.fee fallback when privilege.fee is omitted
    const vipTrack = mapNetEaseSong({
      id: 999,
      name: 'VIP Song',
      ar: [{ name: 'Artist' }],
      fee: 1,
      privilege: { st: 0, pl: 0 },
    });
    expect(vipTrack?.availability).toBe('AVAILABLE');

    // 2. SpotifyAdapter.removeTracks skips spotify:local: URIs cleanly and preserves spotify:track: prefix
    const spAdapter = new SpotifyAdapter();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    fetchSpy.mockResolvedValue(new Response(JSON.stringify({ snapshot_id: 'snap-1' }), { status: 200 }));
    const spAccCtx: AccountContext<SpotifyCredentials> = {
      id: 'sp-test-acc',
      platform: 'spotify',
      displayName: 'SP Test',
      storefront: 'US',
      authMode: 'oauth',
      credentials: {
        clientId: 'cid',
        redirectUri: 'http://127.0.0.1:8787/cb',
        accessToken: 'tok-ok',
        refreshToken: 'rt-ok',
        expiresAt: Date.now() + 3600_000,
      },
    };
    await spAdapter.removeTracks(spAccCtx, 'pl-1', [
      'spotify:local:Artist:Album:Title:200',
      'spotify:track:abc123',
      'def456',
    ]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const sentBody = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body ?? '{}')) as {
      items?: Array<{ uri: string }>;
    };
    expect(sentBody.items).toEqual([
      { uri: 'spotify:track:abc123' },
      { uri: 'spotify:track:def456' },
    ]);
    fetchSpy.mockRestore();

    // 3. matcher.ts filters out UNAVAILABLE candidates
    const unavailableCand: CanonicalTrack = {
      platform: 'spotify',
      trackId: 'sp-grey',
      title: '晴天',
      artists: ['周杰伦'],
      durationMs: 269_000,
      availability: 'UNAVAILABLE',
      unavailableReason: 'COPYRIGHT_REMOVED',
    };
    const playableCand: CanonicalTrack = {
      platform: 'spotify',
      trackId: 'sp-live-ok',
      title: '晴天',
      artists: ['周杰伦'],
      durationMs: 269_000,
      availability: 'AVAILABLE',
    };
    const mockTarget = new MockMonitorAdapter('spotify', {}, [unavailableCand, playableCand]);
    const matchOut = await matchTrackAcrossPlatforms({
      sourceTrack: {
        platform: 'qqmusic',
        trackId: 'qq-1',
        title: '晴天',
        artists: ['周杰伦'],
        durationMs: 269_000,
      },
      targetAdapter: mockTarget,
      targetAccount: {
        id: 'sp-acc',
        platform: 'spotify',
        displayName: 'SP',
        storefront: 'US',
        authMode: 'oauth',
        credentials: { clientId: 'c', redirectUri: 'http://localhost' },
      },
      policy: 'PREFER_STUDIO',
      aiSettings: { mode: 'disabled', baseUrl: '', model: '' },
    });
    expect(matchOut.status).toBe('SYNCED');
    expect(matchOut.selectedCandidate?.track.trackId).toBe('sp-live-ok');
    expect(matchOut.candidates.some((c) => c.track.trackId === 'sp-grey')).toBe(false);

    // 4. DeadTrackMonitor: hyphenated ISRC lookup + Live vs Studio version-aware dedup
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunesync-dead-hardening-'));
    tempDirs.push(tmpDir);
    const deadStudio: CanonicalTrack = {
      platform: 'qqmusic',
      trackId: 'qq-dead-studio',
      title: '七里香',
      artists: ['周杰伦'],
      durationMs: 299_000,
      isrc: 'TW-K97-04-00101',
      availability: 'UNAVAILABLE',
      unavailableReason: 'COPYRIGHT_REMOVED',
    };
    const existingLive: CanonicalTrack = {
      platform: 'qqmusic',
      trackId: 'qq-existing-live',
      title: '七里香 (Live)',
      artists: ['周杰伦'],
      durationMs: 320_000,
      availability: 'AVAILABLE',
    };
    const replacementStudio: CanonicalTrack = {
      platform: 'qqmusic',
      trackId: 'qq-rep-studio',
      title: '七里香',
      artists: ['周杰伦'],
      durationMs: 299_000,
      isrc: 'TWK970400101',
      availability: 'AVAILABLE',
    };

    const qqAdapter = new MockMonitorAdapter(
      'qqmusic',
      { 'qq-p1': [deadStudio, existingLive] },
      [replacementStudio],
    );
    const { app } = await buildServer({
      dataDir: tmpDir,
      adapters: new AdapterRegistry({ qqmusic: qqAdapter }),
      enableScheduler: false,
    });
    try {
      const qqAcc = (
        await app.inject({
          method: 'POST',
          url: '/api/accounts/qqmusic',
          payload: { displayName: 'QQ Version Dedup', mode: 'cookie', cookie: 'uin=1; qm_keyst=ok' },
        })
      ).json() as { id: string };

      await app.inject({
        method: 'POST',
        url: '/api/dead-tracks/scan',
        payload: { accountId: qqAcc.id, playlistId: 'qq-p1', playlistName: 'Test' },
      });
      const findings = (
        await app.inject({ method: 'GET', url: '/api/dead-tracks?status=OPEN' })
      ).json() as DeadTrackFindingDto[];
      expect(findings).toHaveLength(1);

      const altRes = await app.inject({
        method: 'POST',
        url: `/api/dead-tracks/${findings[0]!.id}/alternatives`,
        payload: { targetAccountId: qqAcc.id, targetPlaylistId: 'qq-p1' },
      });
      expect(altRes.statusCode).toBe(200);
      const alts = altRes.json() as DeadTrackAlternativesDto;
      expect(alts.alreadyInTargetPlaylist).toBe(false);
      const repCand = alts.candidates.find((c) => c.track.trackId === 'qq-rep-studio');
      expect(repCand?.alreadyInTargetPlaylist).toBe(false);
    } finally {
      await app.close();
    }
  });
});
