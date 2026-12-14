// Dev-only build flag — see extension/content/bundle.js for the full
// explanation. Must stay in sync with that file's copy of this constant.
const __DEV_TOOLS__ = true;

const $ = id => document.getElementById(id);
const ENABLED_KEY = 'wt:enabled';
const THEME_KEY   = 'wt:settings-theme'; // shares the same key settings.js's initTheme writes
const LOCALE_KEY  = 'wt:locale';         // shares the same key settings.js's initLocale writes

let activeTabId = null;
let activeMeta = null;

// No toggle here — just follow whatever the user already picked in Settings
// (theme.css falls back to prefers-color-scheme when nothing's stored), so
// the popup doesn't visually diverge from the settings page.
async function applyStoredTheme() {
  const stored = await chrome.storage.local.get({ [THEME_KEY]: '' });
  if (stored[THEME_KEY]) document.documentElement.setAttribute('data-theme', stored[THEME_KEY]);
}

function applyEnabledUI(enabled) {
  $('enabled-toggle').checked = enabled;
  $('main-ui').classList.toggle('hidden', !enabled);
  $('disabled-notice').classList.toggle('hidden', enabled);
}

function refreshMeta() {
  if (!activeTabId) return;
  chrome.tabs.sendMessage(activeTabId, { type: 'GET_META' }, (meta) => {
    if (chrome.runtime.lastError || !meta) return;

    activeMeta = meta;
    $('no-chapter').classList.add('hidden');
    $('chapter-info').classList.remove('hidden');
    $('action-buttons').classList.remove('hidden');

    const title = meta.title || meta.titleId;
    $('title-id').textContent = title;
    $('title-id').title       = title;
    $('chapter-id').textContent = meta.chapterId;

    const translated = meta.translatedPanels ?? 0;
    const total      = meta.imageCount ?? 0;
    const pct        = total > 0 ? Math.round((translated / total) * 100) : 0;
    $('progress-text').textContent = total > 0
      ? WT_I18N.t('popup.progress_value', { done: translated, total, pct })
      : '—';
    $('progress-bar-fill').style.width = `${pct}%`;

    const badge = $('site-badge');
    badge.textContent = meta.site;
    badge.className   = `badge badge-${meta.site}`;
  });
}

async function init() {
  applyStoredTheme();
  $('footer-version').textContent = `v${chrome.runtime.getManifest().version}`;

  const localeStored = await chrome.storage.local.get({ [LOCALE_KEY]: 'en' });
  WT_I18N.setLocale(localeStored[LOCALE_KEY]);
  $('ui-locale').value = WT_I18N.getLocale();
  WT_I18N.applyTo(document);
  $('ui-locale').addEventListener('change', async (e) => {
    WT_I18N.setLocale(e.target.value);
    await chrome.storage.local.set({ [LOCALE_KEY]: e.target.value });
    WT_I18N.applyTo(document);
  });

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTabId = tab?.id ?? null;

  const stored = await chrome.storage.local.get({ [ENABLED_KEY]: true });
  const enabled = stored[ENABLED_KEY];
  applyEnabledUI(enabled);
  if (enabled) refreshMeta();

  $('enabled-toggle').addEventListener('change', async (e) => {
    const on = e.target.checked;
    await chrome.storage.local.set({ [ENABLED_KEY]: on });
    applyEnabledUI(on);
    if (on) setTimeout(refreshMeta, 400);
  });

  const openSettings = () => chrome.tabs.create({ url: chrome.runtime.getURL('popup/settings.html') });
  $('btn-settings').addEventListener('click', openSettings);
  $('btn-export').addEventListener('click', async () => {
    try {
      const result = await chrome.runtime.sendMessage({ type: 'EXPORT_CHAPTER', payload: activeMeta });
      if (!result?.ok) throw new Error(result?.error || 'Export failed');
      const url = URL.createObjectURL(new Blob([JSON.stringify(result.exportData, null, 2)], { type: 'application/json' }));
      const a = document.createElement('a');
      a.href = url; a.download = `webtoon_${activeMeta.site}_${activeMeta.titleId}.json`; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      $('backup-status').textContent = 'Backup exported.';
    } catch (err) { $('backup-status').textContent = err.message; }
  });
  $('btn-import').addEventListener('click', () => $('import-file').click());
  $('import-file').addEventListener('change', async e => {
    try {
      const file = e.target.files[0];
      if (!file) return;
      if (file.size > 10 * 1024 * 1024) throw new Error('Backup is too large (maximum 10 MB)');
      const result = await chrome.runtime.sendMessage({ type: 'IMPORT_FILE', payload: { jsonString: await file.text() } });
      if (!result?.ok) throw new Error(result?.error || 'Import failed');
      $('backup-status').textContent = `Imported ${result.imported} annotations. Reload the chapter to show them.`;
    } catch (err) { $('backup-status').textContent = err.message; }
    e.target.value = '';
  });

  if (__DEV_TOOLS__) {
    $('btn-panel')?.addEventListener('click', () => { chrome.tabs.sendMessage(activeTabId, { type: 'TOGGLE_PANEL' }); window.close(); });
  }
  $('btn-translate-all').addEventListener('click', () => { chrome.tabs.sendMessage(activeTabId, { type: 'TRANSLATE_ALL_PANELS' }); window.close(); });
  $('btn-clear').addEventListener('click',  () => { chrome.tabs.sendMessage(activeTabId, { type: 'TRIGGER_CLEAR' }); window.close(); });
}

init();
