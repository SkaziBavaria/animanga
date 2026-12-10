'use strict';

const { fetchWebText } = require('./web-fetch');
const { recordProviderFailure } = require('./provider-health');
const { normalizeEpisode, normalizeMode, compareEpisodes } = require('./episodes');
const { fetchMegaplayConfig, decodeMegaplaySource } = require('./megaplay');

const HIANIME_ORIGIN = 'https://hianime.at';
const HIANIME_REFERER = `${HIANIME_ORIGIN}/`;

function decodeEntities(value) {
  return String(value || '')
    .replace(/&#039;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
}

function stripHtmlTags(value) {
  let text = String(value || '');
  for (let n = 0; n < 8; n += 1) {
    const next = text.replace(/<[^>]*>/g, '');
    if (next === text) break;
    text = next;
  }
  return text.replace(/[<>]/g, '');
}

function htmlText(value) {
  // Decode before stripping so encoded markup cannot be reassembled after sanitization.
  return stripHtmlTags(decodeEntities(value)).replace(/\s+/g, ' ').trim();
}

function unescapeHtml(value) {
  return decodeEntities(String(value || '').replace(/\\\//g, '/').replace(/\\"/g, '"'));
}

function absoluteUrl(value, base = HIANIME_ORIGIN) {
  if (!value) return '';
  try {
    const url = new URL(String(value), base || HIANIME_ORIGIN);
    return ['http:', 'https:'].includes(url.protocol) ? url.href : '';
  } catch { return ''; }
}

async function fetchHiAnime(pathOrUrl, options = {}) {
  const url = /^https?:\/\//i.test(pathOrUrl) ? pathOrUrl : `${HIANIME_ORIGIN}${String(pathOrUrl).startsWith('/') ? '' : '/'}${pathOrUrl}`;
  return fetchWebText(url, {
    timeoutMs: options.timeoutMs || 15_000,
    headers: { Referer: HIANIME_REFERER, ...(options.headers || {}) },
    ipv4: options.ipv4,
  });
}

function tickCount(html, kind) {
  const match = String(html || '').match(new RegExp(`<div[^>]*class=["'][^"']*tick-item[^"']*tick-${kind}[^"']*["'][^>]*>([\\s\\S]*?)</div>`, 'i'));
  const count = Number(htmlText(match?.[1]));
  return Number.isFinite(count) && count > 0 ? count : 0;
}

function tickLabel(html, kind) {
  const match = String(html || '').match(new RegExp(`<div[^>]*class=["'][^"']*tick-item[^"']*tick-${kind}[^"']*["'][^>]*>([\\s\\S]*?)</div>`, 'i'));
  return htmlText(match?.[1]);
}

function parseAiredRange(value) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return {};
  const [startRaw, endRaw] = text.split(/\s+to\s+/i);
  const parsePart = (part) => {
    const cleaned = String(part || '').replace(/\?/g, '').trim();
    if (!cleaned) return null;
    const named = cleaned.match(/^([A-Za-z]{3})\s+(\d{1,2}),\s+(\d{4})$/);
    if (named) {
      const months = {
        jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
        jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
      };
      const month = months[named[1].toLowerCase()];
      if (month == null) return null;
      return { year: Number(named[3]), month, date: Number(named[2]) };
    }
    const year = cleaned.match(/^(\d{4})$/);
    return year ? { year: Number(year[1]), month: 0, date: 1 } : null;
  };
  const airedStart = parsePart(startRaw);
  const airedEnd = parsePart(endRaw);
  return { ...(airedStart ? { airedStart } : {}), ...(airedEnd ? { airedEnd } : {}) };
}

function catalogMeta(html) {
  const type = decodeEntities(
    String(html || '').match(/<span[^>]*class=["']fdi-item["'][^>]*>([^<]+)/i)?.[1]
    || [...String(html || '').matchAll(/<span class=["']item["']>([^<]+)/gi)].map((match) => decodeEntities(match[1].trim())).find((item) => !/^\d+m$/i.test(item))
    || '',
  ).trim();
  const nativeName = decodeEntities(String(html || '').match(/data-jname=["']([^"']+)/i)?.[1] || '').trim();
  const rating = tickLabel(html, 'pg');
  const sourceQuality = tickLabel(html, 'quality');
  return {
    ...(type ? { type } : {}),
    ...(nativeName ? { nativeName } : {}),
    ...(rating ? { rating } : {}),
    ...(sourceQuality ? { sourceQuality } : {}),
  };
}

function catalogCardHtml(block) {
  const text = String(block || '');
  const detail = text.search(/class=["'][^"']*film-detail/i);
  if (detail < 0) return text.slice(0, 2000);
  const rest = text.slice(detail);
  const stop = rest.search(/<div[^>]+class=["'][^"']*(?:flw-item|anif-block|film-poster)|<div[^>]+id=["'](?:main-sidebar|top-viewed-)/i);
  return text.slice(0, detail) + (stop > 0 ? rest.slice(0, stop) : rest.slice(0, 2000));
}

function parseCatalogCard(block) {
  const scoped = catalogCardHtml(block);
  const match = scoped.match(/<a[^>]+href=["'][^"']*\/([^/"'?]+)["'][^>]+title=["']([^"']+)["']/i);
  if (!match) return null;
  const id = match[1];
  const name = decodeEntities(match[2]).trim();
  if (!id || !name) return null;
  const image = scoped.match(/(?:data-src|src)=["']([^"']+)["']/i)?.[1];
  const sub = tickCount(scoped, 'sub');
  const dub = tickCount(scoped, 'dub');
  // tick-eps can include unaired episodes. Available sub/dub ticks match the episode list.
  const episodeCount = Math.max(sub, dub) || tickCount(scoped, 'eps') || 0;
  const item = {
    id, name, sourceName: name, englishName: name, thumbnail: absoluteUrl(image),
    ...catalogMeta(scoped),
  };
  if (episodeCount) {
    item.episodeCount = episodeCount;
    item.latestEpisode = String(episodeCount);
    item.episodeCounts = { ...(sub ? { sub } : {}), ...(dub ? { dub } : {}) };
    item.title = `${name} (${episodeCount} episodes)`;
  }
  return item;
}

function parseSearchResults(html) {
  const page = String(html || '').replace(/\n/g, ' ');
  const main = page.split(/id=["']main-sidebar["']/i)[0];
  const results = [];
  const seen = new Set();
  const add = (item) => {
    if (!item || seen.has(item.id)) return;
    seen.add(item.id);
    results.push(item);
  };
  const cards = main.split(/<div[^>]+class=["'][^"']*flw-item[^"']*["'][^>]*>/i);
  if (cards.length > 1) {
    for (const card of cards.slice(1)) add(parseCatalogCard(card));
    return results;
  }
  for (const block of main.split(/<div[^>]+class=["'][^"']*film-detail[^"']*["'][^>]*>/i).slice(1)) {
    add(parseCatalogCard(block));
  }
  return results;
}

function jsonHtmlPayload(raw) {
  const text = String(raw || '');
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed?.html === 'string') return parsed.html;
    } catch { /* Fall through to HTML fragments used by fixtures. */ }
  }
  return unescapeHtml(text).replace(/\\n/g, ' ');
}

function episodeListHtml(raw) {
  return jsonHtmlPayload(raw);
}

function usableEpisodeTitle(value) {
  const title = decodeEntities(value).replace(/\s+/g, ' ').trim();
  if (!title || /^episode\s*\d+(?:\.\d+)?$/i.test(title)) return '';
  return title;
}

function parseEpisodeTitle(block) {
  const tag = String(block || '').match(/<(?:a|div|span)[^>]*ep-name[^>]*>/i)?.[0] || '';
  const inner = String(block || '').match(/<(?:a|div|span)[^>]*ep-name[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i)?.[1] || '';
  return usableEpisodeTitle(tag.match(/\stitle=["']([^"']+)["']/i)?.[1] || stripHtmlTags(inner));
}

function parseEpisodes(raw, slug) {
  const text = episodeListHtml(raw);
  const escapedSlug = String(slug || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const items = [];
  for (const block of text.split(/ep-item/i).slice(1)) {
    const number = block.match(/data-number=["']([^"']+)["']/i)?.[1];
    const id = block.match(/data-id=["'](\d+)["']/i)?.[1];
    const href = block.match(/href=["'][^"']*\/watch\/([^?"']+)\?ep=/i)?.[1];
    if (!number || !id || !href || !new RegExp(`^${escapedSlug}$`, 'i').test(href)) continue;
    items.push({
      id: Number(id),
      number: normalizeEpisode(number),
      title: parseEpisodeTitle(block) || usableEpisodeTitle(block.match(/data-title=["']([^"']+)["']/i)?.[1]),
    });
  }
  const seen = new Set();
  return items.filter((item) => item.number && !seen.has(item.number) && seen.add(item.number)).sort((a, b) => compareEpisodes(a.number, b.number));
}

function decodeEmbedBlob(value) {
  const bytes = Buffer.from(String(value || ''), 'base64');
  const key = Buffer.from('otaku-embed-v1');
  const output = Buffer.alloc(bytes.length);
  for (let i = 0; i < bytes.length; i += 1) output[i] = bytes[i] ^ key[i % key.length];
  return output.toString('utf8');
}

function subtitleEntriesFromConfig(config) {
  const lists = [config?.subtitles, config?.tracks];
  return lists.flatMap((list) => (Array.isArray(list) ? list : []));
}

function listSubtitleTracks(config, baseUrl = HIANIME_ORIGIN, referrer = '') {
  const tracks = [];
  const seen = new Set();
  for (const item of subtitleEntriesFromConfig(config)) {
    if (!item || /thumb/i.test(String(item.kind || item.type || item.label || ''))) continue;
    const src = absoluteUrl(item.src || item.file || item.url, baseUrl);
    if (!src || seen.has(src)) continue;
    seen.add(src);
    const lang = String(item.lang || item.language || '').trim().slice(0, 16);
    const label = String(item.label || lang || 'Captions').trim().slice(0, 64) || 'Captions';
    tracks.push({
      src,
      lang,
      label,
      default: Boolean(item.default),
      ...(referrer ? { referrer } : {}),
    });
  }
  return tracks;
}

function mergeSubtitleTracks(...groups) {
  const bySrc = new Set();
  const byLabel = new Map();
  for (const track of groups.flat()) {
    if (!track?.src || bySrc.has(track.src)) continue;
    bySrc.add(track.src);
    const key = String(track.label || track.lang || '').trim().toLowerCase() || track.src;
    const existing = byLabel.get(key);
    if (!existing || (!existing.default && track.default)) byLabel.set(key, track);
  }
  return [...byLabel.values()];
}

function pickDefaultSubtitleTrack(tracks) {
  const usable = (Array.isArray(tracks) ? tracks : []).filter((item) => item?.src);
  return usable.find((item) => item.default) || usable[0] || null;
}

function pickSubtitleTrack(config, baseUrl = HIANIME_ORIGIN, referrer = '') {
  return pickDefaultSubtitleTrack(listSubtitleTracks(config, baseUrl, referrer));
}

function resolveDefaultSubtitleTrack(primaryTracks, mergedTracks) {
  return pickDefaultSubtitleTrack(primaryTracks) || pickDefaultSubtitleTrack(mergedTracks);
}

function withResolvedSubtitle(link, track, serverName, tracks = []) {
  const selected = track || pickDefaultSubtitleTrack(tracks);
  const subtitleTracks = tracks.map((item) => ({
    ...item,
    default: Boolean(selected && item.src === selected.src),
  }));
  return {
    ...link,
    server: serverName,
    ...(subtitleTracks.length ? { subtitleTracks } : {}),
    ...(selected ? {
      subtitle: selected.src,
      subtitleLang: selected.lang,
      subtitleLabel: selected.label,
      ...(selected.referrer ? { subtitleReferrer: selected.referrer } : {}),
    } : {}),
  };
}

function parseM3u8Attributes(value) {
  const attributes = {};
  for (const match of String(value || '').matchAll(/(?:^|,)\s*([A-Z0-9-]+)=("(?:[^"]|"")*"|[^,]*)/gi)) {
    attributes[match[1].toUpperCase()] = match[2].replace(/^"|"$/g, '').replace(/""/g, '"').trim();
  }
  return attributes;
}

function parseM3u8(playlist, masterUrl, referrer) {
  const lines = String(playlist || '').split(/\r?\n/);
  const audioGroups = new Map();
  const links = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (/^#EXT-X-MEDIA:/i.test(lines[i])) {
      const media = parseM3u8Attributes(lines[i].slice(lines[i].indexOf(':') + 1));
      const audioUrl = media.TYPE === 'AUDIO' ? absoluteUrl(media.URI, masterUrl) : '';
      if (media.TYPE === 'AUDIO' && media['GROUP-ID'] && audioUrl) {
        const group = audioGroups.get(media['GROUP-ID']) || [];
        group.push({
          url: audioUrl,
          lang: media.LANGUAGE || '',
          name: media.NAME || '',
          isDefault: media.DEFAULT?.toUpperCase() === 'YES',
          autoselect: media.AUTOSELECT?.toUpperCase() === 'YES',
        });
        audioGroups.set(media['GROUP-ID'], group);
      }
      continue;
    }
    if (!/^#EXT-X-STREAM-INF:/i.test(lines[i])) continue;
    const attributes = parseM3u8Attributes(lines[i].slice(lines[i].indexOf(':') + 1));
    const info = attributes.RESOLUTION?.match(/^\d+x(\d+)$/i);
    const url = absoluteUrl(lines[i + 1], masterUrl);
    const group = attributes.AUDIO ? audioGroups.get(attributes.AUDIO) || [] : [];
    const audio = group.find((item) => item.isDefault) || group.find((item) => item.autoselect) || group[0];
    if (url) links.push({
      url,
      masterUrl,
      quality: info?.[1] ? Number(info[1]) : null,
      referrer,
      provider: 'hianime',
      ...(audio ? { audioUrl: audio.url, audioLang: audio.lang, audioLabel: audio.name } : {}),
    });
  }
  return links.sort((a, b) => (b.quality || 0) - (a.quality || 0));
}

function selectQuality(links, quality = 'best') {
  if (!links.length) return null;
  if (String(quality).toLowerCase() === 'worst') return links.at(-1);
  const target = Number(String(quality).match(/\d{3,4}/)?.[0]);
  return links.find((item) => item.quality === target) || links.find((item) => item.quality && item.quality <= target) || links[0];
}

function filterGenreSlug(value) {
  return String(value || '').trim().toLowerCase()
    .replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function buildFilterPath({ query = '', genre = '', year = '' } = {}) {
  const params = new URLSearchParams();
  if (String(query || '').trim()) params.set('keyword', String(query).trim());
  if (filterGenreSlug(genre)) params.set('genre', filterGenreSlug(genre));
  const parsedYear = Number(year);
  if (Number.isInteger(parsedYear) && parsedYear >= 1917 && parsedYear <= 2100) {
    params.set('sy', String(parsedYear));
    params.set('ey', String(parsedYear));
  }
  return `/filter?${params.toString()}`;
}

function decorateCatalogResults(items) {
  return items.map((item, index) => ({ ...item, index: index + 1, title: item.title || item.name, ...catalogIdentity(item.id) }));
}

async function searchAnime(query, filters = {}) {
  const genres = [...new Set((Array.isArray(filters.genres) ? filters.genres : [])
    .map(filterGenreSlug).filter(Boolean))];
  const year = Number(filters.year);
  if (!genres.length && !(Number.isInteger(year) && year >= 1917 && year <= 2100)) {
    const html = await fetchHiAnime(`/search?keyword=${encodeURIComponent(String(query || '').trim())}`);
    return decorateCatalogResults(parseSearchResults(html));
  }

  const lists = await Promise.all((genres.length ? genres : ['']).map(async (genre) => {
    const html = await fetchHiAnime(buildFilterPath({ query, genre, year }));
    return parseSearchResults(html);
  }));
  const [first, ...rest] = lists;
  const allowed = rest.length ? new Set(rest.flatMap((items) => items.map((item) => item.id))) : null;
  return decorateCatalogResults(first.filter((item) => !allowed || allowed.has(item.id)));
}

async function browseAnime(path = '/most-popular') {
  const html = await fetchHiAnime(path);
  return parseSearchResults(html).map((item, index) => ({ ...item, index: index + 1, title: item.title || item.name, ...catalogIdentity(item.id) }));
}

const ANIME_BROWSE_PAGES = {
  '0': '/most-popular',
  popular: '/most-popular',
  airing: '/top-airing',
  favorite: '/most-favorite',
};
const ANIME_BROWSE_CHARTS = { '1': 'day', '7': 'week', '30': 'month' };

function resolvePopularBrowse(range = '0') {
  const key = String(range ?? '0');
  const period = ANIME_BROWSE_CHARTS[key];
  if (period) return { type: 'chart', period, range: key };
  const path = ANIME_BROWSE_PAGES[key];
  if (!path) throw Object.assign(new Error('Unknown catalog browse'), { status: 422 });
  return { type: 'page', path };
}

function parseChart(html, range) {
  const period = resolvePopularBrowse(range).period;
  if (!period) throw new Error('Unknown HiAnime chart range');
  const section = String(html).split(`id="top-viewed-${period}"`)[1];
  if (!section) throw new Error('HiAnime chart missing');
  return parseSearchResults(section.split(/id="top-viewed-/)[0]);
}

async function popularAnime(range = '0') {
  const browse = resolvePopularBrowse(range);
  if (browse.type === 'page') return browseAnime(browse.path);
  return parseChart(await fetchHiAnime('/home'), browse.range).map((item) => ({ ...item, title: item.title || item.name, ...catalogIdentity(item.id) }));
}

function pageSlug(value) {
  return String(value || '').replace(/^watch\//i, '').replace(/\/+$/, '').trim();
}

function catalogIdentity(id) {
  return { provider: 'hianime', providerId: id, hianimeId: id };
}

function relationFromBlock(block, relation) {
  const id = pageSlug(block.match(/href=["']https?:\/\/hianime\.at\/([^"'?#]+)/i)?.[1]);
  const name = decodeEntities(block.match(/title=["']([^"']+)/i)?.[1] || '').trim();
  if (!id || !name) return null;
  const image = block.match(/url\((['"]?)([^)'"]+)\1\)/i)?.[2]
    || block.match(/(?:data-src|src)=["']([^"']+)/i)?.[1];
  const sub = tickCount(block, 'sub');
  const dub = tickCount(block, 'dub');
  const episodeCount = Math.max(sub, dub) || tickCount(block, 'eps') || 0;
  const type = decodeEntities(block.match(/class=["']dot["']><\/div>\s*([A-Za-z][A-Za-z -]*)/i)?.[1] || '').trim();
  return {
    relation,
    id,
    ...catalogIdentity(id),
    name,
    sourceName: name,
    title: name,
    thumbnail: absoluteUrl(image),
    ...(type ? { type } : {}),
    ...(episodeCount ? { episodeCount, latestEpisode: String(episodeCount) } : {}),
    ...(sub || dub ? { episodeCounts: { ...(sub ? { sub } : {}), ...(dub ? { dub } : {}) } } : {}),
  };
}

function parseMoreSeasons(html, currentSlug) {
  const section = String(html || '').split(/>\s*More Seasons\s*</i)[1]?.split(/<\/section>/i)[0] || '';
  const seasons = [];
  for (const tag of section.split(/<a\b/i).slice(1)) {
    if (!/os-item/i.test(tag)) continue;
    const item = relationFromBlock(tag, 'related');
    if (!item) continue;
    seasons.push(item);
    if (seasons.length >= 16) break;
  }
  const currentIndex = seasons.findIndex((item) => item.id === currentSlug);
  return seasons.map((item, index) => ({
    ...item,
    relation: currentIndex < 0 ? 'related' : index < currentIndex ? 'prequel' : index > currentIndex ? 'sequel' : 'current',
  }));
}

function parseRelatedAnime(html) {
  const section = String(html || '').split(/>\s*Related Anime\s*</i)[1]?.split(/<section\b/i)[0] || '';
  const items = [];
  for (const li of section.split(/<li\b/i).slice(1)) {
    const item = relationFromBlock(li, 'related');
    if (!item) continue;
    items.push(item);
    if (items.length >= 12) break;
  }
  return items;
}

function parseRelations(html, currentSlug) {
  const slug = pageSlug(currentSlug);
  const seasons = parseMoreSeasons(html, slug);
  const currentIndex = seasons.findIndex((item) => item.id === slug);
  const previousSeason = currentIndex > 0 ? seasons[currentIndex - 1] : null;
  const nextSeason = currentIndex >= 0 ? seasons[currentIndex + 1] || null : null;
  const seen = new Set([slug]);
  const relations = [];
  const candidates = [
    ...(previousSeason ? [previousSeason] : []),
    ...(nextSeason ? [nextSeason] : []),
    ...parseRelatedAnime(html),
  ];
  for (const item of candidates) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    relations.push(item);
  }
  return {
    relatedShows: relations.map((item) => ({ relation: item.relation, showId: item.id })),
    relations,
    ...(previousSeason ? { previousSeason } : {}),
    ...(nextSeason ? { nextSeason, hasNextSeason: true } : {}),
  };
}

function parseShowDetails(html, slug) {
  const name = htmlText(html.match(/<h2[^>]+class=["'][^"']*film-name[^"']*["'][^>]*>([\s\S]*?)<\/h2>/i)?.[1]);
  const description = htmlText(html.match(/class=["'][^"']*film-description[^"']*["'][\s\S]*?<div class=["']text["'][^>]*>([\s\S]*?)<\/div>/i)?.[1]);
  if (!name) throw new Error('HiAnime returned invalid title details');
  const poster = html.match(/<img\b[^>]*class=["'][^"']*film-poster-img[^"']*["'][^>]*>/i)?.[0] || '';
  const thumbnail = poster.match(/(?:data-src|src)=["']([^"']+)/i)?.[1] || '';
  const info = html.split(/class=["']anisc-info["']/i)[1]?.split(/class=["']film-text/i)[0] || '';
  const stats = html.split(/class=["']film-stats["']/i)[1]?.split(/class=["'](?:film-description|anisc-info)/i)[0] || '';
  const genres = [...info.matchAll(/href=["']https?:\/\/hianime\.at\/genres\/[^"']+["'][^>]*>([^<]+)</gi)].map((m) => decodeEntities(m[1].trim())).filter(Boolean);
  const field = (label) => decodeEntities(info.match(new RegExp(`${label}:<\\/span>\\s*<span[^>]*>([^<]+)`, 'i'))?.[1]?.trim() || '');
  const nativeName = decodeEntities(html.match(/<h2[^>]+class=["'][^"']*film-name[^"']*["'][^>]*data-jname=["']([^"']+)/i)?.[1] || '').trim()
    || field('Japanese');
  return {
    id: slug, ...catalogIdentity(slug), name, sourceName: name, title: name, description,
    thumbnail: absoluteUrl(thumbnail), genres: [...new Set(genres)], status: field('Status'), score: field('MAL Score'),
    ...catalogMeta(`${stats} ${info}`),
    ...(nativeName ? { nativeName } : {}),
    ...parseAiredRange(field('Aired')),
    ...parseRelations(html, slug),
  };
}

async function getShowSummary(showId) {
  const slug = String(showId || '').trim();
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(slug)) throw new Error('Invalid HiAnime show id');
  return parseShowDetails(await fetchHiAnime(`/${slug}`), slug);
}

async function getShowDetails(showId) {
  const details = await getShowSummary(showId);
  const episodes = await listEpisodes(details.id);
  return { ...details, episodes, episodeCount: episodes.length, latestEpisode: episodes.at(-1)?.number || null };
}

async function listEpisodes(showId) {
  const slug = String(showId || '').trim();
  if (!slug) throw new Error('Missing HiAnime show id');
  const numericId = slug.match(/-(\d+)$/)?.[1] || slug;
  return parseEpisodes(await fetchHiAnime(`/api/theme/episode/list/${encodeURIComponent(numericId)}`), slug);
}

const MEGAPLAY_CAPTION_SERVERS = new Set(['HD-2', 'Vidstream-2']);

function parseServerItems(raw, mode) {
  const language = normalizeMode(mode);
  return [...jsonHtmlPayload(raw).matchAll(/<[^>]+class=["'][^"']*server-item[^"']*["'][^>]*>/gi)]
    .map(([tag]) => ({
      language: tag.match(/data-type=["']([^"']+)/i)?.[1],
      name: tag.match(/data-server-name=["']([^"']+)/i)?.[1],
      hash: tag.match(/data-hash=["']([^"']+)/i)?.[1],
    }))
    .filter((server) => server.language === language && server.hash);
}

function parseSupportedServers(raw, mode) {
  const servers = parseServerItems(raw, mode);
  return [
    ...servers.filter((server) => server.name === 'ZokoAnime').slice(0, 4),
    ...servers.filter((server) => server.name === 'Vidstream-2').slice(0, 2),
  ];
}

function parseMegaplayCaptionServers(raw, mode) {
  return parseServerItems(raw, mode)
    .filter((server) => MEGAPLAY_CAPTION_SERVERS.has(server.name))
    .slice(0, 2);
}

async function resolveEpisodeLinks(showId, episode, mode = 'sub') {
  const slug = String(showId || '').trim();
  const wanted = normalizeEpisode(episode);
  const episodes = await listEpisodes(slug);
  const match = episodes.find((item) => item.number === wanted);
  if (!match) throw new Error(`Episode ${wanted} has no HiAnime sources`);
  const servers = unescapeHtml(await fetchHiAnime(`/api/theme/episode/servers?episodeId=${match.id}`));
  const language = normalizeMode(mode) === 'dub' ? 'dub' : 'sub';
  const serversForLanguage = parseSupportedServers(servers, language);
  if (!serversForLanguage.length) throw new Error(`No ${language} HiAnime source found`);
  // Captions and the video fallback share the same response within this resolution.
  const megaplayConfigs = new Map();
  const loadMegaplayConfig = (embedUrl) => {
    if (!megaplayConfigs.has(embedUrl)) megaplayConfigs.set(embedUrl, fetchMegaplayConfig(embedUrl));
    return megaplayConfigs.get(embedUrl);
  };
  let extraCaptionPromise = null;
  const loadExtraCaptionTracks = () => {
    if (!extraCaptionPromise) {
      extraCaptionPromise = (async () => {
        for (const server of parseMegaplayCaptionServers(servers, language)) {
          try {
            const captionEmbed = Buffer.from(server.hash, 'base64').toString('utf8');
            if (!/^https?:\/\//i.test(captionEmbed)) continue;
            const captionConfig = await loadMegaplayConfig(captionEmbed);
            const tracks = listSubtitleTracks(captionConfig, captionConfig?.baseUrl, captionConfig?.referrer);
            if (tracks.length) return tracks;
          } catch {
            // Extra caption tracks are optional; keep the playable stream.
          }
        }
        return [];
      })();
    }
    return extraCaptionPromise;
  };
  if (serversForLanguage[0].name === 'ZokoAnime') loadExtraCaptionTracks();
  let lastError = null;
  let firstPlayable = null;
  const triedEmbeds = new Set();
  for (const server of serversForLanguage) {
    try {
      const embedUrl = Buffer.from(server.hash, 'base64').toString('utf8');
      if (!/^https?:\/\//i.test(embedUrl)) throw new Error(`${server.name} returned an invalid embed URL`);
      if (triedEmbeds.has(embedUrl)) continue;
      triedEmbeds.add(embedUrl);
      const referrer = `${new URL(embedUrl).origin}/`;
      let config;
      let masterUrl;
      if (server.name === 'Vidstream-2') {
        config = await loadMegaplayConfig(embedUrl);
        masterUrl = decodeMegaplaySource(config);
      } else {
        const embed = await fetchHiAnime(embedUrl, { headers: { Referer: referrer } });
        const blob = embed.match(/window\.__P\s*=\s*["']([^"']+)["']/i)?.[1];
        if (!blob) throw new Error(`${server.name} embed configuration missing`);
        try { config = JSON.parse(decodeEmbedBlob(blob)); } catch { throw new Error(`${server.name} returned invalid embed configuration`); }
        masterUrl = absoluteUrl(config.src || config.file, embedUrl);
      }
      if (!masterUrl) throw new Error(`${server.name} embed did not include an m3u8 playlist`);
      const playlist = await fetchHiAnime(masterUrl, { headers: { Referer: referrer } });
      if (!/^#EXTM3U/m.test(playlist)) throw new Error('HiAnime returned an invalid playlist');
      const links = parseM3u8(playlist, masterUrl, referrer);
      const primaryTracks = listSubtitleTracks(config, embedUrl, referrer);
      const tracks = server.name === 'ZokoAnime'
        ? mergeSubtitleTracks(primaryTracks, await loadExtraCaptionTracks()) : primaryTracks;
      const track = resolveDefaultSubtitleTrack(primaryTracks, tracks);
      let resolved;
      if (!links.length) {
        if (!/#EXTINF:/.test(playlist)) throw new Error('HiAnime returned an empty playlist');
        resolved = [withResolvedSubtitle({ url: masterUrl, quality: null, referrer, provider: 'hianime' }, track, server.name, tracks)];
      } else {
        resolved = links.map((link) => withResolvedSubtitle(link, track, server.name, tracks));
      }
      if (!firstPlayable) firstPlayable = resolved;
      if (resolved.some((link) => link.subtitleTracks?.length)) return resolved;
    } catch (error) {
      lastError = error;
    }
  }
  if (firstPlayable) return firstPlayable;
  throw lastError || new Error(`No working ${language} HiAnime source found`);
}

async function resolveEpisodePlayback({ showId, episode, mode = 'sub', quality = 'best' }) {
  try {
    const links = await resolveEpisodeLinks(showId, episode, mode);
    const selected = selectQuality(links, quality);
    if (!selected) throw new Error('HiAnime returned no playable sources');
    return selected;
  } catch (error) {
    recordProviderFailure('hianime', error);
    throw error;
  }
}

module.exports = {
  HIANIME_ORIGIN,
  HIANIME_REFERER,
  parseSearchResults,
  buildFilterPath,
  parseEpisodes,
  decodeEmbedBlob,
  listSubtitleTracks,
  mergeSubtitleTracks,
  pickDefaultSubtitleTrack,
  resolveDefaultSubtitleTrack,
  pickSubtitleTrack,
  parseM3u8,
  searchAnime,
  browseAnime,
  popularAnime,
  parseChart,
  resolvePopularBrowse,
  getShowDetails,
  getShowSummary,
  parseShowDetails,
  parseSupportedServers,
  parseMegaplayCaptionServers,
  listEpisodes,
  resolveEpisodeLinks,
  resolveEpisodePlayback,
};
