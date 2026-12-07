function attachUpdateUpload() {
  const fileInput = document.getElementById('update-zip-input');
  const nameSpan = document.getElementById('update-zip-name');
  const startBtn = document.getElementById('update-start-btn');
  const progressWrap = document.getElementById('update-progress');
  const progressBar = document.getElementById('update-progress-bar');
  const logPre = document.getElementById('update-log');

  if (!fileInput || !startBtn) return;

  fileInput.addEventListener('change', () => {
    const file = fileInput.files[0];
    if (file) {
      if (nameSpan) nameSpan.textContent = file.name + ' (' + (file.size / 1024 / 1024).toFixed(1) + ' ' + uiT('app.unitMb') + ')';
      startBtn.disabled = false;
    } else {
      if (nameSpan) nameSpan.textContent = '';
      startBtn.disabled = true;
    }
  });

  startBtn.addEventListener('click', async () => {
    const file = fileInput.files[0];
    if (!file) return;
    if (!await confirmAction(uiTp('app.backupConfirm', { name: file.name }))) return;

    startBtn.disabled = true;
    fileInput.disabled = true;
    startBtn.textContent = uiT('app.backupUploading');
    if (progressWrap) progressWrap.style.display = 'block';
    if (progressBar) progressBar.style.width = '0%';
    if (logPre) {
      logPre.textContent = uiT('app.backupUploadLog1');
    }

    try {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/operations/update', true);
      xhr.setRequestHeader('Content-Type', 'application/zip');
      const csrf = getCsrfTokenFromPage();
      if (csrf) {
        xhr.setRequestHeader('X-CSRF-Token', csrf);
      }

      xhr.upload.addEventListener('progress', (e) => {
        if (e.lengthComputable) {
          const pct = Math.round((e.loaded / e.total) * 40);
          if (progressBar) progressBar.style.width = pct + '%';
          const up = Math.round((e.loaded / e.total) * 100);
          if (logPre) {
            logPre.textContent = uiTp('app.backupUploadLogPct', { p: up });
          }
        }
      });

      xhr.onload = () => {
        if (progressBar) progressBar.style.width = '40%';
        if (xhr.status < 200 || xhr.status >= 300) {
          let errMsg = uiT('app.backupStartFail');
          try {
            const j = JSON.parse(xhr.responseText || '{}');
            if (j.error) errMsg = j.error;
          } catch { /* ignore */ }
          if (logPre) logPre.textContent += `❌ ${errMsg} (HTTP ${xhr.status})\n`;
          startBtn.textContent = uiT('app.error');
          setTimeout(() => {
            startBtn.disabled = false;
            fileInput.disabled = false;
            startBtn.textContent = uiT('app.backupBtnUpdate');
          }, 3000);
          return;
        }
        startBtn.textContent = uiT('app.backupBtnUpdating');
        pollUpdateLog();
      };

      xhr.onerror = () => {
        if (logPre) logPre.textContent += uiT('app.backupNetworkErrLog');
        startBtn.textContent = uiT('app.error');
        setTimeout(() => {
          startBtn.disabled = false;
          fileInput.disabled = false;
          startBtn.textContent = uiT('app.backupBtnUpdate');
        }, 3000);
      };

      xhr.send(file);
    } catch (error) {
      if (logPre) logPre.textContent += '❌ ' + error.message + '\n';
      startBtn.disabled = false;
      fileInput.disabled = false;
      startBtn.textContent = uiT('app.backupBtnUpdate');
    }
  });

  async function pollUpdateLog(activeBtn = startBtn) {
    let finished = false;
    for (let i = 0; i < 120; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, 800));
      try {
        const r = await fetch('/api/operations/update-log', { credentials: 'same-origin' });
        if (!r.ok) continue;
        const data = await r.json();
        if (logPre) {
          logPre.textContent = data.log || '';
          logPre.scrollTop = logPre.scrollHeight;
        }

        const lines = (data.log || '').split('\n').filter(Boolean);
        const totalSteps = 6;
        const doneSteps = lines.filter((l) => l.startsWith('✅') || l.startsWith('🎉')).length;
        if (progressBar) progressBar.style.width = Math.min(40 + Math.round((doneSteps / totalSteps) * 60), 100) + '%';

        if (data.log && (data.log.includes('[update:done] restart') || data.log.includes('[update:done] error'))) {
          finished = true;
          break;
        }
      } catch {
        // server may be restarting
      }
    }

    if (finished && logPre && logPre.textContent.includes('[update:done] restart')) {
      if (progressBar) progressBar.style.width = '100%';
      activeBtn.textContent = uiT('app.restarting');
      showToast(uiT('app.backupDoneRestart'), 'success');
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        try {
          const r = await fetch('/api/operations', { credentials: 'same-origin' });
          if (r.ok) { window.location.reload(); return; }
        } catch {}
      }
      window.location.reload();
    } else if (finished) {
      activeBtn.textContent = uiT('app.error');
      showToast(uiT('app.backupDoneError'), 'error');
      setTimeout(() => {
        startBtn.disabled = false;
        fileInput.disabled = false;
        startBtn.textContent = uiT('app.backupBtnUpdate');
      }, 3000);
    } else {
      activeBtn.textContent = uiT('app.restarting');
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        try {
          const r = await fetch('/api/operations', { credentials: 'same-origin' });
          if (r.ok) { window.location.reload(); return; }
        } catch {}
      }
      window.location.reload();
    }
  }

  // --- Проверка новой версии на GitHub + установка в один клик ---
  const checkBtn = document.getElementById('update-check-btn');
  const applyBtn = document.getElementById('update-apply-btn');
  const checkStatus = document.getElementById('update-check-status');
  let updateInfo = null;

  async function runUpdateCheck(force) {
    if (checkBtn) checkBtn.disabled = true;
    if (applyBtn) applyBtn.style.display = 'none';
    if (checkStatus) checkStatus.textContent = uiT('app.updateChecking');
    try {
      const r = await fetch('/api/operations/update-check' + (force ? '?force=1' : ''), { credentials: 'same-origin' });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.ok) throw new Error(data.error || ('HTTP ' + r.status));
      updateInfo = data;
      if (!checkStatus) return;
      if (data.updateAvailable) {
        checkStatus.textContent = uiTp('app.updateAvailable', { v: data.latestVersion }) + ' ';
        if (data.releaseUrl) {
          const link = document.createElement('a');
          link.href = data.releaseUrl;
          link.target = '_blank';
          link.rel = 'noopener';
          link.textContent = uiT('app.updateNotesLink');
          checkStatus.appendChild(link);
        }
        if (applyBtn) {
          applyBtn.textContent = uiTp('app.updateInstallBtn', { v: data.latestVersion });
          applyBtn.style.display = '';
          applyBtn.disabled = false;
        }
      } else {
        checkStatus.textContent = uiTp('app.updateUpToDate', { v: data.currentVersion });
      }
    } catch (error) {
      updateInfo = null;
      if (checkStatus) checkStatus.textContent = uiT('app.updateCheckFail') + ': ' + error.message;
    } finally {
      if (checkBtn) checkBtn.disabled = false;
    }
  }

  if (checkBtn) {
    checkBtn.addEventListener('click', () => runUpdateCheck(true));
    runUpdateCheck(false);
  }

  if (applyBtn) {
    applyBtn.addEventListener('click', async () => {
      if (!updateInfo || !updateInfo.updateAvailable) return;
      if (!await confirmAction(uiTp('app.updateApplyConfirm', { v: updateInfo.latestVersion }))) return;

      applyBtn.disabled = true;
      if (checkBtn) checkBtn.disabled = true;
      startBtn.disabled = true;
      fileInput.disabled = true;
      if (progressWrap) progressWrap.style.display = 'block';
      if (progressBar) progressBar.style.width = '10%';
      if (logPre) logPre.textContent = '';

      try {
        const csrf = getCsrfTokenFromPage();
        const r = await fetch('/api/operations/update-apply', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', ...(csrf ? { 'X-CSRF-Token': csrf } : {}) },
          body: '{}'
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok || !data.ok) throw new Error(data.error || ('HTTP ' + r.status));
        applyBtn.textContent = uiT('app.backupBtnUpdating');
        pollUpdateLog(applyBtn);
      } catch (error) {
        showToast(uiT('app.backupStartFail') + ': ' + error.message, 'error');
        applyBtn.disabled = false;
        if (checkBtn) checkBtn.disabled = false;
        startBtn.disabled = false;
        fileInput.disabled = false;
      }
    });
  }
}

function attachUiAppearanceUpload() {
  const page = document.querySelector('[data-ui-appearance-page]');
  if (!page) return;
  /* Theme being edited (?theme=<id>): uploads / removals / resets / previews target that theme. */
  const editTheme = page.getAttribute('data-ui-theme') || '';
  const themeQuery = editTheme ? `&theme=${encodeURIComponent(editTheme)}` : '';

  async function uploadUiAsset(asset, file, statusEl) {
    if (!file) return;
    if (statusEl) statusEl.textContent = uiT('admin.ui.uploading');
    try {
      const csrf = getCsrfTokenFromPage();
      const resp = await fetch(`/api/admin/ui/upload?asset=${encodeURIComponent(asset)}${themeQuery}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': file.type || 'application/octet-stream',
          ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
          ...(asset === 'font' && file.name ? { 'X-Ui-Asset-Name': encodeURIComponent(file.name) } : {}),
        },
        body: file,
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data.error || uiT('admin.ui.uploadFailed'));
      applyUiAssetState(asset, data.ui || {}, data.appearance);
      if (statusEl) statusEl.textContent = uiT('admin.ui.uploadAutoHint');
      showToast(uiT('admin.ui.uploadOk'), 'success');
    } catch (error) {
      if (statusEl) statusEl.textContent = uiT('admin.ui.uploadAutoHint');
      showToast(error.message || uiT('admin.ui.uploadFailed'), 'error');
    }
  }

  async function removeUiAssetClient(asset) {
    try {
      const csrf = getCsrfTokenFromPage();
      const resp = await fetch('/api/admin/ui/remove', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
        },
        body: JSON.stringify({ asset, theme: editTheme }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data.error || uiT('admin.ui.uploadFailed'));
      applyUiAssetState(asset, data.ui || {}, data.appearance);
      showToast(uiT('admin.ui.flashRemoved'), 'success');
    } catch (error) {
      showToast(error.message || uiT('admin.ui.uploadFailed'), 'error');
    }
  }

  function syncBrandLogos(logoUrl) {
    const src = logoUrl || '/logo.png';
    document.querySelectorAll('.brand-logo').forEach((img) => {
      if (img instanceof HTMLImageElement) img.src = src;
    });
  }

  function syncBackgroundSections(hasBackground) {
    page.querySelector('[data-ui-bg-section]')?.toggleAttribute('hidden', !hasBackground);
    page.querySelector('[data-ui-bg-palette-wrap]')?.toggleAttribute('hidden', !hasBackground);
    const dynamic = page.querySelector('[name="dynamicThemeFromBg"]');
    if (dynamic) {
      dynamic.disabled = !hasBackground;
      if (!hasBackground) dynamic.checked = false;
    }
    syncDynamicBaseColorInputs();
  }

  function syncHeaderSections(hasHeader) {
    page.querySelector('[data-ui-header-section]')?.toggleAttribute('hidden', !hasHeader);
  }

  function applyUiAssetState(asset, ui, appearance) {
    const block = page.querySelector(`[data-ui-upload-status="${asset}"]`)?.closest('.ui-asset-block')
      || page.querySelector(`#ui-${asset}-input`)?.closest('.admin-field-group, .ui-asset-block, .ui-font-upload-toolbar');
    const preview = block?.querySelector('.ui-asset-block-preview, .ui-font-preview-wrap');
    const removeForm = block?.querySelector('.ui-asset-remove-form');

    if (asset === 'logo') {
      if (preview) {
        preview.innerHTML = ui.logoUrl
          ? `<img src="${escapeHtml(ui.logoUrl)}" alt="" class="ui-asset-preview">`
          : `<span class="muted">${escapeHtml(uiT('admin.ui.defaultAsset'))}</span>`;
      }
      if (removeForm) removeForm.hidden = !ui.hasLogo;
      syncBrandLogos(ui.logoUrl);
      schedulePreview();
      return;
    }
    if (asset === 'favicon') {
      if (preview) {
        preview.innerHTML = ui.faviconUrl
          ? `<img src="${escapeHtml(ui.faviconUrl)}" alt="" class="ui-asset-preview ui-asset-preview--favicon">`
          : `<span class="muted">${escapeHtml(uiT('admin.ui.defaultAsset'))}</span>`;
      }
      if (removeForm) removeForm.hidden = !ui.faviconUrl;
      schedulePreview();
      return;
    }
    if (asset === 'background') {
      if (preview) {
        preview.innerHTML = ui.backgroundUrl
          ? `<img src="${escapeHtml(ui.backgroundUrl)}" alt="" class="ui-asset-preview ui-asset-preview--bg">`
          : `<span class="muted">${escapeHtml(uiT('admin.ui.noBackground'))}</span>`;
      }
      if (removeForm) removeForm.hidden = !ui.hasBackground;
      syncBackgroundSections(Boolean(ui.hasBackground));
      schedulePreview();
      return;
    }
    if (asset === 'header' || asset === 'header-light' || asset === 'header-dark') {
      const shared = asset === 'header';
      const customUrl = shared ? ui.headerUrl : appearance?.headerVariants?.[asset.slice('header-'.length)];
      const url = customUrl || ui.headerUrl;
      if (preview) {
        preview.innerHTML = url
          ? `<img src="${escapeHtml(url)}" alt="" class="ui-asset-preview ui-asset-preview--bg">`
          : `<span class="muted">${escapeHtml(uiT('admin.ui.noHeader'))}</span>`;
      }
      if (removeForm) removeForm.hidden = !(shared ? ui.hasCustomHeader : customUrl);
      syncHeaderSections(true);
      schedulePreview();
      return;
    }
    if (asset === 'cover') {
      const dark = ui.coverFallbackUrl || '/book-fallback.png';
      const light = ui.coverFallbackLightUrl || (ui.hasCustomCover ? dark : '/book-fallback-light.png');
      syncCoverFallbackImages(dark, light);
      if (preview) {
        preview.innerHTML = ui.hasCustomCover
          ? `<img src="${escapeHtml(dark)}" alt="" class="ui-asset-preview">`
          : `<span class="muted">${escapeHtml(uiT('admin.ui.defaultAsset'))}</span>`;
      }
      if (removeForm) removeForm.hidden = !ui.hasCustomCover;
      if (appearance && typeof appearance.hasCustomCoverFallback === 'boolean') {
        setResetWrapVisible('cover', appearance.hasCustomCoverFallback);
      } else if (ui.hasCustomCover) {
        setResetWrapVisible('cover', true);
      }
      if (typeof appearance?.coverTitleColor === 'string' && appearance.coverTitleColor) {
        const colorInput = page.querySelector('[name="coverTitleColor"]');
        if (colorInput) colorInput.value = appearance.coverTitleColor;
        patchDirtyFormBaseline('ui-main-form', ['coverTitleColor']);
      }
      schedulePreview();
      return;
    }
    if (asset === 'font') {
      const fontWrap = block?.querySelector('.ui-font-upload-preview');
      if (fontWrap) {
        fontWrap.innerHTML = ui.hasCustomFont
          ? `<div class="ui-font-preview">${escapeHtml(uiT('admin.ui.fontPreviewSample'))}</div>`
          : `<span class="muted">${escapeHtml(uiT('admin.ui.fontCustomEmpty'))}</span>`;
      }
      if (removeForm) removeForm.hidden = !ui.hasCustomFont;
      const fontFamily = page.querySelector('[name="fontFamily"]');
      if (fontFamily && ui.fontFamily) fontFamily.value = ui.fontFamily;
      if (appearance) {
        applyTypographyState(appearance);
        updateResetWraps(appearance);
        patchDirtyFormBaseline('ui-main-form', 'typography');
      }
      schedulePreview();
    }
  }

  page.querySelectorAll('.ui-asset-remove-form').forEach((form) => {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const asset = form.querySelector('[name="asset"]')?.value;
      if (!asset) return;
      if (!(await confirmAction(uiT('admin.ui.confirmRemoveAsset'), { danger: true }))) return;
      removeUiAssetClient(String(asset));
    });
  });

  page.querySelectorAll('input[data-ui-asset]').forEach((input) => {
    const asset = input.dataset.uiAsset;
    const statusEl = page.querySelector(`[data-ui-upload-status="${asset}"]`);
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      if (!file) return;
      uploadUiAsset(asset, file, statusEl);
      input.value = '';
    });
  });

  function previewGlassFillOpacity(hex, surfaceOpacity, isLight) {
    const opacity = Number(surfaceOpacity);
    const base = Number.isFinite(opacity) ? opacity : 88;
    if (!isLight) return base;
    return Math.max(0, base - 14);
  }

  function buildPreviewPanelBackground(hex, surfaceOpacity, isLight) {
    const panelOpacity = previewGlassFillOpacity(hex, surfaceOpacity, isLight);
    const surface = String(hex || '').trim();
    if (!/^#[0-9a-fA-F]{6}$/.test(surface)) {
      return `color-mix(in srgb, ${surface || '#fff9f0'} ${panelOpacity}%, transparent)`;
    }
    return `color-mix(in srgb, ${surface} ${panelOpacity}%, transparent)`;
  }

  function readSurfaceOpacity() {
    const input = page.querySelector('#ui-surface-opacity');
    const value = Number(input?.value);
    return Number.isFinite(value) ? value : 88;
  }

  /* Auto colors come only from the server (POST /api/admin/ui/preview): one palette engine, no
     client-side approximation that drifts from what the site really shows. */
  const lastPalettes = { dark: null, light: null };
  const COLOR_ROLES = ['surface', 'text', 'muted', 'link', 'accent'];

  function colorRow(theme, role) {
    return page.querySelector(`[data-ui-color-row="${role}"][data-ui-color-theme="${theme}"]`);
  }

  function rowIsAuto(row) {
    return Boolean(row?.querySelector('[data-ui-color-auto]')?.checked);
  }

  function setRowColor(row, color) {
    const input = row?.querySelector('[data-ui-color-input]');
    if (!input || !/^#[0-9a-fA-F]{6}$/.test(String(color || ''))) return;
    input.value = color;
    const hex = row.querySelector('[data-ui-color-hex]');
    if (hex) hex.textContent = color;
  }

  function setRowAuto(row, auto) {
    if (!row) return;
    const chk = row.querySelector('[data-ui-color-auto]');
    const hidden = row.querySelector('[data-ui-color-auto-value]');
    const input = row.querySelector('[data-ui-color-input]');
    if (chk) chk.checked = auto;
    if (hidden) hidden.value = auto ? '1' : '0';
    if (input) input.disabled = auto;
  }

  /* `min` per role from the preview API (`contrast.min`): text roles 4.5, the accent fill 3. */
  function setRowContrast(row, ratio, min = 4.5, fill = false) {
    const badge = row?.querySelector('[data-ui-contrast]');
    if (!badge) return;
    const value = Number(ratio);
    if (!Number.isFinite(value)) {
      badge.hidden = true;
      return;
    }
    const low = value < min;
    badge.hidden = false;
    badge.textContent = `${value}:1`;
    badge.classList.toggle('is-low', low);
    badge.title = uiTp(`admin.ui.${low ? 'contrastLow' : 'contrastOk'}${fill ? 'Fill' : ''}`, { min });
  }

  /* Same threshold as GLASS_WARNING_OPACITY in theme-engine.js. */
  const GLASS_WARNING_OPACITY = 70;
  function syncGlassWarning(theme) {
    const warning = page.querySelector(`[data-ui-glass-card="${theme}"] [data-ui-glass-warning]`);
    if (!warning) return;
    const bgSection = page.querySelector('[data-ui-bg-section]');
    const hasBackground = Boolean(bgSection && !bgSection.hidden);
    const opacity = readSurfaceOpacity();
    warning.hidden = !(hasBackground && opacity < GLASS_WARNING_OPACITY);
    warning.textContent = uiTp('admin.ui.glassContrastWarning', { n: opacity });
  }

  function syncGlassPreview(theme) {
    const panel = page.querySelector(`[data-ui-glass-preview-panel="${theme}"]`);
    if (!panel) return;
    const palette = lastPalettes[theme];
    const roleColor = (role) => {
      const row = colorRow(theme, role);
      const value = row?.querySelector('[data-ui-color-input]')?.value;
      if (role === 'surface') return palette && row?.querySelector('[data-ui-color-input]')?.disabled ? palette.surface : value;
      if (row && !rowIsAuto(row)) return value;
      return palette?.[role] || value;
    };
    const glassFill = buildPreviewPanelBackground(roleColor('surface'), readSurfaceOpacity(), theme === 'light');
    const pageBg = palette?.bg || roleColor('surface');
    panel.style.background = `linear-gradient(${glassFill}, ${glassFill}), ${pageBg}`;
    panel.style.color = roleColor('text') || '';
    const muted = panel.querySelector('[data-ui-preview-role="muted"]');
    if (muted) muted.style.color = roleColor('muted') || '';
    const link = panel.querySelector('[data-ui-preview-role="link"]');
    if (link) link.style.color = roleColor('link') || '';
    const accent = panel.querySelector('[data-ui-preview-role="accent"]');
    if (accent) accent.style.setProperty('--preview-accent', roleColor('accent') || '');
    syncGlassWarning(theme);
  }

  function applyPreviewPalettes(palettes) {
    if (!palettes) return;
    for (const theme of ['dark', 'light']) {
      const palette = palettes[theme];
      if (!palette) continue;
      lastPalettes[theme] = palette;
      for (const role of COLOR_ROLES) {
        const row = colorRow(theme, role);
        if (!row) continue;
        const input = row.querySelector('[data-ui-color-input]');
        if (role === 'surface' ? input?.disabled : rowIsAuto(row)) setRowColor(row, palette[role]);
        if (role !== 'surface') setRowContrast(row, palette.contrast?.[role], palette.contrast?.min?.[role] ?? 4.5, role === 'accent');
      }
      syncGlassPreview(theme);
    }
  }

  function markActivePreset(id) {
    page.querySelectorAll('[data-ui-preset]').forEach((b) => {
      const on = b.dataset.uiPreset === id;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    const custom = page.querySelector('[data-ui-preset-custom]');
    if (custom) custom.hidden = id !== 'custom';
  }

  page.querySelectorAll('[data-ui-color-row]').forEach((row) => {
    const theme = row.dataset.uiColorTheme;
    const input = row.querySelector('[data-ui-color-input]');
    input?.addEventListener('input', () => {
      setRowColor(row, input.value);
      syncGlassPreview(theme);
      markActivePreset('custom');
      setResetWrapVisible('colors', true);
      schedulePreview();
    });
    row.querySelector('[data-ui-color-auto]')?.addEventListener('change', (event) => {
      setRowAuto(row, event.target.checked);
      syncGlassPreview(theme);
      markActivePreset('custom');
      setResetWrapVisible('colors', true);
      schedulePreview();
    });
  });
  ['dark', 'light'].forEach((theme) => syncGlassPreview(theme));

  function syncDynamicBaseColorInputs() {
    const dynamic = page.querySelector('[name="dynamicThemeFromBg"]')?.checked;
    page.querySelectorAll('[data-ui-glass-color]').forEach((input) => {
      input.disabled = Boolean(dynamic);
    });
  }

  page.querySelector('[name="dynamicThemeFromBg"]')?.addEventListener('change', (event) => {
    syncDynamicBaseColorInputs();
    markActivePreset(event.target.checked ? '' : 'custom');
    setResetWrapVisible('colors', true);
    schedulePreview();
  });
  syncDynamicBaseColorInputs();

  // ── Live preview (apply draft to the page without saving) ──
  const mainForm = document.getElementById('ui-main-form');
  const previewBar = page.querySelector('[data-ui-preview-bar]');
  let previewStyleEl = null;
  let previewFontLink = null;
  let previewTimer = 0;
  let showPreviewBar = false;

  function ensurePreviewStyle() {
    if (!previewStyleEl) {
      previewStyleEl = document.createElement('style');
      previewStyleEl.id = 'ui-live-preview';
      document.head.appendChild(previewStyleEl);
    }
    return previewStyleEl;
  }

  function setRootAttr(name, on) {
    if (on) document.documentElement.setAttribute(name, '1');
    else document.documentElement.removeAttribute(name);
  }

  function applyPreview(data, { showBar = false } = {}) {
    if (!data || !Array.isArray(data.vars)) return;
    ensurePreviewStyle().textContent = `:root{${data.vars.join(';')}}`;
    const attrs = data.attrs || {};
    setRootAttr('data-ui-theme', attrs.theme);
    setRootAttr('data-ui-sliders', attrs.sliders);
    setRootAttr('data-ui-bg', attrs.bg);
    setRootAttr('data-ui-header', attrs.header);
    if (attrs.headerFit === 'cover' || attrs.headerFit === 'contain') {
      document.documentElement.setAttribute('data-ui-header-fit', attrs.headerFit);
    } else {
      document.documentElement.removeAttribute('data-ui-header-fit');
    }
    if (attrs.logo === false) document.documentElement.setAttribute('data-ui-logo', '0');
    else document.documentElement.removeAttribute('data-ui-logo');
    if (attrs.manuscript === false) document.documentElement.setAttribute('data-ui-manuscript', '0');
    else document.documentElement.removeAttribute('data-ui-manuscript');
    if (attrs.book3d === false) document.documentElement.setAttribute('data-ui-book3d', '0');
    else document.documentElement.removeAttribute('data-ui-book3d');
    if (typeof attrs.decor === 'string' && attrs.decor) document.documentElement.setAttribute('data-ui-decor', attrs.decor.split(',').join(' '));
    else if (attrs.decor !== undefined) document.documentElement.removeAttribute('data-ui-decor');
    if (attrs.coverDim === false) document.documentElement.setAttribute('data-ui-cover-dim', '0');
    else if (attrs.coverDim !== undefined) document.documentElement.removeAttribute('data-ui-cover-dim');
    setRootAttr('data-ui-shape', attrs.shape);
    setRootAttr('data-ui-typography', attrs.typography);
    if (data.webfont && /^[a-z0-9-]+$/.test(data.webfont)) {
      const href = new URL(`/fonts/${data.webfont}.css`, location.origin).href;
      if (!previewFontLink) {
        previewFontLink = document.createElement('link');
        previewFontLink.rel = 'stylesheet';
        previewFontLink.id = 'ui-preview-font';
        document.head.appendChild(previewFontLink);
      }
      if (previewFontLink.href !== href) previewFontLink.href = href;
    }
    if (data.coverWebfont && /^[a-z0-9-]+$/.test(data.coverWebfont)) {
      const href = new URL(`/fonts/${data.coverWebfont}.css`, location.origin).href;
      let coverLink = document.getElementById('ui-preview-cover-font');
      if (!coverLink) {
        coverLink = document.createElement('link');
        coverLink.rel = 'stylesheet';
        coverLink.id = 'ui-preview-cover-font';
        document.head.appendChild(coverLink);
      }
      if (coverLink.href !== href) coverLink.href = href;
    }
    if (data.manuscriptWebfont && /^[a-z0-9-]+$/.test(data.manuscriptWebfont)) {
      const href = new URL(`/fonts/${data.manuscriptWebfont}.css`, location.origin).href;
      let manuscriptLink = document.getElementById('ui-preview-manuscript-font');
      if (!manuscriptLink) {
        manuscriptLink = document.createElement('link');
        manuscriptLink.rel = 'stylesheet';
        manuscriptLink.id = 'ui-preview-manuscript-font';
        document.head.appendChild(manuscriptLink);
      }
      if (manuscriptLink.href !== href) manuscriptLink.href = href;
    }
    mountManuscriptWash();
    if (previewBar) previewBar.hidden = !showBar;
  }

  function collectDraft() {
    const draft = {};
    if (!mainForm) return draft;
    page.querySelectorAll('[form="ui-main-form"]').forEach((el) => {
      if (!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement)) return;
      const name = el.name;
      if (!name) return;
      if (el instanceof HTMLInputElement) {
        if (el.type === 'checkbox') {
          draft[name] = el.checked ? (el.value || '1') : '0';
        } else if (el.type === 'radio') {
          if (el.checked) draft[name] = el.value;
        } else if (!el.disabled) {
          draft[name] = el.value;
        }
      } else if (!el.disabled) {
        draft[name] = el.value;
      }
    });
    return draft;
  }

  async function runPreview() {
    try {
      const csrf = getCsrfTokenFromPage();
      const resp = await fetch('/api/admin/ui/preview', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
        },
        body: JSON.stringify({ ...collectDraft(), ...(editTheme ? { theme: editTheme } : {}) }),
      });
      if (!resp.ok) return;
      const data = await resp.json().catch(() => null);
      if (data && data.ok) {
        applyPreview(data, { showBar: showPreviewBar });
        applyPreviewPalettes(data.palettes);
      }
    } catch { /* preview is best-effort */ }
  }

  function schedulePreview({ showBar = true } = {}) {
    if (showBar) showPreviewBar = true;
    if (previewTimer) clearTimeout(previewTimer);
    previewTimer = window.setTimeout(runPreview, 120);
  }

  function setResetWrapVisible(section, visible) {
    const wrap = page.querySelector(`[data-ui-reset-wrap="${section}"]`);
    if (wrap) wrap.hidden = !visible;
  }

  // Radius scale field visibility follows the radius preset select.
  const radiusPresetSel = page.querySelector('[name="radiusPreset"]');
  const radiusScaleField = page.querySelector('[data-ui-radius-scale-field]');
  function syncRadiusScaleField() {
    if (radiusScaleField) radiusScaleField.hidden = radiusPresetSel?.value !== 'custom';
  }
  radiusPresetSel?.addEventListener('change', () => { syncRadiusScaleField(); setResetWrapVisible('shape', true); schedulePreview(); });
  syncRadiusScaleField();

  const manuscriptWashChk = page.querySelector('[name="manuscriptWash"]');
  const manuscriptFields = page.querySelector('[data-ui-manuscript-fields]');
  function syncManuscriptFields() {
    if (manuscriptFields) manuscriptFields.hidden = Boolean(manuscriptWashChk) && !manuscriptWashChk.checked;
  }
  manuscriptWashChk?.addEventListener('change', syncManuscriptFields);
  syncManuscriptFields();

  // Accent / overlay color: hex label + auto checkbox enable/disable.
  function bindAutoColor(colorSel, autoAttr, hexAttr, autoHiddenId, resetSection) {
    page.querySelectorAll(`[${colorSel}]`).forEach((input) => {
      const key = input.getAttribute(colorSel);
      const hexEl = page.querySelector(`[${hexAttr}="${key}"]`);
      input.addEventListener('input', () => {
        if (hexEl) hexEl.textContent = input.value;
        if (resetSection) setResetWrapVisible(resetSection, true);
        schedulePreview();
      });
    });
    page.querySelectorAll(`[${autoAttr}]`).forEach((chk) => {
      const key = chk.getAttribute(autoAttr);
      const colorInput = page.querySelector(`[${colorSel}="${key}"]`);
      const hidden = page.querySelector(`#${autoHiddenId}-${key}`);
      chk.addEventListener('change', () => {
        if (hidden) hidden.value = chk.checked ? '1' : '0';
        if (colorInput) colorInput.disabled = chk.checked;
        if (resetSection) setResetWrapVisible(resetSection, true);
        schedulePreview();
      });
    });
  }
  bindAutoColor('data-ui-overlay', 'data-ui-overlay-auto', 'data-ui-overlay-hex', 'ui-overlay-auto', 'sliders');

  page.querySelector('[name="shadowPreset"]')?.addEventListener('change', () => {
    setResetWrapVisible('shape', true);
    schedulePreview();
  });
  page.querySelectorAll('[name="fontFamily"], [name="fontSize"], [name="density"]').forEach((el) => {
    el.addEventListener('change', () => {
      setResetWrapVisible('typography', true);
      schedulePreview();
    });
  });

  // Theme presets: apply surface + accent, put text / muted / link back on auto, then preview.
  page.querySelectorAll('[data-ui-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const map = [
        { theme: 'dark', surface: btn.dataset.presetDark, accent: btn.dataset.presetAccentDark },
        { theme: 'light', surface: btn.dataset.presetLight, accent: btn.dataset.presetAccentLight },
      ];
      const dynamic = page.querySelector('[name="dynamicThemeFromBg"]');
      if (dynamic?.checked) { dynamic.checked = false; syncDynamicBaseColorInputs(); }
      for (const { theme, surface, accent } of map) {
        const surfaceRow = colorRow(theme, 'surface');
        if (surfaceRow && surface) {
          surfaceRow.querySelector('[data-ui-color-input]').disabled = false;
          setRowColor(surfaceRow, surface);
        }
        for (const role of ['text', 'muted', 'link']) setRowAuto(colorRow(theme, role), true);
        const accentRow = colorRow(theme, 'accent');
        const hasAccent = Boolean(accent) && /^#[0-9a-fA-F]{6}$/.test(accent);
        setRowAuto(accentRow, !hasAccent);
        if (hasAccent) setRowColor(accentRow, accent);
        syncGlassPreview(theme);
      }
      markActivePreset(btn.dataset.uiPreset);
      setResetWrapVisible('colors', true);
      if (mainForm) mainForm.classList.add('is-dirty');
      schedulePreview();
    });
  });

  // All appearance controls (including those outside #ui-main-form via form=) trigger preview.
  page.addEventListener('input', (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    if (target.closest('[data-ui-appearance-page]') && target.form === mainForm) {
      if (String(target.name || '').startsWith('coverTitle')) setResetWrapVisible('cover', true);
      if (String(target.name || '').startsWith('manuscript') && target.name !== 'manuscriptWash') {
        setResetWrapVisible('manuscript', true);
      }
      schedulePreview();
    }
  });
  page.addEventListener('change', (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    if (target.closest('[data-ui-appearance-page]') && target.form === mainForm) {
      if (String(target.name || '').startsWith('coverTitle')) setResetWrapVisible('cover', true);
      if (String(target.name || '').startsWith('manuscript') && target.name !== 'manuscriptWash') {
        setResetWrapVisible('manuscript', true);
      }
      schedulePreview();
    }
  });
  page.querySelector('#admin-site-name')?.addEventListener('input', schedulePreview);
  page.querySelector('#admin-home-subtitle')?.addEventListener('input', schedulePreview);

  page.querySelectorAll('input[type="range"]').forEach((input) => {
    const valueEl = page.querySelector(`[data-ui-range-value="${input.name}"]`);
    if (!valueEl) return;
    const syncDisplay = () => {
      valueEl.textContent = input.value;
      if (input.name === 'surfaceOpacity') {
        ['dark', 'light'].forEach((theme) => syncGlassPreview(theme));
      }
    };
    const sync = () => {
      syncDisplay();
      if (['bgBlur', 'bgOverlay', 'surfaceOpacity', 'surfaceBlur'].includes(input.name)) {
        setResetWrapVisible('sliders', true);
      }
      if (input.name === 'radiusScale') setResetWrapVisible('shape', true);
      if (input.name === 'headingScale') setResetWrapVisible('typography', true);
      if (input.name === 'manuscriptInk' || input.name === 'manuscriptSize') {
        setResetWrapVisible('manuscript', true);
      }
      schedulePreview();
    };
    input.addEventListener('input', sync);
    syncDisplay();
  });

  page.querySelectorAll('[name="bgSize"], [name="bgPosition"]').forEach((sel) => {
    sel.addEventListener('change', () => {
      setResetWrapVisible('sliders', true);
      schedulePreview();
    });
  });

  function setHiddenFlag(name, auto) {
    const el = page.querySelector(`[name="${name}"]`);
    if (el) el.value = auto ? '1' : '0';
  }

  function setRangeField(name, value) {
    const input = page.querySelector(`[form="ui-main-form"][name="${name}"]`);
    if (!input) return;
    input.value = value;
    page.querySelector(`[data-ui-range-value="${name}"]`)?.replaceChildren(String(value));
  }

  function setOverlayColor(theme, color, auto) {
    const colorInput = page.querySelector(`[data-ui-overlay="${theme}"]`);
    const autoChk = page.querySelector(`[data-ui-overlay-auto="${theme}"]`);
    const hidden = page.querySelector(`#ui-overlay-auto-${theme}`);
    const hexEl = page.querySelector(`[data-ui-overlay-hex="${theme}"]`);
    if (autoChk) autoChk.checked = auto;
    if (hidden) hidden.value = auto ? '1' : '0';
    if (colorInput) {
      colorInput.disabled = auto;
      if (!auto && color) colorInput.value = color;
    }
    if (hexEl && !auto && color) hexEl.textContent = color;
  }

  function applySlidersState(st) {
    setRangeField('bgBlur', st.blur);
    setRangeField('bgOverlay', st.bgContrast);
    setRangeField('surfaceOpacity', st.surfaceOpacity);
    setRangeField('surfaceBlur', st.surfaceBlur);
    const bgSize = page.querySelector('[name="bgSize"]');
    if (bgSize) bgSize.value = st.bgSize;
    const bgPos = page.querySelector('[name="bgPosition"]');
    if (bgPos) bgPos.value = st.bgPosition;
    ['dark', 'light'].forEach((theme) => syncGlassPreview(theme));
  }

  function applyColorsState(st) {
    const dynamic = page.querySelector('[name="dynamicThemeFromBg"]');
    if (dynamic) dynamic.checked = Boolean(st.dynamicThemeFromBg);
    syncDynamicBaseColorInputs();
    for (const theme of ['dark', 'light']) {
      const sfx = theme === 'dark' ? 'Dark' : 'Light';
      setRowColor(colorRow(theme, 'surface'), st[`glassColor${sfx}`]);
      const roles = {
        text: ['glassText', 'glassTextAuto'],
        muted: ['glassMuted', 'glassMutedAuto'],
        link: ['glassLink', 'glassLinkAuto'],
        accent: ['glassAccent', 'glassAccentAuto'],
      };
      for (const [role, [colorKey, autoKey]] of Object.entries(roles)) {
        const row = colorRow(theme, role);
        setRowAuto(row, Boolean(st[`${autoKey}${sfx}`]));
        setRowColor(row, st[`${colorKey}${sfx}`]);
      }
      setOverlayColor(theme, st[`overlayColor${sfx}`], Boolean(st[`overlayColorAuto${sfx}`]));
      syncGlassPreview(theme);
    }
    markActivePreset(st.activePreset || '');
  }

  function applyShapeState(st) {
    const radiusPreset = page.querySelector('[name="radiusPreset"]');
    if (radiusPreset) radiusPreset.value = st.radiusPreset;
    setRangeField('radiusScale', st.radiusScale);
    const shadow = page.querySelector('[name="shadowPreset"]');
    if (shadow) shadow.value = st.shadowPreset;
    syncRadiusScaleField();
  }

  function applyTypographyState(st) {
    const fontFamily = page.querySelector('[name="fontFamily"]');
    if (fontFamily) fontFamily.value = st.fontFamily;
    const fontSize = page.querySelector('[name="fontSize"]');
    if (fontSize) fontSize.value = String(st.fontSize);
    setRangeField('headingScale', st.headingScale);
    const density = page.querySelector('[name="density"]');
    if (density) density.value = st.density;
    page.querySelectorAll('.ui-font-upload-toolbar .ui-asset-remove-form').forEach((form) => {
      form.hidden = !st.hasCustomFont;
    });
  }

  function applyManuscriptState(st) {
    const font = page.querySelector('[name="manuscriptFont"]');
    if (font) font.value = st.manuscriptFont || 'pochaevsk';
    setRangeField('manuscriptInk', st.manuscriptInk);
    setRangeField('manuscriptSize', st.manuscriptSize);
    const text = page.querySelector('[name="manuscriptText"]');
    if (text) text.value = st.manuscriptText || '';
  }

  function applyCoverState(st) {
    const font = page.querySelector('[name="coverTitleFont"]');
    if (font) font.value = st.coverTitleFont;
    const color = page.querySelector('[name="coverTitleColor"]');
    if (color && st.coverTitleColor) color.value = st.coverTitleColor;
    setRangeField('coverTitleSize', st.coverTitleSize);
    setRangeField('coverTitleX', st.coverTitleX);
    setRangeField('coverTitleY', st.coverTitleY);
    setRangeField('coverTitleShadow', st.coverTitleShadow);
    applyUiAssetState('cover', {
      coverFallbackUrl: st.coverFallbackUrl,
      coverFallbackLightUrl: st.coverFallbackLightUrl,
      hasCustomCover: st.hasCustomCover,
    }, st);
  }

  function updateResetWraps(st) {
    setResetWrapVisible('sliders', st.hasCustomThemeSliders);
    setResetWrapVisible('colors', st.hasCustomThemeColors);
    setResetWrapVisible('shape', st.hasCustomThemeShape);
    setResetWrapVisible('typography', st.hasCustomThemeTypography);
    setResetWrapVisible('cover', st.hasCustomCoverFallback);
    setResetWrapVisible('manuscript', st.hasCustomManuscript);
  }

  const RESET_FLASH = {
    sliders: 'admin.ui.flashResetSliders',
    colors: 'admin.ui.flashResetColors',
    shape: 'admin.ui.flashResetShape',
    typography: 'admin.ui.flashResetTypography',
    cover: 'admin.ui.flashResetCover',
    manuscript: 'admin.ui.flashResetManuscript',
  };

  async function runAppearanceReset(section) {
    const flashKey = RESET_FLASH[section];
    if (!flashKey) return;
    const btn = page.querySelector(`[data-ui-reset="${section}"]`);
    if (btn?.disabled) return;
    const label = (btn?.textContent || section).trim();
    if (!(await confirmAction(uiTp('admin.ui.confirmResetSection', { label }), { danger: true }))) return;
    if (btn) btn.disabled = true;
    try {
      const csrf = getCsrfTokenFromPage();
      const resp = await fetch(`/api/admin/ui/reset/${encodeURIComponent(section)}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
        },
        body: JSON.stringify(editTheme ? { theme: editTheme } : {}),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data.error || uiT('app.errorPrefix'));
      const st = data.state;
      if (!st) throw new Error(uiT('app.errorPrefix'));
      if (section === 'sliders') applySlidersState(st);
      else if (section === 'colors') applyColorsState(st);
      else if (section === 'shape') applyShapeState(st);
      else if (section === 'typography') applyTypographyState(st);
      else if (section === 'cover') applyCoverState(st);
      else if (section === 'manuscript') applyManuscriptState(st);
      updateResetWraps(st);
      schedulePreview();
      patchDirtyFormBaseline('ui-main-form', section);
      showToast(uiT(flashKey), 'success');
    } catch (error) {
      showToast(error.message || uiT('app.errorPrefix'), 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  page.querySelectorAll('[data-ui-reset]').forEach((btn) => {
    btn.addEventListener('click', () => runAppearanceReset(btn.dataset.uiReset));
  });

  async function runRefreshBgPalette() {
    const btn = page.querySelector('[data-ui-refresh-bg-palette]');
    if (btn?.disabled) return;
    if (btn) btn.disabled = true;
    try {
      const csrf = getCsrfTokenFromPage();
      const resp = await fetch('/api/admin/ui/refresh-bg-palette', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
        },
        body: JSON.stringify(editTheme ? { theme: editTheme } : {}),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data.error || uiT('app.errorPrefix'));
      const st = data.state;
      if (!st) throw new Error(uiT('app.errorPrefix'));
      applyColorsState(st);
      updateResetWraps(st);
      schedulePreview();
      patchDirtyFormBaseline('ui-main-form', 'colors');
      showToast(uiT('admin.ui.flashBgPaletteRefreshed'), 'success');
    } catch (error) {
      showToast(error.message || uiT('app.errorPrefix'), 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  page.querySelector('[data-ui-refresh-bg-palette]')?.addEventListener('click', () => runRefreshBgPalette());

  // Sync live preview with the current form (preserves panel glass after asset changes).
  showPreviewBar = false;
  schedulePreview({ showBar: false });
}

function attachAccountNavSelect() {
  document.querySelectorAll('[data-account-nav-select]').forEach((sel) => {
    if (sel.dataset.bound === '1') return;
    sel.dataset.bound = '1';
    sel.addEventListener('change', () => {
      const url = sel.value;
      if (!url) return;
      const cur = `${window.location.pathname}${window.location.search}`;
      if (url !== cur) window.location.assign(url);
    });
  });
}

function resolveBookIdFromRow(row) {
  if (!row) return '';
  if (typeof resolveBookIdFromElement === 'function') {
    const fromEl = resolveBookIdFromElement(row);
    if (fromEl) return fromEl;
  }
  return row.dataset.bookId || row.dataset.removeReading || '';
}

/** «Убрать» на странице «Читаю» (/library/continue): те же запросы и «Отменить», что в профиле. */
function attachReadingRemoveActions() {
  if (!document.querySelector('[data-reading-remove]')) return;
  const bumpHintTotal = (delta) => {
    const strong = document.querySelector('.list-context-hint strong');
    if (!strong) return;
    const n = parseInt(String(strong.textContent).replace(/\D/g, ''), 10);
    if (Number.isFinite(n)) strong.textContent = formatClientInt(Math.max(0, n + delta));
  };
  document.addEventListener('click', async (event) => {
    const btn = event.target.closest('[data-reading-remove]');
    if (!btn) return;
    event.preventDefault();
    const card = btn.closest('.card, .author-flibusta-book');
    const bookId = resolveBookIdFromElement(btn);
    if (!card || !bookId) {
      showToast(uiT('app.removeReadingFail'), 'error');
      return;
    }
    const title = (card.querySelector('.meta h3 a, .author-flibusta-title')?.textContent || '').trim();
    const msg = title ? uiTp('app.removeReadingConfirm', { title }) : uiT('app.removeReadingConfirmShort');
    if (!await confirmAction(msg, { danger: true })) return;

    const lastOpenedAt = btn.dataset.readingLastOpened || '';
    const openCount = Math.max(1, Number(btn.dataset.readingOpenCount) || 1);
    btn.disabled = true;
    try {
      const r = await fetch(apiReadingHistoryPath(bookId), { method: 'DELETE', credentials: 'same-origin' });
      if (await handleAuthRequired(r)) return;
      if (!r.ok) {
        btn.disabled = false;
        showToast(uiT('app.removeReadingFail'), 'error');
        return;
      }
    } catch {
      btn.disabled = false;
      showToast(uiT('app.networkError'), 'error');
      return;
    }
    card.style.display = 'none';
    bumpHintTotal(-1);
    const removeTimer = window.setTimeout(() => {
      if (card.style.display !== 'none') return;
      card.remove();
      // Last card of the page gone: reload to show the empty state / the previous page.
      if (!document.querySelector('[data-reading-remove]')) window.location.reload();
    }, 5500);
    showToast(uiT('app.removedFromReading'), 'success', {
      actionLabel: uiT('app.undo'),
      duration: 5000,
      onAction: () => {
        window.clearTimeout(removeTimer);
        void (async () => {
          try {
            const restore = await fetch(apiReadingHistoryPath(bookId), {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ lastOpenedAt, openCount })
            });
            if (await handleAuthRequired(restore)) return;
            if (!restore.ok) {
              showToast(uiT('app.restoreReadingFail'), 'error');
              return;
            }
            card.style.display = '';
            btn.disabled = false;
            bumpHintTotal(1);
          } catch {
            showToast(uiT('app.networkError'), 'error');
          }
        })();
      }
    });
  });
}

function attachProfileRemoveActions() {
  for (const btn of document.querySelectorAll('[data-remove-reading]')) {
    btn.addEventListener('click', async () => {
      const row = btn.closest('.profile-list-item');
      const bookId = resolveBookIdFromRow(row);
      if (!bookId) {
        showToast(uiT('app.removeReadingFail'), 'error');
        return;
      }
      const title = (row?.querySelector('a')?.textContent || '').trim();
      const msg = title ? uiTp('app.removeReadingConfirm', { title }) : uiT('app.removeReadingConfirmShort');
      if (!await confirmAction(msg, { danger: true })) return;

      const lastOpenedAt = row?.dataset.readingLastOpened || '';
      const openCount = Math.max(1, Number(row?.dataset.readingOpenCount) || 1);

      try {
        const r = await fetch(apiReadingHistoryPath(bookId), { method: 'DELETE', credentials: 'same-origin' });
        if (await handleAuthRequired(r)) return;
        if (!r.ok) {
          showToast(uiT('app.removeReadingFail'), 'error');
          return;
        }
        if (!row) return;
        row.style.display = 'none';
        bumpProfileReadingTotal(-1);
        const removeTimer = window.setTimeout(() => {
          if (row.style.display === 'none') row.remove();
        }, 5500);
        showToast(uiT('app.removedFromReading'), 'success', {
          actionLabel: uiT('app.undo'),
          duration: 5000,
          onAction: () => {
            window.clearTimeout(removeTimer);
            void (async () => {
              try {
                const restore = await fetch(apiReadingHistoryPath(bookId), {
                  method: 'POST',
                  credentials: 'same-origin',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ lastOpenedAt, openCount })
                });
                if (await handleAuthRequired(restore)) return;
                if (!restore.ok) {
                  showToast(uiT('app.restoreReadingFail'), 'error');
                  return;
                }
                row.style.display = '';
                bumpProfileReadingTotal(1);
              } catch {
                showToast(uiT('app.networkError'), 'error');
              }
            })();
          }
        });
      } catch {
        showToast(uiT('app.networkError'), 'error');
      }
    });
  }
  for (const btn of document.querySelectorAll('[data-remove-bookmark]')) {
    btn.addEventListener('click', async () => {
      const bmId = btn.dataset.removeBookmark;
      const row = btn.closest('.profile-list-item');
      const bookId = row?.dataset.readerBmBookId;
      const position = row?.dataset.readerBmPosition ?? '';
      const bmTitle = row?.dataset.readerBmTitle ?? '';
      const link = row?.querySelector('a');
      const labelText = (link?.textContent || '').trim();
      const msg = labelText ? uiTp('app.deleteReaderBmConfirm', { label: labelText }) : uiT('app.deleteReaderBmConfirmShort');
      if (!await confirmAction(msg, { danger: true })) return;

      if (!bookId) {
        showToast(uiT('app.readerBmBookUnknown'), 'error');
        return;
      }

      try {
        const r = await fetch(`/api/reader-bookmarks/${encodeURIComponent(bmId)}`, { method: 'DELETE', credentials: 'same-origin' });
        if (await handleAuthRequired(r)) return;
        if (r.status === 404) {
          const error = await r.json().catch(() => null);
          if (error?.code === 'BOOKMARK_INVALID_ID') {
            window.location.reload();
            return;
          }
        }
        if (!r.ok) {
          showToast(uiT('app.readerBmDeleteFail'), 'error');
          return;
        }
        if (!row) return;
        row.style.display = 'none';
        bumpProfileReaderBmTotal(-1);
        const removeTimer = window.setTimeout(() => {
          if (row.style.display === 'none') row.remove();
        }, 5500);
        showToast(uiT('app.readerBmDeleted'), 'success', {
          actionLabel: uiT('app.undo'),
          duration: 5000,
          onAction: () => {
            window.clearTimeout(removeTimer);
            void (async () => {
              try {
                const restore = await fetch(`${apiBookPath(bookId, 'bookmarks')}`, {
                  method: 'POST',
                  credentials: 'same-origin',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ position, title: bmTitle })
                });
                if (await handleAuthRequired(restore)) return;
                if (!restore.ok) {
                  showToast(uiT('app.readerBmRestoreFail'), 'error');
                  return;
                }
                const payload = await restore.json();
                const newId = payload.id;
                if (newId != null) {
                  row.dataset.profileBookmark = String(newId);
                  btn.dataset.removeBookmark = String(newId);
                }
                row.style.display = '';
                bumpProfileReaderBmTotal(1);
              } catch {
                showToast(uiT('app.networkError'), 'error');
              }
            })();
          }
        });
      } catch {
        showToast(uiT('app.networkError'), 'error');
      }
    });
  }
}

function copyTextToClipboard(text) {
  if (navigator.clipboard?.writeText && window.isSecureContext) {
    return navigator.clipboard.writeText(text);
  }
  return new Promise((resolve, reject) => {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.cssText = 'position:fixed;top:-1000px;opacity:0';
    document.body.appendChild(area);
    area.select();
    try {
      if (document.execCommand('copy')) resolve();
      else reject(new Error('copy failed'));
    } catch (error) {
      reject(error);
    } finally {
      area.remove();
    }
  });
}

function attachNotesPage() {
  const page = document.querySelector('[data-notes-page]');
  if (!page) return;
  const toolbar = page.querySelector('[data-notes-toolbar]');
  const selectAll = page.querySelector('[data-notes-select-all]');
  const selectedLabel = page.querySelector('[data-notes-selected]');
  const bulkMenu = page.querySelector('[data-notes-bulk]');
  const bulkDelete = page.querySelector('[data-notes-bulk-delete]');
  const cards = () => [...page.querySelectorAll('.note-card')];
  const selectedCards = () => cards().filter((card) => card.querySelector('[data-note-select]')?.checked);
  const selectedIds = () => selectedCards().map((card) => Number(card.dataset.noteId));

  function jsonHeaders() {
    const csrfMeta = document.querySelector('meta[name="csrf-token"]');
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (csrfMeta) headers['x-csrf-token'] = csrfMeta.content;
    return headers;
  }

  async function request(url, method, body) {
    const response = await fetch(url, {
      method, credentials: 'same-origin', headers: jsonHeaders(), body: body ? JSON.stringify(body) : undefined
    });
    if (await handleAuthRequired(response)) return null;
    const data = await response.json().catch(() => null);
    return { ok: response.ok && data?.ok !== false, data };
  }

  function syncSelection() {
    const all = cards();
    const count = selectedIds().length;
    for (const card of all) card.classList.toggle('is-selected', Boolean(card.querySelector('[data-note-select]')?.checked));
    if (selectAll) {
      selectAll.checked = all.length > 0 && count === all.length;
      selectAll.indeterminate = count > 0 && count < all.length;
    }
    if (selectedLabel) {
      selectedLabel.hidden = !count;
      selectedLabel.textContent = count ? uiTp('notes.select.count', { count }) : '';
    }
    if (bulkMenu) bulkMenu.hidden = !count;
    if (bulkDelete) bulkDelete.hidden = !count;
  }

  function removeCards(list) {
    for (const card of list) {
      const group = card.closest('.notes-group');
      card.remove();
      if (group && !group.querySelector('.note-card')) group.remove();
    }
    if (!cards().length) {
      window.location.reload();
      return;
    }
    syncSelection();
  }

  function applyCardColor(card, color) {
    card.className = card.className.replace(/\bnote-card-\w+/, `note-card-${color}`);
    card.dataset.noteColor = color;
    const swatch = card.querySelector('.note-meta-color .notes-swatch');
    if (swatch) swatch.className = `notes-swatch notes-swatch-${color}`;
    const label = card.querySelector('[data-note-color-label]');
    if (label) label.textContent = uiT(`notes.color.${color}`);
    const radio = card.querySelector(`.note-edit input[value="${color}"]`);
    if (radio) radio.checked = true;
  }

  function noteCopyText(card) {
    const quote = card.querySelector('.note-quote')?.textContent.trim() || '';
    const note = card.querySelector('.note-comment')?.textContent.trim() || '';
    const book = card.dataset.noteBook || '';
    return [quote && `\u00ab${quote}\u00bb`, note, book && `\u2014 ${book}`].filter(Boolean).join('\n\n');
  }

  function closeMenu(el) {
    el.closest('details')?.removeAttribute('open');
  }

  for (const select of page.querySelectorAll('[data-notes-autosubmit]')) {
    select.addEventListener('change', () => select.form?.submit());
  }

  selectAll?.addEventListener('change', () => {
    for (const box of page.querySelectorAll('[data-note-select]')) box.checked = selectAll.checked;
    syncSelection();
  });
  page.addEventListener('change', (event) => {
    if (event.target instanceof Element && event.target.matches('[data-note-select]')) syncSelection();
  });

  page.addEventListener('submit', async (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || !form.classList.contains('note-edit')) return;
    event.preventDefault();
    const card = form.closest('.note-card');
    const note = form.elements.note.value;
    const color = form.querySelector('input[type="radio"]:checked')?.value || card.dataset.noteColor;
    try {
      const result = await request(card.dataset.noteUrl, 'PATCH', { note, color });
      if (!result) return;
      if (!result.ok) {
        showToast(result.data?.error || uiT('notes.saveFail'), 'error');
        return;
      }
      const comment = card.querySelector('.note-comment');
      comment.textContent = note.trim();
      comment.hidden = !note.trim();
      applyCardColor(card, color);
      form.hidden = true;
      showToast(uiT('notes.saved'), 'success');
    } catch {
      showToast(uiT('app.networkError'), 'error');
    }
  });

  page.addEventListener('click', async (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const card = target.closest('.note-card');

    if (card && target.closest('[data-note-copy]')) {
      try {
        await copyTextToClipboard(noteCopyText(card));
        showToast(uiT('notes.copied'), 'success');
      } catch {
        showToast(uiT('notes.copyFail'), 'error');
      }
      return;
    }
    if (card && target.closest('[data-note-edit]')) {
      const form = card.querySelector('.note-edit');
      form.hidden = !form.hidden;
      if (!form.hidden) form.elements.note.focus();
      return;
    }
    if (card && target.closest('[data-note-edit-cancel]')) {
      const form = card.querySelector('.note-edit');
      form.elements.note.value = card.querySelector('.note-comment')?.textContent || '';
      const radio = form.querySelector(`input[value="${card.dataset.noteColor}"]`);
      if (radio) radio.checked = true;
      form.hidden = true;
      return;
    }
    if (card && target.closest('[data-note-delete]')) {
      if (!await confirmAction(uiT('notes.deleteConfirm'), { danger: true })) return;
      try {
        const result = await request(card.dataset.noteUrl, 'DELETE');
        if (!result) return;
        if (!result.ok) {
          showToast(uiT('app.annotationDeleteFail'), 'error');
          return;
        }
        showToast(uiT('notes.deleted'), 'success');
        removeCards([card]);
      } catch {
        showToast(uiT('app.networkError'), 'error');
      }
      return;
    }

    const exportBtn = target.closest('[data-notes-export]');
    if (exportBtn && toolbar) {
      closeMenu(exportBtn);
      const params = new URLSearchParams(toolbar.dataset.notesFilterQs || '');
      params.set('format', exportBtn.dataset.notesExport);
      const ids = selectedIds();
      if (ids.length) params.set('ids', ids.join(','));
      window.location.href = `/api/reader-notes/export?${params}`;
      return;
    }

    const sendBtn = target.closest('[data-notes-send]');
    if (sendBtn && toolbar) {
      closeMenu(sendBtn);
      const body = Object.fromEntries(new URLSearchParams(toolbar.dataset.notesFilterQs || ''));
      body.format = sendBtn.dataset.notesSend;
      const ids = selectedIds();
      if (ids.length) body.ids = ids;
      sendBtn.disabled = true;
      showToast(uiT('notes.send.sending'), 'info');
      try {
        const result = await request('/api/reader-notes/send', 'POST', body);
        if (!result) return;
        if (result.ok) showToast(result.data?.message || uiT('notes.send.sent'), 'success');
        else showToast(result.data?.error || uiT('notes.send.fail'), 'error');
      } catch {
        showToast(uiT('app.networkError'), 'error');
      } finally {
        sendBtn.disabled = false;
      }
      return;
    }

    const colorBtn = target.closest('[data-notes-bulk-color]');
    if (colorBtn) {
      closeMenu(colorBtn);
      const list = selectedCards();
      const color = colorBtn.dataset.notesBulkColor;
      if (!list.length) return;
      try {
        const result = await request('/api/reader-notes/bulk', 'POST', { action: 'color', color, ids: list.map((c) => Number(c.dataset.noteId)) });
        if (!result) return;
        if (!result.ok) {
          showToast(result.data?.error || uiT('notes.bulk.fail'), 'error');
          return;
        }
        for (const c of list) applyCardColor(c, color);
        showToast(uiTp('notes.bulk.recolored', { count: result.data?.updated ?? list.length }), 'success');
      } catch {
        showToast(uiT('app.networkError'), 'error');
      }
      return;
    }

    if (target.closest('[data-notes-bulk-delete]')) {
      const list = selectedCards();
      if (!list.length) return;
      if (!await confirmAction(uiTp('notes.bulk.confirmDelete', { count: list.length }), { danger: true })) return;
      try {
        const result = await request('/api/reader-notes/bulk', 'POST', { action: 'delete', ids: list.map((c) => Number(c.dataset.noteId)) });
        if (!result) return;
        if (!result.ok) {
          showToast(result.data?.error || uiT('notes.bulk.fail'), 'error');
          return;
        }
        showToast(uiTp('notes.bulk.deleted', { count: result.data?.deleted ?? list.length }), 'success');
        removeCards(list);
      } catch {
        showToast(uiT('app.networkError'), 'error');
      }
    }
  });
}
