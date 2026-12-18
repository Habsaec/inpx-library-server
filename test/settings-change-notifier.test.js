import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb, setSetting, setSettingsChangedNotifier } from '../src/db.js';
import { reloadRuntimeSettingsFromDb } from '../src/services/runtime-settings.js';
import { isDownloadFormatEnabled } from '../src/download-formats.js';
import { getDownloadFilenameStyle } from '../src/download-filename.js';
import { getFb2WebpMode } from '../src/fb2-webp-images.js';

test('setSetting notifies the registered settings-change listener after each write', () => {
  initDb();
  let calls = 0;
  setSettingsChangedNotifier(() => { calls += 1; });
  try {
    setSetting('__settings_notifier_test', 'one');
    setSetting('__settings_notifier_test', 'two');
    assert.equal(calls, 2);
  } finally {
    setSettingsChangedNotifier(null);
  }
});

test('reloadRuntimeSettingsFromDb picks up delivery globals changed by another worker', () => {
  initDb();
  try {
    setSetting('disabled_download_formats', 'fb2');
    setSetting('download_filename_style', 'title');
    setSetting('fb2_webp_images', 'png');
    reloadRuntimeSettingsFromDb();
    assert.equal(isDownloadFormatEnabled('fb2'), false);
    assert.equal(getDownloadFilenameStyle(), 'title');
    assert.equal(getFb2WebpMode(), 'png');
  } finally {
    setSetting('disabled_download_formats', '');
    setSetting('download_filename_style', '');
    setSetting('fb2_webp_images', '');
    reloadRuntimeSettingsFromDb();
  }
});
