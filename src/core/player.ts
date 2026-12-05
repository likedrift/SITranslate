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

export interface ControlSiblingSample {
  index: number;
  width: number;
  height: number;
  top: number;
  left: number;
  marginLeft: number;
  marginRight: number;
  marginTop: number;
  marginBottom: number;
  hasIcon: boolean;
  iconWidth?: number;
  iconHeight?: number;
  iconCenterY?: number;
}

export interface AdaptiveControlLayout {
  insertBeforeIndex: number;
  refIndex: number;
  width: number;
  height: number;
  iconSize: number;
  marginLeft: number;
  marginRight: number;
  marginTop: number;
  marginBottom: number;
  compact: boolean;
}

const clampInt = (n: number, min: number, max: number) => Math.max(min, Math.min(max, Math.round(n)));

/**
 * Derive button geometry and insertion slot dynamically from live sibling controls in the bar,
 * avoiding brittle site-specific pixel constants across player redesigns.
 */
export function computeAdaptiveControlLayout(siblings: ControlSiblingSample[]): AdaptiveControlLayout {
  const visible = siblings.filter(s => s.width >= 14 && s.height >= 14);
  const isIconShaped = (s: ControlSiblingSample) => s.width <= Math.max(s.height * 2.2, 56);
  const ref =
    visible.find(s => s.hasIcon && isIconShaped(s)) ??
    visible.find(isIconShaped) ??
    visible[0];
  if (!ref) {
    return {
      insertBeforeIndex: 0,
      refIndex: -1,
      width: 36,
      height: 28,
      iconSize: 20,
      marginLeft: 0,
      marginRight: 4,
      marginTop: 0,
      marginBottom: 0,
      compact: true
    };
  }
  const width = clampInt(ref.width, 28, 48);
  const height = clampInt(ref.height, 20, 48);
  const rawIcon = ref.iconWidth && ref.iconHeight ? Math.min(ref.iconWidth, ref.iconHeight) : Math.min(width, height) * 0.72;
  const iconSize = clampInt(rawIcon, 16, 22);
  return {
    insertBeforeIndex: ref.index,
    refIndex: ref.index,
    width,
    height,
    iconSize,
    marginLeft: clampInt(ref.marginLeft, 0, 16),
    marginRight: clampInt(ref.marginRight, 0, 16),
    marginTop: clampInt(ref.marginTop, 0, 12),
    marginBottom: clampInt(ref.marginBottom, 0, 12),
    compact: height <= 28
  };
}
