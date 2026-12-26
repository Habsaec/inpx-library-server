function initSetupWizard() {
  const panel = document.querySelector('.setup-panel');
  if (!panel) return;
  panel.querySelector('[data-setup-invite]')?.addEventListener('focus', event => event.target.select());
  panel.addEventListener('input', event => {
    if (event.target.closest('[data-setup-inline]')) event.target.form?.classList.add('is-dirty');
  });
  let saving = false;
  panel.addEventListener('submit', async event => {
    const form = event.target;
    const block = form.closest('[data-setup-inline]');
    if (!block && !saving) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (saving) return;
    const submitter = event.submitter;
    if (form.dataset.confirm && !await confirmAction(form.dataset.confirm, { danger: true })) return;
    const body = new URLSearchParams(new FormData(form));
    if (submitter?.name) body.set(submitter.name, submitter.value);
    const status = block.querySelector('[data-setup-result]') || document.createElement('p');
    status.dataset.setupResult = '';
    status.setAttribute('role', 'status');
    status.textContent = uiT('app.running');
    block.append(status);
    const navigation = panel.querySelectorAll(':scope > form button');
    navigation.forEach(button => { button.disabled = true; });
    saving = true;
    form.inert = true;
    try {
      const response = await fetch(form.action, {
        method: 'POST', headers: { 'X-Setup-Form': '1', Accept: 'application/json' }, body
      });
      const result = await response.json();
      status.textContent = result.flash || uiT('app.networkError');
      if (!response.ok || !result.ok || (submitter?.name === 'test' && form.getAttribute('action') === '/admin/telegram')) return;
      if (result.csrfToken) {
        document.querySelector('meta[name="csrf-token"]').content = result.csrfToken;
        document.querySelectorAll('input[name="_csrf"]').forEach(input => { input.value = result.csrfToken; });
      }
      form.classList.remove('is-dirty');
      const path = form.getAttribute('action');
      if (path === '/admin/users/create' || path === '/profile/password') form.reset();
      if (path === '/admin/content' || path === '/admin/users/create' || path === '/profile/email') return;
      // Refresh only this section so other drafts and the Android pairing code survive.
      form.querySelectorAll('input[type="password"]').forEach(input => { input.value = ''; });
      const page = await fetch('/admin/setup', { cache: 'no-store' });
      const fresh = new DOMParser().parseFromString(await page.text(), 'text/html');
      const updated = fresh.getElementById(block.parentElement.id)?.querySelector('[data-setup-inline]');
      if (updated) block.replaceChildren(...updated.childNodes, status);
    } catch {
      if (status.textContent === uiT('app.running')) status.textContent = uiT('app.networkError');
    } finally {
      navigation.forEach(button => { button.disabled = false; });
      saving = false;
      form.inert = false;
      status.scrollIntoView({ block: 'nearest' });
    }
  }, true);

  const scan = panel.querySelector('[data-setup-index]');
  scan?.addEventListener('click', async () => {
    scan.disabled = true;
    const status = panel.querySelector('[data-setup-status]');
    status.textContent = uiT('app.running');
    try {
      const result = await fetch('/api/operations/reindex', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'incremental' })
      }).then(r => r.json());
      if (!result.started) throw new Error(result.error || uiT('app.networkError'));
      window.location.reload();
    } catch (error) {
      status.textContent = error.message;
      scan.disabled = false;
    }
  });

  const picker = panel.querySelector('[data-setup-picker]');
  if (!picker) return;
  const path = panel.querySelector('#source-path');
  const name = panel.querySelector('#source-name');
  panel.querySelector('#setup-move').addEventListener('submit', event => {
    if (event.submitter?.value !== 'next' || (!name.value.trim() && !path.value.trim())) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    panel.querySelector('#add-source-form').requestSubmit();
  }, true);
  const list = picker.querySelector('[data-folders]');
  const up = picker.querySelector('[data-folder-up]');
  const use = picker.querySelector('[data-folder-use]');
  const status = picker.querySelector('[data-folder-path]');
  function select(value) {
    path.value = value;
    if (!name.value.trim()) name.value = value.split(/[\\/]/).filter(Boolean).pop() || value;
    path.dispatchEvent(new Event('change'));
    picker.open = false;
    path.focus();
  }
  async function browse(value) {
    up.disabled = use.disabled = true;
    list.replaceChildren();
    status.textContent = uiT('app.running');
    picker.querySelector('[data-folder-limit]').hidden = true;
    try {
      const data = await fetch('/admin/setup/folders', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ path: value })
      }).then(r => r.json());
      if (!data.folders) throw new Error(data.error || uiT('app.networkError'));
      status.textContent = data.current;
      use.disabled = !data.current;
      up.disabled = data.parent === null;
      up.onclick = () => browse(data.parent);
      use.onclick = () => select(data.current);
      const prefix = data.current && !data.current.endsWith(data.separator) ? data.current + data.separator : data.current;
      function add(item, folder) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'button';
        button.textContent = item + (folder ? ' ›' : '');
        button.onclick = () => folder ? browse(prefix + item) : select(prefix + item);
        list.append(button);
      }
      data.folders.forEach(item => add(item, true));
      data.files.forEach(item => add(item, false));
      picker.querySelector('[data-folder-limit]').hidden = !data.truncated;
    } catch (error) {
      status.textContent = error.message;
      up.disabled = false;
      up.onclick = () => browse('');
    }
  }
  picker.addEventListener('toggle', () => { if (picker.open) browse(''); });
}
initSetupWizard();
