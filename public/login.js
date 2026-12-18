const form = document.querySelector('#login-form');
const notice = document.querySelector('#login-notice');
const button = form.querySelector('button');
const fields = [...form.querySelectorAll('input')];

async function loginRequest(path, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(path, { cache: 'no-store', ...options, signal: controller.signal });
    const payload = await response.json().catch(() => null);
    if (!payload || typeof payload !== 'object') throw new Error('服务响应异常，请稍后重试');
    if (!response.ok) {
      const error = new Error(payload.error || '登录失败，请稍后重试');
      error.status = response.status;
      throw error;
    }
    return payload;
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('请求超时，请检查网络后重试');
    if (error instanceof TypeError) throw new Error('无法连接服务，请检查网络后重试');
    throw error;
  } finally { clearTimeout(timeout); }
}

async function checkExistingSession() {
  try {
    const result = await loginRequest('/api/auth/status');
    if (result.authenticated) location.replace('/');
  } catch (error) { if (!button.disabled) notice.textContent = error.message; }
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (button.disabled) return;
  button.disabled = true; button.textContent = '登录中…'; notice.textContent = '';
  form.setAttribute('aria-busy', 'true');
  fields.forEach((field) => field.removeAttribute('aria-invalid'));
  try {
    const result = await loginRequest('/api/auth/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: document.querySelector('#login-username').value, password: document.querySelector('#login-password').value }),
    });
    if (result.authenticated !== true) throw new Error('未能确认登录状态，请稍后重试');
    location.assign('/');
  } catch (error) {
    notice.textContent = error.message;
    if (error.status === 401) {
      fields.forEach((field) => field.setAttribute('aria-invalid', 'true'));
      document.querySelector('#login-password').focus();
    }
  } finally {
    button.disabled = false; button.textContent = '登录';
    form.setAttribute('aria-busy', 'false');
  }
});

fields.forEach((field) => field.addEventListener('input', () => {
  field.removeAttribute('aria-invalid');
  if (!button.disabled) notice.textContent = '';
}));

checkExistingSession();
