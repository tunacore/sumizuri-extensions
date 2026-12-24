const BASE_URL = 'https://hentaihaven.com';
const manager = App.createRequestManager({ rateLimit: { requestsPerSecond: 2, requestsPerMinute: 60 } });

function clean(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function absoluteURL(value) {
  if (!value) return '';
  if (/^https?:\/\//i.test(value)) return value;
  if (value.startsWith('//')) return `https:${value}`;
  return `${BASE_URL}${value.startsWith('/') ? '' : '/'}${value}`;
}

async function get(url, referer) {
  const headers = { Accept: 'text/html,application/xhtml+xml,application/json' };
  if (referer) headers.Referer = referer;
  const response = await manager.schedule(App.createRequest({
    url,
    headers,
  }));
  if (response.status < 200 || response.status >= 300) throw new Error(`HentaiHaven returned HTTP ${response.status}`);
  const html = String(response.data || '');
  if (!html.trim()) throw new Error(`HentaiHaven returned an empty page for ${url}`);
  return html;
}

async function postPlayerData(url, episodeURL, ciphertext, key) {
  const boundary = '----SumizuriHentaiHavenForm';
  const fields = [
    ['action', 'zarat_get_data_player_ajax'],
    ['a', ciphertext],
    ['b', App.base64Encode(key)],
  ];
  const body = fields.map(([name, value]) =>
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
  ).join('') + `--${boundary}--\r\n`;
  const response = await manager.schedule(App.createRequest({
    url,
    method: 'POST',
    headers: {
      Accept: 'application/json, text/javascript, */*; q=0.01',
      'Accept-Language': 'en-US,en;q=0.9',
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      Origin: BASE_URL,
      Referer: episodeURL,
    },
    body,
  }));
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`HentaiHaven player API returned HTTP ${response.status}`);
  }
  return JSON.parse(String(response.data || ''));
}

function playerPayload($, html) {
  const scripts = $('script').map((_, node) => $(node).html() || '').get().join('\n');
  const playerURL = $('iframe[src*="player.php"], script[src*="player.php"], [data-src*="player.php"]')
    .map((_, node) => $(node).attr('src') || $(node).attr('data-src') || '').get().find(Boolean)
    || (html.match(/(?:https?:)?\/\/[^\s"'<>]*player\.php\?[^\s"'<>]+/i) || [])[0]
    || (html.match(/(?:\/[^\s"'<>]*\/)?player\.php\?[^\s"'<>]+/i) || [])[0];
  if (!playerURL) throw new Error('HentaiHaven episode page did not contain its player payload');
  const normalized = playerURL.replace(/&amp;/g, '&');
  const dataMatch = /[?&]data=([^&"'\s]+)/i.exec(normalized);
  if (!dataMatch) throw new Error('HentaiHaven player URL did not contain a data payload');
  const playerData = decodeURIComponent(dataMatch[1]);
  const apiMatch = /["']api_url["']\s*:\s*["']([^"']+)["']/i.exec(scripts);
  const apiURL = apiMatch ? apiMatch[1].replace(/\\\//g, '/') : `${BASE_URL}/wp-content/plugins/player-logic/api.php`;
  return { playerData, apiURL };
}

function playerFormData(encoded) {
  let decoded;
  try {
    decoded = atob(encoded);
  } catch (_) {
    throw new Error('HentaiHaven player payload could not be decoded');
  }
  const parts = decoded.split(':|:');
  const ciphertext = String(parts[0] || '').trim();
  const key = String(parts.slice().reverse().find((part) => part.includes('=') || part.length > 20) || '').trim();
  if (!ciphertext || !key) throw new Error('HentaiHaven player payload had an unexpected format');
  return { ciphertext, key };
}

function titleSlug(href) {
  const match = String(href || '').replace(/^https?:\/\/[^/]+/i, '').match(/^\/video\/([^/?#]+)/i);
  return match ? match[1] : '';
}

function listFromHTML(html) {
  const $ = cheerio.load(html);
  const results = [];
  const seen = {};
  $('a[href*="/video/"]').each((_, node) => {
    const link = $(node);
    const href = link.attr('href') || '';
    const slug = titleSlug(href);
    const image = link.find('img').first();
    const title = clean(link.find('.title').first().text() || link.attr('title') || image.attr('alt') || link.text())
      .replace(/\s+cover$/i, '');
    if (!slug || !title || seen[slug]) return;
    seen[slug] = true;
    const imageURL = absoluteURL(image.attr('data-src') || image.attr('data-lazy-src') || image.attr('src'));
    results.push({
      mangaId: slug,
      title,
      image: imageURL || undefined,
      medium: 'anime',
      ageRating: 18,
      webURL: `${BASE_URL}/video/${slug}/`,
    });
  });
  return { $, results };
}

function nextPage($, currentPage) {
  const rel = $('a[rel="next"]').first().attr('href');
  if (rel) return absoluteURL(rel);
  const pageLink = $('a').filter((_, el) => /^(next|older posts|read more\.\.\.)$/i.test(clean($(el).text()))).first().attr('href');
  if (pageLink) return absoluteURL(pageLink);
  return '';
}

function textAfterLabel($, label) {
  const found = $('*:contains("' + label + '")').filter((_, el) => $(el).children().length === 0 && clean($(el).text()) === label).first();
  return found.parent().find('a').map((_, el) => clean($(el).text())).get().filter(Boolean);
}

function parseDetails($, mangaId) {
  const title = clean($('h1').first().text() || $('meta[property="og:title"]').attr('content'))
    .replace(/\s*[—-]\s*Hentai Haven.*$/i, '');
  if (!title) throw new Error('HentaiHaven title details were not found');
  const image = absoluteURL($('meta[property="og:image"]').attr('content') || $('article img').first().attr('src'));
  const description = clean($('meta[property="og:description"]').attr('content') || $('article p').first().text());
  const tags = textAfterLabel($, 'Genre(s)');
  const year = textAfterLabel($, 'Release')[0] || '';
  const yearMatch = year.match(/\b(?:19|20)\d{2}\b/);
  return {
    mangaInfo: {
      mangaId: String(mangaId),
      title,
      image: image || undefined,
      desc: description,
      tags,
      status: 'UNKNOWN',
      year: yearMatch ? Number(yearMatch[0]) : undefined,
      medium: 'anime',
      ageRating: 18,
      webURL: `${BASE_URL}/video/${mangaId}/`,
    },
  };
}

function parseEpisodes($, mangaId) {
  const episodes = [];
  const seen = {};
  $('a[href*="/episode-"]').each((_, node) => {
    const link = $(node);
    const href = absoluteURL(link.attr('href'));
    const match = href.match(/\/episode-([^/?#]+)/i);
    if (!match || seen[href]) return;
    seen[href] = true;
    const raw = match[1];
    const parsed = raw.match(/^(\d+(?:\.\d+)?)(-.+)?$/);
    const label = clean(link.text());
    const dateText = label.match(/(?:\d{1,2}\s+[A-Za-z]+|[A-Za-z]+\s+\d{1,2}),?\s+\d{4}\b/)?.[0] || '';
    const episodeName = clean(dateText ? label.replace(dateText, '') : label).replace(/[\s,–—-]+$/, '');
    const number = parsed ? Number(parsed[1]) + (parsed[2] ? 0.5 : 0) : undefined;
    const titleMatch = episodeName.match(/Episode\s+\d+(?:\.\d+)?\s*(.*)/i);
    episodes.push({
      id: raw,
      mangaId: String(mangaId),
      name: episodeName || `Episode ${raw}`,
      number,
      title: titleMatch && clean(titleMatch[1]) ? clean(titleMatch[1]) : undefined,
      time: dateText ? Date.parse(dateText) || undefined : undefined,
      webURL: href,
    });
  });
  return episodes;
}

class Source {
  getSourceFeeds() {
    return [{ id: 'latest', name: 'New Hentai' }];
  }

  async getSearchResults(request, metadata) {
    const query = clean(request && request.title);
    const feed = clean(request && request.feed);
    const page = Number(metadata && metadata.page) || 1;
    const url = metadata && metadata.url
      ? metadata.url
      : query
        ? `${BASE_URL}/?s=${encodeURIComponent(query)}${page > 1 ? `&paged=${page}` : ''}`
        : feed && feed !== 'latest'
          ? `${BASE_URL}/genre/${encodeURIComponent(feed)}/${page > 1 ? `page/${page}/` : ''}`
          : page > 1 ? `${BASE_URL}/page/${page}/` : BASE_URL;
    const parsed = listFromHTML(await get(url));
    if (!parsed.results.length && !query) {
      const message = query ? `HentaiHaven search returned no titles for “${query}”` : `HentaiHaven returned no titles for ${feed || 'New Hentai'}`;
      throw new Error(message);
    }
    const next = nextPage(parsed.$, page);
    return { results: parsed.results, metadata: next ? { url: next, page: page + 1 } : undefined };
  }

  async getMangaDetails(mangaId) {
    const url = `${BASE_URL}/video/${encodeURIComponent(mangaId)}/`;
    return parseDetails(cheerio.load(await get(url)), mangaId);
  }

  async getChapters(mangaId) {
    const url = `${BASE_URL}/video/${encodeURIComponent(mangaId)}/`;
    return parseEpisodes(cheerio.load(await get(url)), mangaId);
  }

  async getChapterDetails(mangaId, chapterId) {
    return { id: String(chapterId), mangaId: String(mangaId), pages: [] };
  }

  async getVideos(mangaId, chapterId) {
    const url = `${BASE_URL}/video/${encodeURIComponent(mangaId)}/episode-${encodeURIComponent(chapterId)}`;
    const html = await get(url);
    const $ = cheerio.load(html);
    const direct = absoluteURL($('video source[src]').first().attr('src') || $('video[src]').first().attr('src')
      || $('source[data-hhaven-indexable-source]').first().attr('src'));
    if (direct) return [{ url: direct, quality: 'Auto', headers: { Origin: BASE_URL } }];

    const playerURL = absoluteURL($('iframe[src*="/player/"]').first().attr('src'));
    let payload;
    if (playerURL) {
      const series = /[?&]series=([^&]+)/i.exec(playerURL);
      const episode = /[?&]episode=([^&]+)/i.exec(playerURL);
      if (!series || !episode) throw new Error('HentaiHaven player URL did not contain series and episode');
      const apiURL = `${BASE_URL}/api/public/v1/player/source?series=${encodeURIComponent(decodeURIComponent(series[1]))}&episode=${encodeURIComponent(decodeURIComponent(episode[1]))}`;
      payload = JSON.parse(await get(apiURL, playerURL));
    } else {
      const { playerData, apiURL } = playerPayload($, html);
      const { ciphertext, key } = playerFormData(playerData);
      payload = await postPlayerData(apiURL, url, ciphertext, key);
    }
    const data = payload && payload.data;
    const sources = data && Array.isArray(data.sources) ? data.sources : [];
    if (!(payload.success === true || payload.status === true) || !sources.length) {
      throw new Error('HentaiHaven player API returned no video sources');
    }

    const auth = data.authorization || payload.authorization || {};
    const headers = { Origin: BASE_URL };
    if (auth.token) headers['X-Video-Token'] = String(auth.token);
    if (auth.expiration) headers['X-Video-Expiration'] = String(auth.expiration);
    if (auth.ip) headers['X-Video-Ip'] = String(auth.ip);
    const octopus = data.isOctopus === true;
    return sources.map((source) => {
      let videoURL = absoluteURL(source.src);
      if (octopus && /\/playlist\.m3u8(?:[?#].*)?$/i.test(videoURL)) {
        videoURL = videoURL.replace(/\/playlist\.m3u8(?=([?#]|$))/i, '/playlist_vp9.m3u8');
      }
      if (!/^https:\/\//i.test(videoURL)) throw new Error('HentaiHaven player API returned an invalid video URL');
      return {
        url: videoURL,
        quality: clean(source.label) || 'Auto',
        server: octopus ? 'Octopus' : 'HentaiHaven',
        headers,
      };
    });
  }
}

module.exports = { Source };
