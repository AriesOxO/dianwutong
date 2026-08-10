const form = document.querySelector('#login-form');
const notice = document.querySelector('#login-notice');
const button = form.querySelector('button');

async function loginRequest(path, options) {
  const response = await fetch(path, options);
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || '登录失败，请稍后重试');
  return payload;
}

async function checkExistingSession() {
  try {
    const result = await loginRequest('/api/auth/status');
    if (result.authenticated) location.replace('/');
  } catch (error) { notice.textContent = error.message; }
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  button.disabled = true; notice.textContent = '';
  try {
    await loginRequest('/api/auth/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: document.querySelector('#login-username').value, password: document.querySelector('#login-password').value }),
    });
    location.assign('/');
  } catch (error) {
    notice.textContent = error.message;
  } finally { button.disabled = false; }
});

checkExistingSession();
