/**
 * @file src/lib/filters.ts
 * @purpose Shared, browser-safe publication filtering and BibTeX formatting.
 * @maintain Keep filters composable; add tests when changing search semantics.
 */
export interface SearchablePaper {
  title: string;
  authors: string[];
  year: number | 'TBD';
  venue: string;
  venueShort: string;
  kind?: 'conference' | 'journal' | 'preprint';
  status?: 'accepted';
  url?: string;
}
export interface PaperFilters { query: string; year: string; conference: string }

const normalize = (text: string) => text.normalize('NFKD').replace(/\p{Diacritic}/gu, '').toLowerCase();

export function matchesPaper(paper: SearchablePaper, filters: PaperFilters): boolean {
  const searchable = normalize([paper.title, ...paper.authors, paper.venue, paper.venueShort].join(' '));
  return (!filters.year || String(paper.year) === filters.year)
    && (!filters.conference || paper.venueShort === filters.conference)
    && normalize(filters.query).trim().split(/\s+/).every((word) => searchable.includes(word));
}

export function toBibtex(id: string, paper: SearchablePaper): string {
  if (paper.year === 'TBD') throw new Error('Cannot generate a citation for a placeholder publication.');
  // Escape BibTeX punctuation rather than allowing author-entered text to break it.
  const escape = (s: string) => s.replace(/[\\{}%&#_$]/g, (c) => c === '\\' ? '\\textbackslash{}' : `\\${c}`);
  const citationTypes = {
    conference: { entry: 'inproceedings', venue: 'booktitle' },
    journal: { entry: 'article', venue: 'journal' },
    preprint: { entry: 'misc', venue: 'howpublished' },
  };
  const type = citationTypes[paper.kind ?? 'conference'];
  const url = paper.url ? `,\n  url = {${escape(paper.url)}}` : '';
  const note = paper.status === 'accepted' ? ',\n  note = {Accepted for publication}' : '';
  return `@${type.entry}{${id.replace(/[^a-zA-Z0-9_-]/g, '-')},\n  title = {${escape(paper.title)}},\n  author = {${paper.authors.map(escape).join(' and ')}},\n  ${type.venue} = {${escape(paper.venue)}},\n  year = {${paper.year}}${url}${note}\n}`;
}
