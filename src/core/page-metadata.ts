// Serialized by chrome.scripting.executeScript. Keep all DOM helpers inside this function.
export function extractPageMetadata(){
  // A method keeps the transpiled function free of module-level name helpers.
  const {pick}={
    pick(selectors:string[],minLen=1){
      for(const s of selectors){
        const text=document.querySelector(s)?.textContent?.trim();
        if(text&&text.length>=minLen)return text;
      }
      return '';
    }
  };
  const metaDesc=document.querySelector<HTMLMetaElement>('meta[property="og:description"],meta[name="description"]')?.content?.trim()??'';
  const metaAuthor=document.querySelector<HTMLMetaElement>('meta[name="author"],meta[itemprop="author"]')?.content?.trim()??'';
  const metaKeywords=(document.querySelector<HTMLMetaElement>('meta[name="keywords"]')?.content??'').split(/[,，、]+/).map(s=>s.trim()).filter(s=>s.length>=2&&s.length<=40);
  const channel=pick([
    'ytd-channel-name a',
    '#owner #channel-name',
    '.up-detail-top .up-name',
    '.up-name',
    '.room-owner-username',
    'h1.tw-title',
    '[data-a-target="user-channel-header-item"]'
  ],1)||metaAuthor;
  const collection=pick([
    '.video-pod__header .title',
    '.base-video-sections-v1 .first-line-title',
    '.part-title',
    'ytd-playlist-panel-renderer .title'
  ],2);
  const domTags=[...document.querySelectorAll('.tag-link, .video-tag-container a, a[href*="/hashtag/"], [data-a-target="stream-game-link"], .tw-tag')]
    .map(el=>el.textContent?.replace(/^#/,'').trim()??'')
    .filter(s=>s.length>=2&&s.length<=40);
  const tags=[...new Set([...domTags,...metaKeywords])].slice(0,12);
  const siteDesc=pick([
    '#description-inline-expander',
    'ytd-text-inline-expander #snippet-text',
    '.desc-info-text',
    '.basic-desc-info',
    '[data-a-target="stream-title"]',
    'article p',
    'main p'
  ],12);
  const h1=document.querySelector('h1')?.textContent?.trim()??'';
  const title=document.title?.trim()||h1;
  const description=[siteDesc,metaDesc].filter(Boolean).join('\n').slice(0,1500);
  return {title,channel:channel.slice(0,100),collection:collection.slice(0,120),tags,description};
}
