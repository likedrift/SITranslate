import type {CaptionStyle} from './caption-layout';
import {subtitleText} from './subtitles';

export type PlayerSite = 'youtube' | 'bilibili' | 'twitch';

export const YOUTUBE_PLAYER = '#movie_player, .html5-video-player';
export const YOUTUBE_DELHI_BAR = '#movie_player .ytp-right-controls-left, .html5-video-player .ytp-right-controls-left';
export const PLAYER_CONTROL_BARS = {
  youtube: YOUTUBE_DELHI_BAR + ', #movie_player .ytp-right-controls, .html5-video-player .ytp-right-controls',
  bilibili: '.bpx-player-control-bottom-right, .squirtle-controller-wrap-right, .bilibili-player-video-control-bottom-right, .web-player-controller-wrap .right-area',
  twitch: '.player-controls__right-control-group, [data-a-target="player-controls"] [class*="right-control-group"]'
};

export function isYouTubeControlBar(el: Element): boolean {
  return el.matches('.ytp-right-controls, .ytp-right-controls-left');
}

const twitchContainer = ':is([data-a-target="player-captions-container"], .player-captions-container)';
export const CAPTION_SELECTORS = {
  youtube: '.ytp-caption-segment, .ytp-caption-window-container [class*="caption-segment"]',
  bilibili: '.bpx-player-subtitle-panel-text, .bili-subtitle-x-subtitle-panel-text, .squirtle-subtitle-item-text, .bilibili-player-video-subtitle-item-text',
  twitch: twitchContainer + ', ' + twitchContainer + ' :is(div, span)'
};
export const YOUTUBE_VISUAL_LINE = '.caption-visual-line';

function visible(el: Element) {
  return el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible';
}

// Caption containers and their children can both expose the same rendered text.
function visibleLeaves(root: ParentNode, selector: string) {
  const nodes = [...root.querySelectorAll<HTMLElement>(selector)].filter(visible);
  const leaves = new Set(nodes);
  for (const node of nodes) {
    for (let parent = node.parentElement; parent && parent !== root; parent = parent.parentElement) {
      leaves.delete(parent);
    }
  }
  return [...leaves];
}

function joinSegments(parts: string[]) {
  let out = '';
  for (const raw of parts) {
    if (/[A-Za-z0-9]$/.test(out) && /^[A-Za-z0-9]/.test(raw)) out += ' ';
    out += raw;
  }
  return subtitleText(out);
}

export function readSiteCaptionLines(site: PlayerSite, root: ParentNode): string[] {
  const selector = CAPTION_SELECTORS[site];
  if (site !== 'youtube') return visibleLeaves(root, selector).map(el => subtitleText(el.innerText)).filter(Boolean);

  const visualLines = [...root.querySelectorAll<HTMLElement>(YOUTUBE_VISUAL_LINE)].filter(visible);
  if (visualLines.length) {
    return visualLines.map(line => {
      const parts = visibleLeaves(line, selector);
      return parts.length ? joinSegments(parts.map(el => el.innerText)) : subtitleText(line.innerText);
    }).filter(Boolean);
  }
  // Older players only expose positioned segments. Group those on the same baseline.
  const lines: string[] = [];
  let group: string[] = [], lastTop = Number.NaN, lastHeight = 0;
  for (const segment of visibleLeaves(root, selector)) {
    const rect = segment.getBoundingClientRect();
    if (Math.abs(rect.top - lastTop) > Math.max(8, lastHeight * 0.6)) {
      lines.push(joinSegments(group));
      group = [];
    }
    group.push(segment.innerText);
    lastTop = rect.top;
    lastHeight = rect.height;
  }
  lines.push(joinSegments(group));
  return lines.filter(Boolean);
}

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

// Treat chapter links, playback offsets and URL fragments as the same video.
export function playerVideoKey(site:PlayerSite|undefined,href:string):string{
  if(!site)return '';
  const u=new URL(href);
  if(site==='youtube')return u.searchParams.get('v')||u.pathname.match(/^\/(?:shorts|live|embed)\/([^/]+)/)?.[1]||u.pathname;
  if(site==='bilibili')return `${u.pathname}?p=${u.searchParams.get('p')??'1'}`;
  return u.pathname;
}

export function seekVideo(video:HTMLVideoElement|undefined,timeSec:unknown):boolean{
  if(!video?.isConnected||typeof timeSec!=='number'||!Number.isFinite(timeSec))return false;
  try{
    video.currentTime=Math.max(0,timeSec);
    return true;
  }catch{return false;}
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
