const BASE = 'https://hstream.moe';
const requests = App.createRequestManager({ rateLimit: { requestsPerSecond: 2 } });

class Source {
  getSourceFeeds() {
    return [{ id: 'latest', name: 'Latest' }];
  }

  async getSearchResults(request, metadata) {
    const page = metadata && metadata.page ? metadata.page : 1;
    const query = (request.title || '').trim();
    const url = query
      ? BASE + '/search?search=' + encodeURIComponent(query) + '&page=' + page
      : (page === 1 ? BASE + '/' : BASE + '/?page=' + page);
    const response = await requests.schedule(App.createRequest({ url, method: 'GET' }));
    if (response.status < 200 || response.status >= 400) throw new Error('Catalog request failed: ' + response.status);
    const $ = cheerio.load(response.data);
    const results = [];
    $('a[href*="/hentai/"]').each((_, el) => {
      const href = $(el).attr('href') || '';
      const image = $(el).find('img').first().attr('src') || $(el).find('img').first().attr('data-src');
      const title = $(el).find('img').first().attr('alt') || $(el).text().trim().split('\n').map(x => x.trim()).filter(Boolean)[1];
      if (!href || !title || !image || href.indexOf('#') >= 0) return;
      const episodeUrl = href.indexOf('http') === 0 ? href : BASE + (href.charAt(0) === '/' ? href : '/' + href);
      const slug = episodeUrl.split('/').pop().replace(/-\d+$/, '');
      const id = BASE + '/hentai/' + slug;
      const seriesTitle = title.trim().replace(/\s+-\s+\d+$/, '');
      if (results.some(item => item.mangaId === id)) return;
      const imageUrl = image.indexOf('http') === 0 ? image : BASE + image;
      const seriesCover = imageUrl.slice(0, imageUrl.lastIndexOf('/') + 1) + 'cover-ep-1.webp';
      results.push({ mangaId: id, title: seriesTitle, image: seriesCover });
    });
    const next = $('a[rel="next"]').attr('href') || '';
    return { results, metadata: next ? { page: page + 1 } : undefined };
  }

  async getMangaDetails(mangaId) {
    const response = await requests.schedule(App.createRequest({ url: mangaId, method: 'GET' }));
    if (response.status < 200 || response.status >= 400) throw new Error('Episode request failed: ' + response.status);
    const $ = cheerio.load(response.data);
    const title = $('h1').first().text().trim() || $('meta[property="og:title"]').attr('content') || '';
    const imagePath = $('main img').first().attr('src') || $('meta[property="og:image"]').attr('content') || $('img').first().attr('src') || '';
    const image = imagePath.indexOf('http') === 0 ? imagePath : BASE + (imagePath.charAt(0) === '/' ? imagePath : '/' + imagePath);
    const desc = $('meta[name="description"]').attr('content') || '';
    const tags = [];
    $('a[href*="/tag/"], a[href*="/genre/"]').each((_, el) => {
      const label = $(el).text().trim();
      if (label && !tags.some(tag => tag.id === label.toLowerCase())) tags.push({ id: label.toLowerCase(), label });
    });
    return { mangaInfo: { title, image, desc, status: 'COMPLETED', author: '', tags } };
  }

  async getChapters(mangaId) {
    const slug = mangaId.split('/').pop().replace(/-\d+$/, '');
    const seriesUrl = BASE + '/hentai/' + slug;
    const response = await requests.schedule(App.createRequest({ url: seriesUrl, method: 'GET' }));
    if (response.status < 200 || response.status >= 400) throw new Error('Series request failed: ' + response.status);
    const $ = cheerio.load(response.data);
    const chapters = [];
    $('a[href*="/hentai/"]').each((_, el) => {
      const href = $(el).attr('href') || '';
      const title = $(el).find('img').first().attr('alt') || $(el).text().trim();
      if (!href || !title || href.indexOf('#') >= 0) return;
      const id = href.indexOf('http') === 0 ? href : BASE + (href.charAt(0) === '/' ? href : '/' + href);
      const idSlug = id.split('/').pop();
      if (idSlug.indexOf(slug + '-') !== 0 || chapters.some(ch => ch.id === id)) return;
      const match = title.match(/(?:-|Episode\s*)(\d+)\s*$/i);
      chapters.push({ id, name: title.trim(), number: match ? Number(match[1]) : chapters.length + 1, time: 0, group: '', volume: '' });
    });
    if (!chapters.length) {
      const title = $('h1').first().text().trim() || mangaId.split('/').pop();
      const match = title.match(/(?:-|Episode\s*)(\d+)\s*$/i);
      chapters.push({ id: mangaId, name: title, number: match ? Number(match[1]) : 1, time: 0, group: '', volume: '' });
    }
    return chapters.sort((a, b) => b.number - a.number);
  }

  async getChapterDetails(mangaId, chapterId) {
    const response = await requests.schedule(App.createRequest({ url: chapterId, method: 'GET' }));
    if (response.status < 200 || response.status >= 400) throw new Error('Episode request failed: ' + response.status);
    const $ = cheerio.load(response.data);
    const pages = $('a[href*="/gallery-ep-"] img').map((_, el) => { const src = $(el).attr('src') || ''; return src.indexOf('http') === 0 ? src : BASE + (src.charAt(0) === '/' ? src : '/' + src); }).get().filter(Boolean);
    return { id: chapterId, mangaId, pages, referer: chapterId };
  }

  async getVideos(mangaId, chapterId) {
    const page = await App.executeInWebView({
      url: chapterId,
      script: "setTimeout(() => window.__reportResult(JSON.stringify(Array.from(document.querySelectorAll('video source[src], video[src]')).map(el => ({url: el.src || el.getAttribute('src')})))), 5000)",
      timeoutMs: 30000
    });
    if (page.error) throw new Error('Could not load episode player: ' + page.error);
    let sources = [];
    try { sources = JSON.parse(page.value || '[]'); } catch (_) { sources = []; }
    const videos = [];
    sources.forEach(item => {
      const url = item.url;
      if (!url || !/^https?:\/\//i.test(url) || videos.some(video => video.url === url)) return;
      const quality = url.match(/\/(\d{3,4}i?)\/manifest/i);
      videos.push({ url, quality: quality ? quality[1] + 'p' : 'Default', headers: { Referer: chapterId } });
    });
    if (!videos.length) throw new Error('No playable video sources found on this episode.');
    return videos;
  }

  async getSearchTags() {
    const response = await requests.schedule(App.createRequest({ url: BASE + '/search', method: 'GET' }));
    if (response.status < 200 || response.status >= 400) throw new Error('Could not load search filters: ' + response.status);
    const $ = cheerio.load(response.data);
    const tags = [];
    $('input[type="checkbox"][name="tags[]"]').each((_, el) => {
      const id = $(el).attr('value') || '';
      const label = $(el).parent().text().trim();
      if (id && label && !tags.some(tag => tag.id === id)) tags.push({ id, label });
    });
    return tags;
  }
}

module.exports = { Source };