/**
 * @file tests/feishu-people.test.mjs
 * @purpose Exercise Feishu approval, pagination, attachments and snapshot replacement without credentials.
 * @maintain Keep mock records representative of the Base search API response.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { syncFeishuPeople } from '../scripts/sync-feishu-people.mjs';

const env = {
  FEISHU_APP_ID: 'cli_test',
  FEISHU_APP_SECRET: 'secret',
  FEISHU_BASE_TOKEN: 'basTest',
  FEISHU_TABLE_ID: 'tblTest',
};
const record = (id, fields = {}) => ({
  record_id: id,
  fields: {
    'Given Name': [{ type: 'text', text: 'Test' }],
    'Family Name': 'Visitor',
    Category: 'Visiting Student',
    'Role or Joined Year': '2026',
    'Research Interests': 'Robot safety',
    Affiliation: 'Example University',
    'Review Status': 'Approved',
    'Consent to Publish': true,
    ...fields,
  },
});
const approved = record('recApproved', {
  Website: { text: 'Homepage', link: 'https://example.com/profile' },
  Biography: '<img src=x>\n[link](https://example.com)',
  Photo: [{
    file_token: 'photoToken',
    url: 'https://open.feishu.cn/open-apis/drive/v1/medias/photoToken/download?extra=%7B%7D',
  }],
});
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jLhcAAAAASUVORK5CYII=', 'base64');

test('builds only approved and consented records, and removes a revoked snapshot', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rise-feishu-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const people = join(root, 'src/content/people');
  const images = join(root, 'public/images/feishu');
  await mkdir(people, { recursive: true });
  await writeFile(join(people, 'ExistingMember.md'), 'Existing member');

  let nextSnapshot = [[record('recPending', { 'Review Status': 'Pending' })], [
    approved,
    record('recNoConsent', { 'Consent to Publish': false }),
    record('recNoBooleanConsent', { 'Consent to Publish': 'true' }),
    record('recDeclined', { 'Consent to Publish': '不同意公开' }),
  ]];
  const media = [];
  const fetcher = async (input, options) => {
    const url = new URL(input);
    assert.equal(url.origin, 'https://open.feishu.cn');
    if (url.pathname.endsWith('/tenant_access_token/internal')) {
      assert.deepEqual(JSON.parse(options.body), { app_id: 'cli_test', app_secret: 'secret' });
      return Response.json({ code: 0, tenant_access_token: 'mock' });
    }
    assert.equal(options.headers.Authorization, 'Bearer mock');
    if (url.pathname.endsWith('/download')) {
      media.push(url.pathname);
      assert.equal(url.searchParams.get('extra'), '{}');
      return new Response(png);
    }
    assert.equal(url.pathname, '/open-apis/bitable/v1/apps/basTest/tables/tblTest/records/search');
    assert.deepEqual(JSON.parse(options.body).filter.conditions, [
      { field_name: 'Review Status', operator: 'is', value: ['Approved'] },
    ]);
    const page = url.searchParams.has('page_token') ? 1 : 0;
    return Response.json({
      code: 0,
      data: { items: nextSnapshot[page], has_more: page === 0 && nextSnapshot.length > 1, page_token: 'next' },
    });
  };

  assert.equal(await syncFeishuPeople({ env, fetcher, root }), 1);
  const [file] = (await readdir(people)).filter((entry) => entry.startsWith('feishu-'));
  const [photo] = await readdir(images);
  const profile = await readFile(join(people, file), 'utf8');
  assert.match(profile, /name: "Test Visitor"/);
  assert.match(profile, /role: "Visiting Student · Joined 2026"/);
  assert.match(profile, /website: "https:\/\/example.com\/profile"/);
  assert.ok(profile.includes(`photo: "/images/feishu/${photo}"`));
  assert.ok(!profile.includes('<img') && !profile.includes('[link]'));
  assert.deepEqual(await readFile(join(images, photo)), png);
  assert.equal(media.length, 1);

  nextSnapshot = [[record('recApproved', { 'Role or Joined Year': 'invalid' })]];
  await assert.rejects(syncFeishuPeople({ env, fetcher, root }), /recApproved: Role or Joined Year/);
  assert.equal(await readFile(join(people, file), 'utf8'), profile);

  nextSnapshot = [[record('recApproved', { 'Family Name': 'Updated', 'Consent to Publish': '同意公开' })]];
  assert.equal(await syncFeishuPeople({ env, fetcher, root }), 1);
  assert.match(await readFile(join(people, file), 'utf8'), /name: "Test Updated"/);
  assert.deepEqual(await readdir(images), []);

  nextSnapshot = [[]];
  assert.equal(await syncFeishuPeople({ env, fetcher, root }), 0);
  assert.deepEqual(await readdir(people), ['ExistingMember.md']);
});
