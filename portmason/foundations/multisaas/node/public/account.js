import { renderMfa, renderSecurity, renderAccountMailPage } from '/foundation/security.js';
import { renderInvitation, renderInvitationManager } from '/foundation/invitations.js';
import { createPasskey, getPasskey, passkeysSupported } from '/foundation/passkeys.js';

function node(tag, text = '', className = '') {
  const result = document.createElement(tag);
  result.textContent = text;
  result.className = className;
  return result;
}

function anchor(text, href) {
  const result = node('a', text);
  result.href = href;
  return result;
}

async function request(path, method = 'GET', body) {
  const response = await fetch(path, {
    method, credentials: 'same-origin', cache: 'no-store',
    headers: {
      Accept: 'application/json',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30000)
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 401 && !path.startsWith('/api/auth/')) {
      location.replace('/login');
    }
    throw new Error(result?.error || `Request failed (${response.status})`);
  }
  return result;
}

let identity;
async function account() {
  identity = await request('/api/account');
  return identity;
}

document.addEventListener('keydown', event => {
  if (event.altKey && event.shiftKey && event.code === 'KeyV' && identity) {
    event.preventDefault();
    alert(`${identity.appName} ${identity.release} · Build ${identity.build}`);
  }
});

function action(text, operation) {
  const result = node('button', text);
  result.type = 'button';
  result.addEventListener('click', async () => {
    if (result.disabled) return;
    result.disabled = true;
    try { await operation(); }
    finally { result.disabled = false; }
  });
  return result;
}

async function logout() {
  const result = await request('/api/auth/logout', 'POST', {});
  location.assign(result.redirectUrl);
}

export async function mountAccountMenu() {
  const data = await account();
  if (!data.user) {
    location.replace('/login');
    throw new Error('Please sign in.');
  }
  if (!data.workspace) {
    location.replace('/workspaces');
    throw new Error('Choose a workspace.');
  }
  document.documentElement.dataset.workspaceId = data.workspace.id;

  const chip = document.querySelector('.workspace-chip');
  if (chip) {
    const current = anchor(data.workspace.name, '/workspaces');
    current.setAttribute('aria-label', `Current workspace: ${data.workspace.name}`);
    current.append(node('small', data.workspace.role));
    chip.replaceChildren(current);
  }

  document.querySelector('.pm-account-menu')?.remove();
  const menu = node('details', '', 'pm-account-menu');
  menu.append(node('summary', data.user.displayName || data.user.email));
  const panel = node('div', '', 'pm-account-menu-panel');
  const error = node('p');
  error.setAttribute('role', 'alert');
  panel.append(
    node('strong', data.user.email),
    anchor('Workspaces', '/workspaces'),
    anchor('Account security', '/account'),
    action('Log off', async () => {
      try { await logout(); }
      catch (failure) { error.textContent = failure.message; }
    }),
    error
  );
  menu.append(panel);
  document.querySelector('.topbar')?.append(menu);

  if (!document.querySelector('link[data-pm-account-style]')) {
    const style = document.createElement('link');
    style.rel = 'stylesheet';
    style.href = '/foundation/account.css';
    style.dataset.pmAccountStyle = '';
    document.head.append(style);
  }
  return data;
}

function field(form, label, name, type = 'text', autocomplete = '') {
  const wrapper = node('label', label);
  const input = document.createElement('input');
  input.name = name;
  input.type = type;
  input.required = true;
  if (autocomplete) input.autocomplete = autocomplete;
  if (type === 'password') input.maxLength = 72;
  if (name.toLowerCase().includes('name')) input.maxLength = 120;
  wrapper.append(input);
  form.append(wrapper);
  return input;
}

function form(root, title, fields, submitText, operation, notice, { aside = [] } = {}) {
  const result = document.createElement('form');
  if (title) result.append(node('h2', title));
  for (const definition of fields) field(result, ...definition);
  const submit = node('button', submitText);
  submit.type = 'submit';
  if (aside.length) {
    // Secondary links sit beside the primary button, inside the form card.
    const row = node('div', '', 'pm-account-actions');
    row.append(submit, ...aside);
    result.append(row);
  } else {
    result.append(submit);
  }
  result.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    notice.textContent = '';
    notice.dataset.error = 'false';
    try {
      const values = Object.fromEntries(new FormData(result));
      await operation(values, result);
    } catch (error) {
      notice.dataset.error = 'true';
      notice.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
  root.append(result);
  return result;
}


async function showProductStory(show) {
  const target = document.getElementById('product-story');
  if (!target) return;
  target.hidden = true;
  if (!show) return;
  try {
    const response = await fetch('/product-story.html', {
      credentials: 'same-origin', cache: 'no-store'
    });
    if (response.ok && response.headers.get('content-type')?.includes('text/html')) {
      // Fixed same-origin, product-owned HTML; never a user-supplied URL.
      target.innerHTML = await response.text();
      target.hidden = false;
    }
  } catch {}
}

function passkeyMessage(error) {
  return error?.name === 'NotAllowedError'
    ? 'The passkey prompt was cancelled or timed out. You can try again.'
    : error.message;
}

async function renderPasskeys(root, notice, data) {
  const section = node('section', '', 'pm-passkey-section');
  section.append(node('h2', 'Passkeys'));
  section.append(node('p',
    'Add a passkey to log on using your device or security key. Your password remains available.'));
  root.append(section);

  const supported = passkeysSupported(data.origin);
  if (supported) {
    const enroll = form(section, 'Add a passkey', [
      ['Confirm current password', 'currentPassword', 'password', 'current-password']
    ], 'Add passkey', async (values, element) => {
      try {
        const started = await request('/api/auth/passkey/register/options', 'POST', values);
        element.reset();
        const credential = await createPasskey(started.options);
        await request('/api/auth/passkey/register/verify', 'POST', {
          challengeId: started.challengeId, credential
        });
        await renderPage();
        document.querySelector('.pm-account-notice').textContent = 'Passkey added.';
      } catch (error) {
        element.reset();
        throw new Error(passkeyMessage(error));
      }
    }, notice);
    if (data.mfaEnabled) field(enroll, 'Authenticator or recovery code', 'code', 'text', 'one-time-code');
  } else {
    section.append(node('p',
      'Passkeys require a supported browser on the application’s secure address.'));
  }

  const result = await request('/api/account/passkeys');
  if (!result.passkeys.length) {
    section.append(node('p', 'No passkeys registered yet.'));
  }

  for (const key of result.passkeys) {
    const card = node('article', '', 'pm-workspace-card');
    card.append(node('h3', key.name));
    card.append(node('p', `Added ${new Date(key.createdAt).toLocaleString()}`));
    if (key.lastUsedAt) {
      card.append(node('p', `Last used ${new Date(key.lastUsedAt).toLocaleString()}`));
    }
    // Renaming needs no password: it only changes the label shown here.
    const renaming = document.createElement('details');
    renaming.append(node('summary', 'Rename'));
    const rename = form(renaming, '', [['Name', 'name', 'text', 'off']], 'Save name', async values => {
      await request('/api/account/passkeys/rename', 'POST', { credentialId: key.id, name: values.name });
      await renderPage();
      document.querySelector('.pm-account-notice').textContent = 'Passkey renamed.';
    }, notice);
    rename.elements.name.value = key.name;
    rename.elements.name.maxLength = 64;
    card.append(renaming);
    const removal = form(card, 'Remove this passkey', [
      ['Confirm current password', 'currentPassword', 'password', 'current-password']
    ], 'Remove passkey', async (values, element) => {
      try {
        await request('/api/account/passkeys/remove', 'POST', {
          credentialId: key.id, currentPassword: values.currentPassword, code: values.code
        });
        await renderPage();
        document.querySelector('.pm-account-notice').textContent = 'Passkey removed.';
      } finally {
        element.reset();
      }
    }, notice);
    if (data.mfaEnabled) field(removal, 'Authenticator or recovery code', 'code', 'text', 'one-time-code');
    section.append(card);
  }
}

async function renderPage() {
  const root = document.getElementById('account-root');
  if (!root) return;
  const data = await account();
  document.title = `${data.appName} · Account`;
  const heading = node('h1', '', 'pm-account-brand');
  if (data.branding?.logoUrl) {
    const home = anchor('', '/');
    const image = document.createElement('img');
    image.src = data.branding.logoUrl;
    image.alt = data.appName;
    if (data.branding.logoWidth) image.width = data.branding.logoWidth;
    if (data.branding.logoHeight) image.height = data.branding.logoHeight;
    home.append(image);
    heading.append(home);
  } else {
    heading.textContent = data.appName;
  }
  root.replaceChildren(heading);
  root.removeAttribute('aria-busy');
  const notice = node('p', '', 'pm-account-notice');
  notice.setAttribute('role', 'status');
  notice.setAttribute('aria-live', 'polite');
  root.append(notice);

  const path = location.pathname;
  if (renderAccountMailPage(path, { root, notice, form, node, anchor, request })) return;
  if (path === '/invite') {
    await renderInvitation(root);
    return;
  }
  await showProductStory(['/login', '/setup'].includes(path));
  if (path === '/login') {
    // One card: the password form on the left, passkey logon on the right.
    const card = node('section', '', 'pm-login-card');
    card.append(node('h2', 'Log on'));
    const columns = node('div', '', 'pm-login-columns');
    card.append(columns);
    root.append(card);
    form(columns, '', [
      ['Email', 'email', 'email', 'username'],
      ['Password', 'password', 'password', 'current-password']
    ], 'Log on', async values => {
      const result = await request('/api/auth/login', 'POST', values);
      renderMfa(result, { root, notice, form, node, action, request });
    }, notice, { aside: [anchor('Forgot password?', '/forgot-password')] });
    const passkeyForm = form(columns, '', [
      ['Email', 'email', 'email', 'username webauthn']
    ], 'Log on with a passkey', async values => {
      try {
        const started = await request('/api/auth/passkey/login/options', 'POST', {
          email: values.email.trim()
        });
        const credential = await getPasskey(started.options);
        const result = await request('/api/auth/passkey/login/verify', 'POST', {
          challengeId: started.challengeId, credential
        });
        renderMfa(result, { root, notice, form, node, action, request });
      } catch (error) {
        throw new Error(passkeyMessage(error));
      }
    }, notice);
    passkeyForm.querySelector('button[type="submit"]').disabled = !passkeysSupported(data.origin);
    if (data.signup !== 'invite-only') root.append(anchor('Create an account', '/setup'));
    return;
  }

  if (path === '/setup') {
    form(root, 'Create your account', [
      ['Email', 'email', 'email', 'username'],
      ['Password — at least 10 characters', 'password', 'password', 'new-password'],
      // The first workspace is named now, not left as "My workspace" (an app may build on the
      // name, e.g. a permanent link made from it).
      ['Workspace name', 'workspaceName', 'text', 'organization']
    ], 'Create account', async values => {
      if (data.signupTerms?.length) values.acceptTerms = values.acceptTerms === 'on';
      const result = await request('/api/auth/signup', 'POST', values);
      location.assign(result.redirectUrl);
    }, notice);
    if (data.signupTerms?.length) {
      // One required box naming every policy, placed before the button.
      const label = node('label', '', 'pm-account-terms');
      const box = document.createElement('input');
      box.type = 'checkbox'; box.name = 'acceptTerms'; box.required = true;
      label.append(box, document.createTextNode(' I agree to the '));
      data.signupTerms.forEach((term, index) => {
        if (index) label.append(document.createTextNode(index === data.signupTerms.length - 1 ? ' and ' : ', '));
        const link = anchor(term.label, term.href);
        link.target = '_blank'; link.rel = 'noopener';
        label.append(link);
      });
      label.append(document.createTextNode('.'));
      const setupForm = root.querySelector('form:last-of-type');
      setupForm.insertBefore(label, setupForm.querySelector('button[type="submit"]'));
    }
    root.append(anchor('Already have an account? Log on', '/login'));
    return;
  }

  if (!data.user) {
    location.replace('/login');
    return;
  }

  const nav = node('nav');
  if (data.workspace) nav.append(anchor('Open workspace', '/app'));
  nav.append(anchor('Workspaces', '/workspaces'), anchor('Account security', '/account'));
  nav.append(action('Log off', async () => {
    try { await logout(); }
    catch (error) { notice.textContent = error.message; }
  }));
  root.append(node('p', data.user.email), nav);

  if (path === '/account') {
    const security = await request('/api/account/security');
    data.mfaEnabled = security.mfa_enabled;
    const passwordForm = form(root, 'Change password', [
      ['Current password', 'currentPassword', 'password', 'current-password'],
      ['New password — at least 10 characters', 'password', 'password', 'new-password'],
      ['Confirm new password', 'confirmPassword', 'password', 'new-password']
    ], 'Change password', async (values, element) => {
      await request('/api/account/password', 'POST', values);
      element.reset();
      notice.textContent = 'Password changed. Other sessions have been signed out.';
    }, notice);
    if (security.mfa_enabled) field(passwordForm, 'Authenticator or recovery code', 'code', 'text', 'one-time-code');
    await renderPasskeys(root, notice, data);
    await renderSecurity(root, notice, security, { node, form, action, request });
    return;
  }

  const list = await request('/api/workspaces');
  root.append(node('h2', 'Your workspaces'));
  if (!list.workspaces.length) {
    root.append(node('p', data.signup === 'invite-only'
      ? 'You do not belong to a workspace yet. Ask an owner to invite you.'
      : 'You do not belong to a workspace yet. Create one below.'));
  }
  for (const workspace of list.workspaces) {
    const card = node('article', '', 'pm-workspace-card');
    card.append(
      node('h2', workspace.name),
      node('p', workspace.role),
      action(workspace.id === list.currentWorkspaceId ? 'Open current workspace' : 'Open workspace',
        async () => {
          try {
            const result = await request('/api/workspaces/select', 'POST', {
              workspaceId: workspace.id
            });
            location.assign(result.redirectUrl);
          } catch (error) { notice.textContent = error.message; }
        })
    );
    root.append(card);
  }

  if (data.workspace?.role === 'owner') {
    await renderInvitationManager(root);
    const rename = form(root, 'Rename current workspace', [
      ['Workspace name', 'name']
    ], 'Save name', async values => {
      await request('/api/workspaces/current', 'PATCH', values);
      await renderPage();
    }, notice);
    rename.elements.name.value = data.workspace.name;
  }

  if (data.signup === 'invite-only') return;
  form(root, 'Create another workspace', [
    ['Workspace name', 'name']
  ], 'Create workspace', async values => {
    await request('/api/workspaces', 'POST', values);
    await renderPage();
  }, notice);
}

if (document.getElementById('account-root')) {
  renderPage().catch(error => {
    const root = document.getElementById('account-root');
    root.removeAttribute('aria-busy');
    root.replaceChildren(node('p', error.message));
  });
}
