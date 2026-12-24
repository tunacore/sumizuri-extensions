// Source for https://fanfox.net
const BASE = 'https://fanfox.net';
const requests = App.createRequestManager({ rateLimit: { requestsPerSecond: 8 } });

function full(address) {
  if (!address) return '';
  if (/^http:/i.test(address)) return 'https:' + address.slice(5);
  if (/^https:/i.test(address)) return address;
  if (address.indexOf('//') === 0) return 'https:' + address;
  return BASE + (address.charAt(0) === '/' ? address : '/' + address);
}


async function load(path, options) {
  const response = await requests.schedule(App.createRequest(Object.assign({
    url: full(path), method: 'GET', headers: { 'User-Agent': 'Mozilla/5.0' }
  }, options || {})));
  if (response.status >= 400) throw new Error('FanFox returned HTTP ' + response.status);
  return response;
}

function statusOf(text) {
  const value = (text || '').toLowerCase();
  if (value.indexOf('ongoing') >= 0) return 'ONGOING';
  if (value.indexOf('completed') >= 0) return 'COMPLETED';
  if (value.indexOf('hiatus') >= 0) return 'HIATUS';
  if (value.indexOf('cancelled') >= 0 || value.indexOf('canceled') >= 0) return 'CANCELLED';
  return 'UNKNOWN';
}

function unpack(code) {
    const match = code.match(/eval\(function\(p,a,c,k,e,d\).*?\('([\s\S]*?)',(\d+),(\d+),'([\s\S]*?)'\.split\('\|'\),0,\{\}\)\)/);
  if (!match) throw new Error('FanFox image response format was not recognized');
    let packed = match[1].replace(/\\'/g, "'").replace(/\\\\/g, '\\\\');
  const radix = Number(match[2]);
  const count = Number(match[3]);
  const words = match[4].split('|');
  function token(n) {
    let out = '';
    while (n) {
      const digit = n % radix;
      out = (digit > 35 ? String.fromCharCode(digit + 29) : digit.toString(radix)) + out;
      n = Math.floor(n / radix);
    }
    return out || '0';
  }
  for (let i = count - 1; i >= 0; i--) {
    const key = token(i);
        if (words[i]) packed = packed.replace(new RegExp('\\b' + key + '\\b', 'g'), words[i]);
  }
  return packed;
}

function imageList(script) {
  const decoded = unpack(script);
  const baseMatch = decoded.match(/var\s+pix="([^"]+)"/);
  const listMatch = decoded.match(/var\s+pvalue=(\[[\s\S]*?\])/);
  if (!baseMatch || !listMatch) throw new Error('FanFox image URLs were missing');
  let paths;
  try { paths = JSON.parse(listMatch[1]); } catch (_) { throw new Error('FanFox image URL list was invalid'); }
  return paths.map(path => full(baseMatch[1] + path)).filter(Boolean).slice(0, 1);
}


class Source {
  getSourceFeeds() {
    return [
      { id: 'latest', name: 'Latest Updates' },
      { id: 'popular', name: 'Popular' }
    ];
  }

  async getSearchResults(request, metadata) {
    const page = metadata && metadata.page ? metadata.page : 1;
    const query = request && request.title ? request.title.trim() : '';
    const feed = request && request.feed;
    let path;
    if (query) path = '/search?title=' + encodeURIComponent(query) + '&page=' + page;
    else if (feed === 'popular') path = '/ranking/?page=' + page;
    else if (feed === 'latest') path = '/releases/';
    else path = '/search?title=&page=' + page;
    const response = await load(path);
    const $ = cheerio.load(response.data);
    const results = $('.manga-list-4-list li, .manga-list-1-list li').map((_, el) => {
      const item = $(el);
      const link = item.find('.manga-list-4-item-title a, .manga-list-1-item-title a').first();
      const href = link.attr('href') || item.find('a').first().attr('href');
      const title = link.text().trim() || link.attr('title') || '';
      const image = full(item.find('img.manga-list-4-cover, img.manga-list-1-cover').attr('src'));
      if (!href || !title) return null;
      return { mangaId: href, title, image, referer: BASE + '/' };
    }).get().filter(Boolean);
      return { results, metadata: !feed && results.length >= 12 ? { page: page + 1 } : undefined };
  }


  async getMangaDetails(mangaId) {
    const response = await load(mangaId);
    const $ = cheerio.load(response.data);
    const panel = $('.detail-info-right').first();
    const title = panel.find('.detail-info-right-title-font').text().trim();
    const cover = $('.detail-info-left img').first().attr('src') ||
      $('.detail-info-cover img').first().attr('src');
    const desc = panel.find('.detail-info-right-content').text().trim() ||
      panel.find('.detail-info-right-intro').text().trim();
    const author = panel.find('a[href*="/search/author/"]').map((_, el) => $(el).text().trim()).get().join(', ');
    const tags = panel.find('a[href*="/directory/"]').map((_, el) => $(el).text().trim()).get();
    return {
      mangaInfo: {
        title: title || $('title').text().trim(),
        image: full(cover),
        desc,
        status: statusOf(panel.find('.detail-info-right-title-tip').text()),
        author,
            tags,
          referer: full(mangaId)
      }
    };
  }

  async getChapters(mangaId) {
    const response = await load(mangaId);
    const $ = cheerio.load(response.data);
    const chapters = $('.detail-main-list a[href*=".html"]').map((_, el) => {
      const link = $(el);
      const name = link.find('.title3').text().trim() || link.attr('title') || link.text().trim();
      const date = link.find('.title2').text().trim();
      const numberMatch = name.match(/(?:Ch\.?\s*|c)([0-9]+(?:\.[0-9]+)?)/i);
      const time = Date.parse(date);
      return {
        id: link.attr('href'),
        name,
        number: numberMatch ? Number(numberMatch[1]) : 0,
        time: isNaN(time) ? 0 : time
      };
    }).get().filter(chapter => chapter.id && chapter.name);
    if (!chapters.length) throw new Error('FanFox chapter list was empty');
    return chapters;
  }

  async getChapterDetails(mangaId, chapterId) {
    const response = await load(chapterId);
    const $ = cheerio.load(response.data);
    const scripts = $('script').map((_, el) => $(el).html() || '').get().join('\n');
      const idMatch = scripts.match(/var\s+chapterid\s*=\s*(\d+)/i);
      const countMatch = scripts.match(/var\s+imagecount\s*=\s*(\d+)/i);
    if (!idMatch || !countMatch) throw new Error('FanFox reader did not expose chapter image data');
    const count = Number(countMatch[1]);
    const referer = full(chapterId);
    const endpoint = referer.substring(0, referer.lastIndexOf('/') + 1) + 'chapterfun.ashx';
      const pageRequests = [];
      for (let page = 1; page <= count; page++) {
        const body = 'cid=' + idMatch[1] + '&page=' + page;
        pageRequests.push(load(endpoint, {
          method: 'POST',
          body,
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'Referer': referer,
            'X-Requested-With': 'XMLHttpRequest'
          }
        }));
      }
      const responses = await Promise.all(pageRequests);
      const pages = [];
      responses.forEach(imageResponse => pages.push(...imageList(imageResponse.data)));

    if (!pages.length) throw new Error('FanFox returned no page images');
    return { id: chapterId, mangaId, pages, referer };
  }

  getSearchTags() {
    return [
      { id: 'action', label: 'Action' }, { id: 'adventure', label: 'Adventure' },
      { id: 'comedy', label: 'Comedy' }, { id: 'drama', label: 'Drama' },
      { id: 'fantasy', label: 'Fantasy' }, { id: 'romance', label: 'Romance' },
      { id: 'shounen', label: 'Shounen' }, { id: 'shoujo', label: 'Shoujo' },
      { id: 'supernatural', label: 'Supernatural' }
    ];
  }
}

module.exports = { Source };
