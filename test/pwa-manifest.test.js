import { test } from 'node:test';
import assert from 'node:assert/strict';
import { versionManifestIcons } from '../src/services/pwa-manifest.js';

test('versionManifestIcons rewrites every icon src through the asset hasher', () => {
  const source = {
    name: 'Library',
    icons: [
      { src: '/favicon-192.png', sizes: '192x192', purpose: 'any' },
      { src: '/icon-maskable-512.png', sizes: '512x512', purpose: 'maskable' }
    ],
    shortcuts: [{ url: '/catalog' }]
  };
  const seen = [];
  const out = versionManifestIcons(source, (file) => {
    seen.push(file);
    return `/${file}?v=abcd1234`;
  });
  assert.deepEqual(seen, ['favicon-192.png', 'icon-maskable-512.png']);
  assert.equal(out.icons[0].src, '/favicon-192.png?v=abcd1234');
  assert.equal(out.icons[1].src, '/icon-maskable-512.png?v=abcd1234');
  assert.equal(out.icons[0].sizes, '192x192');
  assert.equal(out.name, 'Library');
  assert.deepEqual(source.icons.map((icon) => icon.src), ['/favicon-192.png', '/icon-maskable-512.png']);
});

test('versionManifestIcons leaves non-standard manifests and icon entries alone', () => {
  assert.equal(versionManifestIcons(null, () => '/x'), null);
  const odd = { icons: [null, { sizes: '0x0' }, { src: 'https://cdn.example/icon.png' }] };
  const out = versionManifestIcons(odd, (file) => `/v/${file}`);
  assert.equal(out.icons[0], null);
  assert.deepEqual(out.icons[1], { sizes: '0x0' });
  assert.equal(out.icons[2].src, 'https://cdn.example/icon.png');
  assert.equal(versionManifestIcons({ name: 'No icons' }, () => '/x').name, 'No icons');
});
