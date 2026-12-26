import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { unzipSync, strFromU8 } from 'fflate';
import pkg from '../package.json' with { type: 'json' };

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export async function publishAppcast({ repository, token, archive, version, request = fetch }) {
  assert.ok(token && repository, 'Missing GitHub credentials or repository');
  assert.match(version, /^\d+\.\d+\.\d+$/);
  const info = JSON.parse(strFromU8(unzipSync(archive)['info.json']));
  assert.equal(info.version, version);
  assert.equal(info.homepage, 'https://github.com/' + repository);
  assert.equal(info.appcast, 'https://raw.githubusercontent.com/' + repository + '/main/appcast.json');

  async function api(path, payload) {
    const response = await request('https://api.github.com/repos/' + repository + path, {
      method: payload ? 'PUT' : 'GET',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(30000)
    });
    if (!response.ok) throw new Error(path + ' returned HTTP ' + response.status);
    return response.json();
  }

  const tag = 'v' + version;
  const name = 'Qwen-MT-Plus-' + version + '.bobplugin';
  const release = await api('/releases/tags/' + tag);
  assert.equal(release.tag_name, tag);
  assert.ok(!release.draft && !release.prerelease, 'Only published stable releases can update Bob');
  const asset = release.assets.find(a => a.name === name && a.state === 'uploaded');
  assert.ok(asset, 'Missing published plugin: ' + name);
  const url = info.homepage + '/releases/download/' + tag + '/' + name;
  assert.equal(asset.browser_download_url, url);
  const timestamp = Date.parse(release.published_at);
  assert.ok(Number.isFinite(timestamp), 'Missing release date');

  // Verify the exact public download Bob will use, without sending the CI token.
  const download = await request(url, { signal: AbortSignal.timeout(30000) });
  assert.ok(download.ok, 'Plugin download returned HTTP ' + download.status);
  const hash = sha256(new Uint8Array(await download.arrayBuffer()));
  assert.equal(hash, sha256(archive), 'Published plugin differs from this build');

  // Read the live main branch, even for a release built from another ref.
  const file = await api('/contents/appcast.json?ref=main');
  const feed = JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'));
  assert.equal(feed.identifier, info.identifier);
  const entry = { version, desc: tag, sha256: hash, url, minBobVersion: info.minBobVersion, timestamp };
  const previous = feed.versions.find(v => v.version === version);
  if (previous) {
    assert.equal(previous.sha256, hash, 'Refusing to replace an existing release with different bytes');
    assert.equal(previous.url, url);
    return false;
  }
  feed.versions.push(entry);
  feed.versions.sort((a, b) => b.version.localeCompare(a.version, 'en', { numeric: true }));
  const content = Buffer.from(JSON.stringify(feed, null, 2) + '\n').toString('base64');
  await api('/contents/appcast.json', {
    branch: 'main', message: 'chore: update Bob appcast for ' + tag, sha: file.sha, content
  });
  return true;
}

if (import.meta.main) {
  const changed = await publishAppcast({
    repository: process.env.GITHUB_REPOSITORY,
    token: process.env.GH_TOKEN,
    version: pkg.version,
    archive: readFileSync('dist/Qwen-MT-Plus-' + pkg.version + '.bobplugin')
  });
  console.log(changed ? 'Published appcast.json' : 'appcast.json is up to date');
}
