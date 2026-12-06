export const byId = id => document.getElementById(id);
export const field = (form, name) => form.elements.namedItem(name);
export const formValues = form => Object.fromEntries(new FormData(form));
export const lotStates = { EN_NEVERA: 'En nevera', CONSUMIDO: 'Consumido', DESPERDICIADO: 'Desperdiciado' };

const dateFormat = new Intl.DateTimeFormat('es-CO', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/Bogota'
});

export function formatDate(date) {
  return date && Number.isFinite(Date.parse(date)) ? dateFormat.format(new Date(date)) : 'Sin fecha';
}

export function element(tag, value, className) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.textContent = value;
  return node;
}

export function action(label, handler, className = 'text-button') {
  const button = element('button', label, className);
  button.type = 'button';
  button.addEventListener('click', handler);
  return button;
}

export function group(className, ...children) {
  const node = element('div', '', className);
  node.append(...children);
  return node;
}

export function detailList(entries) {
  const list = element('dl', '', 'detail-list');
  for (const [label, value] of entries) list.append(element('dt', label), element('dd', value));
  return list;
}

export function mensajeConEspera({ message, retryAfter }) {
  if (!Number.isSafeInteger(retryAfter) || retryAfter < 1) return message;
  const unidad = retryAfter < 60
    ? `${retryAfter} s`
    : `${Math.ceil(retryAfter / 60)} min`;
  return `${message} Podrás solicitar otro en ${unidad}.`;
}

export function errorMessage(error) {
  const dependencies = error.data?.dependencias;
  if (error.status !== 409 || !Array.isArray(dependencies) || !dependencies.length) return error.message;
  const related = dependencies.map(({ coleccion, registros }) => {
    const name = coleccion === 'meal_preps' ? 'planes de comida' : coleccion.replaceAll('_', ' ');
    return `${registros} en ${name}`;
  });
  return `${error.message}. Registros vinculados (${related.join(', ')}).`;
}

const noticeTypes = {
  success: ['Operación completada', '✓'],
  created: ['Agregado correctamente', '✓'],
  updated: ['Actualizado correctamente', '✓'],
  deleted: ['Eliminado exitosamente', '✓'],
  'lot-status': ['Estado del lote actualizado', '✓'],
  'notification-status': ['Estado del aviso actualizado', '✓'],
  logout: ['Sesión cerrada', '✓'],
  'login-blocked': ['Acceso temporalmente limitado', '!'],
  'account-created': ['Cuenta creada', '✓'],
  'password-updated': ['Contraseña actualizada', '✓'],
  'code-sent': ['Solicitud por correo recibida', 'i'],
  security: ['Seguridad de tu cuenta', 'i'],
  'security-error': ['Aviso de seguridad', '!'],
  error: ['No se pudo completar', '!']
};
let noticeTimer;
let confirmationTimer;

export function closeConfirmation() {
  clearTimeout(confirmationTimer);
  const dialog = byId('update-dialog');
  if (dialog.open) dialog.close();
}

export function showConfirmation(type, message = '') {
  closeNotice();
  clearTimeout(confirmationTimer);
  const dialog = byId('update-dialog');
  const detail = byId('update-message');
  dialog.dataset.type = type;
  byId('update-title').textContent = noticeTypes[type][0];
  detail.textContent = message;
  detail.hidden = !message;
  if (!dialog.open) dialog.showModal();
  confirmationTimer = setTimeout(closeConfirmation, 3000);
}

function closeNotice() {
  clearTimeout(noticeTimer);
  byId('notice').hidden = true;
}

byId('notice-close').addEventListener('click', closeNotice);

export function notice(value = '', isError = value instanceof Error, type = isError ? 'error' : 'success') {
  closeNotice();
  if (value && !isError) {
    showConfirmation(type, value);
    return;
  }
  closeConfirmation();
  if (!value) return;
  const status = byId('notice');
  const [title, icon] = noticeTypes[type];
  status.dataset.type = type;
  byId('notice-icon').textContent = icon;
  byId('notice-title').textContent = title;
  status.hidden = false;
  byId('notice-message').textContent = value instanceof Error ? errorMessage(value) : value;
  noticeTimer = setTimeout(() => {
    if (!status.contains(document.activeElement)) closeNotice();
  }, 9000);
}

export function securityNotice(value, type) {
  const isError = value instanceof Error;
  notice(value, isError, type ?? (isError ? 'security-error' : 'security'));
}

function setPasswordVisibility(input, toggle, visible) {
  input.type = visible ? 'text' : 'password';
  toggle.setAttribute('aria-pressed', String(visible));
  toggle.title = visible ? 'Ocultar contraseña' : 'Mostrar contraseña';
}

export function passwordField(label, input) {
  const wrapper = element('div', '', 'password-field');
  const toggle = action('', () => setPasswordVisibility(input, toggle, input.type === 'password'), 'password-toggle');
  const labelText = label.textContent.trim().toLowerCase();
  const description = labelText.startsWith('confirma') ? 'confirmación de contraseña' : labelText;
  toggle.setAttribute('aria-label', 'Mostrar ' + description);
  const icon = element('span', '', 'password-eye');
  icon.setAttribute('aria-hidden', 'true');
  toggle.append(icon);
  input.spellcheck = false;
  input.autocapitalize = 'none';
  input.setAttribute('autocorrect', 'off');
  setPasswordVisibility(input, toggle, false);
  label.before(wrapper);
  wrapper.append(label, toggle);
  return wrapper;
}

export function maskPasswords(form) {
  for (const toggle of form.querySelectorAll('.password-toggle[aria-pressed="true"]')) {
    setPasswordVisibility(toggle.parentElement.querySelector('input'), toggle, false);
  }
}

export function bindPasswords(form) {
  for (const input of form.querySelectorAll('input[type="password"]')) passwordField(input.closest('label'), input);
  form.addEventListener('submit', () => maskPasswords(form), true);
  form.addEventListener('reset', () => maskPasswords(form));
}

export function bindCodeInput(input) {
  const cells = [...input.nextElementSibling.children];

  function render() {
    const start = Math.min(input.selectionStart, cells.length - 1);
    const end = Math.max(input.selectionEnd, start + 1);
    for (const [index, cell] of cells.entries()) {
      cell.textContent = input.value[index] ?? '';
      cell.toggleAttribute('data-current', index >= start && index < end);
    }
  }

  function keepDigits() {
    const digits = input.value.replace(/[^0-9]/g, '');
    if (digits !== input.value) {
      const position = input.value.slice(0, input.selectionStart).replace(/[^0-9]/g, '').length;
      input.value = digits;
      input.setSelectionRange(position, position);
    }
    render();
  }

  input.addEventListener('input', keepDigits);
  input.addEventListener('change', keepDigits);
  for (const event of ['focus', 'keyup', 'select']) input.addEventListener(event, render);
  input.addEventListener('click', event => {
    if (event.detail === 1) {
      const cell = cells.findIndex(cell => event.clientX <= cell.getBoundingClientRect().right);
      const position = Math.min(cell < 0 ? cells.length - 1 : cell, input.value.length);
      input.setSelectionRange(position, Math.min(position + 1, input.value.length));
    }
    render();
  });
  input.addEventListener('paste', event => {
    const digits = event.clipboardData?.getData('text').replace(/[^0-9]/g, '');
    if (digits?.length !== input.maxLength) return;
    event.preventDefault();
    input.value = digits;
    input.setSelectionRange(digits.length, digits.length);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  input.form?.addEventListener('reset', () => queueMicrotask(render));
  render();
  return render;
}
