/**
 * @file scripts/sync-scholar-publications.mjs
 * @purpose Sync author bibliographies, formal publications, resources and verified paper awards.
 * @maintain Use dated Scholar entries and the identified OpenAlex author profile.
 */
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse as parseHtml } from 'parse5';
import { parseDocument } from 'yaml';
import { site } from '../src/config/site.ts';

const profileUrl = 'https://scholar.google.com/citations?user=FVMlXK8AAAAJ&hl=en&sortby=pubdate';
const labPublicationsUrl = 'https://nesa.zju.edu.cn/webpage/fullpubyear.html';
const labNewsUrl = 'https://nesa.zju.edu.cn/webpage/news.html';
const professor = 'Binbin Zhao';
const orcid = '0000-0002-2025-1291';
const qingeAuthorId = 'A5015085081';
const qingeAuthor = `https://openalex.org/${qingeAuthorId}`;
const qingeWorksUrl = `https://api.openalex.org/works?filter=author.id:${qingeAuthorId}&per-page=50&sort=publication_year:desc&select=doi,display_name,publication_year,type,primary_location,authorships`;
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
    if (!title) continue;
    const labels = nodes
      .filter((node) => node.tagName === 'span' || node.tagName === 'strong')
      .map((node) => clean(nodeText(node)).replace(/^\*\s*/, ''));
    const label = labels.map(paperAward).find(Boolean);
    const entry = entries.get(title) ?? {};
    Object.assign(entry, extractResources(nodes, labPublicationsUrl));
    if (label) entry.distinction = { label, url: labPublicationsUrl };
    entries.set(title, entry);
  }
  return entries;
}

function paperAward(label) {
  if (/^(?:runner[- ]?up of (?:the )?best (?:research )?paper award|best (?:research )?paper(?: award)?(?:\s*[-–·]\s*|\s+)runner[- ]?up(?: award)?)\.?$/i.test(label)) {
    return 'Best Paper Award Runner-up';
  }
  if (/^best (?:research )?paper award\.?$/i.test(label)) return 'Best Paper Award';
  if (/^distinguished paper award\.?$/i.test(label)) return 'Distinguished Paper Award';
}

export function labAnnouncements(html) {
  const entries = new Map();
  for (const node of descendants(parseHtml(html))) {
    if (node.tagName !== 'p') continue;
    const announcement = /^Our paper ["“](.+?)["”] (was accepted (?:by|at) |(?:won|received) (?:the )?)(.+?)(?:\.\s+Congrats\b|\.?$)/i
      .exec(clean(nodeText(node)));
    if (!announcement) continue;
    const [, title, event, details] = announcement;
    const key = normalized(title);
    const entry = entries.get(key) ?? {};
    if (/was accepted/i.test(event)) {
      const conference = /^(?:((?:IEEE|ACM|USENIX|IEEE\/ACM) )?([A-Z][A-Z0-9&/-]{1,14})) (20\d{2})(?: (Main Conference|Findings|Research Track))?$/.exec(details);
      if (conference && !entry.acceptance) {
        const [, organizer = '', abbreviation, year, track] = conference;
        const venue = (organizer + abbreviation) + (track ? ` (${track})` : '');
        entry.acceptance = { venue, venueShort: abbreviation, year: Number(year), kind: 'conference', status: 'accepted', url: labNewsUrl };
      }
    } else {
      const label = paperAward(details.replace(/ (?:at|of) .+$/, ''));
      if (label && !entry.distinction) entry.distinction = { label, url: labNewsUrl };
    }
    entries.set(key, entry);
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

export function matchCrossref(listing, items, { linkedDoi, coauthors, authorMatches } = {}) {
  const matches = new Map();
  for (const item of items) {
    const kind = kindByType.get(item?.type);
    if (!kind) continue;
    const doi = item.DOI?.toLowerCase();
    const title = clean(item.title?.[0]);
    const year = item.published?.['date-parts']?.[0]?.[0] ?? item.issued?.['date-parts']?.[0]?.[0];
    const venue = clean(item['container-title']?.[0]);
    const byline = item.author ?? [];
    const authors = byline.map((author) => clean(author.name || [author.given, author.family].filter(Boolean).join(' ')));
    const hasProfessor = byline.some((author, i) =>
      matchedAuthor(authors[i]) && (!author.ORCID || author.ORCID.endsWith('/' + orcid)));
    const sameWork = linkedDoi ? doi === linkedDoi : normalized(title) === normalized(listing.title);
    const overlap = coauthors && new Set(authors.filter((author) => coauthors.has(normalized(author))).map(normalized)).size;
    if (!kind || !doiPattern.test(doi ?? '') || !title || !sameWork
      || !Number.isInteger(year) || year < listing.year - 1 || year > listing.year + (coauthors ? 5 : 1) || !venue
      || !(authorMatches ? authorMatches(byline, authors) : hasProfessor)
      || (coauthors && overlap < Math.min(2, coauthors.size)) || authors.some((author) => !author)) continue;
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
    return { title, authors, year, venue: `arXiv:${arxivId}`, venueShort: 'arXiv', kind: 'preprint', url, arxiv: arxivId };
  }
  return matchCrossref(listing, await crossrefSearch(fetcher, listing.title, professor));
}

async function crossrefSearch(fetcher, title, author) {
  const url = new URL('https://api.crossref.org/works');
  url.search = new URLSearchParams({
    'query.bibliographic': title,
    'query.author': author,
    mailto: site.email,
    rows: '5',
    select: 'DOI,title,author,published,issued,type,container-title,short-container-title',
  });
  const result = await (await get(fetcher, url)).json();
  if (!Array.isArray(result.message?.items)) throw new Error('Crossref returned an unexpected result.');
  return result.message.items;
}

function publicationId(url = '') {
  return url.toLowerCase().match(/^https:\/\/(?:doi\.org\/(10\..+)|arxiv\.org\/(?:abs|pdf)\/(\d{4}\.\d{4,5})|(www\.usenix\.org\/conference\/[^?#]+))/)?.slice(1).find(Boolean);
}

async function formalPublication(fetcher, paper) {
  const arxiv = paper.arxiv ?? publicationId(paper.url);
  if (!/^\d{4}\.\d{4,5}$/.test(arxiv ?? '') || !paper.authors?.length) return;
  const coauthors = new Set(paper.authors.map(normalized));
  const authorMatches = (_byline, authors) => authors.some((author) => coauthors.has(normalized(author)));
  const options = { coauthors, authorMatches };
  let crossrefError;
  try {
    const work = matchCrossref(paper, await crossrefSearch(fetcher, paper.title, paper.authors[0]), options);
    if (work) return { ...work, arxiv };
  } catch (error) {
    crossrefError = error;
  }

  // An explicit DOI from the preprint can establish the link across a title change.
  const html = await (await get(fetcher, `https://arxiv.org/abs/${arxiv}`)).text();
  const doiLinks = [...descendants(parseHtml(html))]
    .flatMap((node) => {
      if (node.tagName === 'meta' && attribute(node, 'name') === 'citation_doi') return [clean(attribute(node, 'content'))];
      if (node.tagName === 'a' && (hasClass(node.parentNode, 'doi') || attribute(node, 'id') === 'pubdoi')) {
        const url = publicLink(attribute(node, 'href'));
        if (url?.hostname === 'doi.org') return [url.pathname.slice(1)];
      }
      return [];
    })
    .map((doi) => doi.toLowerCase())
    .filter((doi) => doiPattern.test(doi) && !doi.startsWith('10.48550/'));
  const dois = [...new Set(doiLinks)];
  if (dois.length !== 1) {
    if (crossrefError) throw crossrefError;
    return;
  }
  const [linkedDoi] = dois;
  const result = await (await get(fetcher, `https://api.crossref.org/works/${encodeURIComponent(linkedDoi)}`)).json();
  const linked = matchCrossref(paper, [result.message], { ...options, linkedDoi });
  if (linked) return { ...linked, arxiv };
}

export function qingePublications(items) {
  return items.flatMap((item) => {
    const kind = { 'conference-paper': 'conference', article: 'journal', 'journal-article': 'journal' }[item.type];
    const publication = item.primary_location;
    const title = clean(item.display_name);
    const year = item.publication_year;
    const venue = clean(publication?.source?.display_name);
    const byline = item.authorships ?? [];
    const authors = byline.map(({ author }) => clean(author?.display_name));
    const qinge = byline.some(({ author }, i) => author?.id === qingeAuthor && normalized(authors[i]) === 'qingexie');
    const doi = publicLink(item.doi);
    const landing = publicLink(publication?.landing_page_url);
    const url = doi?.hostname === 'doi.org' && doiPattern.test(doi.pathname.slice(1)) && !doi.pathname.startsWith('/10.48550/')
      ? doi
      : landing?.hostname === 'www.usenix.org' && /^\/conference\/[^/]+\/presentation\/[^/]+$/.test(landing.pathname) ? landing : undefined;
    if (!kind || !publication?.source || !title || !Number.isInteger(year) || year < 1900 || year > 2100
      || !venue || !qinge || authors.some((author) => !author) || !url) return [];
    // Generic proceedings series do not identify the actual publication venue.
    if (venue === 'Lecture notes in computer science') return [];
    return [{ title, authors, year, venue, venueShort: venue, kind, url: url.href }];
  });
}

export async function syncPublications({ root = process.cwd(), fetcher = fetch } = {}) {
  const directory = join(root, 'src/content/publications');
  const filenames = (await readdir(directory)).filter((name) => name.endsWith('.md'));
  const known = await Promise.all(filenames.map(async (name) => {
    const markdown = await readFile(join(directory, name), 'utf8');
    const frontmatter = /^(---\r?\n)([\s\S]*?)(\r?\n---)(\r?\n|$)/.exec(markdown);
    if (!frontmatter) throw new Error(`Missing publication metadata in ${name}.`);
    const document = parseDocument(frontmatter[2]);
    if (document.errors.length) throw new Error(`Invalid publication metadata in ${name}.`);
    const paper = document.toJS();
    return { name, markdown, frontmatter, document, paper, originalTitle: normalized(paper.title), changes: {} };
  }));
  const titles = new Map(known.map((record) => [normalized(record.paper.title), record]));
  const sourceIds = new Set(known.flatMap(({ paper }) => [paper.arxiv, publicationId(paper.url), publicationId(paper.pdf)].filter(Boolean)));
  const aliases = new Map(known.filter(({ paper }) => paper.venue && paper.venueShort)
    .map(({ paper }) => [normalized(paper.venue), paper.venueShort]));

  function applyVenueAlias(paper) {
    const alias = aliases.get(normalized(paper.venue));
    if (alias || paper.kind !== 'conference') {
      paper.venueShort = alias || paper.venueShort;
      return paper;
    }
    const acronym = /\s*\(([A-Z][A-Z0-9&/-]{1,14})\)$/.exec(paper.venue);
    const series = paper.venue.slice(0, acronym?.index)
      .replace(/^20\d{2}\s+/, '')
      .replace(/^\d+(?:st|nd|rd|th)\s+/i, '');
    paper.venueShort = aliases.get(normalized(series)) || acronym?.[1] || paper.venueShort;
    return paper;
  }

  let listings = [];
  let scholarUnavailable;
  try {
    listings = parseProfile(await (await get(fetcher, profileUrl)).text());
    if (!listings.length) throw new Error('Google Scholar returned no dated publications.');
  } catch (error) {
    scholarUnavailable = clean(error.message);
  }
  let qingePapers = [];
  let qingeUnavailable;
  try {
    const { results } = await (await get(fetcher, qingeWorksUrl)).json();
    if (!Array.isArray(results)) throw new Error('OpenAlex returned an unexpected result.');
    qingePapers = qingePublications(results);
  } catch (error) {
    qingeUnavailable = clean(error.message);
  }
  let labResources = new Map();
  try {
    labResources = labPublicationResources(await (await get(fetcher, labPublicationsUrl)).text());
  } catch {
    console.warn('The lab resource index was unavailable. Continuing with publisher links.');
  }
  let announcements = new Map();
  try {
    announcements = labAnnouncements(await (await get(fetcher, labNewsUrl)).text());
  } catch {
    console.warn('The lab news archive was unavailable. Continuing with other publication sources.');
  }
  const added = [];
  const existing = new Set();
  const unresolved = [];
  const active = known.filter(({ paper }) => !paper.draft && !paper.placeholder);
  const checkedPreprints = active.filter(({ paper }) => paper.kind === 'preprint' || (paper.arxiv && paper.status === 'accepted'));
  if (scholarUnavailable && qingeUnavailable && !labResources.size && !checkedPreprints.length) {
    throw new Error(`The publication sources were unavailable. Google Scholar: ${scholarUnavailable}`);
  }
  async function checkPreprint(paper) {
    try {
      const formal = await formalPublication(fetcher, paper);
      if (formal) return paper.status === 'accepted' ? { ...formal, status: undefined } : formal;
    } catch (error) {
      unresolved.push(`Could not check the formal version of ${paper.title} (${clean(error.message)})`);
    }
    const { acceptance } = announcements.get(normalized(paper.title)) ?? {};
    if (paper.status !== 'accepted' && acceptance && Math.abs(acceptance.year - paper.year) <= 5) {
      const arxiv = paper.arxiv ?? publicationId(paper.url);
      if (/^\d{4}\.\d{4,5}$/.test(arxiv ?? '')) {
        return { ...acceptance, arxiv, pdf: paper.pdf ?? `https://arxiv.org/pdf/${arxiv}` };
      }
    }
  }
  for (const record of checkedPreprints) {
    const formal = await checkPreprint(record.paper);
    if (!formal) continue;
    const sourceId = formal.status === 'accepted' ? undefined : publicationId(formal.url);
    const canonicalTitle = normalized(formal.title ?? record.paper.title);
    if ((titles.has(canonicalTitle) && titles.get(canonicalTitle) !== record) || (sourceId && sourceIds.has(sourceId))) {
      unresolved.push(`Duplicate formal record for ${record.paper.title}`);
      continue;
    }
    Object.assign(record.changes, applyVenueAlias(formal));
    Object.assign(record.paper, record.changes);
    titles.set(canonicalTitle, record);
    if (sourceId) sourceIds.add(sourceId);
    existing.add(record);
  }

  function addPaper(paper, purpose, members) {
    const sourceId = publicationId(paper.url) ?? paper.arxiv;
    const title = normalized(paper.title);
    if (!sourceId || sourceIds.has(sourceId) || (paper.arxiv && sourceIds.has(paper.arxiv)) || titles.has(title)) return;
    sourceIds.add(sourceId);
    if (paper.arxiv) sourceIds.add(paper.arxiv);
    const id = createHash('sha256').update(sourceId).digest('hex').slice(0, 20);
    const entry = {
      purpose,
      maintain: 'Verify any updates against the linked publication record.',
      ...applyVenueAlias(paper),
      ...(members ? { members } : {}),
    };
    const record = { filename: `scholar-${id}.md`, paper: entry };
    titles.set(title, record);
    added.push(record);
  }

  const seen = new Set();
  for (const listing of listings) {
    const titleKey = normalized(listing.title);
    if (seen.has(titleKey) || /\b(?:patent|dissertation|thesis)\b/i.test(listing.venueHint)) continue;
    seen.add(titleKey);
    const found = titles.get(titleKey);
    if (found) {
      if (found.name && !found.paper.draft && !found.paper.placeholder) existing.add(found);
      continue;
    }
    try {
      let paper = await resolveListing(fetcher, listing);
      if (!paper) {
        unresolved.push(listing.title);
        continue;
      }
      if (paper.kind === 'preprint') {
        Object.assign(paper, await checkPreprint(paper));
      }
      addPaper(paper, 'Publication found on Binbin Zhao’s public Google Scholar profile and matched to bibliographic metadata.', ['zhaobinbin']);
    } catch (error) {
      unresolved.push(`${listing.title} (${clean(error.message)})`);
    }
  }
  for (const paper of qingePapers) {
    addPaper(paper, 'Publication indexed on Qinge Xie’s identified OpenAlex author profile.');
  }

  for (const record of active) {
    const title = normalized(record.paper.title);
    const links = labResources.get(title);
    if (links?.distinction || announcements.get(title)?.distinction
      || resourceFields.some((key) => links?.[key] && !record.paper[key])) existing.add(record);
  }
  const entries = [...existing, ...added];
  for (let i = 0; i < entries.length; i += 4) {
    await Promise.all(entries.slice(i, i + 4).map(async (record) => {
      const links = await findMissingResources(fetcher, record.paper, labResources);
      const title = normalized(record.paper.title);
      const distinction = announcements.get(title)?.distinction ?? labResources.get(title)?.distinction
        ?? announcements.get(record.originalTitle)?.distinction ?? labResources.get(record.originalTitle)?.distinction;
      if (distinction && (!record.paper.distinction || /\bcandidate\b/i.test(record.paper.distinction.label))) {
        links.distinction = distinction;
      }
      Object.assign(record.changes ?? record.paper, links);
    }));
  }
  for (const { filename, paper } of added) {
    const metadata = Object.entries(paper).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join('\n');
    await writeFile(join(directory, filename), `---\n${metadata}\n---\n`, { flag: 'wx' });
  }
  let updated = 0;
  for (const { name, markdown, frontmatter, document, changes } of active) {
    if (!Object.keys(changes).length) continue;
    for (const [key, value] of Object.entries(changes)) {
      if (value === undefined) document.delete(key);
      else document.set(key, value);
    }
    const metadata = document.toString({ defaultStringType: 'QUOTE_DOUBLE', defaultKeyType: 'PLAIN', lineWidth: 0 }).trimEnd();
    const offset = frontmatter[1].length + frontmatter[2].length;
    await writeFile(join(directory, name), `${frontmatter[1]}${metadata}${markdown.slice(offset)}`);
    updated += 1;
  }
  return { scanned: listings.length, added: added.length, updated, unresolved,
    ...(scholarUnavailable ? { scholarUnavailable } : {}), ...(qingeUnavailable ? { qingeUnavailable } : {}) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { scanned, added, updated, unresolved, scholarUnavailable, qingeUnavailable } = await syncPublications();
    if (scholarUnavailable) console.log(`Binbin Zhao’s Google Scholar check unavailable (${scholarUnavailable}).`);
    if (qingeUnavailable) console.log(`Qinge Xie’s OpenAlex check unavailable (${qingeUnavailable}).`);
    console.log(`Read ${scanned} dated Scholar listings. Added ${added} publications and updated ${updated} existing records.`);
    for (const title of unresolved) console.log(`Needs manual review: ${title}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
