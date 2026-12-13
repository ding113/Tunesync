import path from 'node:path';
import type { Platform } from '@tunesync/shared';
import type { MusicPlatformAdapter, PlatformCredentials } from './base.js';
import { QQMusicAdapter } from './qqmusic.js';
import { NetEaseAdapter } from './netease.js';
import { SpotifyAdapter } from './spotify.js';
import { AppleMusicAdapter } from './applemusic.js';
import { YouTubeMusicAdapter } from './youtubemusic.js';
import { TidalAdapter } from './tidal.js';
import { DeezerAdapter } from './deezer.js';
import { QobuzAdapter } from './qobuz.js';
import { NavidromeAdapter } from './navidrome.js';
import { JellyfinAdapter } from './jellyfin.js';
import { PlexAdapter } from './plex.js';
import { BilibiliAdapter } from './bilibili.js';
import { YouTubeAdapter } from './youtube.js';

export * from './base.js';
export * from './qqmusic.js';
export * from './netease.js';
export * from './spotify.js';
export * from './applemusic.js';
export * from './youtubemusic.js';
export * from './tidal.js';
export * from './deezer.js';
export * from './qobuz.js';
export * from './navidrome.js';
export * from './jellyfin.js';
export * from './plex.js';
export * from './bilibili.js';
export * from './youtube.js';
export * from './youtube-oauth.js';

export class AdapterRegistry {
  private readonly adapters: Record<Platform, MusicPlatformAdapter<PlatformCredentials>>;

  constructor(
    overrides?: Partial<Record<Platform, MusicPlatformAdapter<PlatformCredentials>>>,
    dataDir?: string,
  ) {
    const cooldownFile = dataDir && path.join(dataDir, 'spotify-cooldowns.json');
    this.adapters = {
      qqmusic: (overrides?.qqmusic ?? new QQMusicAdapter()) as MusicPlatformAdapter<PlatformCredentials>,
      netease: (overrides?.netease ?? new NetEaseAdapter()) as MusicPlatformAdapter<PlatformCredentials>,
      spotify: (overrides?.spotify ?? new SpotifyAdapter(cooldownFile)) as MusicPlatformAdapter<PlatformCredentials>,
      apple_music: (overrides?.apple_music ?? new AppleMusicAdapter()) as MusicPlatformAdapter<PlatformCredentials>,
      youtube_music: (overrides?.youtube_music ?? new YouTubeMusicAdapter()) as MusicPlatformAdapter<PlatformCredentials>,
      tidal: (overrides?.tidal ?? new TidalAdapter()) as MusicPlatformAdapter<PlatformCredentials>,
      deezer: (overrides?.deezer ?? new DeezerAdapter()) as MusicPlatformAdapter<PlatformCredentials>,
      qobuz: (overrides?.qobuz ?? new QobuzAdapter()) as MusicPlatformAdapter<PlatformCredentials>,
      navidrome: (overrides?.navidrome ?? new NavidromeAdapter()) as MusicPlatformAdapter<PlatformCredentials>,
      jellyfin: (overrides?.jellyfin ?? new JellyfinAdapter()) as MusicPlatformAdapter<PlatformCredentials>,
      plex: (overrides?.plex ?? new PlexAdapter()) as MusicPlatformAdapter<PlatformCredentials>,
      bilibili: (overrides?.bilibili ?? new BilibiliAdapter()) as MusicPlatformAdapter<PlatformCredentials>,
      youtube: (overrides?.youtube ?? new YouTubeAdapter()) as MusicPlatformAdapter<PlatformCredentials>,
    };
  }

  get(platform: Platform): MusicPlatformAdapter<PlatformCredentials> {
    return this.adapters[platform];
  }
}
