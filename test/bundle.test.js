import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('bundle.sh: bundling again keeps the data and secrets of a server that runs there', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stellarsage-bundle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const [app, out] = [path.join(dir, 'app'), path.join(dir, 'out')];
  fs.mkdirSync(app);
  const build = (text) => fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({ name: 'a', version: '1.0.0', scripts: { build: `mkdir -p dist && echo ${text} > dist/index.html` } }));
  fs.writeFileSync(path.join(app, 'package-lock.json'), JSON.stringify({ name: 'a', version: '1.0.0', lockfileVersion: 3, packages: { '': { name: 'a', version: '1.0.0' } } }));
  const bundle = () => execFileSync('bash', ['scripts/bundle.sh', app, out], { stdio: 'pipe' });
  build('one');
  bundle();
  fs.mkdirSync(path.join(out, 'data'));
  fs.writeFileSync(path.join(out, 'data/stellarsage.db'), 'payments');
  fs.writeFileSync(path.join(out, '.env'), 'SECRET=1');
  build('two');
  bundle();
  assert.equal(fs.readFileSync(path.join(out, 'data/stellarsage.db'), 'utf8'), 'payments');
  assert.equal(fs.readFileSync(path.join(out, '.env'), 'utf8'), 'SECRET=1');
  assert.equal(fs.readFileSync(path.join(out, 'public/index.html'), 'utf8').trim(), 'two');

  const foreign = path.join(dir, 'foreign');
  fs.mkdirSync(foreign);
  assert.throws(() => execFileSync('bash', ['scripts/bundle.sh', app, foreign], { stdio: 'pipe' }));
});
