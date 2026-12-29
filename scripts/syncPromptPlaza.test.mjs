import assert from 'node:assert/strict';
import test from 'node:test';
import { computeDataVersion, prepareForPublication, sourceHeaders } from './syncPromptPlaza.mjs';

const item = { id: 'sample:1', prompt: 'Coffee', previewUrl: 'https://example.invalid/image' };

test('ignores collection time but detects content and thumbnail mode changes', () => {
  const version = computeDataVersion([item]);
  assert.equal(computeDataVersion([{ ...item, updatedAt: '2026-01-01' }]), version);
  assert.notEqual(computeDataVersion([{ ...item, prompt: 'Tea' }]), version);
  assert.notEqual(computeDataVersion([item], true), version);
});

test('refuses empty output or IDs that would collide in the app cache', () => {
  assert.throws(() => computeDataVersion([]), /No usable prompts/);
  assert.throws(() => computeDataVersion([item, item]), /Duplicate prompt IDs/);
});

test('changes the version when a preview falls back to its original URL', async () => {
  const converted = async ([entry]) => {
    entry.previewUrl = 'thumbs/sample-1.webp';
    entry.aspectRatio = 1;
  };
  const webp = await prepareForPublication([{ ...item }], 'thumbs', false, converted);
  const fallback = await prepareForPublication([{ ...item }], 'thumbs', false, async () => {});
  assert.notEqual(webp, fallback);
  const replacement = { ...item, previewUrl: 'https://example.invalid/new' };
  assert.notEqual(webp, await prepareForPublication([replacement], 'thumbs', false, converted));
});

test('only sends the workflow token to trusted GitHub origins', () => {
  const auth = (url) => sourceHeaders(url, 'fixture').Authorization;
  assert.equal(auth('https://api.github.com/repos/example/data'), 'Bearer fixture');
  assert.equal(auth('https://raw.githubusercontent.com/example/data/main/data.json'), 'Bearer fixture');
  assert.equal(auth('https://example.invalid/data.json'), undefined);
  assert.equal(auth('https://api.github.com.example.invalid/data.json'), undefined);
  assert.equal(auth('http://api.github.com/data.json'), undefined);
});
