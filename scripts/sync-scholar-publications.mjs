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
const labPublicationsUrl = 'https://nesa.zju.edu.cn/webpage/fullpubyear.html';
const professor = 'Binbin Zhao';
const orcid = '0000-0002-2025-1291';
const doiPattern = /^10\.\d{4,9}\/[a-z0-9._:;()/-]+$/i;
const kindByType = new Map([
  ['journal-article', 'journal'],
  ['proceedings-article', 'conference'],
]);
const resourceFields = ['pdf', 'code', 'project'];
const sourceHosts = new Set([
  'doi.org', 'arxiv.org', 'aclanthology.org', 'openreview.net', 'proceedings.iclr.cc',
  'www.usenix.org', 'www.ndss-symposium.org', 'nesa.zju.edu.cn', 'dl.acm.org',
  'ieeexplore.ieee.org', 'www.sciencedirect.com', 'www.sciopen.com',
]);
const codeHosts = new Set(['github.com', 'gitlab.com', 'codeberg.org']);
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

function publicLink(value, base) {
  if (!value) return undefined;
  const url = URL.parse(value, base);
  return url?.protocol === 'https:' && !url.username && !url.password ? url : undefined;
}

function extractResources(nodes, base) {
  const resources = {};
  for (const node of nodes) {
    if (node.tagName === 'meta' && attribute(node, 'name')?.toLowerCase() === 'citation_pdf_url') {
      const url = publicLink(attribute(node, 'content'), base);
      if (url && url.href !== base) resources.pdf ??= url.href;
    }
    if (node.tagName !== 'a') continue;
    const label = clean(nodeText(node)).toLowerCase();
    const url = publicLink(attribute(node, 'href'), base);
    if (!url || url.href === base) continue;
    if (/^(?:pdf|download pdf|view pdf|full text pdf|\S+ pdf)$/.test(label)
      && /(?:\.pdf$|\/pdf\/|^\/pdf$|\/pdfft$)/i.test(url.pathname)
      && !/slides|supplement|poster|appendix|prepub/i.test(label + url.pathname)) resources.pdf ??= url.href;
    if (/^(?:code|source code|official code|code repository)$/.test(label)
      && codeHosts.has(url.hostname) && url.pathname.split('/').filter(Boolean).length >= 2
      && !/dataset|access-instructions/i.test(url.pathname)) resources.code ??= url.href;
    if (/^(?:project|project page|project website|project site|artifact page)$/.test(label)) resources.project ??= url.href;
  }
  if (resources.project === resources.code) delete resources.project;
  return resources;
}

export function labPublicationResources(html) {
  const entries = new Map();
  for (const item of descendants(parseHtml(html))) {
    if (item.tagName !== 'li') continue;
    const nodes = [...descendants(item)];
    const title = normalized(nodeText(nodes.find((node) => node.tagName === 'em')));
    if (title && !entries.has(title)) entries.set(title, extractResources(nodes, labPublicationsUrl));
  }
  return entries;
}

export function publisherResources(html, url, title) {
  const nodes = [...descendants(parseHtml(html))];
  const pageTitles = nodes.flatMap((node) => {
    if (node.tagName === 'h1') return [nodeText(node)];
    if (node.tagName === 'meta' && attribute(node, 'name')?.toLowerCase() === 'citation_title') {
      return [attribute(node, 'content')];
    }
    return [];
  });
  if (!pageTitles.some((pageTitle) => normalized(pageTitle) === normalized(title))) return {};
  return extractResources(nodes, url);
}

async function tryPublisherResources(fetcher, paper) {
  let url = publicLink(paper.url);
  const signal = AbortSignal.timeout(7000);
  try {
    for (let redirect = 0; url && sourceHosts.has(url.hostname) && redirect <= 3; redirect++) {
      const response = await fetcher(url, { redirect: 'manual', signal });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        url = publicLink(response.headers.get('location'), url);
        continue;
      }
      if (!response.ok) return {};
      return publisherResources(await response.text(), url.href, paper.title);
    }
  } catch {
    // Resource lookup is optional. Keep the verified citation if a publisher blocks access.
  }
  return {};
}

async function findMissingResources(fetcher, paper, labResources) {
  const labLinks = labResources.get(normalized(paper.title)) ?? {};
  const missing = resourceFields.filter((key) => !paper[key]);
  if (!missing.length) return {};
  const publisher = missing.some((key) => !labLinks[key]) ? await tryPublisherResources(fetcher, paper) : {};
  const resources = Object.fromEntries(missing.flatMap((key) => {
    const link = labLinks[key] ?? publisher[key];
    return link ? [[key, link]] : [];
  }));
  if (resources.project && resources.project === (paper.code ?? resources.code)) delete resources.project;
  if (resources.code && resources.code === paper.project) delete resources.code;
  return resources;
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
    const frontmatter = /^(---\r?\n)([\s\S]*?)(\r?\n---)(\r?\n|$)/.exec(markdown);
    if (!frontmatter) throw new Error(`Missing publication metadata in ${name}.`);
    return { name, markdown, frontmatter, paper: parseYaml(frontmatter[2]) };
  }));
  const titles = new Map(known.map((record) => [normalized(record.paper.title), record]));
  const sourceIds = new Set(known.flatMap(({ paper }) => [publicationId(paper.url), publicationId(paper.pdf)].filter(Boolean)));
  const aliases = new Map(known.filter(({ paper }) => paper.venue).map(({ paper }) => [normalized(paper.venue), paper.venueShort]));

  let listings = [];
  let scholarUnavailable;
  try {
    listings = parseProfile(await (await get(fetcher, profileUrl)).text());
    if (!listings.length) throw new Error('Google Scholar returned no dated publications.');
  } catch (error) {
    scholarUnavailable = clean(error.message);
  }
  let labResources = new Map();
  try {
    labResources = labPublicationResources(await (await get(fetcher, labPublicationsUrl)).text());
  } catch {
    console.warn('The lab resource index was unavailable. Continuing with publisher links.');
  }
  if (scholarUnavailable && !labResources.size) {
    throw new Error(`Both sources were unavailable. Google Scholar: ${scholarUnavailable}`);
  }
  const added = [];
  const existing = [];
  const updated = [];
  const unresolved = [];
  const seen = new Set();
  for (const listing of listings) {
    const titleKey = normalized(listing.title);
    if (seen.has(titleKey) || /\b(?:patent|dissertation|thesis)\b/i.test(listing.venueHint)) continue;
    seen.add(titleKey);
    const found = titles.get(titleKey);
    if (found) {
      if (!found.paper.draft && !found.paper.placeholder) existing.push(found);
      continue;
    }
    const paper = await resolveListing(fetcher, listing);
    if (!paper) {
      unresolved.push(listing.title);
      continue;
    }
    const sourceId = publicationId(paper.url);
    if (sourceIds.has(sourceId)) continue;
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

  for (const record of known) {
    const title = normalized(record.paper.title);
    const links = labResources.get(title);
    if (!seen.has(title) && !record.paper.draft && !record.paper.placeholder
      && resourceFields.some((key) => links?.[key] && !record.paper[key])) existing.push(record);
  }
  const entries = [...existing, ...added.map(({ entry }) => ({ paper: entry }))];
  for (let i = 0; i < entries.length; i += 4) {
    await Promise.all(entries.slice(i, i + 4).map(async (record) => {
      const links = await findMissingResources(fetcher, record.paper, labResources);
      if (!Object.keys(links).length) return;
      if (record.name) updated.push({ ...record, links });
      else Object.assign(record.paper, links);
    }));
  }
  for (const { filename, entry } of added) {
    const metadata = Object.entries(entry).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join('\n');
    await writeFile(join(directory, filename), `---\n${metadata}\n---\n`, { flag: 'wx' });
  }
  for (const { name, markdown, frontmatter, links } of updated) {
    const fields = Object.entries(links).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join('\n');
    const offset = frontmatter[1].length + frontmatter[2].length;
    await writeFile(join(directory, name), `${markdown.slice(0, offset)}\n${fields}${markdown.slice(offset)}`);
  }
  return { scanned: listings.length, added: added.length, updated: updated.length, unresolved, ...(scholarUnavailable ? { scholarUnavailable } : {}) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { scanned, added, updated, unresolved, scholarUnavailable } = await syncPublications();
    if (scholarUnavailable) console.log(`Google Scholar check unavailable (${scholarUnavailable}). Checked the lab index for links to existing papers.`);
    console.log(`Read ${scanned} dated Scholar listings. Added ${added} verified publications. Filled resource links on ${updated} existing publications.`);
    for (const title of unresolved) console.log(`Needs manual review: ${title}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
