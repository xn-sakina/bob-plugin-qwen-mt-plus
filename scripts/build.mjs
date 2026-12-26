import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strToU8, unzipSync, zipSync } from 'fflate';
import pkg from '../package.json' with { type: 'json' };
import info from '../src/info.json' with { type: 'json' };

const { version } = pkg;
assert.match(version, /^\d+\.\d+\.\d+$/, 'Use a numeric X.Y.Z version for Bob');
const files = {
  'info.json': strToU8(JSON.stringify({ ...info, version }, null, 2) + '\n'),
};
for (const name of ['main.js', 'config.js', 'languages.js', 'stream.js']) {
  files[name] = readFileSync('src/' + name);
}

// A fixed local ZIP timestamp makes identical sources produce identical archives.
const archive = zipSync(files, { level: 9, mtime: new Date(2000, 0, 1) });
const packed = unzipSync(archive);
assert.deepEqual(Object.keys(packed).sort(), Object.keys(files).sort());
for (const [name, bytes] of Object.entries(files)) {
  assert.ok(Buffer.from(packed[name]).equals(bytes), 'Archive mismatch: ' + name);
}

const jsc = '/System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc';
if (existsSync(jsc)) {
  const dir = mkdtempSync(join(tmpdir(), 'bob-plugin-'));
  try {
    for (const [name, bytes] of Object.entries(packed)) writeFileSync(join(dir, name), bytes);
    execFileSync(jsc, [join(process.cwd(), 'tests/smoke.js')], { cwd: dir, stdio: 'inherit' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

mkdirSync('dist', { recursive: true });
const path = 'dist/Qwen-MT-Plus-' + version + '.bobplugin';
writeFileSync(path, archive);
console.log(path);
