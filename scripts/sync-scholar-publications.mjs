/**
 * @file scripts/sync-scholar-publications.mjs
 * @purpose Find new papers on Binbin Zhao's public Google Scholar profile and verify their metadata.
 * @maintain Use the public first page sorted by date. Keep unverified listings out of the site.
 */
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse as parseHtml } from 'parse5';
import { parse as parseYaml } from 'yaml';
import { site } from '../src/config/site.ts';

const profileUrl = 'https://scholar.google.com/citations?user=FVMlXK8AAAAJ&hl=en&sortby=pubdate';
const professor = 'Binbin Zhao';
const orcid = '0000-0002-2025-1291';
const doiPattern = /^10\.\d{4,9}\/[a-z0-9._:;()/-]+$/i;
const kindByType = new Map([
  ['journal-article', 'journal'],
  ['proceedings-article', 'conference'],
]);
const clean = (value) => typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : '';
const normalized = (value) => clean(value).normalize('NFKD').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
const attribute = (node, name) => node.attrs?.find((attr) => attr.name === name)?.value;
const hasClass = (node, name) => attribute(node, 'class')?.split(/\s+/).includes(name);
const nodeText = (node) => node?.value ?? (node?.childNodes ?? []).map(nodeText).join('');

function* descendants(node) {
  for (const child of node.childNodes ?? []) {
    yield child;
    yield* descendants(child);
  }
}

export function parseProfile(html) {
  const nodes = [...descendants(parseHtml(html))];
  if (clean(nodeText(nodes.find((node) => attribute(node, 'id') === 'gsc_prf_in'))) !== professor) {
    throw new Error('Google Scholar did not return the expected author profile.');
  }
  const rows = nodes.filter((node) => node.tagName === 'tr' && hasClass(node, 'gsc_a_tr'));
  if (!rows.length) throw new Error('No publications appeared on the public Scholar profile.');
  return rows.map((row) => {
    const cells = [...descendants(row)];
    return {
      title: clean(nodeText(cells.find((node) => hasClass(node, 'gsc_a_at')))),
      year: Number(clean(nodeText(cells.find((node) => hasClass(node, 'gsc_a_y'))))),
      venueHint: clean(nodeText(cells.filter((node) => hasClass(node, 'gs_gray'))[1])),
    };
  }).filter(({ title, year }) => title && year >= 1900 && year <= 2100);
}

function matchedAuthor(name) {
  return normalized(name) === 'binbinzhao' || normalized(name) === 'zhaobinbin';
}

export function matchCrossref(listing, items) {
  const matches = new Map();
  for (const item of items) {
    const kind = kindByType.get(item.type);
    const doi = item.DOI?.toLowerCase();
    const title = clean(item.title?.[0]);
    const year = item.published?.['date-parts']?.[0]?.[0] ?? item.issued?.['date-parts']?.[0]?.[0];
    const venue = clean(item['container-title']?.[0]);
    const byline = item.author ?? [];
    const authors = byline.map((author) => clean(author.name || [author.given, author.family].filter(Boolean).join(' ')));
    const hasProfessor = byline.some((author, i) =>
      matchedAuthor(authors[i]) && (!author.ORCID || author.ORCID.endsWith('/' + orcid)));
    if (!kind || !doiPattern.test(doi ?? '') || normalized(title) !== normalized(listing.title)
      || !Number.isInteger(year) || Math.abs(year - listing.year) > 1 || !venue
      || !hasProfessor || authors.some((author) => !author)) continue;
    matches.set(doi, {
      title, authors, year, venue, kind,
      venueShort: clean(item['short-container-title']?.[0]) || venue,
      url: `https://doi.org/${doi}`,
    });
  }
  return matches.size === 1 ? matches.values().next().value : undefined;
}

async function get(fetcher, url) {
  const response = await fetcher(url, {
    headers: { 'User-Agent': `RISELabPublications/1.0 (mailto:${site.email})` },
    redirect: 'error',
    signal: AbortSignal.timeout(25000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${new URL(url).hostname}.`);
  return response;
}

async function resolveListing(fetcher, listing) {
  const arxivId = /\barxiv:\s*(\d{4}\.\d{4,5})\b/i.exec(listing.venueHint)?.[1];
  if (arxivId) {
    const url = `https://arxiv.org/abs/${arxivId}`;
    const nodes = [...descendants(parseHtml(await (await get(fetcher, url)).text()))];
    const meta = (name) => nodes.filter((node) => node.tagName === 'meta' && attribute(node, 'name') === name)
      .map((node) => clean(attribute(node, 'content')));
    const title = meta('citation_title')[0] ?? '';
    const authors = meta('citation_author').map((author) => author.split(/,\s*/, 2).reverse().join(' '));
    const year = Number(meta('citation_date')[0]?.slice(0, 4));
    if (normalized(title) !== normalized(listing.title) || year !== listing.year || !authors.some(matchedAuthor)) return;
    return { title, authors, year, venue: `arXiv:${arxivId}`, venueShort: 'arXiv', kind: 'preprint', url };
  }

  const url = new URL('https://api.crossref.org/works');
  url.search = new URLSearchParams({
    'query.bibliographic': listing.title,
    'query.author': professor,
    mailto: site.email,
    rows: '5',
    select: 'DOI,title,author,published,issued,type,container-title,short-container-title',
  });
  const result = await (await get(fetcher, url)).json();
  if (!Array.isArray(result.message?.items)) throw new Error('Crossref returned an unexpected result.');
  return matchCrossref(listing, result.message.items);
}

function publicationId(url = '') {
  return url.toLowerCase().match(/^https:\/\/(?:doi\.org\/(10\..+)|arxiv\.org\/(?:abs|pdf)\/(\d{4}\.\d{4,5}))/)?.slice(1).find(Boolean);
}

export async function syncPublications({ root = process.cwd(), fetcher = fetch } = {}) {
  const directory = join(root, 'src/content/publications');
  const filenames = (await readdir(directory)).filter((name) => name.endsWith('.md'));
  const known = await Promise.all(filenames.map(async (name) => {
    const markdown = await readFile(join(directory, name), 'utf8');
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown)?.[1];
    if (!frontmatter) throw new Error(`Missing publication metadata in ${name}.`);
    return parseYaml(frontmatter);
  }));
  const titles = new Set(known.map((paper) => normalized(paper.title ?? '')));
  const sourceIds = new Set(known.flatMap((paper) => [publicationId(paper.url), publicationId(paper.pdf)].filter(Boolean)));
  const aliases = new Map(known.filter((paper) => paper.venue).map((paper) => [normalized(paper.venue), paper.venueShort]));

  const listings = parseProfile(await (await get(fetcher, profileUrl)).text());
  if (!listings.length) throw new Error('Google Scholar returned no dated publications.');
  const added = [];
  const unresolved = [];
  for (const listing of listings) {
    const titleKey = normalized(listing.title);
    if (titles.has(titleKey) || /\b(?:patent|dissertation|thesis)\b/i.test(listing.venueHint)) continue;
    const paper = await resolveListing(fetcher, listing);
    if (!paper) {
      unresolved.push(listing.title);
      continue;
    }
    const sourceId = publicationId(paper.url);
    if (sourceIds.has(sourceId)) continue;
    titles.add(titleKey);
    sourceIds.add(sourceId);
    const id = createHash('sha256').update(sourceId).digest('hex').slice(0, 20);
    added.push({
      filename: `scholar-${id}.md`,
      entry: {
        purpose: 'Publication found on Binbin Zhao’s public Google Scholar profile and matched to bibliographic metadata.',
        maintain: 'Verify any updates against the linked publication record.',
        ...paper,
        venueShort: aliases.get(normalized(paper.venue)) || paper.venueShort,
        members: ['zhaobinbin'],
      },
    });
  }

  for (const { filename, entry } of added) {
    const metadata = Object.entries(entry).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join('\n');
    await writeFile(join(directory, filename), `---\n${metadata}\n---\n`, { flag: 'wx' });
  }
  return { scanned: listings.length, added: added.length, unresolved };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { scanned, added, unresolved } = await syncPublications();
    console.log(`Read ${scanned} dated Scholar listings. Added ${added} verified publications.`);
    for (const title of unresolved) console.log(`Needs manual review: ${title}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
