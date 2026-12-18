import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatBytes, escapeHtml, isSupportedUpload } from '../../static/js/format.js';

test('formatBytes uses binary units with two decimals', () => {
  assert.equal(formatBytes(0), '0 Bytes');
  assert.equal(formatBytes(512), '512 Bytes');
  assert.equal(formatBytes(1024), '1 KB');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(5 * 1024 * 1024), '5 MB');
});

test('escapeHtml escapes the five HTML special characters', () => {
  assert.equal(escapeHtml(`<a href="x">'&'</a>`), '&lt;a href=&quot;x&quot;&gt;&#039;&amp;&#039;&lt;/a&gt;');
});

test('isSupportedUpload accepts JPEG and PNG by extension or MIME type', () => {
  assert.equal(isSupportedUpload('a.JPG', ''), true);
  assert.equal(isSupportedUpload('a.jpeg', ''), true);
  assert.equal(isSupportedUpload('a.png', ''), true);
  assert.equal(isSupportedUpload('noext', 'image/jpeg'), true);
  assert.equal(isSupportedUpload('a.webp', 'image/webp'), false);
  assert.equal(isSupportedUpload('a.heic', ''), false);
});
