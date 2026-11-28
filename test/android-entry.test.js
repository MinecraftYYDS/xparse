import { test } from 'node:test';
import assert from 'node:assert/strict';
import { androidWebOrigin, publicOrigin, publicShareUrl, sharedPost } from '../public/entry.js';

test('ACTION_SEND text extracts and canonicalizes the first supported X post', () => {
  assert.equal(sharedPost('https://x.com/alice/status/42?s=20'), 'https://x.com/alice/status/42');
  assert.equal(sharedPost('分享：https://mobile.twitter.com/name/status/123/photo/1。'), 'https://x.com/name/status/123');
  assert.equal(sharedPost('look (https://x.com/i/web/status/7), then https://x.com/a/status/9'), 'https://x.com/i/web/status/7');
  assert.equal(sharedPost('https://example.net/x.com/a/status/1\nhttps://x.com.evil.net/a/status/2'), null);
  assert.equal(sharedPost('http://x.com/a/status/1 https://x.com/a https://x.com/a/status/99x'), null);
  assert.equal(sharedPost(null), null);
});

test('Android sharing uses the public download origin and only accepts public share paths', () => {
  const path = '/d/Abcdef_12345-67890qwerty';
  assert.equal(publicShareUrl(path, publicOrigin), publicOrigin + path);
  assert.equal(publicShareUrl(publicOrigin + path, publicOrigin), publicOrigin + path);
  assert.throws(() => publicShareUrl(androidWebOrigin + path, publicOrigin));
  assert.throws(() => publicShareUrl(`https://example.com${path}`, publicOrigin));
  assert.throws(() => publicShareUrl(path.replace('/d/', '/media/'), publicOrigin));
});
