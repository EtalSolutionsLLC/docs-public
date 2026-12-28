
function element(tag, text = '') {
  const item = document.createElement(tag);
  item.textContent = text;
  return item;
}

async function call(path, method = 'GET', body, anonymous = false) {
  const response = await fetch(path, {
    method, credentials: anonymous ? 'omit' : 'same-origin',
    cache: 'no-store',
    headers: {
      Accept: 'application/json',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30000)
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error || 'The request could not be completed.');
  return data;
}

export async function renderInvitation(root) {
  const token = location.hash.slice(1);
  history.replaceState(null, '', '/invite');
  const status = element('p');
  status.setAttribute('role', 'status');
  root.append(element('h2', 'Join a workspace'), status);
  try {
    const { invitation } = await call(
      '/api/workspaces/invitations/inspect', 'POST', { token }, true
    );
    root.append(
      element('p', `Invitation to ${invitation.name} for ${invitation.email}.`),
      element('p', 'Already have an account? Enter its password twice. Otherwise, choose a password of at least 10 characters. Your current browser session will stay signed in.')
    );
    const form = document.createElement('form');
    for (const [name, label] of [
      ['password', 'Password'], ['confirmPassword', 'Confirm password']
    ]) {
      const wrapper = element('label', label);
      const input = document.createElement('input');
      input.type = 'password';
      input.name = name;
      input.required = true;
      input.minLength = 10;
      input.maxLength = 72;
      input.autocomplete = name === 'password' ? 'current-password' : 'new-password';
      wrapper.append(input);
      form.append(wrapper);
    }
    const submit = element('button', 'Join workspace');
    submit.type = 'submit';
    form.append(submit);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (submit.disabled) return;
      submit.disabled = true;
      status.textContent = '';
      try {
        await call('/api/workspaces/invitations/accept', 'POST', {
          token, ...Object.fromEntries(new FormData(form))
        }, true);
        form.reset();
        form.remove();
        status.textContent = 'Workspace joined. Sign in with the invited email address to open it. If that account is already signed in, open Workspaces.';
        const login = element('a', 'Log on');
        login.href = '/login';
        const workspaces = element('a', 'Workspaces');
        workspaces.href = '/workspaces';
        root.append(login, element('p'), workspaces);
      } catch (error) {
        status.textContent = error.message;
        submit.disabled = false;
      }
    });
    root.append(form);
  } catch (error) {
    status.textContent = error.message + ' Ask the workspace owner for a new link.';
  }
}

export async function renderInvitationManager(root) {
  const section = element('section');
  const status = element('p');
  status.setAttribute('role', 'status');
  section.append(element('h2', 'Invite a member'), status);
  const form = document.createElement('form');
  const label = element('label', 'Email');
  const email = document.createElement('input');
  email.type = 'email';
  email.required = true;
  email.autocomplete = 'email';
  label.append(email);
  const send = element('button', 'Send invitation');
  send.type = 'submit';
  form.append(label, send);
  section.append(form);
  const list = element('div');
  section.append(list);
  root.append(section);

  async function refresh() {
    const data = await call('/api/workspaces/invitations');
    list.replaceChildren(element('h3', 'Pending invitations'));
    if (!data.invitations.length) list.append(element('p', 'No pending invitations.'));
    for (const invitation of data.invitations) {
      const row = element('p',
        `${invitation.email} · expires ${new Date(invitation.expires_at).toLocaleString()} `);
      const revoke = element('button', 'Revoke');
      revoke.type = 'button';
      revoke.addEventListener('click', async () => {
        revoke.disabled = true;
        try {
          await call(`/api/workspaces/invitations/${invitation.id}`, 'DELETE', {});
          await refresh();
        } catch (error) {
          status.textContent = error.message;
          revoke.disabled = false;
        }
      });
      row.append(revoke);
      list.append(row);
    }
  }
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (send.disabled) return;
    send.disabled = true;
    status.textContent = '';
    try {
      await call('/api/workspaces/invitations', 'POST', { email: email.value.trim() });
      form.reset();
      await refresh();
      status.textContent = 'Invitation submitted to the email provider. The link expires in seven days.';
    } catch (error) {
      status.textContent = error.message;
    } finally {
      send.disabled = false;
    }
  });
  try { await refresh(); }
  catch (error) { status.textContent = error.message; }
}
