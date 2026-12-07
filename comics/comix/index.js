const BASE_URL = 'https://comix.to';
const API_URL = `${BASE_URL}/api/v1`;
const manager = App.createRequestManager({ rateLimit: { requestsPerSecond: 2, requestsPerMinute: 60 } });
let siteKeyCache;
let verificationPromise;

function clean(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function absoluteURL(value) {
  if (!value) return '';
  if (/^https?:\/\//i.test(value)) return value;
  if (value.startsWith('//')) return `https:${value}`;
  return `${BASE_URL}${value.startsWith('/') ? '' : '/'}${value}`;
}

function alternateImageURL(value, alternateDomain) {
  const match = /^https:\/\/([^/?#]+)(\/[^?#]*)?(?:\?([^#]*))?$/i.exec(String(value || ''));
  if (!match || !alternateDomain) return value;
  const label = match[1].split('.')[0];
  const query = (match[3] || '').split('&').filter((part) => part && !/^r=/.test(part));
  query.push('r=1');
  return `https://${label}.${alternateDomain}${match[2] || '/'}?${query.join('&')}`;
}

async function performRequest(url, headers) {
  const response = await manager.schedule(App.createRequest({
    url,
    headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-Rt': '0', ...(headers || {}) },
  }));
  const responseHeaders = response.headers || {};
  if (response.status < 200 || response.status >= 300) {
    const body = String(response.data || '');
    let refusal = {};
    try { refusal = JSON.parse(body); } catch (_) {}
    if (refusal.error === 'captcha_required') {
      const error = new Error('Comix requires a site security check');
      error.code = 'COMIX_CAPTCHA_REQUIRED';
      throw error;
    }
    throw new Error(`Comix returned HTTP ${response.status}${refusal.message ? `: ${refusal.message}` : ''}`);
  }
  return { data: response.data, headers: responseHeaders };
}

async function request(url, headers) {
  try {
    return await performRequest(url, headers);
  } catch (error) {
    if (error.code !== 'COMIX_CAPTCHA_REQUIRED') throw error;

    if (typeof App.requestBrowserVerification !== 'function') {
      throw new Error('Comix requires a site security check, but this Sumizuri version cannot open a verification page from an extension. Update Sumizuri or try again after Comix allows API access.');
    }

    // A check needs the reader. Share one prompt across concurrent requests from this source.
    if (!verificationPromise) {
      verificationPromise = App.requestBrowserVerification({ url: `${BASE_URL}/` })
        .finally(() => { verificationPromise = undefined; });
    }
    if (verificationPromise) await verificationPromise;

    try {
      return await performRequest(url, headers);
    } catch (retryError) {
      if (retryError.code === 'COMIX_CAPTCHA_REQUIRED') {
        throw new Error('Comix still blocks its API after the site security check. Try again later.');
      }
      throw retryError;
    }
  }
}

async function requestText(url) {
  const result = await request(url, { Accept: 'text/html,application/xhtml+xml' });
  return String(result.data || '');
}

function buildScriptURL(html) {
  const match = /<script\b[^>]*\bsrc=["']([^"']*\/dist\/main-[^"']+\.js)["']/i.exec(html);
  if (!match) throw new Error('Comix homepage did not identify its main client script');
  return absoluteURL(match[1]);
}

function runtimePrelude() {
  return `globalThis.__t=(fn)=>{let m;return()=> (m||(fn((m={exports:{}}).exports,m),fn=null),m.exports)};` +
    `globalThis.__n=(a,b)=>{let c={};for(let d in a)Object.defineProperty(c,d,{get:a[d],enumerable:true});return b||Object.defineProperty(c,Symbol.toStringTag,{value:'Module'}),c};` +
    `globalThis.__r=(a,b,c)=>(c=a!=null?Object.create(Object.getPrototypeOf(a)):{},((t,e)=>{if(e&&typeof e==='object'||typeof e==='function')for(const k of Object.getOwnPropertyNames(e))if(!Object.prototype.hasOwnProperty.call(t,k)&&k!=='default')Object.defineProperty(t,k,{get:()=>e[k],enumerable:true});return t})(Object.defineProperty(c,'default',{value:a,enumerable:true}),a));`;
}

function browserKeyScript(moduleURL, registryName) {
  const source = JSON.stringify(moduleURL);
  const registry = JSON.stringify(registryName);
  return `import(${source}).then(()=>{try{` +
    `const root=globalThis[${registry}];let key;` +
    `if(root)for(const name of Object.getOwnPropertyNames(root)){try{const item=root[name];` +
    `if(item&&typeof item.kid==='string'&&typeof item.material==='function'){key=item;break}}catch(_){}}` +
    `if(!key)throw new Error('Comix secure module did not expose its public key');` +
    `const material=key.material();if(!material||material.length!==1088)throw new Error('Comix public key has an unexpected format');` +
    `__reportResult({id:key.kid,material:Array.from(material)});` +
    `}catch(error){__reportError(String(error&&error.message||error))}})` +
    `.catch(error=>__reportError(String(error&&error.message||error)));`;
}

async function readSiteKeyInBrowser(core, mainURL) {
  const secureName = /from["']\.\/(secure-[\w-]+\.js)["']/.exec(core)?.[1];
  if (!secureName) return undefined;
  const secureURL = `${mainURL.slice(0, mainURL.lastIndexOf('/') + 1)}${secureName}`;
  const secure = await requestText(secureURL);
  const registryName = /,\s*([\w$]+)=([\w$]+)\.\1\|\|\(\2\.\1=/.exec(secure)?.[1];
  if (!registryName) throw new Error('Comix secure client did not identify its key registry');
  if (typeof App.executeInWebView !== 'function') {
    throw new Error('Comix now keeps its public API key in browser code; update Sumizuri to read it');
  }
  const result = await App.executeInWebView({
    url: `${BASE_URL}/`,
    script: browserKeyScript(secureURL, registryName),
    timeoutMs: 30000,
  });
  if (!result || 'error' in result) throw new Error(`Could not read Comix API key in its browser: ${result?.error || 'no result'}`);
  const key = result.value;
  if (!key || typeof key.id !== 'string' || !Array.isArray(key.material) || key.material.length !== 1088) {
    throw new Error('Comix browser returned an invalid public API key');
  }
  return { id: key.id, material: key.material };
}

async function readSiteKey() {
  if (siteKeyCache) return siteKeyCache;
  const home = await requestText(`${BASE_URL}/`);
  if (/<!--\s*(?:scraper|AI agent|automated access)/i.test(home)) throw new Error('Comix homepage contains a notice restricting automated access');
  const mainURL = buildScriptURL(home);
  const mainScript = await requestText(mainURL);
  const coreName = /\.\/(apicore-[\w-]+\.js)/.exec(mainScript)?.[1];
  if (!coreName) throw new Error('Comix main client script did not identify its API module');
  const coreURL = `${mainURL.slice(0, mainURL.lastIndexOf('/') + 1)}${coreName}`;
  let core = await requestText(coreURL);
  const browserKey = await readSiteKeyInBrowser(core, mainURL);
  if (browserKey) {
    siteKeyCache = browserKey;
    return browserKey;
  }
  core = core
    .replace(/import\{n as ([\w$]+),r as ([\w$]+),t as ([\w$]+)\}from"[^"]*";?/g, (_, n, r, t) => `const ${n}=globalThis.__n,${r}=globalThis.__r,${t}=globalThis.__t;`)
    .replace(/export\{[^}]*\};?/g, '');
  const namesBefore = Object.getOwnPropertyNames(globalThis);
  const oldInterval = globalThis.setInterval;
  const oldApp = globalThis.App;
  const oldCheerio = globalThis.cheerio;
  const oldModule = globalThis.module;
  globalThis.setInterval = () => 0;
  globalThis.App = undefined;
  globalThis.cheerio = undefined;
  globalThis.module = undefined;
  try { (0, eval)(`${runtimePrelude()}\n${core}`); } catch (_) {}
  let found;
  for (const name of Object.getOwnPropertyNames(globalThis)) {
    try {
      const candidate = globalThis[name];
      if (!candidate || typeof candidate !== 'object' || typeof candidate.kid !== 'string' || typeof candidate.material !== 'function') continue;
      const material = candidate.material();
      if (material && material.length === 1088) {
        found = { id: candidate.kid, material: Array.from(material) };
        break;
      }
    } catch (_) {}
  }
  for (const name of Object.getOwnPropertyNames(globalThis)) {
    if (!namesBefore.includes(name)) {
      try { delete globalThis[name]; } catch (_) {}
    }
  }
  globalThis.App = oldApp;
  globalThis.cheerio = oldCheerio;
  globalThis.module = oldModule;
  if (oldInterval === undefined) delete globalThis.setInterval;
  else globalThis.setInterval = oldInterval;
  if (!found) throw new Error('Could not read the public API key from Comix client scripts');
  siteKeyCache = found;
  return found;
}

function utf8Bytes(value) {
  const encoded = encodeURIComponent(value);
  const bytes = [];
  for (let i = 0; i < encoded.length; i++) {
    if (encoded[i] === '%') {
      bytes.push(parseInt(encoded.slice(i + 1, i + 3), 16));
      i += 2;
    } else bytes.push(encoded.charCodeAt(i));
  }
  return bytes;
}

function canonicalQuery(path, params) {
  const indexes = {};
  const values = params.filter(([name]) => name !== '_').map(([name, value]) => {
    const base = name.split('[')[0];
    if (name.endsWith('[]')) {
      const index = indexes[base] || 0;
      indexes[base] = index + 1;
      return { base, nested: '', index, text: `${base}[${index}]=${value}` };
    }
    return { base, nested: name.slice(base.length), index: 0, text: `${name}=${value}` };
  });
  values.sort((a, b) => a.base.localeCompare(b.base) || a.nested.localeCompare(b.nested) || a.index - b.index);
  return path.replace(/^\/api\/v1/, '') + (values.length ? `?${values.map((item) => item.text).join('&')}` : '');
}

const SHA_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function rotateRight(value, count) {
  return (value >>> count) | (value << (32 - count));
}

function compress(iv, message) {
  const blocks = Math.floor((message.length + 8) / 64) + 1;
  const padded = new Array(blocks * 64).fill(0);
  for (let i = 0; i < message.length; i++) padded[i] = message[i];
  padded[message.length] = 0x80;
  let bitLength = (message.length + 64) * 8;
  for (let i = 0; i < 8; i++) padded[padded.length - 1 - i] = Math.floor(bitLength / (2 ** (8 * i))) & 255;
  const h = iv.slice();
  for (let offset = 0; offset < padded.length; offset += 64) {
    const w = new Array(64).fill(0);
    for (let i = 0; i < 16; i++) {
      const at = offset + i * 4;
      w[i] = (padded[at] << 24) | (padded[at + 1] << 16) | (padded[at + 2] << 8) | padded[at + 3];
    }
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15];
      const y = w[i - 2];
      const s0 = rotateRight(x, 7) ^ rotateRight(x, 18) ^ (x >>> 3);
      const s1 = rotateRight(y, 17) ^ rotateRight(y, 19) ^ (y >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, z] = h;
    for (let i = 0; i < 64; i++) {
      const s1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
      const t1 = (z + s1 + ((e & f) ^ (~e & g)) + SHA_K[i] + w[i]) | 0;
      const s0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
      const t2 = (s0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      z = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    h[0] = (h[0] + a) | 0;
    h[1] = (h[1] + b) | 0;
    h[2] = (h[2] + c) | 0;
    h[3] = (h[3] + d) | 0;
    h[4] = (h[4] + e) | 0;
    h[5] = (h[5] + f) | 0;
    h[6] = (h[6] + g) | 0;
    h[7] = (h[7] + z) | 0;
  }
  const output = [];
  for (const word of h) output.push((word >>> 24) & 255, (word >>> 16) & 255, (word >>> 8) & 255, word & 255);
  return output;
}

function base64URL(bytes) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let result = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    result += alphabet[a >> 2];
    result += alphabet[((a & 3) << 4) | ((b || 0) >> 4)];
    if (b !== undefined) result += alphabet[((b & 15) << 2) | ((c || 0) >> 6)];
    if (c !== undefined) result += alphabet[c & 63];
  }
  return result;
}

function signPath(path, params, key) {
  const material = key.material;
  const readWord = (offset) => ((material[offset] << 24) | (material[offset + 1] << 16) | (material[offset + 2] << 8) | material[offset + 3]);
  const words = (offset) => Array.from({ length: 8 }, (_, i) => readWord(offset + i * 4));
  const digest = compress(words(32), compress(words(0), utf8Bytes(canonicalQuery(path, params))));
  return `${key.id}.${base64URL(digest.slice(0, 12))}`;
}

function base64Bytes(value) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const text = String(value || '').replace(/[^A-Za-z0-9+/=]/g, '');
  const bytes = [];
  let buffer = 0;
  let bits = 0;
  for (const char of text) {
    if (char === '=') break;
    const code = alphabet.indexOf(char);
    if (code < 0) continue;
    buffer = (buffer << 6) | code;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 255);
    }
  }
  return bytes;
}

function decodeUTF8(bytes) {
  let encoded = '';
  for (const byte of bytes) encoded += `%${byte.toString(16).padStart(2, '0')}`;
  return decodeURIComponent(encoded);
}

function decryptBody(value, key) {
  const data = base64Bytes(value);
  if (data.length < 3) throw new Error('Comix returned an invalid encrypted response');
  const start = (data[0] << 8) | data[1];
  const mask = key.material.slice(64);
  const plain = [];
  for (let i = 2; i < data.length; i++) plain.push(data[i] ^ mask[(start + i - 2) % 1024]);
  return JSON.parse(decodeUTF8(plain));
}

function queryString(params) {
  return params.map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(String(value))}`).join('&');
}

async function api(path, params) {
  const key = await readSiteKey();
  const signature = signPath(`/api/v1${path}`, params, key);
  const url = `${API_URL}${path}?${queryString(params)}&_=${encodeURIComponent(signature)}`;
  const response = await request(url, { Referer: `${BASE_URL}/` });
  const encryptedHeader = Object.keys(response.headers).find((name) => name.toLowerCase() === 'x-enc');
  const encryptedVersion = encryptedHeader ? String(response.headers[encryptedHeader]) : '';
  let parsed;
  if (encryptedVersion === '2') {
    const envelope = JSON.parse(String(response.data || ''));
    parsed = decryptBody(envelope.e, key);
  } else if (encryptedVersion) {
    throw new Error(`Comix uses an unsupported response format (x-enc ${encryptedVersion})`);
  } else parsed = JSON.parse(String(response.data || ''));
  if (parsed.status !== 'ok' || !Object.prototype.hasOwnProperty.call(parsed, 'result')) {
    throw new Error('Comix returned an invalid API response');
  }
  return parsed.result;
}

function contentRatings() {
  return ['safe', 'suggestive', 'erotica', 'pornographic'].map((rating) => ['content_rating[]', rating]);
}

function cardFromManga(item) {
  if (!item || !item.hid || !item.title) throw new Error('Comix returned an incomplete title');
  if (!item.poster || !(item.poster.large || item.poster.medium)) return null;
  return {
    mangaId: String(item.hid),
    title: clean(item.title),
    image: absoluteURL(item.poster.large || item.poster.medium),
    referer: `${BASE_URL}/`,
    webURL: absoluteURL(item.url || `/title/${item.hid}`),
    tags: (item.genres || []).map((tag) => clean(tag.title)).filter(Boolean),
    medium: 'comics',
    ageRating: 18,
  };
}

function mapStatus(status) {
  if (status === 'releasing') return 'ONGOING';
  if (status === 'finished') return 'COMPLETED';
  return 'UNKNOWN';
}

function termNames(terms) {
  return (terms || []).map((term) => clean(term.title)).filter(Boolean);
}

class Source {
  async getSearchResults(requestData, metadata) {
    const query = clean(metadata && metadata.query !== undefined ? metadata.query : requestData && requestData.title);
    const page = Math.max(1, Number(metadata && metadata.page) || 1);
    const params = [['page', page], ['limit', 28], ['order[chapter_updated_at]', 'desc'], ...contentRatings()];
    if (query) params.push(['keyword', query]);
    const result = await api('/manga', params);
    if (!Array.isArray(result.items) || !result.meta) throw new Error('Comix returned an incomplete title list');
    const results = result.items.map(cardFromManga).filter(Boolean);
    const lastPage = Number(result.meta.lastPage) || page;
    return {
      results,
      metadata: page < lastPage ? { query, page: page + 1 } : undefined,
    };
  }

  async getMangaDetails(mangaId) {
    if (!/^[a-z0-9]+$/i.test(String(mangaId))) throw new Error('Invalid Comix title id');
    const detail = await api(`/manga/${encodeURIComponent(mangaId)}`, []);
    if (!detail || String(detail.hid) !== String(mangaId) || !detail.title) throw new Error('Comix title details were not found');
    const tags = [
      ...termNames(detail.formats),
      ...termNames(detail.genres),
      ...termNames(detail.demographics),
      ...termNames(detail.tags),
    ];
    return {
      mangaInfo: {
        mangaId: String(detail.hid),
        title: clean(detail.title),
        image: absoluteURL(detail.poster && (detail.poster.large || detail.poster.medium)),
        referer: absoluteURL(detail.url || `/title/${detail.hid}`),
        webURL: absoluteURL(detail.url || `/title/${detail.hid}`),
        author: termNames(detail.authors).join(', ') || undefined,
        artist: termNames(detail.artists).join(', ') || undefined,
        tags: [...new Set(tags)],
        desc: clean(detail.synopsisHtml ? cheerio.load(detail.synopsisHtml).text() : detail.synopsis),
        status: mapStatus(detail.status),
        medium: 'comics',
        ageRating: 18,
      },
    };
  }

  async getChapters(mangaId) {
    if (!/^[a-z0-9]+$/i.test(String(mangaId))) throw new Error('Invalid Comix title id');
    const chapters = [];
    let page = 1;
    let lastPage = 1;
    do {
      const result = await api(`/manga/${encodeURIComponent(mangaId)}/chapters`, [
        ['page', page], ['limit', 100], ['order[number]', 'desc'], ['v', 0], ['w', 0],
      ]);
      if (!Array.isArray(result.items) || !result.meta) throw new Error('Comix returned an incomplete chapter list');
      chapters.push(...result.items);
      lastPage = Number(result.meta.lastPage);
      if (!Number.isInteger(lastPage) || lastPage < page || lastPage > 100) throw new Error('Comix returned an invalid chapter page count');
      page += 1;
    } while (page <= lastPage);
    if (!chapters.length) return [];
    return chapters.map((chapter) => {
      if (!chapter.id || !Number.isFinite(Number(chapter.number))) throw new Error('Comix returned an invalid chapter');
      const number = String(chapter.number).replace(/\.0$/, '');
      const volume = Number(chapter.volume) > 0 ? `Vol. ${chapter.volume} ` : '';
      const suffix = clean(chapter.name);
      const group = chapter.group && chapter.group.name;
      const creator = chapter.creator && chapter.creator.name;
      return {
        id: String(chapter.id),
        mangaId: String(mangaId),
        name: `${volume}Chapter ${number}${suffix ? `: ${suffix}` : ''}`,
        number: Number(chapter.number),
        scanlator: clean(group || creator || (chapter.isOfficial ? 'Official' : '')) || undefined,
        webURL: absoluteURL(chapter.url),
      };
    });
  }

  async getChapterDetails(mangaId, chapterId) {
    if (!/^[a-z0-9]+$/i.test(String(mangaId)) || !/^\d+$/.test(String(chapterId))) {
      throw new Error('Invalid Comix chapter address');
    }
    const result = await api(`/chapters/${chapterId}`, [['v', 0], ['w', 0]]);
    const items = result.pages && result.pages.items;
    if (!Array.isArray(items) || !items.length) throw new Error('Comix returned no reader pages');
    const pages = items.map((item, index) => {
      const image = String(item.url || '');
      if (!/^https:\/\//i.test(image)) throw new Error('Comix returned an invalid reader image URL');
      const alternate = Array.isArray(result.pages.alt) && result.pages.alt.length
        ? result.pages.alt[index % result.pages.alt.length]
        : '';
      return alternateImageURL(image, alternate);
    });
    return {
      id: String(chapterId),
      mangaId: String(mangaId),
      pages,
      headers: { Referer: '' },
    };
  }
}

module.exports = { Source };
