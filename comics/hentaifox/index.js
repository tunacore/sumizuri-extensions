const BASE_URL = 'https://hentaifox.com';
const REFERER = `${BASE_URL}/`;
const manager = App.createRequestManager({});

function absoluteURL(value) {
  if (!value) return '';
  if (/^https?:\/\//i.test(value)) return value;
  if (value.startsWith('//')) return `https:${value}`;
  if (value.startsWith('/')) return `${BASE_URL}${value}`;
  return `${BASE_URL}/${value}`;
}

function text(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function galleryId(value) {
  const match = /\/gallery\/(\d+)\/?(?:[?#].*)?$/.exec(String(value || ''));
  return match ? match[1] : '';
}

function galleryURL(id) {
  if (!/^\d+$/.test(String(id))) throw new Error('Invalid HentaiFox gallery id');
  return `${BASE_URL}/gallery/${id}/`;
}

function readerURL(id, page) {
  if (!/^\d+$/.test(String(id)) || !Number.isInteger(page) || page < 1) {
    throw new Error('Invalid HentaiFox reader address');
  }
  return `${BASE_URL}/g/${id}/${page}/`;
}

async function getHTML(url, referer) {
  const response = await manager.schedule(App.createRequest({
    url,
    headers: {
      Accept: 'text/html,application/xhtml+xml',
      Referer: referer || REFERER,
    },
  }));
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`HentaiFox returned HTTP ${response.status}`);
  }
  const html = String(response.data || '');
  if (/cf-mitigated|Just a moment\.\.\.|challenge-platform/i.test(html)) {
    throw new Error('HentaiFox returned a security-check page');
  }
  return html;
}

function cardsFromHTML(html) {
  const $ = cheerio.load(html);
  const cards = [];
  const seen = {};
  $('.lc_galleries .thumb').each((_, node) => {
    const card = $(node);
    const href = card.find('a[href*="/gallery/"]').first().attr('href');
    const id = galleryId(href);
    const title = text(card.find('.g_title').first().text());
    const image = absoluteURL(card.find('img').first().attr('data-src') || card.find('img').first().attr('src'));
    const category = text(card.find('.g_cat').first().text());
    if (!id || !title || !image) throw new Error('HentaiFox returned an incomplete gallery card');
    if (seen[id]) return;
    seen[id] = true;
    cards.push({
      mangaId: id,
      title,
      image,
      referer: REFERER,
      webURL: galleryURL(id),
      tags: category ? [category] : [],
      medium: 'comics',
      ageRating: 18,
    });
  });
  return { $, cards };
}

function nextPageURL($, currentURL) {
  let href = '';
  $('a.page-link').each((_, node) => {
    if (text($(node).text()).toLowerCase() === 'next') href = $(node).attr('href') || '';
  });
  if (!href || href === '#') return '';
  const next = absoluteURL(href);
  if (!next.startsWith(`${BASE_URL}/`) || next === currentURL) return '';
  return next;
}

function parseReaderPage(html, expectedPage, expectedTotal) {
  const $ = cheerio.load(html);
  const image = absoluteURL($('#gimg').attr('data-src') || $('#gimg').attr('src'));
  const heading = text($('h1').first().text());
  const headingMatch = /\bPage\s+(\d+)\b/i.exec(heading);
  const totalText = text($('.total_pages').first().text());
  const total = parseInt(totalText, 10);
  if (!image || !/^https:\/\//i.test(image)) {
    throw new Error(`HentaiFox reader page ${expectedPage} has no full-size image`);
  }
  if (!headingMatch || Number(headingMatch[1]) !== expectedPage) {
    throw new Error(`HentaiFox reader returned the wrong page for page ${expectedPage}`);
  }
  if (!Number.isInteger(total) || total < 1 || (expectedTotal && total !== expectedTotal)) {
    throw new Error('HentaiFox reader page count is missing or changed');
  }
  return { image, total };
}

async function mapWithLimit(items, limit, task) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await task(items[index]);
    }
  }
  const workers = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return results;
}

class Source {
  async getSearchResults(request, metadata) {
    const title = text(request && request.title);
    const currentURL = metadata && metadata.url
      ? metadata.url
      : title
        ? `${BASE_URL}/search/?q=${encodeURIComponent(title)}`
        : `${BASE_URL}/`;
    const html = await getHTML(currentURL, REFERER);
    const parsed = cardsFromHTML(html);
    const next = nextPageURL(parsed.$, currentURL);
    if (!parsed.cards.length) {
      const pageText = text(parsed.$('body').text());
      const isEmptySearch = title && (/\b0\s+results?\b/i.test(pageText) || /no galleries found|no results found/i.test(pageText));
      if (isEmptySearch) return { results: [] };
      throw new Error('HentaiFox returned a page without gallery results');
    }
    return {
      results: parsed.cards,
      metadata: next ? { url: next } : undefined,
    };
  }

  async getMangaDetails(mangaId) {
    const url = galleryURL(mangaId);
    const $ = cheerio.load(await getHTML(url, REFERER));
    const title = text($('h1').first().text());
    if (!title || /not found|error/i.test(title)) {
      throw new Error('HentaiFox gallery details were not found');
    }
    const imageNode = $('img[src*="/cover.jpg"]').first();
    const image = absoluteURL(imageNode.attr('src') || imageNode.attr('data-src'));
    if (!image || !/^https:\/\//i.test(image)) throw new Error('HentaiFox gallery cover is missing');
    const info = $('.info').first();
    const tags = [];
    const artists = [];
    const groups = [];
    const languages = [];
    let category = '';
    info.find('a').each((_, node) => {
      const link = $(node);
      const href = link.attr('href') || '';
      const label = text(link.text());
      if (!label) return;
      if (href.startsWith('/tag/')) tags.push(label);
      if (href.startsWith('/artist/')) artists.push(label);
      if (href.startsWith('/group/')) groups.push(label);
      if (href.startsWith('/language/')) languages.push(label);
      if (!category && href.startsWith('/category/')) category = label;
    });
    const pageMatch = /\bPages\s*:\s*(\d+)/i.exec(text(info.text()));
    const description = [];
    if (category) description.push(`Category: ${category}`);
    if (languages.length) description.push(`Languages: ${languages.join(', ')}`);
    if (tags.length) description.push(`Tags: ${tags.join(', ')}`);
    if (pageMatch) description.push(`Pages: ${pageMatch[1]}`);
    const authors = artists.concat(groups.map((name) => `Group: ${name}`));
    return {
      mangaInfo: {
        mangaId: String(mangaId),
        title,
        image,
        referer: url,
        webURL: url,
        author: authors.join(', ') || undefined,
        tags: category ? [category].concat(tags) : tags,
        desc: description.join('\n'),
        status: 'UNKNOWN',
        medium: 'comics',
        ageRating: 18,
      },
    };
  }

  async getChapters(mangaId) {
    galleryURL(mangaId);
    return [{ id: 'gallery', mangaId: String(mangaId), name: 'Full gallery', number: 1 }];
  }

  async getChapterDetails(mangaId) {
    const gallery = galleryURL(mangaId);
    const first = parseReaderPage(await getHTML(readerURL(mangaId, 1), gallery), 1);
    if (first.total > 500) throw new Error(`HentaiFox gallery is unusually large (${first.total} pages)`);
    const remaining = Array.from({ length: first.total - 1 }, (_, index) => index + 2);
    const later = await mapWithLimit(remaining, 4, async (page) => {
      const html = await getHTML(readerURL(mangaId, page), gallery);
      return parseReaderPage(html, page, first.total).image;
    });
    return {
      id: 'gallery',
      mangaId: String(mangaId),
      pages: [first.image].concat(later),
      referer: gallery,
    };
  }
}

module.exports = { Source };
