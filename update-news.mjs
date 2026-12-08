#!/usr/bin/env node
/* ============================================================================
   National news + sports feed collector  (runs in GitHub Actions, NOT in the browser)

   Why: from a web page, CBS / FOX / NBC feeds often fail (those sites block the free "RSS to JSON" and CORS-proxy
   services the page falls back on), and a static GitHub Pages site has no backend. This script runs on GitHub's
   servers, reads the feeds directly (no CORS there) and writes  data/news.json  which the page loads from its own
   origin.

   For every feed it tries, in order:
     1. the feed URL itself                                  (via: "direct")
     2. an alternate URL for the same feed, if one is known  (via: "alt-url")
     3. a Google News search limited to that outlet's site   (via: "google-news")  headlines only, no summaries
   data/news.json records which route worked, or what the error was, for every feed, so a failing source is easy to
   spot:  open data/news.json on GitHub and look at  "ok", "via" and "tried".

   Output rules: never writes an empty file; exits with an error (red workflow run) if NOTHING could be read; only
   rewrites the file when the stories changed, or every FORCE_REFRESH_HOURS so the page can tell "alive" from "stale".
   Usage:  node scripts/update-news.mjs      (Node 18+, needs `cheerio`)
   ========================================================================== */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as cheerio from 'cheerio';

const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'news.json');
const MAX_ITEMS = 6;
const FORCE_REFRESH_HOURS = 3;
const URL_MAP = process.env.NEWS_URL_MAP ? JSON.parse(process.env.NEWS_URL_MAP) : {};   // testing only
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

// Keep these labels identical to VERIFIED_RSS_FEEDS / SPORTS_RSS_FEEDS in weatherandnews.html
export const NEWS_FEEDS = [
  { source: 'ABC',  label: 'ABC Top Stories',      site: 'abcnews.go.com', urls: ['https://abcnews.go.com/abcnews/topstories'] },
  { source: 'ABC',  label: 'ABC U.S. Headlines',   site: 'abcnews.go.com', urls: ['https://feeds.abcnews.com/abcnews/usheadlines'] },
  { source: 'CBS',  label: 'CBS News Main',        site: 'cbsnews.com',    urls: ['https://www.cbsnews.com/latest/rss/main'] },
  { source: 'ESPN', label: 'ESPN Top Headlines',   site: 'espn.com',       urls: ['https://www.espn.com/espn/rss/news'] },
  { source: 'FOX',  label: 'Fox Latest Headlines', site: 'foxnews.com',    urls: ['https://moxie.foxnews.com/google-publisher/latest.xml', 'https://feeds.foxnews.com/foxnews/latest'] },
  { source: 'FOX',  label: 'Fox U.S. Feed',        site: 'foxnews.com',    urls: ['https://moxie.foxnews.com/google-publisher/us.xml', 'https://feeds.foxnews.com/foxnews/national'] },
  { source: 'NBC',  label: 'NBC Top Stories',      site: 'nbcnews.com',    urls: ['https://feeds.nbcnews.com/feeds/topstories', 'https://feeds.nbcnews.com/nbcnews/public/news'] },
  { source: 'NBC',  label: 'NBC U.S. News',        site: 'nbcnews.com',    urls: ['https://feeds.nbcnews.com/feeds/usnews', 'https://feeds.nbcnews.com/nbcnews/public/us-news'] }
];
export const SPORTS_FEEDS = [
  { source: 'ESPN',         label: 'ESPN Top Headlines', site: 'espn.com',         urls: ['https://www.espn.com/espn/rss/news'] },
  { source: 'NBC SPORTS',   label: 'NBC Sports',         site: 'nbcsports.com',    urls: ['https://www.nbcsports.com/index.atom'] },
  { source: 'NBC SPORTS',   label: 'NBC Sports NFL',     site: 'nbcsports.com',    urls: ['https://www.nbcsports.com/nfl.atom'] },
  { source: 'YAHOO SPORTS', label: 'Yahoo Sports',       site: 'sports.yahoo.com', urls: ['https://sports.yahoo.com/rss/'] }
];

/* ---------- parsing (exported for tests) ---------- */
export function cleanText(s, max = 400) {
  if (!s) return '';
  const t = cheerio.load(`<div>${s}</div>`, null, false).text().replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1).trimEnd() + '…' : t;
}
const isoOrEmpty = (raw) => { const t = Date.parse((raw || '').trim()); return Number.isFinite(t) ? new Date(t).toISOString() : ''; };

export function parseFeedXml(xml) {
  const $ = cheerio.load(xml, { xmlMode: true });
  const out = [];
  $('item').each((_, el) => {
    const $e = $(el);
    const title = cleanText($e.children('title').first().text(), 300);
    if (title.length < 6) return;
    out.push({
      title,
      summary: cleanText($e.children('description').first().text() || $e.children('content\\:encoded').first().text()),
      pubDate: isoOrEmpty($e.children('pubDate').first().text() || $e.children('dc\\:date').first().text()),
      link: ($e.children('link').first().text() || '').trim() || '#'
    });
  });
  if (!out.length) {
    $('entry').each((_, el) => {
      const $e = $(el);
      const title = cleanText($e.children('title').first().text(), 300);
      if (title.length < 6) return;
      const $l = $e.children('link[rel="alternate"]').first().length ? $e.children('link[rel="alternate"]').first() : $e.children('link').first();
      out.push({
        title,
        summary: cleanText($e.children('summary').first().text() || $e.children('content').first().text()),
        pubDate: isoOrEmpty($e.children('updated').first().text() || $e.children('published').first().text()),
        link: ($l.attr('href') || $l.text() || '').trim() || '#'
      });
    });
  }
  return out;
}

// Google News headlines look like "Headline text - Publisher". Keep the headline, drop the publisher.
export function parseGoogleNews(xml, source) {
  return parseFeedXml(xml).map((it) => {
    const m = it.title.match(/^(.*\S)\s+-\s+([^-]{2,40})$/);
    const headline = m ? m[1] : it.title;
    const publisher = m ? m[2] : source;
    return { title: headline, summary: `Latest from ${publisher}`, pubDate: it.pubDate, link: it.link };
  }).filter((it) => it.title.length > 5);
}

/* ---------- network ---------- */
async function get(url, ms = 20000) {
  const real = URL_MAP[url] || url;
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const res = await fetch(real, { signal: ctl.signal, redirect: 'follow',
      headers: { 'user-agent': UA, 'accept': 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.5', 'accept-language': 'en-US,en;q=0.9' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally { clearTimeout(timer); }
}

async function collectFeed(feed) {
  const tried = [];
  for (let i = 0; i < feed.urls.length; i++) {
    const url = feed.urls[i];
    try {
      const items = parseFeedXml(await get(url)).slice(0, MAX_ITEMS);
      if (!items.length) throw new Error('no stories found in response');
      tried.push({ url, ok: true });
      return { source: feed.source, label: feed.label, ok: true, via: i === 0 ? 'direct' : 'alt-url', count: items.length, tried, items };
    } catch (e) { tried.push({ url, ok: false, error: String(e.message || e).slice(0, 120) }); }
  }
  const gUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(`site:${feed.site} when:2d`)}&hl=en-US&gl=US&ceid=US:en`;
  try {
    const items = parseGoogleNews(await get(gUrl), feed.source).slice(0, MAX_ITEMS);
    if (!items.length) throw new Error('no stories found in response');
    tried.push({ url: gUrl, ok: true });
    return { source: feed.source, label: feed.label, ok: true, via: 'google-news', count: items.length, tried, items };
  } catch (e) { tried.push({ url: gUrl, ok: false, error: String(e.message || e).slice(0, 120) }); }
  return { source: feed.source, label: feed.label, ok: false, via: 'failed', count: 0, tried, items: [] };
}

async function collectAll(feeds) {                       // each distinct URL set is fetched once (ESPN is in both lists)
  const cache = new Map(); const out = [];
  for (let i = 0; i < feeds.length; i += 4) {
    const batch = feeds.slice(i, i + 4);
    out.push(...await Promise.all(batch.map(async (f) => {
      const key = f.urls.join('|');
      if (!cache.has(key)) cache.set(key, collectFeed(f));
      const r = await cache.get(key); return { ...r, source: f.source, label: f.label };
    })));
  }
  return out;
}

/* ---------- main ---------- */
async function main() {
  const now = Date.now();
  const prev = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : {};
  const [feeds, sports] = [await collectAll(NEWS_FEEDS), await collectAll(SPORTS_FEEDS)];
  for (const f of feeds.concat(sports)) {
    console.log(`${f.ok ? 'OK  ' : 'FAIL'} ${f.label.padEnd(22)} ${String(f.count).padStart(2)} stories  via ${f.via}`);
    if (!f.ok) console.log(`::warning::${f.label} could not be read: ${f.tried.map((t) => t.error).filter(Boolean).join(' | ')}`);
    else if (f.via !== 'direct') console.log(`::notice::${f.label} was read via ${f.via}`);
  }
  if (!feeds.some((f) => f.ok) && !sports.some((f) => f.ok)) {
    console.error('No feed could be read. Leaving data/news.json untouched.'); process.exit(1);
  }
  // A feed that failed this run keeps its previous stories for up to 6 hours (better than a hole in the screen).
  const keep = (f, prevList) => {
    if (f.ok) return f;
    const old = (prevList || []).find((p) => p.label === f.label);
    const ageH = prev.generatedAt ? (now - Date.parse(prev.generatedAt)) / 3600000 : Infinity;
    return old && old.items && old.items.length && ageH < 6 ? { ...f, items: old.items, count: old.items.length, via: 'previous-run' } : f;
  };
  const next = { generatedAt: new Date(now).toISOString(), feeds: feeds.map((f) => keep(f, prev.feeds)), sports: sports.map((f) => keep(f, prev.sports)) };
  const strip = (o) => JSON.stringify({ ...o, generatedAt: null });
  const ageH = prev.generatedAt ? (now - Date.parse(prev.generatedAt)) / 3600000 : Infinity;
  if (strip(next) === strip(prev) && ageH < FORCE_REFRESH_HOURS) { console.log('No changes — not writing.'); return; }
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(next, null, 1) + '\n');
  console.log(`Wrote ${path.relative(process.cwd(), OUT)}`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { console.error(e); process.exit(1); });
