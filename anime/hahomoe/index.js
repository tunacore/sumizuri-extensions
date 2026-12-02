const BASE_URL = 'https://haho.moe';
const manager = App.createRequestManager({});
const sessionCookies = {};

function clean(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function absoluteURL(value) {
  if (!value) return '';
  if (/^https?:\/\//i.test(value)) return value;
  if (value.startsWith('//')) return `https:${value}`;
  if (value.startsWith('/')) return `${BASE_URL}${value}`;
  return `${BASE_URL}/${value}`;
}

function animeId(value) {
  const match = /\/anime\/([a-z0-9]+)\/?(?:[?#].*)?$/i.exec(String(value || ''));
  return match ? match[1] : '';
}

function animeURL(id) {
  if (!/^[a-z0-9]+$/i.test(String(id))) throw new Error('Invalid haho.moe anime id');
  return `${BASE_URL}/anime/${id}`;
}

function episodeURL(id, number) {
  if (!/^[a-z0-9]+$/i.test(String(id)) || !/^\d+$/.test(String(number))) {
    throw new Error('Invalid haho.moe episode address');
  }
  return `${animeURL(id)}/${number}`;
}

async function request(url, options) {
  const requestOptions = { ...(options || {}) };
  const headers = { ...(requestOptions.headers || {}) };
  const cookie = Object.keys(sessionCookies).map((name) => `${name}=${sessionCookies[name]}`).join('; ');
  if (cookie && url.startsWith(`${BASE_URL}/`)) headers.Cookie = cookie;
  requestOptions.headers = headers;
  const response = await manager.schedule(App.createRequest({ url, ...requestOptions }));
  const responseHeaders = response.headers || {};
  const setCookieKey = Object.keys(responseHeaders).find((name) => name.toLowerCase() === 'set-cookie');
  const setCookie = setCookieKey ? String(responseHeaders[setCookieKey]) : '';
  const cookiePattern = /(?:^|,\s*)(XSRF-TOKEN|hentai_aho_streaming_session)=([^;,]*)/g;
  let cookieMatch;
  while ((cookieMatch = cookiePattern.exec(setCookie))) sessionCookies[cookieMatch[1]] = cookieMatch[2];
  const challengeHeader = Object.keys(responseHeaders).some((name) => name.toLowerCase() === 'cf-mitigated' && String(responseHeaders[name]).toLowerCase() === 'challenge');
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`haho.moe returned HTTP ${response.status}`);
  }
  const data = String(response.data || '');
  if (challengeHeader || /<title[^>]*>\s*Just a moment\.\.\./i.test(data)) {
    throw new Error('haho.moe returned a security-check page');
  }
  return data;
}

async function getHTML(url, referer) {
  return request(url, {
    headers: {
      Accept: 'text/html,application/xhtml+xml',
      Referer: referer || `${BASE_URL}/`,
    },
  });
}

function parseDate(value) {
  const match = /^(\d{1,2})(?:st|nd|rd|th)?\s+of\s+([A-Za-z]+),\s*(\d{4})$/i.exec(clean(value));
  if (!match) return undefined;
  const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const month = months.indexOf(match[2].slice(0, 3).toLowerCase());
  if (month < 0) return undefined;
  return Date.UTC(Number(match[3]), month, Number(match[1]));
}

function parseRating(value) {
  const rating = parseFloat(clean(value));
  return Number.isFinite(rating) ? rating : undefined;
}

function cardFromElement($, node) {
  const link = $(node);
  const href = link.attr('href') || '';
  const id = animeId(href);
  const title = clean(link.attr('title') || link.find('.thumb-title, .text-primary').first().text());
  const image = absoluteURL(link.find('img').first().attr('src') || link.find('img').first().attr('data-src'));
  if (!id || !title) return null;
  const description = clean(link.attr('data-content'));
  const rating = parseRating(link.find('.rating').first().text());
  const views = clean(link.find('.views, .view').first().text());
  return {
    mangaId: id,
    title,
    image: image || undefined,
    summary: description || undefined,
    rating,
    views: views || undefined,
    medium: 'anime',
    ageRating: 18,
    webURL: animeURL(id),
  };
}

function cardsFromHTML(html) {
  const $ = cheerio.load(html);
  const results = [];
  const seen = {};
  $('a[href*="/anime/"]').each((_, node) => {
    const card = cardFromElement($, node);
    if (!card || seen[card.mangaId]) return;
    seen[card.mangaId] = true;
    results.push(card);
  });
  return { $, results };
}

function searchTags($) {
  const tags = [];
  const seen = {};
  $('a[href*="/genre/"], a[href*="/tag/"]').each((_, node) => {
    const link = $(node);
    const label = clean(link.text());
    const href = link.attr('href') || '';
    const match = /\/(?:genre|tag)\/([a-z0-9-]+)/i.exec(href);
    if (!label || !match || seen[match[1]]) return;
    seen[match[1]] = true;
    tags.push(label);
  });
  return tags;
}

function parseEpisodeNumber(href, id) {
  const match = new RegExp(`/anime/${id}/(\\d+)(?:[/?#]|$)`, 'i').exec(href);
  return match ? Number(match[1]) : 0;
}

function parseChapters(html, id) {
  const $ = cheerio.load(html);
  const chapters = [];
  const seen = {};
  $(`a[href*="/anime/${id}/"]`).each((_, node) => {
    const link = $(node);
    const href = link.attr('href') || '';
    const number = parseEpisodeNumber(href, id);
    if (!number || seen[number]) return;
    seen[number] = true;
    const title = clean(link.find('.episode-label .text-primary, .episode-label').first().text());
    const label = clean(link.find('.episode-number').first().text()) || `Episode ${number}`;
    const dateText = link.find('.date').first().text();
    const chapter = {
      id: String(number),
      mangaId: String(id),
      name: `${label}${title ? `: ${title}` : ''}`,
      title: title || undefined,
      number,
      time: parseDate(dateText),
      summary: clean(link.find('.desc').attr('data-content')) || undefined,
    };
    chapters.push(chapter);
  });
  return chapters.sort((a, b) => b.number - a.number);
}

function videoHost(url) {
  const match = /^https?:\/\/([^/]+)/i.exec(url);
  if (!match) return 'Video';
  return /filegasm/i.test(match[1]) ? 'Filegasm' : match[1].replace(/^www\./i, '');
}

async function postSearch(query) {
  const home = cheerio.load(await getHTML(`${BASE_URL}/`));
  const token = home('meta[name="csrf-token"]').attr('content');
  if (!token) throw new Error('haho.moe search token is missing from the home page');
  const response = await request(`${BASE_URL}/anime/search`, {
    method: 'POST',
    headers: {
      Accept: 'application/json, text/javascript, */*; q=0.01',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      Origin: BASE_URL,
      Referer: `${BASE_URL}/`,
      'X-CSRF-TOKEN': token,
      'X-Requested-With': 'XMLHttpRequest',
    },
    body: `q=${encodeURIComponent(query)}`,
  });
  let data;
  try {
    data = JSON.parse(response);
  } catch (_) {
    throw new Error('haho.moe search returned invalid JSON');
  }
  if (!Array.isArray(data)) throw new Error('haho.moe search returned an unexpected response');
  return data.map((item) => {
    const id = animeId(item.url);
    const title = clean(item.title);
    const image = absoluteURL(item.cover);
    if (!id || !title || !image) return null;
    return {
      mangaId: id,
      title,
      image,
      summary: undefined,
      tags: String(item.genre || '').split(',').map(clean).filter(Boolean),
      releaseDate: item.year ? String(item.year) : undefined,
      medium: 'anime',
      ageRating: 18,
      webURL: animeURL(id),
    };
  }).filter(Boolean);
}

class Source {
  getSourceFeeds() {
    return [{ id: 'featured', name: 'Featured Anime' }];
  }

  async getSearchResults(requestData, metadata) {
    const query = clean(requestData && requestData.title);
    if (query) return { results: await postSearch(query) };
    const parsed = cardsFromHTML(await getHTML(`${BASE_URL}/`));
    if (!parsed.results.length) throw new Error('haho.moe returned a Featured Anime page without titles');
    return { results: parsed.results };
  }

  async getMangaDetails(mangaId) {
    const url = animeURL(mangaId);
    const $ = cheerio.load(await getHTML(url));
    const title = clean($('h1').first().text() || $('meta[property="og:title"]').attr('content')).replace(/\s*[—-]\s*Hentai AHO Streaming.*$/i, '');
    const image = absoluteURL($('meta[property="og:image"]').attr('content') || $('.anime-cover img').first().attr('src'));
    if (!title || !image) throw new Error('haho.moe anime details are incomplete');
    const desc = clean($('meta[property="og:description"]').attr('content') || $('.description').first().text());
    const tags = searchTags($);
    const yearMatch = /\b(19\d{2}|20\d{2})\b/.exec(clean($('.year').first().text()) || $('body').text());
    return {
      mangaInfo: {
        mangaId: String(mangaId),
        title,
        image,
        desc,
        tags,
        status: 'UNKNOWN',
        releaseDate: yearMatch ? yearMatch[1] : undefined,
        ageRating: 18,
        medium: 'anime',
        webURL: url,
      },
    };
  }

  async getChapters(mangaId) {
    const url = animeURL(mangaId);
    const chapters = parseChapters(await getHTML(url), mangaId);
    if (!chapters.length) throw new Error('haho.moe anime page did not list episodes');
    return chapters;
  }

  async getChapterDetails(mangaId, chapterId) {
    return { id: String(chapterId), mangaId: String(mangaId), pages: [] };
  }

  async getVideos(mangaId, chapterId) {
    const url = episodeURL(mangaId, chapterId);
    const $episode = cheerio.load(await getHTML(url, animeURL(mangaId)));
    const embed = absoluteURL($episode('iframe[src*="/embed"]').first().attr('src'));
    if (!embed) throw new Error('This episode has no embedded video player');
    const $player = cheerio.load(await getHTML(embed, url));
    const videos = [];
    const seen = {};
    $player('video source[src]').each((_, node) => {
      const source = $player(node);
      const videoURL = absoluteURL(source.attr('src'));
      if (!videoURL || seen[videoURL]) return;
      seen[videoURL] = true;
      const quality = clean(source.attr('title')) || 'Auto';
      videos.push({
        url: videoURL,
        quality,
        server: videoHost(videoURL),
        headers: { Referer: `${BASE_URL}/` },
      });
    });
    if (!videos.length) throw new Error('The haho.moe player did not provide any video sources');
    return videos;
  }
}

module.exports = { Source };
