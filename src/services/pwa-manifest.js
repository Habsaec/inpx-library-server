/**
 * The static manifest names bundled icons without cache-busters, while those files are served
 * `immutable, max-age=1y`. Rewriting the icon URLs through the bundled-asset content hash keeps an
 * installed PWA from pinning an old icon after the file changes.
 */
export function versionManifestIcons(manifest, assetUrl) {
  if (!manifest || !Array.isArray(manifest.icons) || typeof assetUrl !== 'function') return manifest;
  return {
    ...manifest,
    icons: manifest.icons.map((icon) => {
      if (!icon || typeof icon.src !== 'string' || !icon.src || !icon.src.startsWith('/') || icon.src.startsWith('//')) return icon;
      return { ...icon, src: assetUrl(icon.src.slice(1)) };
    })
  };
}
