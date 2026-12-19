import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';

// The store packs the plugin folder itself, using .otzignore (gitignore syntax,
// last matching line wins), not the list in scripts/pack.mjs. A runtime file
// matched there is silently missing from the store package.
const globToRegExp = glob => new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')}$`);
async function packedFiles() {
  const rules = (await readFile('plugin/.otzignore', 'utf8')).split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'))
    .map(line => ({ negate: line.startsWith('!'), pattern: globToRegExp(line.replace(/^!/, '').replace(/^\//, '')) }));
  const names = (await readdir('plugin')).filter(name => !name.startsWith('.'));
  return names.filter(name => !rules.reduce((ignored, rule) => rule.pattern.test(name) ? !rule.negate : ignored, false));
}
const referenced = html => [...html.matchAll(/(?:src|href)="([^":#?]+)"/g)].map(match => match[1]);

test('the store package contains every file the pages and the manifest load', async () => {
  const manifest = JSON.parse(await readFile('plugin/manifest.json', 'utf8'));
  const packed = new Set(await packedFiles());
  const entrypoints = [manifest.entrypoint, manifest.contributes.background?.entrypoint].filter(Boolean);
  const needed = new Set(['manifest.json', ...entrypoints]);
  for (const page of entrypoints) for (const file of referenced(await readFile(`plugin/${page}`, 'utf8'))) needed.add(file);
  const missing = [...needed].filter(name => !packed.has(name));
  assert.deepEqual(missing, [], `.otzignore drops files the plugin loads: ${missing.join(', ')}`);
  assert.ok(needed.has('background.bundle.js'), 'the background page loads background.bundle.js');
});

test('the store package leaves out the source modules that the bundles contain', async () => {
  const packed = new Set(await packedFiles());
  for (const name of ['app.js', 'rpc.js', 'book.js']) assert.ok(!packed.has(name), `${name} is compiled into the bundles`);
});
