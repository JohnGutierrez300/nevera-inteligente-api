import { createModel, requestApi } from '../modelos/nevera.js';
import { createAppView, viewTitles } from '../vistas/aplicacion.js';
import { mensajeConEspera, notice, securityNotice } from '../vistas/componentes.js';
import { createDialogs } from '../vistas/dialogos.js';
import { createInventoryView, lotDeletionMessage, lotDetails } from '../vistas/inventario.js';
import { createSessionView } from '../vistas/sesion.js';
import { createDashboardController } from './dashboard.js';
import { createIdleTimer } from './inactividad.js';
import { createNotificationAlerts } from './notificaciones.js';

const inventoryPageSize = 20;
const idleMessage = 'Tu sesión se cerró tras 7 minutos de inactividad. Vuelve a iniciar sesión.';

export function startApp() {
  let user = null;
  let currentView = 'home';
  let viewRequest = 0;
  let inventoryPage = 1;
  let inventoryFilters = {};
  let editingId = '';
  let recoveryToken = '';
  let unreadRefresh;

  const model = createModel(async (path, method, body, options) => {
    const active = user;
    try {
      return await requestApi(path, method, body, options);
    } catch (error) {
      if (error.status === 401 && active && active === user) {
        endSession(idle.expired ? idleMessage : 'Tu sesión venció. Vuelve a iniciar sesión.');
      }
      throw error;
    }
  });
  const idle = createIdleTimer({
    async report(elapsed) {
      const { data } = await model.account.reportActivity(elapsed);
      return data.inactividad_restante_ms;
    },
    async check(accountId) {
      const response = await model.account.get({ signal: AbortSignal.timeout?.(3000) });
      return response.data._id === accountId ? response.inactividad_restante_ms : 0;
    },
    onExpired: () => endSession(idleMessage)
  });
  const dialogs = createDialogs();
  const app = createAppView({
    onNavigate: selectView,
    onLogout: signOut,
    onPreviewNotifications: refreshUnread,
    onOpenNotifications() {
      dashboard.resetAlertFilters();
      void selectView('alerts');
    }
  });
  const notifications = createNotificationAlerts({ showUnread: app.showUnread, announce: app.showNotification });
  let pendingRegistration;
  const session = createSessionView({
    onAuth: submitAuth,
    onConfirmRegistration: confirmRegistration,
    onResendRegistration: resendRegistration,
    onRecover: recoverPassword,
    onReset: resetPassword,
    onBack: () => { recoveryToken = ''; pendingRegistration = undefined; },
    onRetry: restoreSession
  });
  const inventory = createInventoryView({
    onFilter: applyInventoryFilters,
    onPage(change) {
      inventoryPage += change;
      void loadView();
    },
    onView: openLotDetail,
    onAdd: () => openLot(),
    onEdit: openLot,
    onSave: saveLot,
    onDelete: confirmLotDeletion,
    onReload: reloadLotEditor
  });
  const dashboard = createDashboardController({
    model, dialogs, openLotDetail,
    getProfile: () => user,
    getGeneration: () => viewRequest,
    reload: loadView,
    navigate: selectView,
    onNotifications(summary) {
      notifications.sync(summary);
      app.showNotificationPreview(summary.recientes);
    },
    onAccountDeleted: message => endSession(message, 'deleted'),
    onProfileSaved(profile, passwordChanged) {
      if (passwordChanged) {
        endSession('Contraseña cambiada. Inicia sesión con la nueva contraseña.', 'password-updated');
      } else if (user) {
        user = { ...user, ...profile };
      }
    }
  });

  function showSession(active) {
    session.showSession(active);
    app.showSession(active);
  }

  function startSession(profile, remainingMs, view = 'home') {
    if (!profile?._id) throw new Error('No se pudo obtener el perfil de la sesión.');
    if (!Number.isFinite(remainingMs) || remainingMs <= 0) return endSession(idleMessage);
    user = profile;
    idle.start(profile._id, remainingMs);
    notifications.start(profile._id);
    showSession(true);
    const loaded = selectView(view);
    if (view !== 'home' && view !== 'alerts') void refreshUnread();
    return loaded;
  }

  function endSession(message = '', feedbackType = 'security') {
    idle.stop();
    notifications.stop();
    dashboard.resetNotifications();
    user = null;
    viewRequest++;
    inventoryPage = 1;
    inventoryFilters = {};
    editingId = '';
    inventory.clear();
    app.showResults();
    dialogs.closeAll();
    app.showUnread(0);
    showSession(false);
    session.select('login', false);
    notice(message, false, feedbackType);
  }

  async function submitAuth(credentials, registering) {
    const generation = viewRequest;
    notice();
    try {
      if (registering) {
        await requestRegistration({ ...credentials, email: credentials.email.trim() });
        return;
      }
      notifications.enableSound();
      const response = await model.account.signIn(credentials);
      if (generation !== viewRequest) return;
      session.clearLoginLock(credentials.nombre);
      await startSession(response.data?.perfil, response.data?.inactividad_restante_ms);
    } catch (error) {
      if (generation !== viewRequest) return;
      if (!registering && error.status === 429 && Number.isSafeInteger(error.retryAfter) && error.retryAfter > 0) {
        session.blockLogin(credentials.nombre, error.retryAfter);
        securityNotice(error, 'login-blocked');
        return;
      }
      if (!registering && error.status === 409) session.clearLoginLock(credentials.nombre);
      securityNotice(error);
    }
  }

  async function requestRegistration(credentials) {
    const generation = viewRequest;
    const response = await model.account.requestRegistrationCode(credentials.email);
    if (generation !== viewRequest) return;
    pendingRegistration = { ...credentials, verificacion_id: response.data.verificacion_id };
    session.showRegistrationVerification(credentials.email);
    securityNotice(mensajeConEspera(response), 'code-sent');
  }

  async function resendRegistration() {
    if (!pendingRegistration) return;
    try {
      await requestRegistration(pendingRegistration);
    } catch (error) {
      securityNotice(error);
    }
  }

  async function confirmRegistration({ codigo }) {
    if (!pendingRegistration) return;
    const generation = viewRequest;
    try {
      await model.account.register({ ...pendingRegistration, codigo });
      if (generation !== viewRequest) return;
      pendingRegistration = undefined;
      session.setRegistration(false);
      session.select('login');
      securityNotice('Cuenta creada. Ya puedes iniciar sesión.', 'account-created');
    } catch (error) {
      if (generation === viewRequest) securityNotice(error);
    }
  }

  async function signOut() {
    app.setLogoutBusy(true);
    try {
      await model.account.signOut();
      endSession('Puedes volver a iniciar sesión cuando quieras.', 'logout');
    } catch (error) {
      if (user) securityNotice(error);
    } finally {
      app.setLogoutBusy(false);
    }
  }

  async function recoverPassword({ email }) {
    const generation = viewRequest;
    notice();
    try {
      const response = await model.account.recover(email);
      if (generation !== viewRequest) return;
      recoveryToken = '';
      session.showPasswordReset(email.trim());
      securityNotice(mensajeConEspera(response), 'code-sent');
    } catch (error) {
      if (generation === viewRequest) securityNotice(error);
    }
  }

  async function resetPassword({ password, confirmation, email, codigo }) {
    const generation = viewRequest;
    notice();
    try {
      if (password !== confirmation) throw new Error('Las contraseñas deben coincidir.');
      const verification = recoveryToken ? { token: recoveryToken } : { email, codigo };
      const response = await model.account.reset(verification, password);
      if (generation !== viewRequest) return;
      recoveryToken = '';
      session.resetPasswordForm();
      session.setRegistration(false);
      session.select('login');
      securityNotice(response.message, 'password-updated');
    } catch (error) {
      if (generation === viewRequest) securityNotice(error);
    }
  }

  async function restoreSession() {
    const generation = viewRequest;
    session.showChecking();
    try {
      const response = await model.account.get();
      if (generation !== viewRequest) return;
      const view = new URLSearchParams(location.search).get('vista');
      await startSession(response.data, response.inactividad_restante_ms, Object.hasOwn(viewTitles, view) ? view : 'home');
    } catch (error) {
      if (generation !== viewRequest) return;
      if (error.status === 401) showSession(false);
      else session.showChecking(true);
    }
  }

  function selectView(view) {
    currentView = view;
    const url = new URL(location.href);
    if (view === 'home') url.searchParams.delete('vista');
    else url.searchParams.set('vista', view);
    if (url.href !== location.href) history.replaceState(history.state, '', url);
    app.select(view);
    inventory.select(view === 'inventory');
    notice();
    return loadView();
  }

  function applyInventoryFilters(fields) {
    inventoryFilters = Object.fromEntries(Object.entries(fields)
      .map(([name, value]) => [name, value.trim()])
      .filter(([, value]) => value));
    inventoryPage = 1;
    if (currentView === 'inventory') void loadView();
  }

  async function loadView({ background = false } = {}) {
    if (!user) return;
    const generation = ++viewRequest;
    const view = currentView;
    inventory.setLoading(view === 'inventory');
    if (!background) app.showLoading();
    try {
      if (view !== 'inventory') {
        const page = await dashboard.load(view, background);
        if (generation === viewRequest) app.showResults(page);
        return;
      }
      const [items, products] = await Promise.all([
        model.inventory.list({ ...inventoryFilters, pagina: inventoryPage, limite: inventoryPageSize }),
        model.catalog.productsForDisplay().catch(() => [])
      ]);
      if (generation === viewRequest) app.showResults(inventory.render(items.data, products, items.paginacion));
    } catch (error) {
      if (generation !== viewRequest || background) return;
      inventory.hidePagination();
      app.showError(error, loadView);
    }
  }

  async function openLot(lot) {
    if (!user || inventory.editorOpen) return;
    const generation = viewRequest;
    inventory.setAddBusy(true);
    notice();
    try {
      const [products, units, ingredients, personalNames] = await Promise.all([
        model.catalog.list('productos'), model.catalog.list('unidades_medida'), model.catalog.list('ingredientes'),
        model.inventory.personalNames().catch(() => null)
      ]);
      if (generation !== viewRequest || inventory.editorOpen) return;
      if (!lot && !units.length) {
        throw new Error('El catálogo necesita al menos una unidad de medida. Puedes consultarlo en Catálogo.');
      }
      editingId = lot?._id || '';
      inventory.openEditor(lot, { products, units, ingredients, personalNames });
    } catch (error) {
      if (generation === viewRequest) notice(error);
    } finally {
      inventory.setAddBusy(false);
    }
  }

  async function reloadLotEditor(id) {
    if (!user || inventory.editorOpen) return;
    const generation = viewRequest;
    try {
      const lot = await model.inventory.get(id);
      if (generation === viewRequest) await openLot(lot);
    } catch (error) {
      if (generation === viewRequest) notice(error);
    }
  }

  async function openLotDetail(id) {
    if (!user || dialogs.detailsOpen) return;
    const generation = viewRequest;
    try {
      const [lot, products] = await Promise.all([model.inventory.get(id), model.catalog.productsForDisplay().catch(() => [])]);
      if (generation !== viewRequest) return;
      dialogs.showDetails(lotDetails(lot, products, {
        onEdit(item) {
          dialogs.closeDetails();
          void openLot(item);
        },
        onStatus: changeLotStatus
      }));
    } catch (error) {
      if (generation !== viewRequest) return;
      if (error.data?.recurso === 'Inventario') notice('Este lote ya no está disponible en tu inventario.', true);
      else notice(error);
    }
  }

  async function changeLotStatus(id, status, version) {
    const active = user;
    if (!active) return;
    dialogs.setDetailBusy(true);
    dialogs.showDetailError();
    try {
      const response = await model.inventory.setStatus(id, status, version);
      if (user !== active) return;
      dialogs.closeDetails();
      notice(response.message, false, 'lot-status');
      void refreshUnread();
      await loadView();
    } catch (error) {
      if (user !== active) return;
      if (dialogs.detailsOpen) dialogs.showDetailError(error, openLotDetail);
      else notice(error);
    } finally {
      dialogs.setDetailBusy(false);
    }
  }

  async function saveLot(fields) {
    const active = user;
    if (!active) return;
    const id = editingId;
    inventory.setSaveBusy(true);
    inventory.showError();
    try {
      const response = await model.inventory.save(id, fields);
      if (user !== active) return;
      inventory.closeEditor();
      if (id) {
        notice();
        dialogs.showUpdated();
      } else {
        notice(response.message, false, 'created');
      }
      void refreshUnread();
      await loadView();
    } catch (error) {
      if (user !== active) return;
      if (inventory.editorOpen) inventory.showError(error);
      else notice(error);
    } finally {
      inventory.setSaveBusy(false);
    }
  }

  function confirmLotDeletion(id, name, setBusy) {
    if (!user) return;
    dialogs.confirm('¿Estás seguro de eliminar este lote?', lotDeletionMessage(name), 'Eliminar lote', async () => {
      const active = user;
      if (!active) return;
      setBusy(true);
      try {
        const response = await model.inventory.remove(id);
        if (user !== active) return;
        notice(response.message, false, 'deleted');
        void refreshUnread();
        await loadView();
      } catch (error) {
        if (user === active) notice(error);
      } finally {
        setBusy(false);
      }
    });
  }

  async function refreshUnread() {
    const active = user;
    if (!active || document.hidden || unreadRefresh === active) return;
    unreadRefresh = active;
    try {
      await dashboard.loadNotifications();
      if (active === user && currentView === 'alerts' && dashboard.alertsNeedRefresh()) {
        await loadView({ background: true });
      }
    } catch {
      if (active === user) app.showNotificationPreviewError();
    } finally {
      if (unreadRefresh === active) unreadRefresh = undefined;
    }
  }

  function openRecoveryLink() {
    const incomingToken = new URLSearchParams(location.hash.slice(1)).get('restablecer');
    if (incomingToken === null) return false;
    history.replaceState(null, '', location.pathname + location.search);
    endSession();
    recoveryToken = '';
    if (/^[a-f0-9]{64}$/.test(incomingToken)) {
      recoveryToken = incomingToken;
      session.showPasswordReset();
    } else {
      session.select('forgot');
      notice('El enlace no es válido. Solicita uno nuevo.', true, 'security-error');
    }
    return true;
  }

  window.addEventListener('focus', refreshUnread);
  document.addEventListener('visibilitychange', refreshUnread);
  for (const event of ['click', 'keydown']) {
    window.addEventListener(event, interaction => {
      if (user && interaction.isTrusted) notifications.enableSound();
    }, { capture: true });
  }
  window.addEventListener('hashchange', openRecoveryLink);
  setInterval(refreshUnread, 60 * 1000);
  if (!openRecoveryLink()) void restoreSession();
}
