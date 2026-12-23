// The same authenticated web forms can be submitted inside the setup wizard.
export function isSetupForm(req) {
  return req.user?.role === 'admin' && req.get('X-Setup-Form') === '1';
}

export function adminFormResult(req, res, path, flash, ok = true) {
  if (isSetupForm(req)) return res.status(ok ? 200 : 400).json({ ok, flash });
  return res.redirect(path + '?flash=' + encodeURIComponent(flash));
}
