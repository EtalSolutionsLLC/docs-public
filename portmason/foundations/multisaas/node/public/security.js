export function renderMfa(result, { root, notice, form, node, action, request }) {
  if (!result.mfaRequired) { location.assign(result.redirectUrl); return; }
  const heading = root.firstElementChild;
  root.replaceChildren(heading, notice);
  form(root, 'Verify sign-in', [
    ['Authenticator or recovery code', 'code', 'text', 'one-time-code']
  ], 'Verify', async values => {
    const verified = await request('/api/auth/mfa/verify', 'POST', values);
    location.assign(verified.redirectUrl);
  }, notice);
  root.append(node('p', 'Enter the current authenticator code, or one of your unused recovery codes.'));
  root.append(action('Cancel sign-in', async () => {
    try { await request('/api/auth/mfa/cancel', 'POST', {}); }
    finally { location.assign('/login'); }
  }));
  root.querySelector('input')?.focus();
}

export async function renderSecurity(root, notice, info, helpers) {
  const { node, form, action, request } = helpers;
  const section = node('section');
  root.append(section);
  section.append(node('h2', 'Email verification'));
  if (info.email_verified_at) section.append(node('p', 'Your email address is verified.'));
  else {
    section.append(action('Send verification email', async () => {
      try {
        await request('/api/account/email/request', 'POST', {});
        notice.textContent = 'Verification email accepted by the mail provider. Check your inbox.';
      } catch (error) { notice.textContent = error.message; }
    }));
  }
  section.append(node('h2', 'Authenticator app'));
  function showCodes(codes) {
    const panel = node('section');
    panel.dataset.pmRecovery = '';
    panel.append(node('h3', 'Save your recovery codes'),
      node('p', 'Each code works once. Store them somewhere private, separate from this device. They will not be shown again.'),
      node('pre', codes.join('\n')),
      action('I saved these codes', () => { panel.remove(); location.reload(); }));
    section.append(panel);
  }
  if (!info.mfa_enabled) {
    form(section, 'Enable an authenticator', [
      ['Current password', 'currentPassword', 'password', 'current-password']
    ], 'Start setup', async (values, startedForm) => {
      const enrollment = await request('/api/account/authenticator/start', 'POST', values);
      startedForm.reset();
      section.querySelector('[data-pm-enrollment]')?.remove();
      const panel = node('section');
      panel.dataset.pmEnrollment = '';
      panel.append(node('p', 'Add an account in your authenticator using this setup key. Choose a time-based, six-digit code.'));
      const seed = node('code', enrollment.secret);
      seed.style.overflowWrap = 'anywhere';
      const open = node('a', 'Open authenticator app');
      open.href = enrollment.uri;
      panel.append(seed, open);
      form(panel, 'Confirm setup', [
        ['Current six-digit code', 'code', 'text', 'one-time-code']
      ], 'Enable authenticator', async code => {
        const enabled = await request('/api/account/authenticator/confirm', 'POST', code);
        panel.remove();
        startedForm.remove();
        section.append(node('p', 'Authenticator enabled. Other sessions have been signed out. Reload this page to manage it.'));
        showCodes(enabled.recoveryCodes);
      }, notice);
      section.append(panel);
    }, notice);
  } else {
    section.append(node('p', `Authenticator enabled. Unused recovery codes: ${info.recovery_codes_remaining}.`));
    const fields = [
      ['Current password', 'currentPassword', 'password', 'current-password'],
      ['Authenticator or recovery code', 'code', 'text', 'one-time-code']
    ];
    form(section, 'Replace recovery codes', fields, 'Generate new recovery codes', async (values, element) => {
      const changed = await request('/api/account/recovery/regenerate', 'POST', values);
      element.reset();
      section.querySelectorAll('[data-pm-recovery]').forEach(node => node.remove());
      showCodes(changed.recoveryCodes);
      notice.textContent = 'Previous recovery codes and other sessions have been revoked.';
    }, notice);
    form(section, 'Disable authenticator', fields, 'Disable authenticator', async (values, element) => {
      if (!window.confirm('Disable authenticator protection for this account?')) return;
      await request('/api/account/authenticator/disable', 'POST', values);
      element.reset();
      location.reload();
    }, notice);
  }
  section.append(node('h2', 'Signed-in sessions'));
  const refresh = async () => {
    section.querySelector('[data-pm-sessions]')?.remove();
    const panel = node('section'); panel.dataset.pmSessions = '';
    const result = await request('/api/account/sessions');
    for (const session of result.sessions) {
      const card = node('article', '', 'pm-workspace-card');
      card.append(node('strong', session.current ? 'This session' : 'Other session'),
        node('p', `Last active: ${new Date(session.lastSeenAt).toLocaleString()}`));
      if (!session.current) card.append(action('Sign out this session', async () => {
        try { await request('/api/account/sessions/revoke', 'POST', { id: session.id }); await refresh(); }
        catch (error) { notice.textContent = error.message; }
      }));
      panel.append(card);
    }
    panel.append(action('Sign out all other sessions', async () => {
      try { await request('/api/account/sessions/revoke', 'POST', { allOthers: true }); await refresh(); }
      catch (error) { notice.textContent = error.message; }
    }));
    section.append(panel);
  };
  await refresh();
}

export function renderAccountMailPage(path, { root, notice, form, node, anchor, request }) {
  if (!['/forgot-password','/reset-password','/verify-email'].includes(path)) return false;
  let token = location.hash.slice(1);
  if (token) history.replaceState(null, '', location.pathname);
  // A second email link opened in this same tab changes only the address's #token, which doesn't
  // reload the page: without this, the form would keep the first link's token and apply the new
  // password to the first link's account.
  addEventListener('hashchange', () => { if (location.hash.length > 1) location.reload(); });
  if (path === '/forgot-password') {
    form(root, 'Reset your password', [['Email', 'email', 'email', 'username']],
      'Request reset email', async values => {
        const result = await request('/api/auth/password/request', 'POST', values);
        notice.textContent = result.message;
      }, notice);
  } else if (!token) {
    root.append(node('p', 'This link is missing its token. Open the complete link from your email.'));
  } else if (path === '/verify-email') {
    form(root, 'Verify your email', [], 'Verify email', async () => {
      await request('/api/auth/email/verify', 'POST', { token });
      token = '';
      root.append(node('p', 'Your email address is verified.'));
      root.append(anchor('Account security', '/account'));
    }, notice);
  } else {
    const reset = form(root, 'Choose a new password', [
      ['New password — at least 10 characters', 'password', 'password', 'new-password'],
      ['Confirm new password', 'confirmPassword', 'password', 'new-password'],
      ['Authenticator or recovery code (if enabled)', 'code', 'text', 'one-time-code']
    ], 'Reset password', async values => {
      const result = await request('/api/auth/password/reset', 'POST', { ...values, token });
      token = '';
      location.assign(result.redirectUrl);
    }, notice);
    reset.elements.code.required = false;
    // The account this link resets, shown before anything is typed so it can be checked. The
    // field has no name, so it is never submitted; its autocomplete tells password managers which
    // account the new password belongs to.
    const account = document.createElement('input');
    account.type = 'email';
    account.readOnly = true;
    account.autocomplete = 'username';
    account.value = 'Checking this link…';
    const label = node('label', 'Account');
    label.append(account);
    reset.querySelector('h2').after(label);
    reset.querySelector('button[type="submit"]').disabled = true;
    request('/api/auth/password/check', 'POST', { token }).then(result => {
      account.value = result.email;
      reset.querySelector('button[type="submit"]').disabled = false;
    }, error => {
      reset.replaceWith(node('p', error.message));
    });
  }
  root.append(anchor('Back to log on', '/login'));
  return true;
}
