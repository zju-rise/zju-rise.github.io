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
import { matchCrossref, parseProfile, syncPublications } from '../scripts/sync-scholar-publications.mjs';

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

test('reads the dated entries only from the expected Scholar profile', () => {
  assert.deepEqual(parseProfile(profile), [listing]);
  assert.throws(() => parseProfile(profile.replace('Binbin Zhao', 'Another Author')), /expected author profile/);
});

test('skips ambiguous citations and conflicting ORCIDs', () => {
  assert.equal(matchCrossref(listing, [record])?.url, 'https://doi.org/10.1234/example-article');
  assert.equal(matchCrossref(listing, [record, { ...record, DOI: '10.1234/another' }]), undefined);
  assert.equal(matchCrossref(listing, [{ ...record, author: [{ ...record.author[0], ORCID: 'https://orcid.org/0000-0003-0000-0000' }] }]), undefined);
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
    assert.equal(url.hostname, 'api.crossref.org');
    crossrefRequests += 1;
    return Response.json({ message: { items: [record] } });
  };
  assert.deepEqual(await syncPublications({ root, fetcher }), { scanned: 1, added: 1, unresolved: [] });
  assert.deepEqual(await syncPublications({ root, fetcher }), { scanned: 1, added: 0, unresolved: [] });
  assert.equal(crossrefRequests, 1);
  assert.equal(await readFile(join(content, 'existing.md'), 'utf8'), existing);
  const [created] = (await readdir(content)).filter((name) => name.startsWith('scholar-'));
  assert.match(await readFile(join(content, created), 'utf8'), /members: \["zhaobinbin"\]/);
});
