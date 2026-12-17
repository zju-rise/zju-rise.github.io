/**
 * @file scripts/sync-feishu-people.mjs
 * @purpose Build a local snapshot of approved public member records from Feishu.
 * @maintain Keep field names in sync with docs/feishu-people.md.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const api = 'https://open.feishu.cn';
const marker = '---\npurpose: "Member profile imported from an approved Feishu record."\n';
const photoLimit = 5 * 1024 * 1024;
const fields = [
  'Given Name', 'Family Name', 'Category', 'Role or Joined Year',
  'Research Interests', 'Affiliation', 'Website', 'Biography', 'Photo',
  'Consent to Publish', 'Review Status',
];
const categories = {
  Faculty: ['faculty', ''],
  'PhD Student': ['phd', 'PhD'],
  'Master’s Student': ['masters', 'MS'],
  "Master's Student": ['masters', 'MS'],
  'Undergraduate Student': ['undergraduate', 'Undergraduate'],
  'Visiting Student': ['visiting', 'Visiting Student'],
};

function textValue(value) {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) return value.map((part) => part?.text ?? '').join('').trim();
  return typeof value?.text === 'string' ? value.text.trim() : '';
}

function memberProfile(record) {
  const data = record.fields;
  const text = (field, max, required = true) => {
    const value = textValue(data[field]);
    if ((required && !value) || value.length > max || /[\x00-\x1f\x7f]/.test(value)) {
      throw new Error(`Invalid or missing ${field}.`);
    }
    return value;
  };

  const category = text('Category', 50);
  if (!Object.hasOwn(categories, category)) throw new Error('Invalid Category.');
  const [group, label] = categories[category];
  const roleInput = text('Role or Joined Year', 100);
  if (group !== 'faculty' && !/^(19|20)\d{2}$/.test(roleInput)) {
    throw new Error('Role or Joined Year must be a four-digit year for students.');
  }

  const website = data.Website?.link ?? textValue(data.Website);
  if (website && (typeof website !== 'string' || !/^https?:\/\//i.test(website) || !URL.canParse(website) || website.length > 500)) {
    throw new Error('Website must be a complete HTTP or HTTPS URL.');
  }
  const biography = textValue(data.Biography);
  if (biography.length > 2000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(biography)) {
    throw new Error('Biography must be plain text of at most 2000 characters.');
  }

  const profile = {
    maintain: 'Update the source record in Feishu.',
    name: `${text('Given Name', 100)} ${text('Family Name', 100)}`,
    group,
    order: 100,
    role: group === 'faculty' ? roleInput : `${label} · Joined ${roleInput}`,
    interests: text('Research Interests', 300),
    affiliation: text('Affiliation', 200),
  };
  if (website) profile.website = website;
  return { profile, biography };
}

async function feishuJson(fetcher, url, body, token) {
  const response = await fetcher(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(20000),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || result?.code !== 0) {
    const code = Number.isInteger(result?.code) ? `, Feishu code ${result.code}` : '';
    throw new Error(`Feishu request failed (HTTP ${response.status}${code}).`);
  }
  return result;
}

async function getApprovedRecords(fetcher, appToken, tableId, token) {
  const url = new URL(`/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/records/search`, api);
  url.searchParams.set('page_size', '100');
  const query = {
    field_names: fields,
    filter: {
      conjunction: 'and',
      conditions: [{ field_name: 'Review Status', operator: 'is', value: ['Approved'] }],
    },
  };

  const records = new Map();
  const pages = new Set();
  while (true) {
    const { data } = await feishuJson(fetcher, url, query, token);
    const items = data?.items ?? (data?.total === 0 ? [] : null);
    if (!Array.isArray(items) || typeof data?.has_more !== 'boolean') {
      throw new Error('Unexpected Feishu records response.');
    }
    for (const item of items) {
      if (!/^[a-zA-Z0-9]+$/.test(item?.record_id ?? '') || !item.fields || typeof item.fields !== 'object') {
        throw new Error('Unexpected Feishu record.');
      }
      if (records.has(item.record_id)) throw new Error('Duplicate Feishu record in paginated response.');
      records.set(item.record_id, item);
    }
    if (!data.has_more) break;
    if (!data.page_token || pages.has(data.page_token)) throw new Error('Invalid Feishu page token.');
    pages.add(data.page_token);
    url.searchParams.set('page_token', data.page_token);
  }
  return [...records.values()].filter(({ fields }) => {
    const consent = fields['Consent to Publish'];
    return textValue(fields['Review Status']) === 'Approved'
      && (consent === true || textValue(consent) === '同意公开');
  });
}

function photoType(bytes) {
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'jpg';
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'png';
  if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') return 'webp';
  throw new Error('Photo must be a JPEG, PNG or WebP image.');
}

async function downloadPhoto(fetcher, attachments, token) {
  if (attachments == null || (Array.isArray(attachments) && !attachments.length)) return;
  if (!Array.isArray(attachments) || attachments.length !== 1) throw new Error('Attach at most one Photo.');
  const [attachment] = attachments;
  const fileToken = attachment?.file_token;
  if (!/^[a-zA-Z0-9_-]+$/.test(fileToken ?? '')) throw new Error('Photo attachment token is missing or invalid.');
  if (attachment.size > photoLimit) throw new Error('Photo exceeds 5 MiB.');

  const pathname = `/open-apis/drive/v1/medias/${fileToken}/download`;
  const url = new URL(attachment.url || pathname, api);
  if (url.origin !== api || url.pathname !== pathname || url.username || url.password) {
    throw new Error('Unexpected Feishu photo download address.');
  }
  const response = await fetcher(url, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: 'error',
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok || !response.body) throw new Error(`Feishu photo download failed (HTTP ${response.status}).`);
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > photoLimit) throw new Error('Photo exceeds 5 MiB.');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  return { bytes, extension: photoType(bytes) };
}

function profileMarkdown(profile, biography) {
  const metadata = Object.entries(profile).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join('\n');
  // Preserve plain text in Markdown without allowing submitted links, formatting or HTML.
  const plain = biography.split(/\r?\n/).map((line) => line.trim())
    .join('\n').replace(/[!-/:-@[-`{-~]/g, (char) => `&#${char.charCodeAt(0)};`);
  return `${marker}${metadata}\n---\n\n${plain}\n`;
}

async function writeSnapshot(root, profiles, photos) {
  const peopleDir = join(root, 'src/content/people');
  const imageDir = join(root, 'public/images/feishu');
  await mkdir(imageDir, { recursive: true });
  const existingProfiles = await readdir(peopleDir);
  const generatedProfiles = [];
  for (const file of existingProfiles.filter((name) => /^feishu-[a-f0-9]{24}\.md$/.test(name))) {
    if ((await readFile(join(peopleDir, file), 'utf8')).startsWith(marker)) generatedProfiles.push(file);
    else if (profiles.has(file)) throw new Error('A Feishu record ID conflicts with an existing member file.');
  }

  for (const [file, data] of photos) await writeFile(join(imageDir, file), data);
  for (const [file, data] of profiles) await writeFile(join(peopleDir, file), data);
  for (const file of generatedProfiles.filter((name) => !profiles.has(name))) await unlink(join(peopleDir, file));
  for (const file of await readdir(imageDir)) {
    if (/^[a-f0-9]{24}\.(jpg|png|webp)$/.test(file) && !photos.has(file)) await unlink(join(imageDir, file));
  }
}

export async function syncFeishuPeople({ env = process.env, fetcher = fetch, root = process.cwd() } = {}) {
  const keys = ['FEISHU_APP_ID', 'FEISHU_APP_SECRET', 'FEISHU_BASE_TOKEN', 'FEISHU_TABLE_ID'];
  const missing = keys.filter((key) => !env[key]?.trim());
  if (missing.length) throw new Error(`Missing configuration: ${missing.join(', ')}.`);
  const [appId, appSecret, appToken, tableId] = keys.map((key) => env[key].trim());
  if (!/^[a-zA-Z0-9]+$/.test(appToken) || !/^tbl[a-zA-Z0-9]+$/.test(tableId)) {
    throw new Error('FEISHU_BASE_TOKEN and FEISHU_TABLE_ID must be IDs from the Base, not URLs.');
  }

  const { tenant_access_token: token } = await feishuJson(fetcher,
    `${api}/open-apis/auth/v3/tenant_access_token/internal`, { app_id: appId, app_secret: appSecret });
  if (typeof token !== 'string' || !token) throw new Error('Feishu returned no tenant access token.');

  const records = await getApprovedRecords(fetcher, appToken, tableId, token);
  const profiles = new Map();
  const photos = new Map();
  for (const record of records) {
    try {
      const id = createHash('sha256').update(`${appToken}/${tableId}/${record.record_id}`).digest('hex').slice(0, 24);
      const { profile, biography } = memberProfile(record);
      const photo = await downloadPhoto(fetcher, record.fields.Photo, token);
      if (photo) {
        const filename = `${id}.${photo.extension}`;
        photos.set(filename, photo.bytes);
        profile.photo = `/images/feishu/${filename}`;
      }
      profiles.set(`feishu-${id}.md`, profileMarkdown(profile, biography));
    } catch (error) {
      throw new Error(`Feishu record ${record.record_id}: ${error.message}`, { cause: error });
    }
  }
  // Replace the previous snapshot only after every record and attachment is valid.
  await writeSnapshot(root, profiles, photos);
  return profiles.size;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(`Imported ${await syncFeishuPeople()} approved Feishu member records.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
