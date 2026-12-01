import type {CaptionStyle} from './caption-layout';

export type PlayerSite = 'youtube' | 'bilibili' | 'twitch';

export interface PlayerState {
  speech: {state:string;message:string;needsActivation?:boolean};
  captions: {state:string;message:string};
  shortcut: string;
  showOriginal: boolean;
  captionStyle: CaptionStyle;
  fontSize: number;
  sceneContext?: {
    enabled: boolean;
    activeId: string;
    activeName: string;
    hasContent: boolean;
    count: number;
    scope?: 'page' | 'global' | 'none';
  };
}

export function detectPlayerSite(url: string): PlayerSite | undefined {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:') return undefined;
    const h = u.hostname.toLowerCase();
    if (h === 'youtube.com' || h.endsWith('.youtube.com')) return 'youtube';
    if (h === 'bilibili.com' || h.endsWith('.bilibili.com')) return 'bilibili';
    if (h === 'twitch.tv' || h.endsWith('.twitch.tv')) return 'twitch';
    return undefined;
  } catch {
    return undefined;
  }
}

export function isYouTubePage(url: string): boolean {
  return detectPlayerSite(url) === 'youtube';
}

export function isSupportedPlayerPage(url: string): boolean {
  return detectPlayerSite(url) !== undefined;
}
