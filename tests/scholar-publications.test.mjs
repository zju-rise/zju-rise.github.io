/**
 * @file tests/scholar-publications.test.mjs
 * @purpose Cover verified Scholar imports, duplicate prevention and ambiguous matches.
 * @maintain Keep fixtures independent of live Google Scholar and Crossref requests.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { labPublicationResources, matchCrossref, parseProfile, publisherResources, syncPublications } from '../scripts/sync-scholar-publications.mjs';

const listing = { title: 'An Example & Benchmark', year: 2026, venueHint: 'Example Journal' };
const profile = `<div id="gsc_prf_in">Binbin Zhao</div>
  <table><tr class="gsc_a_tr"><td><a class="gsc_a_at">An Example &amp; Benchmark</a>
  <div class="gs_gray">B Zhao</div><div class="gs_gray">Example Journal</div></td>
  <td class="gsc_a_y">2026</td></tr></table>`;
const record = {
  DOI: '10.1234/example-article', type: 'journal-article', title: [listing.title],
  published: { 'date-parts': [[2026]] }, 'container-title': ['Example Journal'],
  author: [{ given: 'Binbin', family: 'Zhao', ORCID: 'https://orcid.org/0000-0002-2025-1291' }],
};
const labIndex = `<ul><li>B Zhao, <em>An Example &amp; Benchmark</em>
  <a href="/download/example.pdf">PDF</a>
  <a href="https://github.com/example/research">Code</a></li></ul>`;

test('reads the dated entries only from the expected Scholar profile', () => {
  assert.deepEqual(parseProfile(profile), [listing]);
  assert.throws(() => parseProfile(profile.replace('Binbin Zhao', 'Another Author')), /expected author profile/);
});

test('skips ambiguous citations and conflicting ORCIDs', () => {
  assert.equal(matchCrossref(listing, [record])?.url, 'https://doi.org/10.1234/example-article');
  assert.equal(matchCrossref(listing, [record, { ...record, DOI: '10.1234/another' }]), undefined);
  assert.equal(matchCrossref(listing, [{ ...record, author: [{ ...record.author[0], ORCID: 'https://orcid.org/0000-0003-0000-0000' }] }]), undefined);
});

test('only accepts explicitly described links on the matching source page', () => {
  assert.deepEqual(labPublicationResources(labIndex).get('anexamplebenchmark'), {
    pdf: 'https://nesa.zju.edu.cn/download/example.pdf', code: 'https://github.com/example/research',
  });
  const html = `<meta name="citation_title" content="An Example &amp; Benchmark">
    <a href="https://example.org/demo/">Project Page</a>
    <a href="https://github.com/example/site">GitHub</a>
    <a href="https://github.com/example/Access-Instructions">Code</a>
    <a href="/slides.pdf">Slides PDF</a>`;
  const url = 'https://example.org/paper/';
  assert.deepEqual(publisherResources(html, url, listing.title), { project: 'https://example.org/demo/' });
  assert.deepEqual(publisherResources(html, url, 'Another Paper'), {});
});

test('adds a verified paper once while preserving existing records', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rise-scholar-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const content = join(root, 'src/content/publications');
  await mkdir(content, { recursive: true });
  const existing = '---\ntitle: "An Existing Publication"\nfeatured: true\n---\n';
  await writeFile(join(content, 'existing.md'), existing);

  let crossrefRequests = 0;
  const fetcher = async (input) => {
    const url = new URL(input);
    if (url.hostname === 'scholar.google.com') {
      assert.equal(url.searchParams.get('sortby'), 'pubdate');
      assert.equal(url.searchParams.has('cstart'), false);
      return new Response(profile);
    }
    if (url.hostname === 'nesa.zju.edu.cn') return new Response(labIndex);
    if (url.hostname === 'api.openalex.org') return Response.json({ results: [] });
    if (url.hostname === 'doi.org') return new Response('', { status: 404 });
    assert.equal(url.hostname, 'api.crossref.org');
    crossrefRequests += 1;
    return Response.json({ message: { items: [record] } });
  };
  assert.deepEqual(await syncPublications({ root, fetcher }), { scanned: 1, added: 1, updated: 0, unresolved: [] });
  assert.deepEqual(await syncPublications({ root, fetcher }), { scanned: 1, added: 0, updated: 0, unresolved: [] });
  assert.equal(crossrefRequests, 1);
  assert.equal(await readFile(join(content, 'existing.md'), 'utf8'), existing);
  const [created] = (await readdir(content)).filter((name) => name.startsWith('scholar-'));
  const generated = await readFile(join(content, created), 'utf8');
  assert.match(generated, /members: \["zhaobinbin"\]/);
  assert.match(generated, /code: "https:\/\/github.com\/example\/research"/);

  const original = generated.replace(/^pdf:.*\n/m, '').replace('github.com/example/research', 'github.com/example/curated');
  await writeFile(join(content, created), original);
  assert.deepEqual(await syncPublications({ root, fetcher }), { scanned: 1, added: 0, updated: 1, unresolved: [] });
  const refreshed = await readFile(join(content, created), 'utf8');
  assert.match(refreshed, /pdf: "https:\/\/nesa.zju.edu.cn\/download\/example.pdf"/);
  assert.match(refreshed, /code: "https:\/\/github.com\/example\/curated"/);
});

test('enriches existing publications from the lab catalog when Scholar denies access', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rise-scholar-blocked-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'src/content/publications');
  await mkdir(directory, { recursive: true });
  const paper = join(directory, 'existing.md');
  await writeFile(paper, '---\ntitle: "An Example & Benchmark"\n---\n');
  const fetcher = async (input) => {
    const url = new URL(input);
    return url.hostname === 'nesa.zju.edu.cn' ? new Response(labIndex) : new Response('', { status: 403 });
  };

  const result = await syncPublications({ root, fetcher });
  assert.equal(result.scanned, 0);
  assert.equal(result.added, 0);
  assert.equal(result.updated, 1);
  assert.match(result.scholarUnavailable, /HTTP 403/);
  assert.match(await readFile(paper, 'utf8'), /code: "https:\/\/github.com\/example\/research"/);
});

test('refreshes an arXiv record, keeps its resources and adds only evidenced awards', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rise-publication-status-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'src/content/publications');
  await mkdir(directory, { recursive: true });
  const path = join(directory, 'example.md');
  await writeFile(path, `---
title: "An Example & Benchmark"
year: 2026
authors: ["Binbin Zhao", "Another Author"]
kind: "preprint"
url: "https://arxiv.org/abs/2601.01234"
pdf: "https://arxiv.org/pdf/2601.01234"
members: ["zhaobinbin"]
distinction: { label: "Best Research Paper Candidate", url: "https://example.org/program" }
---

An editorial note.
`);
  const news = '<p>Our paper "An Example &amp; Benchmark" was accepted by ASE 2027. Congrats to the authors!</p>';
  const awarded = labIndex.replace('</li>', '<span><br>* Runner-up of the Best Paper Award</span></li>');
  let published = false;
  const fetcher = async (input) => {
    const url = new URL(input);
    if (url.hostname === 'scholar.google.com') return new Response('', { status: 403 });
    if (url.hostname === 'api.openalex.org') return Response.json({ results: [] });
    if (url.hostname === 'nesa.zju.edu.cn') {
      if (url.pathname.endsWith('/news.html')) return new Response(news);
      return new Response(published ? awarded : labIndex.replace('</li>', '<span>* Best Paper Candidate</span></li>'));
    }
    if (url.hostname === 'arxiv.org') {
      return new Response(published ? '<a id="pubdoi" href="https://doi.org/10.1234/renamed">DOI</a>' : '');
    }
    if (url.hostname === 'api.crossref.org') {
      if (url.pathname === '/works') return Response.json({ message: { items: [] } });
      return Response.json({ message: { ...record, DOI: '10.1234/renamed', type: 'proceedings-article',
        title: ['The Renamed Example'], author: [...record.author, { given: 'Another', family: 'Author' }],
        published: { 'date-parts': [[2027]] },
        'container-title': ['2027 42nd IEEE/ACM International Conference on Automated Software Engineering (ASE)'] } });
    }
    return new Response('', { status: 404 });
  };
  await syncPublications({ root, fetcher });
  const accepted = await readFile(path, 'utf8');
  assert.match(accepted, /status: "accepted"/);
  assert.match(accepted, /venue: "ASE"/);
  assert.match(accepted, /Best Research Paper Candidate/);
  assert.equal((await syncPublications({ root, fetcher })).updated, 0);

  published = true;
  await syncPublications({ root, fetcher });
  const formal = await readFile(path, 'utf8');
  assert.match(formal, /title: "The Renamed Example"/);
  assert.match(formal, /venue: "2027 42nd IEEE\/ACM International Conference on Automated Software Engineering \(ASE\)"/);
  assert.match(formal, /venueShort: "ASE"/);
  assert.match(formal, /url: "https:\/\/doi.org\/10.1234\/renamed"/);
  assert.doesNotMatch(formal, /^status:/m);
  assert.match(formal, /pdf: "https:\/\/arxiv.org\/pdf\/2601.01234"/);
  assert.match(formal, /An editorial note\./);
  assert.match(formal, /Best Paper Award Runner-up/);
  assert.equal((await syncPublications({ root, fetcher })).updated, 0);
  assert.deepEqual(await readdir(directory), ['example.md']);
});

test('syncs publications from the identified Qinge Xie profile once', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rise-qinge-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'src/content/publications');
  await mkdir(directory, { recursive: true });
  const item = {
    type: 'conference-paper', display_name: 'A Qinge Xie publication', publication_year: 2026,
    doi: 'https://doi.org/10.1234/qinge', primary_location: { source: { display_name: 'Example Conference' } },
    authorships: [{ author: { id: 'https://openalex.org/A5015085081', display_name: 'Qinge Xie' } }],
  };
  const fetcher = async (input) => new URL(input).hostname === 'api.openalex.org'
    ? Response.json({ results: [item, { ...item, doi: 'https://doi.org/10.1234/unrelated',
      authorships: [{ author: { id: 'https://openalex.org/A123', display_name: 'Qinge Xie' } }] }] })
    : new Response('', { status: 403 });
  assert.equal((await syncPublications({ root, fetcher })).added, 1);
  assert.equal((await syncPublications({ root, fetcher })).added, 0);
  const [file] = await readdir(directory);
  assert.match(await readFile(join(directory, file), 'utf8'), /Qinge Xie/);
});
