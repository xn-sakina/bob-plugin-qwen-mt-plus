import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { zipSync, strToU8 } from 'fflate';
import { publishAppcast } from '../scripts/appcast.mjs';
import info from '../src/info.json' with { type: 'json' };
import initial from '../appcast.json' with { type: 'json' };

const repository = 'xn-sakina/bob-plugin-qwen-mt-plus';
const base = 'https://api.github.com/repos/' + repository;
const version = '1.10.0';
const name = 'Qwen-MT-Plus-' + version + '.bobplugin';
const url = info.homepage + '/releases/download/v' + version + '/' + name;
const archive = zipSync({ 'info.json': strToU8(JSON.stringify({ ...info, version })) });

function fixture() {
  const state = {
    feed: { identifier: info.identifier, versions: [{ version: '1.9.0' }, { version: '2.0.0' }] },
    release: {
      tag_name: 'v' + version, draft: false, prerelease: false,
      published_at: '2026-12-01T00:00:00Z',
      assets: [{ name, state: 'uploaded', browser_download_url: url }]
    },
    bytes: archive, writes: 0
  };
  async function request(path, options) {
    if (path === url) {
      assert.equal(options.headers, undefined);
      return new Response(state.bytes);
    }
    assert.equal(options.headers.Authorization, 'Bearer test-token');
    if (path === base + '/releases/tags/v' + version) return Response.json(state.release);
    if (path === base + '/contents/appcast.json?ref=main') {
      return Response.json({ sha: 'snapshot', content: Buffer.from(JSON.stringify(state.feed)).toString('base64') });
    }
    assert.equal(path, base + '/contents/appcast.json');
    assert.equal(options.method, 'PUT');
    const payload = JSON.parse(options.body);
    assert.equal(payload.sha, 'snapshot');
    assert.equal(payload.branch, 'main');
    state.feed = JSON.parse(Buffer.from(payload.content, 'base64').toString());
    state.writes++;
    return Response.json({});
  }
  state.run = () => publishAppcast({ repository, version, archive, token: 'test-token', request });
  return state;
}

test('Bob homepage and update feed point at the public repository', () => {
  assert.equal(info.homepage, 'https://github.com/' + repository);
  assert.equal(info.appcast, 'https://raw.githubusercontent.com/' + repository + '/main/appcast.json');
  assert.equal(initial.identifier, info.identifier);
  assert.ok(Array.isArray(initial.versions));
});

test('stable releases preserve history, sort numerically and sync only once', async () => {
  const state = fixture();
  assert.equal(await state.run(), true);
  assert.deepEqual(state.feed.versions.map(v => v.version), ['2.0.0', '1.10.0', '1.9.0']);
  assert.deepEqual(state.feed.versions[1], {
    version, url, desc: 'v' + version, minBobVersion: info.minBobVersion,
    sha256: createHash('sha256').update(archive).digest('hex'),
    timestamp: Date.parse(state.release.published_at)
  });
  assert.equal(await state.run(), false);
  assert.equal(state.writes, 1);
});

test('drafts, prereleases and missing or mismatched downloads cannot enter the update feed', async () => {
  for (const change of [
    s => { s.release.draft = true; },
    s => { s.release.prerelease = true; },
    s => { s.release.assets = []; },
    s => { s.bytes = strToU8('wrong file'); },
    s => { s.feed.identifier = 'other.plugin'; },
    s => { s.feed.versions.push({ version, sha256: 'different' }); }
  ]) {
    const state = fixture();
    change(state);
    await assert.rejects(state.run);
    assert.equal(state.writes, 0);
  }
});
