import { action, detailList, element, formatDate, group, lotStates, mensajeConEspera, passwordField, showConfirmation } from './componentes.js';
import { createPasswordChecklist } from './requisitos-clave.js';

export const catalogs = {
  productos: { label: 'Productos', singular: 'producto' },
  categorias: { label: 'Categorías', singular: 'categoría' },
  marcas: { label: 'Marcas', singular: 'marca' },
  unidades_medida: { label: 'Unidades de medida', singular: 'unidad de medida' },
  ingredientes: { label: 'Ingredientes', singular: 'ingrediente' }
};

const notificationTypes = { VENCIMIENTO: 'Vencimiento', STOCK_BAJO: 'Stock bajo', SUGERENCIA: 'Sugerencia' };
const movements = { CREADO: 'Agregado', ACTUALIZADO: 'Actualizado', ELIMINADO: 'Eliminado' };
const percent = new Intl.NumberFormat('es-CO', { style: 'percent', maximumFractionDigits: 1 });
const reference = value => typeof value === 'string' ? value : value?._id ?? '';

function section(title, button) {
  const toolbar = group('feature-toolbar', element('h2', title));
  if (button) toolbar.append(button);
  const node = element('section', '', 'feature-section');
  node.append(toolbar);
  return node;
}

function row(title, context, actions = [], badge) {
  const article = element('article', '', 'feature-row');
  const content = group('feature-row-content');
  if (badge) content.append(badge);
  content.append(element('h3', title));
  if (context) content.append(element('p', context, 'muted'));
  article.append(content);
  if (actions.length) article.append(group('feature-actions', ...actions));
  return article;
}

function badge(text, state = '') {
  return element('span', text, 'chip ' + state);
}

function list(items, render, empty) {
  const rows = items.length ? items.map(render) : [element('p', empty, 'empty-state')];
  return group('feature-list', ...rows);
}

function labelInput(label, name, attributes = {}) {
  const input = document.createElement('input');
  input.name = name;
  Object.assign(input, attributes);
  const wrapper = element('label', label);
  wrapper.append(input);
  return { wrapper: input.type === 'password' ? passwordField(wrapper, input) : wrapper, input };
}

function labelSelect(label, name, options, current = '') {
  const select = document.createElement('select');
  select.name = name;
  for (const [value, title] of options) select.add(new Option(title, value));
  select.value = current;
  const wrapper = element('label', label);
  wrapper.append(select);
  return { wrapper, select };
}

function home({ account, summary, onNavigate, onViewLot }) {
  const { total, vencidos, proximos, vencimientos } = summary;
  const metrics = [
    ['Lotes en nevera', total, 'inventory', ''],
    ['Vencen en 72 horas', proximos, null, 'warning'],
    ['Lotes vencidos', vencidos, null, 'critical']
  ];
  const heading = section('Hola, ' + (account?.nombre ?? ''), action('Ver inventario', () => onNavigate('inventory'), 'primary'));
  const tiles = metrics.map(([label, count, view, state]) => {
    const className = 'metric-card ' + state;
    const card = view ? action('', () => onNavigate(view), className) : element('div', '', className);
    card.append(element('strong', String(count)), element('span', label));
    return card;
  });
  const alerts = action('', () => onNavigate('alerts'), 'metric-card');
  const unread = element('strong', '—');
  const alertLabel = element('span', 'Consultando avisos…');
  alerts.append(unread, alertLabel);
  heading.append(group('metric-grid', ...tiles, alerts));

  const upcoming = section('Vencimientos');
  upcoming.append(list(vencimientos, lot => row(lot.producto_nombre, formatDate(lot.fecha_vencimiento) + ' · ' + lot.nevera_id,
    [action('Ver lote', () => onViewLot(lot._id), 'text-button button-view')],
    badge(lot.vencido ? 'Vencido' : 'Vence pronto', lot.vencido ? 'critical' : 'warning')
  ), 'Tus lotes vigentes no tienen vencimientos próximos.'));

  return {
    node: group('panel-content', heading, upcoming),
    showUnread(count) {
      if (count !== null) unread.textContent = String(count);
      alertLabel.textContent = count === null ? 'Avisos no disponibles' : 'Avisos sin leer';
    }
  };
}

function patternSummary(pattern) {
  const values = [];
  if (Number.isFinite(pattern?.frecuencia_compra_dias)) {
    const days = pattern.frecuencia_compra_dias;
    values.push(days === 1 ? 'Compra cada día' : 'Compra cada ' + days + ' días');
  }
  if (Number.isFinite(pattern?.probabilidad_desperdicio)) {
    values.push(percent.format(pattern.probabilidad_desperdicio) + ' de desperdicio estimado');
  }
  return values.join(' · ') || 'Patrón sin datos registrados';
}

function planEditor({ plan, suggestion, ingredients, personalNames, estimate }) {
  const name = labelInput('Nombre del plan', 'nombre_receta', {
    required: true, maxLength: 120, value: plan?.nombre_receta ?? suggestion?.nombre_receta ?? ''
  });
  const personalValue = '__nombre_personal__';
  const selectedPersonal = plan?.ingrediente_personal ?? suggestion?.ingrediente_personal;
  const ingredient = labelSelect('Ingrediente', 'ingrediente_nombre',
    [['', 'Selecciona un ingrediente'], ...ingredients.map(item => [item._id, item._id]), [personalValue, 'Ingrediente personalizado…']],
    selectedPersonal ? personalValue : plan?.ingrediente_nombre ?? suggestion?.ingrediente_nombre ?? '');
  ingredient.select.required = true;
  const personal = labelInput('Nombre del ingrediente', 'ingrediente_personal', {
    value: selectedPersonal ?? '', maxLength: 100
  });
  personal.input.setAttribute('list', 'plan-ingredientes-personales');
  const options = element('datalist');
  options.id = 'plan-ingredientes-personales';
  options.append(...(personalNames?.ingredientes ?? []).map(nombre => new Option(nombre, nombre)));
  personal.wrapper.append(options);
  function togglePersonal() {
    const visible = ingredient.select.value === personalValue;
    personal.wrapper.hidden = personal.input.disabled = !visible;
    personal.input.required = visible;
  }
  ingredient.select.addEventListener('change', togglePersonal);
  togglePersonal();
  const status = element('p', '', 'muted');
  status.setAttribute('role', 'status');
  const metrics = detailList([
    ['Frecuencia de compra', '—'],
    ['Probabilidad de desperdicio', '—']
  ]);
  const [frequency, risk] = metrics.querySelectorAll('dd');
  const automatic = group('plan-estimate', metrics, status);
  let timer;
  let request;

  function refreshEstimate() {
    clearTimeout(timer);
    request?.abort();
    frequency.textContent = risk.textContent = '—';
    const selected = ingredient.select.value;
    const value = personal.input.value.trim();
    if (!selected || (selected === personalValue && !value)) {
      status.textContent = 'Elige un ingrediente para calcular los valores con tu historial.';
      return;
    }
    status.textContent = 'Calculando con tu historial…';
    const controller = new AbortController();
    request = controller;
    const filtro = selected === personalValue ? { ingrediente_personal: value } : { ingrediente_nombre: selected };
    timer = setTimeout(async () => {
      if (controller.signal.aborted || !automatic.isConnected) return;
      try {
        const datos = await estimate(filtro, { signal: controller.signal });
        if (controller.signal.aborted || !automatic.isConnected) return;
        const dias = datos.frecuencia_compra_dias;
        const probabilidad = datos.probabilidad_desperdicio;
        frequency.textContent = dias === null ? 'Por calcular' : dias === 1 ? 'Cada día' : 'Cada ' + dias + ' días';
        risk.textContent = probabilidad === null ? 'Por calcular' : percent.format(probabilidad);
        const faltantes = [];
        if (dias === null) faltantes.push('Registra compras en al menos dos días distintos para calcular la frecuencia.');
        if (probabilidad === null) faltantes.push('Marca al menos tres lotes como consumidos o desperdiciados para estimar el desperdicio.');
        status.textContent = faltantes.join(' ') || 'Estimación basada en el historial de este ingrediente.';
      } catch {
        if (!controller.signal.aborted && automatic.isConnected) {
          status.textContent = 'No se pudo mostrar la estimación. Se volverá a calcular al guardar.';
        }
      }
    }, 250);
  }
  ingredient.select.addEventListener('change', refreshEstimate);
  personal.input.addEventListener('input', refreshEstimate);
  refreshEstimate();

  return {
    title: plan ? 'Editar plan de comida' : 'Nuevo plan de comida',
    fields: [name.wrapper, ingredient.wrapper, personal.wrapper, automatic]
  };
}

function planDetails(plan, patterns) {
  const pattern = patterns.find(item => item._id === plan.patron_predictivo_id);
  return {
    title: plan.nombre_receta,
    entries: [['Ingrediente', plan.ingrediente_personal ?? plan.ingrediente_nombre], ['Patrón de compra', patternSummary(pattern)]]
  };
}

function searchForm(label, filters, controls, onSearch) {
  const search = labelInput(label, 'busqueda', { type: 'search', maxLength: 100, value: filters.busqueda ?? '' });
  const form = element('form', '', 'feature-filters');
  form.append(search.wrapper, ...controls.map(control => control.wrapper), element('button', 'Buscar', 'secondary'));
  form.addEventListener('submit', event => {
    event.preventDefault();
    onSearch({ busqueda: search.input.value.trim(), ...Object.fromEntries(
      controls.map(({ select }) => [select.name, select.value])
    ) });
  });
  for (const { select } of controls) select.addEventListener('change', () => form.requestSubmit());
  return form;
}

function pageControls({ pagina, hay_siguiente }, label, onPage) {
  const previous = action('Anterior', () => onPage(-1), 'secondary');
  const next = action('Siguiente', () => onPage(1), 'secondary');
  previous.disabled = pagina === 1;
  next.disabled = !hay_siguiente;
  const pagination = group('inventory-pagination', previous, element('span', 'Página ' + pagina), next);
  pagination.hidden = previous.disabled && next.disabled;
  pagination.setAttribute('aria-label', label);
  return pagination;
}

function plans(items, suggestions, { unusedPatterns, onEdit, onDetail, onDelete, onDeletePattern, onViewLot,
  filters, pagination, onSearch, onPage }) {
  const plansSection = section('Mis planes', action('Nuevo plan', () => onEdit(), 'primary button-add'));
  plansSection.append(searchForm('Buscar planes', filters, [], onSearch));
  plansSection.append(list(items, plan => row(plan.nombre_receta, plan.ingrediente_personal ?? plan.ingrediente_nombre, [
    action('Ver plan', () => onDetail(plan._id), 'text-button button-view'),
    action('Editar', () => onEdit(plan), 'text-button button-edit'),
    action('Eliminar', () => onDelete(plan), 'text-button danger')
  ]), filters.busqueda ? 'No hay planes para esta búsqueda.' : 'Todavía no tienes planes de comida.'));
  plansSection.append(pageControls(pagination, 'Paginación de planes', onPage));

  const suggestionsSection = section('Ideas según tu inventario');
  suggestionsSection.append(list(suggestions, idea => row(
    idea.nombre_receta, 'Ingrediente disponible · ' + (idea.ingrediente_personal ?? idea.ingrediente_nombre), [
      action('Ver lote', () => onViewLot(idea.inventario_id), 'text-button button-view'),
      idea.plan_id
        ? action('Ver plan', () => onDetail(idea.plan_id), 'text-button button-view')
        : action('Crear plan', () => onEdit(null, idea), 'secondary button-add')
    ]
  ), 'Asocia un ingrediente para sugerencias a un lote con existencias en Inventario.'));
  const panel = group('panel-content', plansSection, suggestionsSection);
  if (unusedPatterns.length) {
    const patternsSection = section('Patrones sin uso');
    patternsSection.append(list(unusedPatterns, pattern => {
      const remove = action('Eliminar patrón', () => onDeletePattern(pattern._id, busy => { remove.disabled = busy; }),
        'text-button danger');
      return row(patternSummary(pattern), pattern._id, [remove]);
    }));
    panel.append(patternsSection);
  }
  return panel;
}

function alerts(items, { pagina, hay_siguiente }, filters, { onToggle, onDelete, onViewLot, onFilter, onPage }) {
  const type = labelSelect('Tipo', 'tipo', [['', 'Todos'], ...Object.entries(notificationTypes)], filters.tipo);
  const read = labelSelect('Estado', 'lectura', [['', 'Todos'], ['sin_leer', 'Sin leer'], ['leidas', 'Leídas']], filters.lectura);
  function apply() {
    filters.tipo = type.select.value;
    filters.lectura = read.select.value;
    onFilter();
  }
  const results = list(items, item => {
    const estado = item.desactualizada ? 'Desactualizada' : item.leida ? 'Leída' : 'Sin leer';
    const context = [formatDate(item.fecha), item.nevera_id, item.fecha_vencimiento &&
      ('Vence ' + formatDate(item.fecha_vencimiento)), estado].filter(Boolean).join(' · ');
    const buttons = [];
    if (!item.desactualizada) {
      if (item.inventario_id) buttons.push(action('Ver lote', () => onViewLot(item.inventario_id), 'text-button button-view'));
      const toggle = action(item.leida ? 'Marcar sin leer' : 'Marcar como leída',
        () => onToggle(item, busy => { toggle.disabled = busy; }));
      buttons.push(toggle);
    }
    buttons.push(action('Eliminar', () => onDelete(item._id), 'text-button danger'));
    const chipState = !item.desactualizada && item.tipo === 'VENCIMIENTO' ? 'warning' : '';
    return row(item.mensaje, context, buttons, badge(notificationTypes[item.tipo] ?? 'Aviso', chipState));
  }, 'No hay notificaciones para estos filtros.');
  type.select.addEventListener('change', apply);
  read.select.addEventListener('change', apply);
  const previous = action('Anterior', () => onPage(-1), 'secondary');
  const next = action('Siguiente', () => onPage(1), 'secondary');
  previous.disabled = pagina === 1;
  next.disabled = !hay_siguiente;
  const pagination = group('inventory-pagination', previous, element('span', 'Página ' + pagina), next);
  pagination.hidden = previous.disabled && next.disabled;
  pagination.setAttribute('aria-label', 'Paginación de notificaciones');
  return group('panel-content', group('feature-filters', type.wrapper, read.wrapper), results, pagination);
}

function historyName(log, names) {
  if (log.snapshot_datos?.producto_personal) return log.snapshot_datos.producto_personal;
  const product = log.snapshot_datos?.producto_id;
  return product ? names.get(product) ?? 'Producto ' + product : 'Lote de inventario';
}

function history(items, products, hasMore, { onDetail, onMore }) {
  const names = new Map(products.map(product => [product._id, product.nombre]));
  const draw = item => row(historyName(item, names), formatDate(item.fecha) + ' · ' + item.detalles,
    [action('Ver detalle', () => onDetail(item._id), 'text-button button-view')],
    badge(movements[item.accion] ?? item.accion, item.accion === 'ELIMINADO' ? 'critical' : ''));
  const timeline = list(items, draw, 'Todavía no hay movimientos en tu inventario.');
  const more = action('Cargar más movimientos', onMore, 'secondary');
  more.hidden = !hasMore;
  return {
    node: group('panel-content', timeline, group('feature-actions', more)),
    get connected() { return more.isConnected; },
    setBusy(busy) { more.disabled = busy; },
    append(items, hasMore) {
      timeline.append(...items.map(draw));
      more.hidden = !hasMore;
    },
    details(entry) {
      const lot = entry.snapshot_datos ?? {};
      return {
        title: historyName(entry, names),
        entries: [
          ['Movimiento', movements[entry.accion] ?? entry.accion],
          ['Fecha', formatDate(entry.fecha)],
          ['Detalle', entry.detalles],
          ['Nevera', lot.nevera_id ?? 'Sin dato'],
          ['Cantidad registrada', lot.cantidad == null ? 'Sin dato' : lot.cantidad + ' ' + lot.unidad_medida_nombre],
          ['Estado registrado', lotStates[lot.estado] ?? 'Sin dato'],
          ['Vencimiento del lote', formatDate(lot.fecha_vencimiento)]
        ]
      };
    }
  };
}

function catalogEditor(kind, { brands, categories } = {}) {
  const name = labelInput('Nombre', 'nombre', { required: true });
  const fields = [name.wrapper];
  if (kind === 'productos') {
    for (const [label, key, options] of [['Marca', 'marca_nombre', brands], ['Categoría', 'categoria_nombre', categories]]) {
      const control = labelSelect(label, key, [['', 'Selecciona una opción'], ...options.map(item => [item._id, item._id])]);
      control.select.required = true;
      fields.push(control.wrapper);
    }
  }
  if (kind === 'unidades_medida') fields.push(labelInput('Abreviatura', 'abreviatura', { required: true }).wrapper);
  return { title: 'Agregar ' + catalogs[kind].singular, fields };
}

function catalog(kind, items, admin, { onSelect, onAdd, onDelete, choices, filters, pagination, onSearch, onPage }) {
  const meta = catalogs[kind];
  const tabs = group('panel-tabs');
  for (const [key, entry] of Object.entries(catalogs)) {
    const tab = action(entry.label, () => onSelect(key), 'secondary');
    tab.setAttribute('aria-pressed', String(key === kind));
    tabs.append(tab);
  }
  const body = section(meta.label, admin ? action('Agregar ' + meta.singular, onAdd, 'primary button-add') : null);
  const controls = choices.map((options, index) => {
    const [label, key] = [['Marca', 'marca_nombre'], ['Categoría', 'categoria_nombre']][index];
    const ids = options.map(item => item._id).sort((a, b) => a.localeCompare(b, 'es'));
    return labelSelect(label, key, [['', 'Todas'], ...ids.map(id => [id, id])], filters[key] ?? '');
  });
  const results = list(items, item => {
      const name = item.nombre ?? item._id;
      const description = [reference(item.marca_nombre), reference(item.categoria_nombre), item.abreviatura].filter(Boolean).join(' · ');
      const buttons = admin ? [action('Eliminar', () => onDelete(item._id, name), 'text-button danger')] : [];
      return row(name, description, buttons);
  }, 'No hay resultados en este catálogo.');
  body.append(searchForm('Buscar en ' + meta.label.toLowerCase(), filters, controls, onSearch),
    results, pageControls(pagination, 'Paginación del catálogo', onPage));
  return group('panel-content', tabs, body);
}

function profileEditor(account, requestCode) {
  const name = labelInput('Usuario', 'nombre', {
    required: true, value: account.nombre, autocomplete: 'username'
  });
  const hint = element('p', '', 'muted');
  function updateName(profile) {
    const waiting = Date.parse(profile.nombre_editable_desde) > Date.now();
    name.input.disabled = waiting;
    name.input.value = profile.nombre;
    hint.textContent = waiting
      ? 'Puedes volver a cambiar tu usuario el ' + formatDate(profile.nombre_editable_desde) + ' (hora de Colombia).'
      : 'Puedes cambiar tu usuario una vez cada 30 días.';
  }
  updateName(account);
  hint.id = 'profile-name-cooldown';
  name.input.setAttribute('aria-describedby', hint.id);
  const email = labelInput('Correo', 'email', { required: true, value: account.email, type: 'email', autocomplete: 'email' });
  const password = labelInput('Contraseña actual (para cambiar el correo)', 'password_actual', {
    type: 'password', autocomplete: 'current-password'
  });
  const code = labelInput('Código del nuevo correo', 'codigo', {
    inputMode: 'numeric', autocomplete: 'one-time-code', maxLength: 6, pattern: '[0-9]{6}'
  });
  const status = element('p', '', 'muted');
  status.setAttribute('role', 'status');
  let verification;
  const send = action('Enviar código al nuevo correo', async () => {
    if (!email.input.reportValidity() || email.input.value.trim() === account.email) return;
    const destination = email.input.value.trim();
    send.disabled = true;
    try {
      const result = await requestCode(destination);
      if (email.input.value.trim() !== destination) return;
      verification = result.data.verificacion_id;
      status.textContent = '';
      code.input.focus();
      showConfirmation('code-sent', mensajeConEspera(result));
    } catch (error) {
      status.textContent = error.message;
    } finally {
      send.disabled = false;
    }
  });
  const verificationFields = group('email-verification', password.wrapper, send, status, code.wrapper);
  function updateEmail() {
    const changed = email.input.value.trim() !== account.email;
    verification = undefined;
    status.textContent = code.input.value = '';
    verificationFields.hidden = !changed;
    code.input.required = password.input.required = changed;
  }
  email.input.addEventListener('input', updateEmail);
  updateEmail();
  return {
    title: 'Editar perfil',
    fields: [name.wrapper, hint, email.wrapper, verificationFields],
    updateName,
    verificationId: () => verification
  };
}

function passwordEditor() {
  const current = labelInput('Contraseña actual', 'password_actual', { type: 'password', required: true, autocomplete: 'current-password' });
  const next = labelInput('Contraseña nueva', 'password', { type: 'password', required: true, autocomplete: 'new-password' });
  const confirm = labelInput('Confirma la contraseña nueva', 'confirmacion', { type: 'password', required: true, autocomplete: 'new-password' });
  const rules = element('div', '', 'password-requirements');
  rules.id = 'change-password-rules';
  const checklist = createPasswordChecklist(rules, next.input, confirm.input);
  checklist.show(true);
  return {
    title: 'Cambiar contraseña',
    fields: [current.wrapper, next.wrapper, rules, confirm.wrapper],
    validate: checklist.update
  };
}

function profile(account, { onEdit, onChangePassword, onDelete }) {
  const heading = section('Perfil', action('Editar perfil', onEdit, 'primary button-edit'));
  const entries = [['Usuario', account.nombre], ['Correo', account.email], ['ID de cuenta', account._id]];
  if (account.catalogo_admin) entries.push(['Permiso', 'Administrador del catálogo']);
  heading.append(detailList(entries), group('feature-actions',
    action('Cambiar contraseña', onChangePassword, 'secondary'),
    action('Eliminar mi cuenta', onDelete, 'text-button danger')));
  return group('panel-content', heading);
}

export function createDashboardView() {
  const filters = { tipo: '', lectura: '' };
  return {
    home, plans, planEditor, planDetails, history, catalog, catalogEditor, profile, profileEditor, passwordEditor,
    alerts: (items, pagination, actions) => alerts(items, pagination, filters, actions),
    getAlertFilters: () => ({ ...filters }),
    resetAlertFilters() {
      filters.tipo = '';
      filters.lectura = '';
    }
  };
}
