import { applyDbMemorySettings, getSetting } from '../db.js';
import { setDisabledDownloadFormats } from '../download-formats.js';
import { setDownloadFilenameStyle } from '../download-filename.js';
import { setFb2WebpMode } from '../fb2-webp-images.js';

/**
 * Process-global delivery settings are read directly by the hot paths, so a cluster peer
 * must reload them from the DB after the `settings-changed` message (not only drop its
 * getSetting cache). Admin startup does the same for the initial values.
 */
export function reloadRuntimeSettingsFromDb() {
  applyDbMemorySettings();
  setDisabledDownloadFormats(getSetting('disabled_download_formats') || '');
  setDownloadFilenameStyle(getSetting('download_filename_style'));
  setFb2WebpMode(getSetting('fb2_webp_images'));
}
