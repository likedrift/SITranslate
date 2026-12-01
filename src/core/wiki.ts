export type WikiLang = 'zh' | 'en' | 'ja';

export interface WikiReference {
  lang: WikiLang;
  title: string;
  url: string;
  extract: string;
}

export interface WikiLookupResult {
  reference?: WikiReference;
  queriesTried: string[];
  status: 'found' | 'not_found' | 'skipped_long_input' | 'unreachable';
}

export interface WikiLookupOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  baseUrlForLang?: (lang: WikiLang) => string;
}

const DEFAULT_TIMEOUT_MS = 4500;
const MAX_EXTRACT_CHARS = 1200;

const PLATFORM_SUFFIX = /\s*[-_|–—·]\s*(YouTube|哔哩哔哩.*|bilibili.*|Twitch.*|西瓜视频.*|腾讯视频.*|爱奇艺.*|优酷.*|Wikipedia.*|维基百科.*)$/i;
const NOISE_BRACKETS = /[【\[（(][^】\]）)]{0,24}(官方|中字|双语|生肉|熟肉|字幕|完整版|高清|4K|1080P|60FPS|HD|MV|PV|Official|Full|Audio|Video|Live|Clip|Shorts|Sub|ENG|JPN|CHN|纪录片|切片|录播|合集|直播|搬运|转载|精校)[^】\]）)]{0,16}[】\]）)]/gi;
const NOISE_WORDS = /\b(official\s*(video|audio|mv|trailer|documentary)?|full\s*(movie|documentary|concert|album|episode)?|documentary|interview|live\s*performance|reaction|review|clips?|highlight|shorts|hd|4k|1080p|eng\s*sub|subtitled)\b/gi;
const CJK_NOISE = /(完整版|官方中字|双语字幕|生肉|熟肉|精校|纪录片|记录片|访谈|采访|现场版|演唱会|巡演|切片|录播|回放|直播间|合集|解说|介绍|背景知识|科普|是什么|是谁)/g;

const DISAMBIGUATION_RE = /(消歧义|消歧義|曖昧さ回避|disambiguation|may refer to|can refer to|是指以下|可以指：|可以指:)/i;

function cleanText(raw: unknown, max: number): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function stripNoise(raw: string): string {
  return raw
    .replace(PLATFORM_SUFFIX, '')
    .replace(NOISE_BRACKETS, ' ')
    .replace(NOISE_WORDS, ' ')
    .replace(CJK_NOISE, ' ')
    .replace(/[《》「」『』""''【】\[\]()（）|｜/\\:：·•—–-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Extracts 1-3 focused entity search candidates from user hint and page metadata. */
export function extractWikiQueries(source: {
  userHint?: string;
  title?: string;
  channel?: string;
  tags?: string[];
}): string[] {
  const candidates: string[] = [];
  const push = (raw: string) => {
    const cleaned = stripNoise(cleanText(raw, 120));
    if (!cleaned || cleaned.length < 2 || cleaned.length > 64) return;
    if (!candidates.some(c => c.toLowerCase() === cleaned.toLowerCase())) {
      candidates.push(cleaned);
    }
  };

  const hint = cleanText(source.userHint, 200);
  if (hint) {
    // Also extract quoted entity names like 《结束乐队》 or 「Radiohead」 first.
    for (const m of hint.matchAll(/[《「『"“]([^》」』"”]{2,32})[》」』"”]/g)) push(m[1]);
    push(hint);
  }

  const title = cleanText(source.title, 200);
  if (title) {
    for (const m of title.matchAll(/[《「『]([^》」』]{2,32})[》」』]/g)) push(m[1]);
    // Often "Band Name: Documentary Title" -> try left segment before colon/dash.
    const cleanTitle = title.replace(PLATFORM_SUFFIX, '').trim();
    const head = cleanTitle.split(/\s*[:：\-–—|｜]\s*/)[0] ?? '';
    if (head && head.length >= 2 && head.length <= 48) push(head);
    push(cleanTitle);
  }

  if (source.channel) push(source.channel);
  if (Array.isArray(source.tags)) {
    for (const tag of source.tags.slice(0, 3)) push(tag);
  }

  return candidates.slice(0, 3);
}

/** Selects preferred Wikipedia language editions based on script of the query. */
export function preferredWikiLangs(query: string): WikiLang[] {
  const hasKana = /[\u3040-\u30ff]/.test(query);
  const hasCjk = /[\u4e00-\u9fff]/.test(query);
  if (hasKana) return ['ja', 'zh', 'en'];
  if (hasCjk) return ['zh', 'en'];
  return ['en', 'zh'];
}

function normalizeForMatch(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

function extractTokens(text: string): string[] {
  const lower = text.toLowerCase();
  const latin = lower.match(/[a-z0-9]{2,}/g) ?? [];
  const cjkRuns = lower.match(/[\u3040-\u30ff\u4e00-\u9fff]{2,}/g) ?? [];
  const tokens = [...latin];
  for (const run of cjkRuns) {
    tokens.push(run);
    if (run.length > 2) {
      for (let i = 0; i <= run.length - 2; i++) tokens.push(run.slice(i, i + 2));
    }
  }
  return [...new Set(tokens)];
}

/**
 * Strict anti-mismatch filter so unrelated Wiki pages never poison translation context.
 * Rejects disambiguation entries and weak partial matches.
 */
export function isRelevantWikiMatch(
  query: string,
  candidateTitle: string,
  candidateSnippet: string,
  contextBlob = ''
): boolean {
  const plainSnippet = candidateSnippet.replace(/<[^>]+>/g, ' ').trim();
  if (DISAMBIGUATION_RE.test(candidateTitle) || DISAMBIGUATION_RE.test(plainSnippet.slice(0, 120))) {
    return false;
  }
  const cleanTitle = candidateTitle.replace(/\s*[（(][^）)]{1,24}[）)]\s*$/, '').trim();
  const normQuery = normalizeForMatch(query);
  const normTitle = normalizeForMatch(cleanTitle);
  if (!normQuery || !normTitle) return false;

  const isCjkTitle = /[\u3040-\u30ff\u4e00-\u9fff]/.test(normTitle);
  const minLen = isCjkTitle ? 2 : 3;
  if (normTitle.length < minLen) return false;

  // Exact match or clean containment of the entity title inside the query (e.g. query="Radiohead tour", title="Radiohead").
  if (normTitle === normQuery) return true;
  if (normQuery.includes(normTitle) && (normTitle.length >= (isCjkTitle ? 2 : 4))) return true;
  if (normTitle.includes(normQuery) && normQuery.length >= (isCjkTitle ? 2 : 4)) return true;

  // Token overlap fallback: require >= 60% of query tokens to appear in the title, or strong title+context match.
  const qTokens = extractTokens(query);
  const tTokens = new Set(extractTokens(cleanTitle));
  if (!qTokens.length) return false;
  const matchedInTitle = qTokens.filter(t => tTokens.has(t)).length;
  if (matchedInTitle / qTokens.length >= 0.6) return true;

  // Cross-language match check (e.g., query in Chinese/English matching English/Chinese Wiki title via snippet + context).
  if (matchedInTitle >= 1 && contextBlob) {
    const ctxNorm = normalizeForMatch(contextBlob);
    if (ctxNorm.includes(normTitle) && normTitle.length >= (isCjkTitle ? 2 : 4)) return true;
  }

  return false;
}

async function fetchJson(url: string, fetchImpl: typeof fetch, timeoutMs: number): Promise<any> {
  const res = await fetchImpl(url, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/**
 * Searches zh/en/ja Wikipedia for a high-confidence background summary of the entity/topic.
 * Strictly user-triggered; never throws on network unavailability (gracefully returns status='unreachable').
 */
export async function lookupWikiReference(
  source: { userHint?: string; title?: string; channel?: string; tags?: string[]; description?: string },
  options: WikiLookupOptions = {}
): Promise<WikiLookupResult> {
  const hintLen = cleanText(source.userHint, 2500).length;
  // When user already pasted a long reference passage (>= 80 chars), compress it directly without extra web calls.
  if (hintLen >= 80) {
    return { queriesTried: [], status: 'skipped_long_input' };
  }

  const queries = extractWikiQueries(source);
  if (!queries.length) {
    return { queriesTried: [], status: 'not_found' };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const baseUrlForLang = options.baseUrlForLang ?? ((lang: WikiLang) => `https://${lang}.wikipedia.org`);
  const contextBlob = [source.userHint, source.title, source.channel, ...(source.tags ?? []), source.description]
    .filter(Boolean)
    .join(' ');

  let anySucceeded = false;

  for (const query of queries) {
    const langs = preferredWikiLangs(query).slice(0, 2);
    const searchResults = await Promise.all(
      langs.map(async lang => {
        const base = baseUrlForLang(lang).replace(/\/+$/, '');
        const searchUrl = `${base}/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=3&format=json&utf8=1&origin=*`;
        try {
          const data = await fetchJson(searchUrl, fetchImpl, timeoutMs);
          anySucceeded = true;
          const items = Array.isArray(data?.query?.search) ? data.query.search : [];
          for (const item of items) {
            const title = typeof item?.title === 'string' ? item.title : '';
            const snippet = typeof item?.snippet === 'string' ? item.snippet : '';
            if (title && isRelevantWikiMatch(query, title, snippet, contextBlob)) {
              return { lang, title, base };
            }
          }
          return undefined;
        } catch {
          return undefined;
        }
      })
    );

    const hit = searchResults.find(Boolean);
    if (!hit) continue;

    try {
      const extractUrl = `${hit.base}/w/api.php?action=query&prop=extracts&exintro=1&explaintext=1&exchars=${MAX_EXTRACT_CHARS}&redirects=1&titles=${encodeURIComponent(hit.title)}&format=json&utf8=1&origin=*`;
      const data = await fetchJson(extractUrl, fetchImpl, timeoutMs);
      const pages = data?.query?.pages && typeof data.query.pages === 'object' ? Object.values(data.query.pages) : [];
      const page = pages[0] as { title?: string; extract?: string; missing?: unknown } | undefined;
      const extract = cleanText(page?.extract, MAX_EXTRACT_CHARS);
      const finalTitle = cleanText(page?.title, 120) || hit.title;
      if (extract && extract.length >= 24 && !DISAMBIGUATION_RE.test(extract.slice(0, 140))) {
        return {
          reference: {
            lang: hit.lang,
            title: finalTitle,
            url: `${hit.base}/wiki/${encodeURIComponent(finalTitle.replace(/ /g, '_'))}`,
            extract
          },
          queriesTried: queries,
          status: 'found'
        };
      }
    } catch {
      // Fall through to next candidate query or clean fallback.
    }
  }

  return {
    queriesTried: queries,
    status: anySucceeded ? 'not_found' : 'unreachable'
  };
}
