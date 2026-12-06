const path = require('path');
const { readFileSync } = require('node:fs');
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const swaggerUi = require('swagger-ui-express');
const { parse: parseYaml } = require('yaml');
const { createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { isIP } = require('node:net');
const { esClavePredecible, formatoCredencialReconocido, huella, protegerClave, verificarClave } = require('./credenciales');
const { configurarCorreo, enviarCorreoRecuperacion, enviarCodigoEliminacion, enviarCodigoRegistro, avisarCambioCorreo } = require('./correo-recuperacion');

const raizProyecto = path.resolve(__dirname, '..');
require('dotenv').config({ path: path.join(raizProyecto, '.env') });

const claveCodigos = process.env.VERIFICATION_CODE_SECRET;
if (claveCodigos !== undefined && !/^[a-f0-9]{64}$/i.test(claveCodigos)) {
  throw new Error('VERIFICATION_CODE_SECRET debe contener 64 caracteres hexadecimales.');
}

const app = express();
const enRender = process.env.RENDER === 'true' || Boolean(process.env.RENDER_EXTERNAL_URL);
if (enRender) app.set('trust proxy', 1);
const origenesPermitidos = new Set((process.env.CORS_ALLOWED_ORIGINS ?? '').split(',').map(origen => origen.trim()).filter(Boolean));
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer'
  });
  if (enRender) res.set('Strict-Transport-Security', 'max-age=31536000');
  next();
});
app.use((req, res, next) => {
  res.vary('Origin');
  next();
});
app.use(cors((req, callback) => {
  const origen = req.get('origin');
  const mismoOrigen = origen === `${req.protocol}://${req.get('host')}`;
  callback(null, { origin: Boolean(origen) && (mismoOrigen || origenesPermitidos.has(origen)) });
}));

const limitesPublicos = new Map([
  ['/api/usuarios', { maximo: 60, porOrigen: 20 }],
  ['/api/usuarios/solicitar-registro', { maximo: 30, porOrigen: 15 }],
  ['/api/usuarios/login', { maximo: 120, porOrigen: 70 }],
  ['/api/usuarios/recuperar-contrasena', { maximo: 60, porOrigen: 20 }],
  ['/api/usuarios/restablecer-contrasena', { maximo: 120, porOrigen: 60 }]
]);
app.use(async (req, res, next) => {
  const ruta = req.path.toLowerCase().replace(/\/$/, '');
  const limite = req.method === 'POST' && limitesPublicos.get(ruta);
  if (!limite) return next();
  const ahora = Date.now();
  const origen = isIP(req.ip) ? req.ip : req.socket.remoteAddress;
  const ventana = Math.floor(ahora / 60_000);
  const vence = (ventana + 1) * 60_000;
  const totalOrigen = await incrementarLimite(huella(`${ruta}:${origen}:${ventana}`), vence);
  if (totalOrigen > limite.porOrigen) {
    if (totalOrigen === limite.porOrigen + 1) registrarEventoSeguridad('limite_publico');
    return rechazarLimitePublico(res, vence, Date.now());
  }
  const totalGlobal = await incrementarLimite(huella(`global:${ruta}:${ventana}`), vence);
  if (totalGlobal > limite.maximo) return rechazarLimitePublico(res, vence, Date.now());
  next();
});

async function incrementarLimite(_id, vence) {
  const incremento = { $inc: { total: 1 }, $setOnInsert: { vence: new Date(vence) } };
  const actualizar = () => LimiteOrigen.findOneAndUpdate({ _id }, incremento, {
    upsert: true, returnDocument: 'after'
  }).lean();
  const registro = await actualizar().catch(error => {
    if (error.code === 11000) return actualizar();
    throw error;
  });
  return registro.total;
}

function rechazarLimitePublico(res, vence, ahora) {
  res.set({ 'Retry-After': String(Math.max(1, Math.ceil((vence - ahora) / 1000))), 'Cache-Control': 'no-store' });
  return res.status(429).json(responseFormat(false, 'El servicio está recibiendo demasiadas solicitudes. Inténtalo más tarde.'));
}
app.use(express.json());

app.use('/app', (req, res, next) => {
  res.set('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  next();
}, express.static(path.join(raizProyecto, 'frontend', 'dist')));

// Redirección automática de la raíz al Swagger
app.get('/', (req, res) => {
  res.redirect('/api-docs');
});

// Configuración de Swagger UI
// `customJs` inyecta el script que valida los IDs mientras se escriben (sin presionar "Execute")
const directorioSwagger = path.join(__dirname, 'swagger');
app.use('/swagger-assets', express.static(path.join(directorioSwagger, 'assets')));
const swaggerDocument = parseYaml(readFileSync(path.join(directorioSwagger, 'swagger.yaml'), 'utf8'));
app.use('/api-docs', (req, res, next) => {
  res.set('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https://nevera-inteligente-api.onrender.com http://localhost:3000; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
  next();
});
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument, {
  customJs: '/swagger-assets/validacion-tiempo-real.js',
  customCssUrl: '/swagger-assets/validacion-tiempo-real.css'
}));

// Conexión a MongoDB Atlas
mongoose.set('transactionAsyncLocalStorage', true);
const conexion = mongoose.connect(process.env.MONGO_URI);
conexion
  .then(() => console.log('Base de datos conectada exitosamente a MongoDB Atlas: nevera_inteligente'))
  .catch(() => console.error('No se pudo conectar a MongoDB.'));

// Estructura unificada de respuesta de la API (Single Return)
const responseFormat = (success, message, data = null) => ({
  success,
  message,
  data
});

const LimiteOrigen = mongoose.model('LimiteOrigen', new mongoose.Schema({
  _id: String,
  total: Number,
  vence: { type: Date, expires: 0 }
}, { collection: 'limites_origen', versionKey: false }));

const RegistroPendiente = mongoose.model('RegistroPendiente', new mongoose.Schema({
  _id: String,
  destino: String,
  solicitud: String,
  codigoHash: String,
  intentos: Number,
  reenviarDesde: Date,
  vence: { type: Date, expires: 0 }
}, { collection: 'registros_pendientes', versionKey: false }));

const ReenvioCodigo = mongoose.model('ReenvioCodigo', new mongoose.Schema({
  _id: String,
  nivel: Number,
  reenviarDesde: Date,
  vence: { type: Date, expires: 0 }
}, { collection: 'reenvios_codigos', versionKey: false }));

app.get('/api/salud', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (mongoose.connection.readyState === 1) {
    try {
      await mongoose.connection.db.command({ ping: 1 }, { timeoutMS: 1500 });
      return res.status(200).json(responseFormat(true, 'API y base de datos disponibles'));
    } catch {
      // Un ping fallido también indica que la aplicación no está lista.
    }
  }
  res.status(503).json(responseFormat(false, 'Base de datos no disponible'));
});

// ==========================================
// INTEGRIDAD REFERENCIAL (Llaves foráneas)
// ==========================================
// Las relaciones se derivan automáticamente de la opción `ref` de cada esquema,
// por lo que cualquier modelo nuevo con `ref` queda cubierto sin código adicional.

const MSG_NO_ENCONTRADO = 'El recurso con el ID proporcionado no fue encontrado';
const MSG_EN_USO = 'No se puede eliminar el registro porque está siendo utilizado en otros registros del sistema';

// Colecciones de auditoría: conservan snapshots aunque el registro original se elimine,
// por eso no bloquean la eliminación.
const MODELOS_SIN_RESTRICCION = new Set(['HistorialInventario']);

class ApiError extends Error {
  constructor(status, message, data = null) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

// Verifica que el valor tenga el formato del _id del modelo (evita CastError e inyección de operadores)
const idCompatible = (Model, id) => {
  if (typeof id !== 'string' && typeof id !== 'number') return false;
  const valor = String(id).trim();
  if (valor === '') return false;
  if (Model.schema.path('_id').instance === 'ObjectId') return /^[a-f\d]{24}$/i.test(valor);
  return true;
};

// Campos de un modelo que apuntan a otra colección: [{ campo, modeloRef }]
const camposReferencia = (Model) => {
  const campos = [];
  Model.schema.eachPath((ruta, tipo) => {
    if (ruta !== '_id' && tipo.options && tipo.options.ref) {
      campos.push({ campo: ruta, modeloRef: tipo.options.ref });
    }
  });
  return campos;
};

// Busca por _id y devuelve HTTP 200 con success:false cuando falta el recurso
const obtenerOFallar = async (Model, id, filtro = {}) => {
  const doc = idCompatible(Model, id) ? await Model.findOne({ ...filtro, _id: id }).lean() : null;
  if (!doc) {
    throw new ApiError(200, MSG_NO_ENCONTRADO, { recurso: Model.modelName, id });
  }
  return doc;
};

// Valida en tiempo real que cada ID foráneo recibido (body o query) exista en su colección
const validarReferencias = async (Model, datos = {}) => {
  for (const { campo, modeloRef } of camposReferencia(Model)) {
    const valor = datos[campo];
    if (valor === undefined || valor === null || valor === '') continue; // `required` lo valida Mongoose
    const ModeloRef = mongoose.model(modeloRef);
    const existe = idCompatible(ModeloRef, valor) && await ModeloRef.exists({ _id: valor });
    if (!existe) {
      throw new ApiError(200, MSG_NO_ENCONTRADO, { campo, valor, recurso: modeloRef });
    }
  }
};

// Busca en todas las colecciones los registros que referencian al _id; si hay alguno responde 409
const verificarSinReferencias = async (Model, id) => {
  const dependencias = [];
  for (const nombre of mongoose.modelNames()) {
    if (MODELOS_SIN_RESTRICCION.has(nombre)) continue;
    const Dependiente = mongoose.model(nombre);
    for (const { campo, modeloRef } of camposReferencia(Dependiente)) {
      if (modeloRef !== Model.modelName) continue;
      const registros = await Dependiente.countDocuments({ [campo]: id });
      if (registros > 0) {
        dependencias.push({ coleccion: Dependiente.collection.collectionName, campo, registros });
      }
    }
  }
  if (dependencias.length > 0) {
    throw new ApiError(409, MSG_EN_USO, { recurso: Model.modelName, id, dependencias });
  }
};

// Plugin global: protege toda eliminación por _id a nivel de modelo (no solo desde las rutas).
// Debe registrarse antes de compilar los modelos.
mongoose.plugin((schema) => {
  schema.pre(['findOneAndDelete', 'deleteOne'], { document: false, query: true }, async function () {
    const id = this.getFilter()._id;
    if (id !== undefined && id !== null && typeof id !== 'object') {
      await verificarSinReferencias(this.model, id);
    }
  });
  schema.pre('deleteMany', async function () {
    const ids = await this.model.find(this.getFilter()).distinct('_id');
    for (const id of ids) await verificarSinReferencias(this.model, id);
  });
});

// Elimina por _id: HTTP 200 con success:false si falta y 409 si hay dependencias
const eliminarPorId = async (Model, id, filtro = {}) => {
  await obtenerOFallar(Model, id, filtro);
  return Model.findOneAndDelete({ ...filtro, _id: id });
};

// ==========================================
// MODELOS DE MONGOOSE
// ==========================================

const Usuario = mongoose.model('Usuario', new mongoose.Schema({
  _id: { type: String, required: true },
  nombre: { type: String, required: true, unique: true },
  email: { type: String, required: true, unique: true },
  password_hash: { type: String, required: true, select: false },
  recuperacion_hash: { type: String, select: false, unique: true, sparse: true },
  recuperacion_codigo_hash: { type: String, select: false },
  recuperacion_codigo_intentos: { type: Number, select: false },
  recuperacion_vence: { type: Date, select: false },
  recuperacion_solicitada: { type: Date, select: false },
  recuperacion_pendiente: { type: String, select: false },
  eliminacion_codigo: { type: mongoose.Schema.Types.Mixed, select: false },
  eliminacion_pendiente: { type: mongoose.Schema.Types.Mixed, select: false },
  eliminacion_intentos: { type: Number, select: false },
  eliminacion_intentos_vence: { type: Date, select: false },
  revision_notificaciones: { type: Number, select: false },
  nombre_editable_desde: { type: Date, select: false }
}, { collection: 'usuarios', _id: false, versionKey: false }));

const IdUsuarioRetirado = mongoose.model('IdUsuarioRetirado', new mongoose.Schema({
  _id: { type: String, required: true }
}, { collection: 'usuarios_ids_retirados', _id: false, versionKey: false }));

const Sesion = mongoose.model('Sesion', new mongoose.Schema({
  _id: String,
  usuario: { type: String, required: true },
  credencial: { type: String, required: true },
  web: Boolean,
  actividad_hasta: { type: Date, required: true, expires: 0 },
  vence: { type: Date, required: true, expires: 0 }
}, { collection: 'sesiones', versionKey: false }));
Sesion.schema.index({ usuario: 1, credencial: 1, vence: -1, _id: 1 });

const IntentoIngreso = mongoose.model('IntentoIngreso', new mongoose.Schema({
  _id: String,
  intentos: Number,
  ventana: String,
  vence: { type: Date, expires: 0 },
}, { collection: 'intentos_ingreso', versionKey: false }));

const BloqueoMutaciones = mongoose.model('BloqueoMutaciones', new mongoose.Schema({
  _id: String,
  revision: Number
}, { collection: 'bloqueos_mutaciones', versionKey: false }));

const NEVERA_PREDETERMINADA = 'NEVERA-01';
const ESTADOS_INVENTARIO = ['EN_NEVERA', 'CONSUMIDO', 'DESPERDICIADO'];

const Categoria = mongoose.model('Categoria', new mongoose.Schema({
  _id: { type: String, required: true }
}, { collection: 'categorias', _id: false, versionKey: false }));

const UnidadMedida = mongoose.model('UnidadMedida', new mongoose.Schema({
  _id: { type: String, required: true },
  abreviatura: { type: String, required: true }
}, { collection: 'unidades_medida', _id: false, versionKey: false }));

const Marca = mongoose.model('Marca', new mongoose.Schema({
  _id: { type: String, required: true }
}, { collection: 'marcas', _id: false, versionKey: false }));

const Producto = mongoose.model('Producto', new mongoose.Schema({
  _id: { type: String, required: true },
  marca_nombre: { type: String, ref: 'Marca', required: true },
  categoria_nombre: { type: String, ref: 'Categoria', required: true },
  nombre: { type: String, required: true }
}, { collection: 'productos', _id: false, versionKey: false }));

const Inventario = mongoose.model('Inventario', new mongoose.Schema({
  user_nombre: { type: String, ref: 'Usuario', required: true },
  nevera_id: { type: String, required: true, default: NEVERA_PREDETERMINADA },
  producto_id: { type: String, ref: 'Producto' },
  producto_personal: String,
  ingrediente_personal: String,
  ingrediente_nombre: { type: String, ref: 'Ingrediente', default: null },
  unidad_medida_nombre: { type: String, ref: 'UnidadMedida', required: true },
  cantidad: { type: Number, required: true, min: 0, validate: Number.isFinite },
  fecha_vencimiento: { type: Date, default: null },
  estado: { type: String, enum: ESTADOS_INVENTARIO, default: 'EN_NEVERA' },
  version: { type: Number, default: 0 },
  alerta_vencimiento_generada: { type: Date, select: false }
}, { collection: 'inventario', versionKey: false }));
Inventario.schema.index({ user_nombre: 1, nevera_id: 1, producto_id: 1, estado: 1, unidad_medida_nombre: 1, fecha_vencimiento: 1 });
Inventario.schema.index({ estado: 1, fecha_vencimiento: 1 });

const HistorialInventario = mongoose.model('HistorialInventario', new mongoose.Schema({
  inventario_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Inventario' },
  snapshot_datos: { type: Object, default: null },
  accion: { type: String, enum: ['CREADO', 'ACTUALIZADO', 'ELIMINADO'], required: true },
  detalles: { type: String, required: true },
  entrada: Boolean,
  fecha: { type: Date, default: Date.now }
}, { collection: 'historial_inventario', versionKey: false }));
HistorialInventario.schema.index({ 'snapshot_datos.user_nombre': 1, fecha: -1 });
HistorialInventario.schema.index({ 'snapshot_datos.user_nombre': 1, 'snapshot_datos.ingrediente_nombre': 1, fecha: -1, _id: -1 });
HistorialInventario.schema.index({ 'snapshot_datos.user_nombre': 1, 'snapshot_datos.ingrediente_personal': 1, fecha: -1, _id: -1 });

const PatronPredictivo = mongoose.model('PatronPredictivo', new mongoose.Schema({
  _id: { type: String, required: true },
  user_nombre: { type: String, ref: 'Usuario', required: true },
  frecuencia_compra_dias: { type: Number, min: 1, max: 3650, validate: Number.isSafeInteger },
  probabilidad_desperdicio: { type: Number, min: 0, max: 1 }
}, { collection: 'patrones_predictivos', _id: false, versionKey: false }));

const Ingrediente = mongoose.model('Ingrediente', new mongoose.Schema({
  _id: { type: String, required: true }
}, { collection: 'ingredientes', _id: false, versionKey: false }));

const mealPrepSchema = new mongoose.Schema({
  patron_predictivo_id: { type: String, ref: 'PatronPredictivo', required: true, unique: true },
  ingrediente_nombre: { type: String, ref: 'Ingrediente' },
  ingrediente_personal: String,
  nombre_receta: { type: String, required: true }
}, { collection: 'meal_preps', versionKey: false });

mealPrepSchema.index({ ingrediente_nombre: 1 });
mealPrepSchema.index({ ingrediente_personal: 1 });
const MealPrep = mongoose.models.MealPrep || mongoose.model('MealPrep', mealPrepSchema);

const TIPOS_NOTIFICACION = ['VENCIMIENTO', 'STOCK_BAJO', 'SUGERENCIA'];
const Notificacion = mongoose.model('Notificacion', new mongoose.Schema({
  user_nombre: { type: String, ref: 'Usuario', required: true },
  mensaje: { type: String, required: true },
  tipo: { type: String, enum: TIPOS_NOTIFICACION, default: 'SUGERENCIA' },
  nevera_id: String,
  inventario_id: mongoose.Schema.Types.ObjectId,
  fecha_vencimiento: Date,
  desactualizada: { type: Boolean, default: false },
  leida: { type: Boolean, default: false },
  fecha: { type: Date, default: Date.now }
}, { collection: 'notificaciones', versionKey: false }));
Notificacion.schema.index({ user_nombre: 1, fecha: -1, _id: -1 });
Notificacion.schema.index({ user_nombre: 1, leida: 1, desactualizada: 1 });
Notificacion.schema.index({ user_nombre: 1, inventario_id: 1 });

const DURACION_SESION_MS = 24 * 60 * 60 * 1000;
const DURACION_SESION_WEB_MS = 30 * DURACION_SESION_MS;
const INACTIVIDAD_SESION_MS = 7 * 60 * 1000;
const LIMITE_INTENTOS_INGRESO = 5;
const hashIngresoFicticio = protegerClave(randomBytes(32).toString('hex'));
const BLOQUEO_INGRESO_MS = 5 * 60 * 1000;
const MENSAJE_SESION_ACTIVA = 'Esta cuenta ya tiene una sesión activa. Cierra esa sesión para iniciar otra.';
const CLAVE_SEGURA = /^(?=.*[a-z])(?=.*[A-Z])(?=.*[0-9])(?=.*[!@#$%^&*-])[A-Za-z0-9!@#$%^&*-]{8,128}$/;
const REQUISITOS_CLAVE = 'Usa entre 8 y 128 caracteres, con una minúscula, una mayúscula, un número y un símbolo de !@#$%^&-*. Usa solo esos caracteres y evita los espacios.';
function errorClaveNueva(clave) {
  if (typeof clave !== 'string' || !CLAVE_SEGURA.test(clave)) return REQUISITOS_CLAVE;
  if (esClavePredecible(clave)) return 'Esa contraseña es fácil de adivinar. Elige una combinación menos común.';
  return null;
}
const NOMBRE_COOKIE = 'nevera_session';
const ADMINISTRADORES_CATALOGO = new Set(
  (process.env.CATALOG_ADMIN_IDS ?? '').split(',').map(id => id.trim()).filter(Boolean)
);

function opcionesCookieSesion(req) {
  const local = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(req.hostname);
  return { httpOnly: true, secure: !local, sameSite: 'strict', path: '/api' };
}

function escribirCookieSesion(req, res, token, vence) {
  res.cookie(NOMBRE_COOKIE, token, { ...opcionesCookieSesion(req), expires: vence });
}

function exigirOrigenWeb(req) {
  const protocolo = opcionesCookieSesion(req).secure ? 'https' : 'http';
  const origen = `${protocolo}://${req.get('host')}`;
  const contexto = req.get('sec-fetch-site');
  if ((contexto && contexto !== 'same-origin') ||
      !URL.canParse(origen) || req.get('origin') !== new URL(origen).origin) {
    throw new ApiError(403, 'Abre la aplicación desde su dirección habitual e inténtalo de nuevo.');
  }
}

function tokenCookie(req) {
  const cookies = req.get('cookie') ?? '';
  for (const cookie of cookies.split(';')) {
    const coincidencia = /^nevera_session=([a-f0-9]{64})$/.exec(cookie.trim());
    if (coincidencia) return coincidencia[1];
  }
  return null;
}

let migracionSesiones;
function prepararInactividad() {
  if (!migracionSesiones) {
    const ahora = new Date();
    migracionSesiones = Sesion.updateMany(
      { actividad_hasta: { $exists: false }, vence: { $gt: ahora } },
      { $set: { actividad_hasta: new Date(ahora.getTime() + INACTIVIDAD_SESION_MS) } }
    ).exec().catch(error => {
      migracionSesiones = undefined;
      throw error;
    });
  }
  return migracionSesiones;
}

function filtroSesionVigente(ahora) {
  return { vence: { $gt: ahora }, actividad_hasta: { $gt: ahora } };
}

function buscarSesionActiva(usuario, credencial, ahora) {
  // Las cuentas que ya tenían varias sesiones conservan la que vence más tarde.
  return Sesion.findOne({ usuario, credencial, ...filtroSesionVigente(ahora) }).sort({ vence: -1, _id: 1 }).lean();
}

function extenderActividad(sesion, ahora, transcurridoMs = 0) {
  const fechas = { actividad_hasta: new Date(ahora.getTime() + INACTIVIDAD_SESION_MS - transcurridoMs) };
  return Sesion.findOneAndUpdate(
    { _id: sesion._id, ...filtroSesionVigente(ahora) },
    { $max: fechas },
    { returnDocument: 'after' }
  ).lean();
}

function tiempoRestanteSesion(sesion) {
  return Math.max(0, Math.min(sesion.vence.getTime(), sesion.actividad_hasta.getTime()) - Date.now());
}

function rechazarSesion(req, res) {
  if (req.sesionWeb) res.clearCookie(NOMBRE_COOKIE, opcionesCookieSesion(req));
  res.set('WWW-Authenticate', 'Bearer');
  throw new ApiError(401, 'Inicia sesión y proporciona un token válido');
}

async function autenticar(req, res, next) {
  res.set('Cache-Control', 'no-store');
  const autorizacion = req.get('authorization');
  const token = autorizacion === undefined ? tokenCookie(req) : /^Bearer ([a-f0-9]{64})$/i.exec(autorizacion)?.[1];
  req.sesionWeb = autorizacion === undefined && !!token;
  if (!token) rechazarSesion(req, res);
  if (req.sesionWeb && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) exigirOrigenWeb(req);
  await prepararInactividad();
  const ahora = new Date();
  const sesion = await Sesion.findOne({ _id: huella(token), ...filtroSesionVigente(ahora) }).lean();
  const [usuario, activa] = typeof sesion?.credencial === 'string' ? await Promise.all([
    Usuario.findById(sesion.usuario).select('+password_hash +revision_notificaciones +nombre_editable_desde').lean(),
    buscarSesionActiva(sesion.usuario, sesion.credencial, ahora)
  ]) : [];
  const credencialValida = formatoCredencialReconocido(usuario?.password_hash) && huella(usuario.password_hash) === sesion.credencial;
  if (!credencialValida || activa?._id !== sesion._id) rechazarSesion(req, res);

  req.usuarioId = usuario._id;
  req.usuario = usuario;
  req.sesion = activa;
  const operacionSesion = req.method === 'POST' && /^\/usuarios\/(?:actividad|logout)\/?$/i.test(req.path);
  if (!req.sesionWeb && activa.web !== true && !operacionSesion) {
    req.sesion = await extenderActividad(activa, new Date());
    if (!req.sesion) rechazarSesion(req, res);
  }
  next();
}

function exigirPropietario(usuarioId, solicitado) {
  if (solicitado !== undefined && solicitado !== usuarioId) {
    throw new ApiError(403, 'El usuario solicitado no corresponde a la sesión');
  }
}

async function filtroPropietario(Model, usuarioId) {
  switch (Model) {
    case Usuario: return { _id: usuarioId };
    case Inventario:
    case PatronPredictivo:
    case Notificacion: return { user_nombre: usuarioId };
    case HistorialInventario: return { 'snapshot_datos.user_nombre': usuarioId };
    case MealPrep:
      return { patron_predictivo_id: { $in: await PatronPredictivo.distinct('_id', { user_nombre: usuarioId }) } };
    default: return {};
  }
}

let bloqueoListo;
async function enTransaccion(operacion) {
  if (!bloqueoListo) {
    bloqueoListo = BloqueoMutaciones.updateOne(
      { _id: 'referencias' }, { $setOnInsert: { revision: 0 } }, { upsert: true }
    ).catch(error => {
      if (error.code === 11000) return;
      bloqueoListo = undefined;
      throw error;
    });
  }
  await bloqueoListo;
  return mongoose.connection.transaction(async () => {
    // Serializa las operaciones de integridad entre instancias de la API.
    await BloqueoMutaciones.updateOne({ _id: 'referencias' }, { $inc: { revision: 1 } });
    return operacion();
  });
}

function mutacion(metodo, ruta, handler) {
  app[metodo](ruta, async (req, res) => {
    const respuesta = await enTransaccion(() => handler(req));
    res.status(200).json(respuesta);
  });
}

function cuerpoConCampos(cuerpo, campos) {
  if (!cuerpo || typeof cuerpo !== 'object' || Array.isArray(cuerpo)) {
    throw new ApiError(400, 'Envía los campos requeridos en un objeto JSON.');
  }
  const faltantes = campos.filter(campo => cuerpo[campo] == null ||
    (typeof cuerpo[campo] === 'string' && !cuerpo[campo].trim()));
  if (faltantes.length) throw new ApiError(400, `Completa los campos ${faltantes.join(', ')}.`);
  return cuerpo;
}

function camposTextoCatalogo(cuerpo, campos) {
  const datos = cuerpoConCampos(cuerpo, campos);
  for (const campo of campos) {
    if (typeof datos[campo] !== 'string') throw new ApiError(400, `El campo ${campo} debe ser texto.`);
  }
  return Object.fromEntries(campos.map(campo => [campo, datos[campo]]));
}

function llaveIngreso(usuario) {
  return huella(`${usuario._id}:${usuario.password_hash}`);
}

function rechazarIngreso(res, hasta) {
  const segundos = Math.max(1, Math.ceil((hasta - Date.now()) / 1000));
  res.set('Retry-After', String(segundos));
  throw new ApiError(429, `Demasiados intentos. Inténtalo nuevamente en ${segundos} segundos.`);
}

async function reservarIntentoIngreso(llave, res) {
  const ahora = new Date();
  const nueva = { $lte: [{ $ifNull: ['$vence', new Date(0)] }, ahora] };
  const reserva = [{ $set: {
    ventana: { $cond: [nueva, randomUUID(), '$ventana'] },
    intentos: { $cond: [nueva, 1, { $min: [LIMITE_INTENTOS_INGRESO + 1, { $add: ['$intentos', 1] }] }] },
    vence: { $cond: [nueva, new Date(ahora.getTime() + BLOQUEO_INGRESO_MS), '$vence'] }
  } }];
  const guardar = () => IntentoIngreso.findOneAndUpdate({ _id: llave }, reserva, {
    upsert: true, returnDocument: 'after', updatePipeline: true
  }).lean();
  const intento = await guardar().catch(error => {
    if (error.code === 11000) return guardar();
    throw error;
  });
  if (intento.intentos > LIMITE_INTENTOS_INGRESO) rechazarIngreso(res, intento.vence);
  return intento;
}

// ==========================================
// VALIDACIÓN DE IDs EN TIEMPO REAL (usada por Swagger UI)
// ==========================================
// Nombre legible de cada modelo y su género gramatical para el mensaje "encontrado/a"
const ETIQUETAS = {
  Usuario: ['Usuario', 'o'],
  Categoria: ['Categoría', 'a'],
  UnidadMedida: ['Unidad de medida', 'a'],
  Marca: ['Marca', 'a'],
  Producto: ['Producto', 'o'],
  Inventario: ['Ítem de inventario', 'o'],
  HistorialInventario: ['Registro de historial', 'o'],
  PatronPredictivo: ['Patrón predictivo', 'o'],
  Ingrediente: ['Ingrediente', 'o'],
  MealPrep: ['Plan de comidas', 'o'],
  Notificacion: ['Notificación', 'a']
};

// Mapa derivado de los esquemas: colección → modelo y campo foráneo → colección
const mapaValidacion = () => {
  const colecciones = {};
  const campos = {};
  for (const nombre of Object.keys(ETIQUETAS)) {
    const Model = mongoose.model(nombre);
    colecciones[Model.collection.collectionName] = nombre;
  }
  for (const nombre of Object.keys(ETIQUETAS)) {
    for (const { campo, modeloRef } of camposReferencia(mongoose.model(nombre))) {
      campos[campo] = mongoose.model(modeloRef).collection.collectionName;
    }
  }
  return { colecciones, campos };
};

app.get('/api/validaciones/mapa', (req, res) => {
  res.status(200).json(responseFormat(true, 'Mapa de validación de IDs', mapaValidacion()));
});

// Comprueba si un ID existe sin ejecutar la operación real: GET /api/validaciones/usuarios/2
app.get('/api/validaciones/:coleccion/:id', async (req, res, next) => {
  try {
    const { coleccion, id } = req.params;
    const { colecciones } = mapaValidacion();
    if (!Object.hasOwn(colecciones, coleccion)) {
      throw new ApiError(400, `La colección '${coleccion}' no admite validación`);
    }
    const nombreModelo = colecciones[coleccion];
    const Model = mongoose.model(nombreModelo);
    const privado = [Usuario, Inventario, HistorialInventario, PatronPredictivo, MealPrep, Notificacion].includes(Model);
    let filtro = {};
    if (privado) {
      await autenticar(req, res, () => {});
      filtro = await filtroPropietario(Model, req.usuarioId);
    }
    const existe = idCompatible(Model, id) && (filtro._id === undefined || filtro._id === id)
      && !!(await Model.exists({ ...filtro, _id: id }));
    const [etiqueta, genero] = ETIQUETAS[nombreModelo] || [nombreModelo, 'o'];
    const mensaje = existe
      ? `ID válido - ${etiqueta} encontrad${genero}`
      : 'Error: El ID no existe en la base de datos';
    res.status(200).json(responseFormat(existe, mensaje, { existe, coleccion, recurso: nombreModelo, id }));
  } catch (error) {
    next(error);
  }
});

// ==========================================
// RUTAS DE LA API RESTful
// ==========================================

app.post('/api/usuarios/login', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { id, nombre, password, password_hash, sesion_web } = req.body ?? {};
  if (sesion_web === true) exigirOrigenWeb(req);
  const clave = password ?? password_hash;
  const filtro = idCompatible(Usuario, id) ? { _id: id }
    : typeof nombre === 'string' && nombre.trim() ? { nombre }
    : null;
  const usuario = filtro && typeof clave === 'string' && clave.length <= 1024
    ? await Usuario.findOne(filtro).select('+password_hash +nombre_editable_desde')
    : null;
  if (typeof clave !== 'string' || clave.length > 1024 || !filtro) throw new ApiError(401, 'Credenciales inválidas');
  const llaveIntento = usuario
    ? llaveIngreso(usuario)
    : huella(`ingreso-desconocido:${JSON.stringify(filtro)}`);
  const intento = await reservarIntentoIngreso(llaveIntento, res);
  const credencialReconocida = formatoCredencialReconocido(usuario?.password_hash);
  const resultado = await verificarClave(clave, credencialReconocida ? usuario.password_hash : await hashIngresoFicticio);
  if (!credencialReconocida || !resultado.valida) throw new ApiError(401, 'Credenciales inválidas');
  await IntentoIngreso.deleteOne({ _id: llaveIntento, ventana: intento.ventana });
  if (errorClaveNueva(clave)) {
    throw new ApiError(403, 'Restablece tu contraseña por correo para cumplir los requisitos actuales.');
  }

  const web = sesion_web === true;
  const tokenActual = web ? tokenCookie(req) : null;
  const credencialAnterior = huella(usuario.password_hash);
  const hashNuevo = resultado.anterior ? await protegerClave(clave) : null;
  await prepararInactividad();
  const { token, sesion } = await enTransaccion(async () => {
    const ahora = new Date();
    const usuarioVigente = await Usuario.exists({ _id: usuario._id, password_hash: usuario.password_hash });
    if (!usuarioVigente) throw new ApiError(401, 'Vuelve a iniciar sesión');
    const activa = await buscarSesionActiva(usuario._id, credencialAnterior, ahora);
    if (activa) {
      if (activa.web === true && tokenActual && huella(tokenActual) === activa._id) {
        return { token: tokenActual, sesion: await extenderActividad(activa, ahora) };
      }
      throw new ApiError(409, MENSAJE_SESION_ACTIVA);
    }
    if (hashNuevo) {
      await Usuario.updateOne({ _id: usuario._id, password_hash: usuario.password_hash },
        { $set: { password_hash: hashNuevo } });
    }
    // Una renovación que llegue tarde no debe reactivar una sesión anterior.
    await Sesion.deleteMany({ usuario: usuario._id });
    const nuevoToken = randomBytes(32).toString('hex');
    const duracion = web ? DURACION_SESION_WEB_MS : DURACION_SESION_MS;
    const nueva = await Sesion.create({
      _id: huella(nuevoToken), usuario: usuario._id,
      credencial: hashNuevo ? huella(hashNuevo) : credencialAnterior, web,
      vence: new Date(ahora.getTime() + duracion),
      actividad_hasta: new Date(ahora.getTime() + INACTIVIDAD_SESION_MS)
    });
    return { token: nuevoToken, sesion: nueva };
  });
  if (!sesion) throw new ApiError(401, 'Vuelve a iniciar sesión');
  registrarEventoSeguridad('inicio_sesion', usuario._id);
  const datos = { vence: sesion.vence, inactividad_restante_ms: tiempoRestanteSesion(sesion) };
  if (web) {
    escribirCookieSesion(req, res, token, sesion.vence);
    return res.status(200).json(responseFormat(true, 'Sesión iniciada', { perfil: perfilWeb(usuario), ...datos }));
  }
  res.status(200).json(responseFormat(true, 'Sesión iniciada', { token, ...datos }));
});

const RECUPERACION_DURACION_MS = 30 * 60 * 1000;
const RECUPERACION_ESPERA_MS = 2 * 60 * 1000;
const LIMITE_INTENTOS_CODIGO = 5;
const ESPERAS_REENVIO_MS = [2, 5, 15, 60].map(minutos => minutos * 60_000);
const DESCANSO_REENVIO_MS = 24 * 60 * 60_000;
const CAMPOS_RECUPERACION = {
  recuperacion_hash: 1, recuperacion_vence: 1, recuperacion_codigo_hash: 1,
  recuperacion_codigo_intentos: 1, recuperacion_pendiente: 1, eliminacion_codigo: 1, eliminacion_pendiente: 1
};
const correoValido = email => typeof email === 'string' && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

function firmarCodigo(configuracion, mensaje, versionada = Boolean(claveCodigos)) {
  const secreto = versionada ? Buffer.from(claveCodigos, 'hex')
    : configuracion.oauth?.refresh_token ?? configuracion.clave;
  const firma = createHmac('sha256', secreto).update(mensaje).digest('hex');
  return versionada ? 'v2:' + firma : firma;
}

function codigoCoincide(configuracion, guardado, mensaje) {
  if (typeof guardado !== 'string' || !/^(?:v2:)?[a-f0-9]{64}$/.test(guardado)) return false;
  const versionada = guardado.startsWith('v2:');
  if (versionada && !claveCodigos) return false;
  return timingSafeEqual(Buffer.from(guardado), Buffer.from(firmarCodigo(configuracion, mensaje, versionada)));
}

function generarCodigo(configuracion, firmaAnterior, prefijoAnterior) {
  let codigo;
  do {
    codigo = String(randomInt(1_000_000)).padStart(6, '0');
  } while (codigoCoincide(configuracion, firmaAnterior, prefijoAnterior + codigo));
  return codigo;
}

function normalizarCorreo(email) {
  const arroba = email.lastIndexOf('@');
  return email.slice(0, arroba + 1) + email.slice(arroba + 1).toLowerCase();
}

async function reservarReenvio(res, flujo, destino) {
  const ahora = new Date();
  const _id = huella(`${flujo}:${destino}`);
  const vigente = { $gt: ['$vence', ahora] };
  const cambios = [
    { $set: { nivel: { $cond: [vigente,
      { $min: [{ $add: ['$nivel', 1] }, ESPERAS_REENVIO_MS.length - 1] }, 0] } } },
    { $set: { reenviarDesde: { $add: [ahora, { $arrayElemAt: [ESPERAS_REENVIO_MS, '$nivel'] }] } } },
    { $set: { vence: { $add: ['$reenviarDesde', DESCANSO_REENVIO_MS] } } }
  ];
  const reservar = upsert => ReenvioCodigo.findOneAndUpdate(
    { _id, reenviarDesde: { $not: { $gt: ahora } } }, cambios,
    { upsert, updatePipeline: true, returnDocument: 'after' }
  ).lean();
  let reserva;
  try {
    reserva = await reservar(true);
  } catch (error) {
    if (error.code !== 11000) throw error;
    reserva = await reservar(false);
  }
  const desde = reserva?.reenviarDesde ?? (await ReenvioCodigo.findById(_id).lean())?.reenviarDesde;
  const segundos = Math.max(1, Math.ceil(((desde ?? ahora) - Date.now()) / 1000));
  res.set('Retry-After', String(segundos));
  if (!reserva) {
    const minutos = Math.ceil(segundos / 60);
    const espera = segundos < 60 ? `${segundos} segundos` : `${minutos} minutos`;
    throw new ApiError(429, `Ya solicitaste un código. Vuelve a intentarlo en ${espera}.`);
  }
}

function filtroCorreo(email) {
  const arroba = email.lastIndexOf('@');
  const local = escaparExpresionRegular(email.slice(0, arroba + 1));
  const dominio = escaparExpresionRegular(email.slice(arroba + 1));
  return { $regex: `^${local}(?i:${dominio})$` };
}

async function resolverCuentaCorreo(email) {
  const exacta = await Usuario.findOne({ email }).select('_id email').lean();
  if (exacta) return exacta;
  const candidatas = await Usuario.find({ email: filtroCorreo(email) }).select('_id email').limit(2).lean();
  return candidatas.length === 1 ? candidatas[0] : null;
}

async function enviarRecuperacion(email, configuracion) {
  const cuenta = await resolverCuentaCorreo(email);
  if (!cuenta) return;
  const token = randomBytes(32).toString('hex');
  const hash = huella(token);
  const ahora = Date.now();
  const usuario = await Usuario.findOneAndUpdate({
    _id: cuenta._id, email: cuenta.email,
    $or: [
      { recuperacion_solicitada: { $exists: false } },
      { recuperacion_solicitada: { $lte: new Date(ahora - RECUPERACION_ESPERA_MS) } }
    ]
  }, { $set: {
    recuperacion_pendiente: hash,
    recuperacion_solicitada: new Date(ahora)
  } }).select('email +recuperacion_codigo_hash +recuperacion_hash').lean();
  if (!usuario) return;

  const codigo = generarCodigo(configuracion, usuario.recuperacion_codigo_hash,
    `nevera-codigo-recuperacion:${usuario.recuperacion_hash}:`);
  const reserva = { _id: usuario._id, email: usuario.email, recuperacion_pendiente: hash };
  const retirarReserva = { recuperacion_pendiente: 1 };
  configuracion.enlace.hash = new URLSearchParams({ restablecer: token }).toString();
  try {
    await enviarCorreoRecuperacion(configuracion, usuario.email, configuracion.enlace.href, codigo);
  } catch (error) {
    await Usuario.updateOne(reserva, { $unset: retirarReserva });
    throw error;
  }

  // Mantiene el correo anterior vigente hasta la aceptación del nuevo.
  await Usuario.updateOne(reserva, {
    $set: {
      recuperacion_hash: hash,
      recuperacion_codigo_hash: firmarCodigo(configuracion, `nevera-codigo-recuperacion:${hash}:${codigo}`),
      recuperacion_codigo_intentos: 0,
      recuperacion_vence: new Date(Date.now() + RECUPERACION_DURACION_MS)
    },
    $unset: retirarReserva
  });
}

app.post('/api/usuarios/recuperar-contrasena', async (req, res) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
  if (!correoValido(email)) {
    throw new ApiError(400, 'Ingresa un correo electrónico válido.');
  }
  const configuracion = configurarCorreo();
  if (!configuracion) throw new ApiError(503, 'La recuperación por correo todavía no está disponible.');
  res.set('Cache-Control', 'no-store');
  await reservarReenvio(res, 'recuperacion', normalizarCorreo(email));
  const solicitud = randomUUID();
  void enviarRecuperacion(email, configuracion).catch(error => {
    const categoria = /^GMAIL_(?:TOKEN|ENVIO)_[1-5][0-9]{2}$/.test(error.code)
      ? error.code : 'correo_recuperacion';
    registrarErrorApi(solicitud, categoria, 500);
  });
  res.set({ 'Cache-Control': 'no-store', 'X-Request-Id': solicitud });
  res.status(202).json(responseFormat(true, 'Si el correo está registrado, recibirás un enlace y un código de recuperación.'));
});

app.post('/api/usuarios/restablecer-contrasena', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { token, codigo, password } = req.body ?? {};
  const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
  const porEnlace = token !== undefined;
  const mensaje = porEnlace ? 'El enlace venció o ya fue usado. Solicita uno nuevo.'
    : 'El código es incorrecto, venció o agotó sus intentos. Usa el enlace del correo o solicita uno nuevo.';
  if (porEnlace && codigo !== undefined) throw new ApiError(400, 'Usa el enlace o el código de recuperación.');
  if (porEnlace && (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token))) throw new ApiError(400, mensaje);
  if (!porEnlace && (!correoValido(email) || typeof codigo !== 'string' || !/^[0-9]{6}$/.test(codigo))) {
    throw new ApiError(400, 'Ingresa el correo de tu cuenta y el código de 6 dígitos.');
  }
  const errorClave = errorClaveNueva(password);
  if (errorClave) throw new ApiError(400, errorClave);

  const vigente = { recuperacion_vence: { $gt: new Date() } };
  const seleccion = '+password_hash +recuperacion_hash +recuperacion_codigo_hash';
  const configuracion = porEnlace ? null : configurarCorreo();
  if (!porEnlace && !configuracion) throw new ApiError(503, 'La recuperación por código no está disponible. Usa el enlace del correo.');
  const cuenta = porEnlace ? null : await resolverCuentaCorreo(email);
  if (!porEnlace && !cuenta) throw new ApiError(400, mensaje);
  const usuario = porEnlace
    ? await Usuario.findOne({ ...vigente, recuperacion_hash: huella(token) }).select(seleccion).lean()
    : await Usuario.findOneAndUpdate({
      ...vigente, _id: cuenta._id, email: cuenta.email, recuperacion_codigo_hash: { $type: 'string' },
      recuperacion_codigo_intentos: { $lt: LIMITE_INTENTOS_CODIGO }
    }, { $inc: { recuperacion_codigo_intentos: 1 } }).select(seleccion).lean();
  if (!usuario) throw new ApiError(400, mensaje);
  if (!porEnlace) {
    const reto = `nevera-codigo-recuperacion:${usuario.recuperacion_hash}:${codigo}`;
    if (!codigoCoincide(configuracion, usuario.recuperacion_codigo_hash, reto)) throw new ApiError(400, mensaje);
  }

  const passwordHash = await protegerClave(password);
  await mongoose.connection.transaction(async () => {
    const cambio = await Usuario.updateOne({
      _id: usuario._id,
      password_hash: usuario.password_hash,
      recuperacion_hash: usuario.recuperacion_hash,
      recuperacion_vence: { $gt: new Date() }
    }, { $set: { password_hash: passwordHash }, $unset: CAMPOS_RECUPERACION });
    if (!cambio.matchedCount) throw new ApiError(400, mensaje);
    await IntentoIngreso.deleteOne({ _id: llaveIngreso(usuario) });
  });

  registrarEventoSeguridad('contrasena_restablecida', usuario._id);
  res.status(200).json(responseFormat(true, 'Contraseña actualizada. Ya puedes iniciar sesión.'));
});

const REGISTRO_MINUTOS = 15;
const REGISTRO_REENVIO_MS = 2 * 60_000;
const MENSAJE_CODIGO_REGISTRO = 'El código es incorrecto, venció o agotó sus intentos. Solicita otro código si es necesario.';

app.post('/api/usuarios/solicitar-registro', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
  if (!correoValido(email)) throw new ApiError(400, 'Ingresa un correo electrónico válido.');
  const configuracion = configurarCorreo();
  if (!configuracion) throw new ApiError(503, 'La verificación de correo no está disponible en este momento.');
  await reservarReenvio(res, 'verificacion-correo', email.toLowerCase());

  const ahora = Date.now();
  const _id = huella(email.toLowerCase());
  const verificacion_id = randomBytes(32).toString('hex');
  const solicitud = huella(verificacion_id);
  const responder = () => res.status(202).json(responseFormat(true,
    'Si el correo está disponible, recibirás un código de verificación.', { verificacion_id }));
  const anterior = await RegistroPendiente.findById(_id).select('solicitud codigoHash').lean();
  const codigo = generarCodigo(configuracion, anterior?.codigoHash, `nevera-registro:${anterior?.solicitud}:`);
  try {
    await RegistroPendiente.updateOne({ _id, reenviarDesde: { $lte: new Date(ahora) } }, { $set: {
      destino: huella(normalizarCorreo(email)), solicitud, codigoHash: firmarCodigo(configuracion, `nevera-registro:${solicitud}:${codigo}`), intentos: 0,
      reenviarDesde: new Date(ahora + REGISTRO_REENVIO_MS),
      vence: new Date(ahora + REGISTRO_MINUTOS * 60_000)
    } }, { upsert: true });
  } catch (error) {
    if (error.code !== 11000) throw error;
    const pendiente = await RegistroPendiente.findById(_id).lean();
    const espera = Math.max(Number(res.get('Retry-After')),
      Math.ceil(((pendiente?.reenviarDesde ?? ahora) - Date.now()) / 1000));
    res.set('Retry-After', String(espera));
    throw new ApiError(429, 'Ya se solicitó un código para ese correo. Espera antes de pedir otro.');
  }

  void (async () => {
    if (await Usuario.exists({ email: filtroCorreo(email) })) return;
    await enviarCodigoRegistro(configuracion, email, codigo, REGISTRO_MINUTOS);
  })().catch(error => {
    const categoria = /^GMAIL_(?:TOKEN|ENVIO)_[1-5][0-9]{2}$/.test(error.code) ? error.code : 'correo_registro';
    registrarErrorApi(randomUUID(), categoria, 503);
  });
  return responder();
});

async function comprobarCorreoRegistro(email, verificacion, codigo) {
  if (typeof verificacion !== 'string' || !/^[a-f0-9]{64}$/.test(verificacion) ||
      typeof codigo !== 'string' || !/^[0-9]{6}$/.test(codigo)) {
    throw new ApiError(400, 'Solicita y escribe el código de verificación de tu correo.');
  }
  const configuracion = configurarCorreo();
  if (!configuracion) throw new ApiError(503, 'La verificación de correo no está disponible en este momento.');
  const solicitud = huella(verificacion);
  const destinos = [...new Set([huella(normalizarCorreo(email)), huella(email)])];
  const filtro = { _id: huella(email.toLowerCase()), destino: { $in: destinos }, solicitud };
  const pendiente = await RegistroPendiente.findOneAndUpdate(
    { ...filtro, vence: { $gt: new Date() }, intentos: { $lt: LIMITE_INTENTOS_CODIGO } },
    { $inc: { intentos: 1 } }
  ).lean();
  if (!pendiente || !codigoCoincide(configuracion, pendiente.codigoHash, `nevera-registro:${solicitud}:${codigo}`)) {
    throw new ApiError(400, MENSAJE_CODIGO_REGISTRO);
  }
  return { _id: pendiente._id, destino: pendiente.destino, solicitud };
}

app.use('/api', (req, res, next) => {
  const [, recurso, id] = req.path.toLowerCase().split('/');
  const privados = ['usuarios', 'inventario', 'historial_inventario', 'patrones_predictivos', 'meal_preps', 'notificaciones'];
  const catalogos = ['categorias', 'marcas', 'unidades_medida', 'productos', 'ingredientes'];
  const altaUsuario = recurso === 'usuarios' && !id && req.method === 'POST';
  const modificaCatalogo = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && catalogos.includes(recurso);
  if (altaUsuario || (!privados.includes(recurso) && !modificaCatalogo)) return next();
  return autenticar(req, res, () => {
    if (modificaCatalogo && !ADMINISTRADORES_CATALOGO.has(req.usuarioId)) {
      throw new ApiError(403, 'Solo los administradores pueden modificar el catálogo compartido.');
    }
    next();
  });
});

function usuarioPublico(usuario) {
  const { _id, nombre, email } = usuario;
  return { _id, nombre, email };
}

function perfilWeb(usuario) {
  return { ...perfilEditable(usuario), catalogo_admin: ADMINISTRADORES_CATALOGO.has(usuario._id) };
}

const ESPERA_CAMBIO_NOMBRE_MS = 30 * 24 * 60 * 60 * 1000;

function perfilEditable(usuario) {
  return { ...usuarioPublico(usuario), nombre_editable_desde: usuario.nombre_editable_desde ?? null };
}

function exigirNombreEditable(usuario, ahora) {
  if (usuario?.nombre_editable_desde > ahora) {
    throw new ApiError(409, 'Solo puedes cambiar el usuario una vez cada 30 días.', {
      nombre_editable_desde: usuario.nombre_editable_desde, nombre: usuario.nombre
    });
  }
}

app.get('/api/usuarios/me', (req, res) => {
  res.status(200).json({
    ...responseFormat(true, 'Perfil obtenido', perfilWeb(req.usuario)),
    inactividad_restante_ms: tiempoRestanteSesion(req.sesion)
  });
});

app.post('/api/usuarios/actividad', async (req, res) => {
  const { transcurrido_ms: transcurridoMs = 0 } = req.body ?? {};
  if (!Number.isSafeInteger(transcurridoMs) || transcurridoMs < 0 || transcurridoMs >= INACTIVIDAD_SESION_MS) {
    throw new ApiError(400, 'Envía el tiempo transcurrido desde la última interacción en milisegundos.');
  }
  const sesion = await extenderActividad(req.sesion, new Date(), transcurridoMs);
  if (!sesion) rechazarSesion(req, res);
  res.status(200).json(responseFormat(true, 'Actividad registrada', { inactividad_restante_ms: tiempoRestanteSesion(sesion) }));
});

app.post('/api/usuarios/logout', async (req, res) => {
  await enTransaccion(async () => {
    const credencial = huella(req.usuario.password_hash);
    const activa = await buscarSesionActiva(req.usuarioId, credencial, new Date());
    if (activa?._id === req.sesion._id) {
      await Sesion.deleteMany({ usuario: req.usuarioId, credencial });
    }
  });
  res.clearCookie(NOMBRE_COOKIE, opcionesCookieSesion(req));
  res.status(200).json(responseFormat(true, 'Sesión cerrada'));
});

async function idUsuarioRetirado(id) {
  return await IdUsuarioRetirado.exists({ _id: id })
    || await HistorialInventario.exists({ 'snapshot_datos.user_nombre': id });
}

async function generarIdUsuario() {
  for (let intento = 0; intento < 5; intento++) {
    const id = String(randomInt(100_000_000_000_000, 200_000_000_000_000));
    if (!ADMINISTRADORES_CATALOGO.has(id) && !await Usuario.exists({ _id: id }) && !await idUsuarioRetirado(id)) return id;
  }
  throw new ApiError(503, 'No se pudo asignar un ID. Intenta nuevamente.');
}

// 1. Usuarios
app.post('/api/usuarios', async (req, res, next) => {
  try {
    const { id, nombre: nombreEnviado, email: emailEnviado, password, password_hash, verificacion_id, codigo } = req.body ?? {};
    const nombre = typeof nombreEnviado === 'string' ? nombreEnviado.trim() : '';
    const email = typeof emailEnviado === 'string' ? emailEnviado.trim() : '';
    const clave = password ?? password_hash;
    const idManual = id === undefined ? null : String(id);

    if (idManual !== null && (!idCompatible(Usuario, id) || !/^\d+$/.test(idManual))) {
      return res.status(200).json(responseFormat(false, 'El ID del usuario debe ser un valor numérico.', null));
    }
    if (idManual !== null && ADMINISTRADORES_CATALOGO.has(idManual)) {
      throw new ApiError(403, 'Ese identificador está reservado. Puedes crear la cuenta con un ID automático.');
    }

    if (!nombre || !correoValido(email)) {
      return res.status(200).json(responseFormat(false, 'Ingresa el nombre de usuario y el correo electrónico.', null));
    }

    const errorClave = errorClaveNueva(clave);
    if (errorClave) return res.status(200).json(responseFormat(false, errorClave, null));

    const coincidencias = [{ nombre }, { email: filtroCorreo(email) }];
    if (idManual !== null) coincidencias.push({ _id: idManual });
    async function conflictoRegistro() {
      const usuarioExistente = await Usuario.exists({ $or: coincidencias });
      if (usuarioExistente) {
        return responseFormat(false, 'El ID, nombre de usuario o correo electrónico ya se encuentran registrados.');
      }

      // Los snapshots también reservan los IDs de cuentas eliminadas antes de este cambio.
      if (idManual !== null && await idUsuarioRetirado(idManual)) {
        return responseFormat(false, 'El ID pertenece a una cuenta anterior y no se puede reutilizar.');
      }
      return null;
    }

    const verificacion = await comprobarCorreoRegistro(email, verificacion_id, codigo);
    const passwordProtegida = await protegerClave(clave);
    const respuesta = await enTransaccion(async () => {
      const conflictoActual = await conflictoRegistro();
      if (conflictoActual) return conflictoActual;
      const consumir = await RegistroPendiente.deleteOne({ ...verificacion, vence: { $gt: new Date() } });
      if (!consumir.deletedCount) throw new ApiError(400, MENSAJE_CODIGO_REGISTRO);

      const idUsuario = idManual ?? await generarIdUsuario();
      const nuevoUsuario = await Usuario.create({ _id: idUsuario, nombre, email: normalizarCorreo(email), password_hash: passwordProtegida });
      return responseFormat(true, 'Usuario creado exitosamente', usuarioPublico(nuevoUsuario));
    });
    res.status(200).json(respuesta);
  } catch (error) {
    next(error);
  }
});

app.get('/api/usuarios', async (req, res, next) => {
  try {
    const busqueda = textoBusqueda(req.query.busqueda);
    const filtro = { _id: req.usuarioId };

    if (busqueda?.trim()) {
      const patron = escaparExpresionRegular(busqueda);
      filtro.$or = ['_id', 'nombre', 'email'].map(campo => ({ [campo]: { $regex: patron, $options: 'i' } }));
    }

    const usuarios = await Usuario.find(filtro);

    if (busqueda && usuarios.length === 0) {
      return res.status(200).json(responseFormat(false, `No se encontró ningún usuario que coincida con '${busqueda}'`, []));
    }

    res.status(200).json(responseFormat(true, 'Consulta de usuarios procesada exitosamente', usuarios));
  } catch (error) {
    next(error);
  }
});

app.get('/api/usuarios/:id', async (req, res, next) => {
  try {
    exigirPropietario(req.usuarioId, req.params.id);
    const usuario = await obtenerOFallar(Usuario, req.params.id);
    res.status(200).json(responseFormat(true, 'Usuario obtenido exitosamente', usuario));
  } catch (error) {
    next(error);
  }
});

app.put('/api/usuarios/:id', async (req, res, next) => {
  try {
    const usuarioId = req.params.id;
    const { nombre, email, password, password_hash, password_actual, verificacion_id, codigo } = req.body ?? {};
    const clave = password ?? password_hash;
    exigirPropietario(req.usuarioId, usuarioId);

    await obtenerOFallar(Usuario, usuarioId);

    if (nombre !== undefined && (typeof nombre !== 'string' || !nombre.trim())) {
      throw new ApiError(400, 'Ingresa un nombre de usuario válido.');
    }
    if (email !== undefined && !correoValido(typeof email === 'string' ? email.trim() : email)) {
      throw new ApiError(400, 'Ingresa un correo electrónico válido.');
    }

    const datosActualizados = {};
    const cambiaNombre = nombre !== undefined && nombre.trim() !== req.usuario.nombre;
    if (cambiaNombre) {
      exigirNombreEditable(req.usuario, new Date());
      datosActualizados.nombre = nombre.trim();
    }
    if (email !== undefined && normalizarCorreo(email.trim()) !== normalizarCorreo(req.usuario.email)) {
      datosActualizados.email = normalizarCorreo(email.trim());
    }
    const cambiaCredenciales = datosActualizados.email !== undefined || clave !== undefined;
    if (cambiaCredenciales) {
      const llave = huella(`reauth:${req.usuarioId}`);
      const intento = await reservarIntentoIngreso(llave, res);
      const actualValida = typeof password_actual === 'string' && password_actual.length <= 1024
        && (await verificarClave(password_actual, req.usuario.password_hash)).valida;
      if (actualValida) await IntentoIngreso.deleteOne({ _id: llave, ventana: intento.ventana });
      if (!actualValida) throw new ApiError(403, 'Confirma tu contraseña actual para guardar este cambio.');
    }

    const cambiaCorreo = datosActualizados.email !== undefined;
    const verificacion = cambiaCorreo
      ? await comprobarCorreoRegistro(email.trim(), verificacion_id, codigo)
      : null;

    if (datosActualizados.nombre !== undefined || datosActualizados.email !== undefined) {
      const conflicto = await Usuario.findOne({
        _id: { $ne: usuarioId },
        $or: [
          ...(datosActualizados.nombre !== undefined ? [{ nombre: datosActualizados.nombre }] : []),
          ...(datosActualizados.email !== undefined ? [{ email: datosActualizados.email }] : [])
        ]
      });
      if (conflicto) {
        return res.status(200).json(responseFormat(false, 'El nombre de usuario o el correo ya están en uso por otro registro.', null));
      }
    }

    if (clave !== undefined) {
      const errorClave = errorClaveNueva(clave);
      if (errorClave) return res.status(200).json(responseFormat(false, errorClave, null));
    }

    if (clave !== undefined) datosActualizados.password_hash = await protegerClave(clave);

    if (!Object.keys(datosActualizados).length) {
      return res.status(200).json(responseFormat(true, 'Perfil obtenido', perfilEditable(req.usuario)));
    }
    const cambios = { $set: datosActualizados };
    if (cambiaCredenciales) cambios.$unset = CAMPOS_RECUPERACION;
    const filtro = { _id: usuarioId };
    if (cambiaCredenciales) filtro.password_hash = req.usuario.password_hash;
    if (cambiaCorreo) filtro.email = req.usuario.email;
    const actualizar = async () => {
      const ahora = new Date();
      if (cambiaNombre) {
        filtro.$or = [{ nombre_editable_desde: null }, { nombre_editable_desde: { $lte: ahora } }];
        datosActualizados.nombre_editable_desde = new Date(ahora.getTime() + ESPERA_CAMBIO_NOMBRE_MS);
      }
      const usuario = await Usuario.findOneAndUpdate(filtro, cambios, { returnDocument: 'after', runValidators: true })
        .select('+nombre_editable_desde');
      if (!usuario) {
        if (cambiaNombre) {
          const vigente = await Usuario.findOne({ _id: usuarioId, password_hash: req.usuario.password_hash })
            .select('+nombre_editable_desde').lean();
          exigirNombreEditable(vigente, ahora);
        }
        throw new ApiError(401, 'La sesión cambió. Vuelve a iniciar sesión.');
      }
      return usuario;
    };
    const transaccion = cambiaCorreo ? enTransaccion : operacion => mongoose.connection.transaction(operacion);
    const usuarioActualizado = !cambiaCredenciales ? await actualizar() : await transaccion(async () => {
      if (verificacion) {
        if (await Usuario.exists({ _id: { $ne: usuarioId }, email: filtroCorreo(datosActualizados.email) })) {
          throw new ApiError(409, 'El correo ya está en uso.');
        }
        const consumido = await RegistroPendiente.deleteOne({ ...verificacion, vence: { $gt: new Date() } });
        if (!consumido.deletedCount) throw new ApiError(400, MENSAJE_CODIGO_REGISTRO);
      }
      const actualizado = await actualizar();
      if (clave !== undefined) await IntentoIngreso.deleteOne({ _id: llaveIngreso(req.usuario) });
      return actualizado;
    });
    if (cambiaCorreo) {
      const correo = configurarCorreo();
      if (correo) void avisarCambioCorreo(correo, req.usuario.email).catch(() => {
        registrarErrorApi(randomUUID(), 'aviso_cambio_correo', 500);
      });
    }
    if (req.sesionWeb && clave !== undefined) res.clearCookie(NOMBRE_COOKIE, opcionesCookieSesion(req));
    if (cambiaCredenciales) registrarEventoSeguridad('credenciales_actualizadas', usuarioId);
    res.status(200).json(responseFormat(true, 'Usuario actualizado exitosamente', perfilEditable(usuarioActualizado)));
  } catch (error) {
    next(error);
  }
});

function filtroCuentaParaEliminar(req) {
  const { _id, email, password_hash, nombre } = req.usuario;
  return { _id, email, password_hash, nombre };
}

app.post('/api/usuarios/:id/codigo-eliminacion', async (req, res) => {
  exigirPropietario(req.usuarioId, req.params.id);
  const configuracion = configurarCorreo();
  if (!configuracion) throw new ApiError(503, 'El envío de códigos todavía no está disponible.');
  await reservarReenvio(res, 'eliminacion', req.usuarioId);
  const ahora = Date.now();
  const nonce = randomUUID();
  const sesion = req.sesion._id;
  const filtro = filtroCuentaParaEliminar(req);
  const cuenta = await Usuario.findOneAndUpdate({
    ...filtro,
    'eliminacion_codigo.enviar_despues': { $not: { $gt: new Date(ahora) } },
    'eliminacion_pendiente.vence': { $not: { $gt: new Date(ahora) } }
  }, { $set: { eliminacion_pendiente: { nonce, vence: new Date(ahora + 60_000) } } })
    .select('+eliminacion_codigo').lean();
  if (!cuenta) throw new ApiError(429, 'Espera un minuto antes de solicitar otro código.');
  const anterior = cuenta.eliminacion_codigo;
  const codigo = generarCodigo(configuracion, anterior?.hash, `nevera-eliminacion:${anterior?.sesion}:${anterior?.nonce}:`);
  const reserva = { ...filtro, 'eliminacion_pendiente.nonce': nonce };
  try {
    await enviarCodigoEliminacion(configuracion, req.usuario.email, codigo);
  } catch {
    await Usuario.updateOne(reserva, { $unset: { eliminacion_pendiente: 1 } });
    throw new ApiError(503, 'No se pudo enviar el código. Inténtalo de nuevo.');
  }
  const enviado = Date.now();
  const activado = await Usuario.updateOne(reserva, {
    $set: { eliminacion_codigo: {
      nonce, sesion, hash: firmarCodigo(configuracion, `nevera-eliminacion:${sesion}:${nonce}:${codigo}`),
      vence: new Date(enviado + 300_000), enviar_despues: new Date(enviado + 60_000),
      intentos: 0, enviado: true
    } },
    $unset: { eliminacion_pendiente: 1 }
  });
  if (!activado.matchedCount) throw new ApiError(409, 'La cuenta cambió. Solicita otro código.');
  res.status(202).json(responseFormat(true, 'Enviamos el código al correo registrado.'));
});

app.delete('/api/usuarios/:id', async (req, res) => {
  exigirPropietario(req.usuarioId, req.params.id);
  const { nombre, acepta_borrado, password_actual, codigo } = req.body ?? {};
  if (acepta_borrado !== true || nombre !== req.usuario.nombre.replace(/\r\n?|\n/g, ' ')) {
    throw new ApiError(400, 'Escribe el nombre de la cuenta y acepta el borrado permanente.');
  }
  if ((password_actual === undefined) === (codigo === undefined)) {
    throw new ApiError(400, 'Confirma con tu contraseña actual o con el código de correo.');
  }
  const filtro = filtroCuentaParaEliminar(req);
  if (codigo !== undefined) {
    if (typeof codigo !== 'string' || !/^[0-9]{6}$/.test(codigo)) throw new ApiError(400, 'Ingresa un código de seis dígitos.');
    const configuracion = configurarCorreo();
    if (!configuracion) throw new ApiError(503, 'La confirmación por correo no está disponible.');
    const intento = await Usuario.findOneAndUpdate({
      ...filtro, 'eliminacion_codigo.sesion': req.sesion._id, 'eliminacion_codigo.enviado': true,
      'eliminacion_codigo.vence': { $gt: new Date() }, 'eliminacion_codigo.intentos': { $lt: 5 }
    }, { $inc: { 'eliminacion_codigo.intentos': 1 } }).select('+eliminacion_codigo').lean();
    const reto = intento?.eliminacion_codigo;
    if (!reto || !codigoCoincide(configuracion, reto.hash,
      `nevera-eliminacion:${req.sesion._id}:${reto.nonce}:${codigo}`)) {
      throw new ApiError(403, 'El código es incorrecto, venció o agotó sus intentos.');
    }
    filtro['eliminacion_codigo.nonce'] = reto.nonce;
    filtro['eliminacion_codigo.vence'] = { $gt: new Date() };
  } else {
    if (typeof password_actual !== 'string' || !password_actual || password_actual.length > 1024) {
      throw new ApiError(400, 'Ingresa tu contraseña actual.');
    }
    const ahora = new Date();
    const nueva = { $lte: [{ $ifNull: ['$eliminacion_intentos_vence', new Date(0)] }, ahora] };
    const intento = await Usuario.findOneAndUpdate(filtro, [{ $set: {
      eliminacion_intentos: { $cond: [nueva, 1, { $min: [6, { $add: ['$eliminacion_intentos', 1] }] }] },
      eliminacion_intentos_vence: { $cond: [nueva, new Date(ahora.getTime() + 300_000), '$eliminacion_intentos_vence'] }
    } }], { updatePipeline: true, returnDocument: 'after' }).select('+eliminacion_intentos').lean();
    if (!intento || intento.eliminacion_intentos > 5) throw new ApiError(429, 'Espera a que termine el límite de cinco minutos o usa el correo.');
    if (!(await verificarClave(password_actual, req.usuario.password_hash)).valida) {
      throw new ApiError(403, 'La contraseña actual es incorrecta.');
    }
    await Usuario.updateOne(filtro, { $unset: { eliminacion_intentos: 1, eliminacion_intentos_vence: 1 } });
  }
  const respuesta = await enTransaccion(async () => {
    if (!await Sesion.exists({ _id: req.sesion._id, ...filtroSesionVigente(new Date()) })) rechazarSesion(req, res);
    const propietario = { user_nombre: req.usuarioId };
    const planesPropios = await filtroPropietario(MealPrep, req.usuarioId);
    await MealPrep.deleteMany(planesPropios);
    await PatronPredictivo.deleteMany(propietario);
    await Notificacion.deleteMany(propietario);
    await Inventario.deleteMany(propietario);
    await HistorialInventario.deleteMany(await filtroPropietario(HistorialInventario, req.usuarioId));
    const usuarioEliminado = await eliminarPorId(Usuario, req.params.id, filtro);
    await IdUsuarioRetirado.updateOne({ _id: usuarioEliminado._id }, { $setOnInsert: { _id: usuarioEliminado._id } }, { upsert: true });
    await Sesion.deleteMany({ usuario: req.usuarioId });
    await IntentoIngreso.deleteOne({ _id: llaveIngreso(req.usuario) });
    return responseFormat(true, 'Usuario eliminado exitosamente', usuarioEliminado);
  });
  if (req.sesionWeb) res.clearCookie(NOMBRE_COOKIE, opcionesCookieSesion(req));
  registrarEventoSeguridad('cuenta_eliminada', req.usuarioId);
  res.status(200).json(respuesta);
});

// 2. Categorías
app.post('/api/categorias', async (req, res, next) => {
  try {
    const nuevaCategoria = new Categoria(camposTextoCatalogo(req.body, ['_id']));
    await nuevaCategoria.save();
    res.status(200).json(responseFormat(true, 'Categoría creada exitosamente', nuevaCategoria));
  } catch (error) {
    next(error);
  }
});

app.get('/api/categorias', async (req, res, next) => {
  try {
    const { datos, extras } = await consultarLista(Categoria, req.query, ['_id']);
    res.json({ ...responseFormat(true, 'Lista de categorías obtenida', datos), ...extras });
  } catch (error) {
    next(error);
  }
});

app.get('/api/categorias/:id', async (req, res, next) => {
  try {
    const categoria = await obtenerOFallar(Categoria, req.params.id);
    res.status(200).json(responseFormat(true, 'Categoría obtenida exitosamente', categoria));
  } catch (error) {
    next(error);
  }
});

mutacion('delete', '/api/categorias/:id', async req => {
  const categoriaEliminada = await eliminarPorId(Categoria, req.params.id);
  return responseFormat(true, 'Categoría eliminada exitosamente', categoriaEliminada);
});

// 3. Marcas
app.post('/api/marcas', async (req, res, next) => {
  try {
    const nuevaMarca = new Marca(camposTextoCatalogo(req.body, ['_id']));
    await nuevaMarca.save();
    res.status(200).json(responseFormat(true, 'Marca creada exitosamente', nuevaMarca));
  } catch (error) {
    next(error);
  }
});

app.get('/api/marcas', async (req, res, next) => {
  try {
    const { datos, extras } = await consultarLista(Marca, req.query, ['_id']);
    res.json({ ...responseFormat(true, 'Lista de marcas obtenida', datos), ...extras });
  } catch (error) {
    next(error);
  }
});

app.get('/api/marcas/:id', async (req, res, next) => {
  try {
    const marca = await obtenerOFallar(Marca, req.params.id);
    res.status(200).json(responseFormat(true, 'Marca obtenida exitosamente', marca));
  } catch (error) {
    next(error);
  }
});

mutacion('delete', '/api/marcas/:id', async req => {
  const marcaEliminada = await eliminarPorId(Marca, req.params.id);
  return responseFormat(true, 'Marca eliminada exitosamente', marcaEliminada);
});

// 4. Unidades de Medida
app.post('/api/unidades_medida', async (req, res, next) => {
  try {
    const nuevaUnidad = new UnidadMedida(camposTextoCatalogo(req.body, ['_id', 'abreviatura']));
    await nuevaUnidad.save();
    res.status(200).json(responseFormat(true, 'Unidad de medida creada exitosamente', nuevaUnidad));
  } catch (error) {
    next(error);
  }
});

app.get('/api/unidades_medida', async (req, res, next) => {
  try {
    const { datos, extras } = await consultarLista(UnidadMedida, req.query, ['_id']);
    res.json({ ...responseFormat(true, 'Lista de unidades de medida obtenida', datos), ...extras });
  } catch (error) {
    next(error);
  }
});

app.get('/api/unidades_medida/:id', async (req, res, next) => {
  try {
    const unidad = await obtenerOFallar(UnidadMedida, req.params.id);
    res.status(200).json(responseFormat(true, 'Unidad de medida obtenida exitosamente', unidad));
  } catch (error) {
    next(error);
  }
});

mutacion('delete', '/api/unidades_medida/:id', async req => {
  const unidadEliminada = await eliminarPorId(UnidadMedida, req.params.id);
  return responseFormat(true, 'Unidad de medida eliminada exitosamente', unidadEliminada);
});

// 5. Productos
mutacion('post', '/api/productos', async req => {
  const { _id, marca_nombre, categoria_nombre, nombre } = camposTextoCatalogo(req.body, ['_id', 'marca_nombre', 'categoria_nombre', 'nombre']);
  await validarReferencias(Producto, { marca_nombre, categoria_nombre });
  const nuevoProducto = new Producto({ _id, marca_nombre, categoria_nombre, nombre });
  await nuevoProducto.save();
  return responseFormat(true, 'Producto creado exitosamente', nuevoProducto);
});

app.get('/api/productos', async (req, res, next) => {
  try {
    const filtro = {};
    for (const campo of ['marca_nombre', 'categoria_nombre']) {
      const valor = req.query[campo];
      if (valor === undefined || valor === '') continue;
      if (typeof valor !== 'string' || !valor.trim()) throw new ApiError(400, 'El filtro de catálogo no es válido.');
      filtro[campo] = valor;
    }
    const { datos: productos, extras } = await consultarLista(Producto, req.query, ['nombre', '_id'], filtro);
    const [marcas, categorias] = productos.length ? await Promise.all([
      Marca.find({ _id: { $in: [...new Set(productos.map(producto => producto.marca_nombre))] } }).lean(),
      Categoria.find({ _id: { $in: [...new Set(productos.map(producto => producto.categoria_nombre))] } }).lean()
    ]) : [[], []];
    const marcasPorId = new Map(marcas.map(marca => [marca._id, marca]));
    const categoriasPorId = new Map(categorias.map(categoria => [categoria._id, categoria]));
    const productosCompletos = productos.map(producto => ({
      ...producto,
      marca_nombre: marcasPorId.get(producto.marca_nombre) ?? producto.marca_nombre,
      categoria_nombre: categoriasPorId.get(producto.categoria_nombre) ?? producto.categoria_nombre
    }));
    res.json({ ...responseFormat(true, 'Lista de productos obtenida', productosCompletos), ...extras });
  } catch (error) {
    next(error);
  }
});

app.get('/api/productos/:id', async (req, res, next) => {
  try {
    const producto = await obtenerOFallar(Producto, req.params.id);
    const marca = await Marca.findById(producto.marca_nombre).lean();
    const categoria = await Categoria.findById(producto.categoria_nombre).lean();
    producto.marca_nombre = marca || producto.marca_nombre;
    producto.categoria_nombre = categoria || producto.categoria_nombre;
    res.status(200).json(responseFormat(true, 'Producto obtenido exitosamente', producto));
  } catch (error) {
    next(error);
  }
});

mutacion('delete', '/api/productos/:id', async req => {
  const productoEliminado = await eliminarPorId(Producto, req.params.id);
  return responseFormat(true, 'Producto eliminado exitosamente', productoEliminado);
});

// 6. Inventario (Con acumulación inteligente si ya existe)
const FECHA_INVENTARIO = /^(\d{4}-(?:0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01]))T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i;
const HORA_COLOMBIA_MS = 5 * 60 * 60 * 1000;

function fechaInventario(valor, campo) {
  const partes = typeof valor === 'string' && FECHA_INVENTARIO.exec(valor);
  if (partes) {
    const [, diaCalendario, dia] = partes;
    const fecha = new Date(valor);
    if (new Date(`${diaCalendario}T00:00:00Z`).getUTCDate() === Number(dia) && Number.isFinite(fecha.getTime())) {
      return fecha;
    }
  }
  throw new ApiError(400, `Envía una fecha y hora válidas para ${campo}, con zona horaria.`);
}

function fechaAltaInventario(valor) {
  if (valor == null) return null;
  const fecha = fechaInventario(valor, 'fecha_vencimiento');
  const hoy = new Date(Date.now() - HORA_COLOMBIA_MS).toISOString().slice(0, 10);
  if (fecha < new Date(hoy + 'T00:00:00-05:00')) {
    throw new ApiError(400, 'El vencimiento debe ser de hoy en adelante, según la hora de Colombia.');
  }
  return fecha;
}

function cuerpoInventario(cuerpo) {
  if (!cuerpo || typeof cuerpo !== 'object' || Array.isArray(cuerpo)) {
    throw new ApiError(400, 'Envía un cuerpo JSON con los datos del lote.');
  }
  return cuerpo;
}

function exigirEstadoInventario(estado) {
  if (!ESTADOS_INVENTARIO.includes(estado)) throw new ApiError(400, 'Estado de inventario inválido.');
}

function presentarLote(lote) {
  const { alerta_vencimiento_generada, ...datos } = lote;
  return { ...datos, version: datos.version ?? 0 };
}

function identidadLote(lote) {
  const { user_nombre, nevera_id, producto_id, unidad_medida_nombre, estado } = lote;
  return {
    user_nombre, nevera_id, producto_id, unidad_medida_nombre, estado,
    producto_personal: lote.producto_personal ?? null,
    ingrediente_nombre: lote.ingrediente_nombre ?? null,
    ingrediente_personal: lote.ingrediente_personal ?? null,
    fecha_vencimiento: lote.fecha_vencimiento ?? null
  };
}

function opcionesPaginacion({ pagina, limite }) {
  const numero = Number(pagina ?? 1);
  const cantidad = Number(limite ?? 25);
  const salto = (numero - 1) * cantidad;
  if (Array.isArray(pagina) || Array.isArray(limite) ||
      !Number.isSafeInteger(numero) || numero < 1 || !Number.isInteger(cantidad) ||
      cantidad < 1 || cantidad > 100 || !Number.isSafeInteger(salto) || salto > 100_000) {
    throw new ApiError(400, 'La página debe ser positiva y el límite debe estar entre 1 y 100');
  }
  return { pagina: numero, limite: cantidad, salto };
}

function textoBusqueda(valor) {
  if (valor !== undefined && (typeof valor !== 'string' || valor.length > 100)) {
    throw new ApiError(400, 'Escribe una búsqueda de hasta 100 caracteres.');
  }
  return valor;
}

function escaparExpresionRegular(texto) {
  return texto.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function consultarLista(Modelo, query, campos, base = {}) {
  const filtro = { ...base };
  const busqueda = textoBusqueda(query.busqueda);
  if (busqueda?.trim()) {
    const texto = busqueda.trim().normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
    if (texto) {
      const letras = { a: '[aáàäâã]', e: '[eéèëê]', i: '[iíìïî]', o: '[oóòöôõ]', u: '[uúùüû]', n: '[nñ]' };
      const patron = [...texto].map(letra => letras[letra] ?? escaparExpresionRegular(letra)).join('');
      const regex = new RegExp(patron, 'i');
      filtro.$or = campos.map(campo => ({ [campo]: regex }));
    }
  }
  const paginacion = opcionesPaginacion(query);
  const consulta = Modelo.find(filtro).lean();
  const { pagina, limite, salto } = paginacion;
  const encontrados = await consulta.sort({ _id: 1 }).skip(salto).limit(limite + 1);
  return {
    datos: encontrados.slice(0, limite),
    extras: { paginacion: { pagina, limite, hay_siguiente: encontrados.length > limite } }
  };
}

function registrarHistorial(item, accion, detalles, entrada) {
  return HistorialInventario.create({
    inventario_id: item._id, snapshot_datos: presentarLote(item.toObject()), accion, detalles, entrada
  });
}

function nombrePersonal(valor) {
  if (valor == null || valor === '') return null;
  if (typeof valor !== 'string' || !valor.trim() || valor.length > 100 || /[\x00-\x1f\x7f]/.test(valor)) {
    throw new ApiError(400, 'Escribe un nombre personalizado válido de hasta 100 caracteres.');
  }
  return valor.trim().normalize('NFC');
}

function validarAlimentoLote(lote) {
  if (Boolean(lote.producto_id) === Boolean(lote.producto_personal) ||
      (lote.ingrediente_nombre && lote.ingrediente_personal)) {
    throw new ApiError(400, 'Elige un producto y, si quieres, un ingrediente. Usa una opción del catálogo o un nombre personalizado para cada uno.');
  }
}

app.get('/api/inventario/nombres-personales', async (req, res) => {
  const nombres = await HistorialInventario.aggregate([
    { $match: { 'snapshot_datos.user_nombre': req.usuarioId, $or: [
      { 'snapshot_datos.producto_personal': { $type: 'string' } },
      { 'snapshot_datos.ingrediente_personal': { $type: 'string' } }
    ] } },
    { $sort: { fecha: -1 } },
    { $limit: 500 },
    { $group: {
      _id: null,
      productos: { $addToSet: '$snapshot_datos.producto_personal' },
      ingredientes: { $addToSet: '$snapshot_datos.ingrediente_personal' }
    } }
  ]);
  const recientes = nombres[0];
  res.json(responseFormat(true, 'Nombres personales obtenidos', {
    productos: (recientes?.productos ?? []).filter(Boolean).sort(),
    ingredientes: (recientes?.ingredientes ?? []).filter(Boolean).sort()
  }));
});

mutacion('post', '/api/inventario', async req => {
  const cuerpo = cuerpoInventario(req.body);
  const {
    user_nombre, nevera_id = NEVERA_PREDETERMINADA, producto_id, unidad_medida_nombre,
    cantidad, fecha_vencimiento, ingrediente_nombre, estado = 'EN_NEVERA'
  } = cuerpo;
  exigirPropietario(req.usuarioId, user_nombre);
  const faltantes = ['unidad_medida_nombre', 'cantidad']
    .filter(campo => cuerpo[campo] == null || cuerpo[campo] === '');
  if (faltantes.length) throw new ApiError(400, `Completa estos campos del lote: ${faltantes.join(', ')}.`);
  exigirEstadoInventario(estado);
  const lote = {
    user_nombre: req.usuarioId,
    nevera_id,
    producto_id: producto_id === '' ? null : producto_id ?? null,
    producto_personal: nombrePersonal(cuerpo.producto_personal),
    ingrediente_personal: nombrePersonal(cuerpo.ingrediente_personal),
    ingrediente_nombre: ingrediente_nombre === '' ? null : ingrediente_nombre ?? null,
    unidad_medida_nombre,
    fecha_vencimiento: fechaAltaInventario(fecha_vencimiento),
    estado
  };
  validarAlimentoLote(lote);
  await validarReferencias(Inventario, lote);
  const entrada = new Inventario({ ...lote, cantidad });
  await entrada.validate();
  const itemInventario = await Inventario.findOne(identidadLote(entrada)).sort({ _id: 1 }).select('+alerta_vencimiento_generada');

  if (itemInventario) {
    itemInventario.cantidad += entrada.cantidad;
    itemInventario.version = (itemInventario.version ?? 0) + 1;
    await itemInventario.save();

    await registrarHistorial(itemInventario, 'ACTUALIZADO',
      `Se sumaron ${entrada.cantidad} unidades al lote de la nevera ${nevera_id}`, entrada.cantidad > 0);
    await revisarVencimientoGuardado(itemInventario);

    return responseFormat(true, 'El producto ya existía en la nevera; se actualizó la cantidad acumulada.', presentarLote(itemInventario.toObject()));
  }

  const nuevoItem = await entrada.save();
  await registrarHistorial(nuevoItem, 'CREADO', `Se agregó el alimento a la nevera ${nevera_id}`, entrada.cantidad > 0);
  await revisarVencimientoGuardado(nuevoItem);

  return responseFormat(true, 'Alimento agregado al inventario', presentarLote(nuevoItem.toObject()));
});

app.get('/api/inventario', async (req, res, next) => {
  try {
    const { user_nombre, nevera_id, estado, vence_desde, vence_hasta, orden, busqueda } = req.query;
    exigirPropietario(req.usuarioId, user_nombre);
    const filtro = { user_nombre: req.usuarioId };
    const criterio = textoBusqueda(busqueda);
    if (criterio?.trim()) {
      const texto = escaparExpresionRegular(criterio.trim());
      if (texto) {
        const patron = new RegExp(texto, 'i');
        filtro.$or = [
          { producto_personal: patron },
          { producto_id: { $in: await Producto.distinct('_id', { $or: [{ _id: patron }, { nombre: patron }] }) } }
        ];
      }
    }
    if (nevera_id !== undefined) {
      if (typeof nevera_id !== 'string' || !nevera_id.trim()) throw new ApiError(400, 'Envía una nevera válida');
      filtro.nevera_id = nevera_id;
    }
    if (estado !== undefined) {
      exigirEstadoInventario(estado);
      filtro.estado = estado;
    }
    if (vence_desde !== undefined || vence_hasta !== undefined) {
      filtro.fecha_vencimiento = {};
      if (vence_desde !== undefined) filtro.fecha_vencimiento.$gte = fechaInventario(vence_desde, 'vence_desde');
      if (vence_hasta !== undefined) filtro.fecha_vencimiento.$lte = fechaInventario(vence_hasta, 'vence_hasta');
      if (filtro.fecha_vencimiento.$gte > filtro.fecha_vencimiento.$lte) {
        throw new ApiError(400, 'El inicio del rango debe ser anterior a su fin');
      }
    }
    if (orden !== undefined && orden !== 'vencimiento') throw new ApiError(400, 'Orden inválido');
    let consulta;
    if (orden === 'vencimiento') {
      consulta = Inventario.aggregate([
        { $match: filtro },
        { $set: { sin_vencimiento: { $eq: [{ $ifNull: ['$fecha_vencimiento', null] }, null] } } },
        { $sort: { sin_vencimiento: 1, fecha_vencimiento: 1, _id: 1 } },
        { $unset: ['sin_vencimiento', 'alerta_vencimiento_generada'] }
      ]);
    } else {
      consulta = Inventario.find(filtro).sort({ _id: 1 }).lean();
    }
    const paginacion = opcionesPaginacion(req.query);
    const { pagina, limite, salto } = paginacion;
    const inventarios = await consulta.skip(salto).limit(limite + 1);
    res.json({
      ...responseFormat(true, 'Lista de inventario obtenida', inventarios.slice(0, limite).map(presentarLote)),
      paginacion: { pagina, limite, hay_siguiente: inventarios.length > limite }
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/inventario/resumen', async (req, res) => {
  const ahora = new Date();
  const limite = new Date(ahora.getTime() + 72 * HORA_MS);
  const fecha = '$fecha_vencimiento';
  const tieneFecha = { $eq: [{ $type: fecha }, 'date'] };
  const vencido = { $and: [tieneFecha, { $lt: [fecha, ahora] }] };
  const proximo = { $and: [tieneFecha, { $gte: [fecha, ahora] }, { $lte: [fecha, limite] }] };
  const [{ conteos, vencimientos }] = await Inventario.aggregate([
    { $match: { user_nombre: req.usuarioId, estado: 'EN_NEVERA', cantidad: { $gt: 0 } } },
    { $project: { producto_id: 1, producto_personal: 1, nevera_id: 1, fecha_vencimiento: 1 } },
    { $facet: {
      conteos: [{ $group: {
        _id: null,
        total: { $sum: 1 },
        vencidos: { $sum: { $cond: [vencido, 1, 0] } },
        proximos: { $sum: { $cond: [proximo, 1, 0] } }
      } }, { $unset: '_id' }],
      vencimientos: [
        { $match: { $expr: { $and: [tieneFecha, { $lte: [fecha, limite] }] } } },
        { $sort: { fecha_vencimiento: 1, _id: 1 } },
        { $limit: 8 },
        { $lookup: { from: Producto.collection.collectionName, localField: 'producto_id', foreignField: '_id', as: 'producto' } },
        { $project: {
          nevera_id: 1,
          fecha_vencimiento: 1,
          vencido,
          producto_nombre: { $ifNull: ['$producto_personal', { $arrayElemAt: ['$producto.nombre', 0] }, '$producto_id'] }
        } }
      ]
    } }
  ]);
  const totales = conteos[0] ?? { total: 0, vencidos: 0, proximos: 0 };
  res.json(responseFormat(true, 'Resumen de inventario obtenido', { ...totales, vencimientos }));
});

app.get('/api/inventario/:itemId', async (req, res, next) => {
  try {
    const item = await obtenerOFallar(Inventario, req.params.itemId, { user_nombre: req.usuarioId });
    res.status(200).json(responseFormat(true, 'Detalle del alimento obtenido', presentarLote(item)));
  } catch (error) {
    next(error);
  }
});

mutacion('put', '/api/inventario/:itemId', async req => {
  const cuerpo = cuerpoInventario(req.body);
  exigirPropietario(req.usuarioId, cuerpo.user_nombre);
  const campos = ['nevera_id', 'producto_id', 'unidad_medida_nombre', 'cantidad', 'fecha_vencimiento', 'estado', 'ingrediente_nombre', 'producto_personal', 'ingrediente_personal'];
  const cambios = Object.fromEntries(campos.filter(campo => Object.hasOwn(cuerpo, campo))
    .map(campo => [campo, cuerpo[campo]]));
  if (!Object.keys(cambios).length) throw new ApiError(400, 'Envía al menos un campo del lote para actualizar.');
  if (Object.hasOwn(cambios, 'estado')) exigirEstadoInventario(cambios.estado);
  if (cuerpo.version !== undefined && (!Number.isSafeInteger(cuerpo.version) || cuerpo.version < 0)) {
    throw new ApiError(400, 'La versión del lote debe ser un entero no negativo.');
  }
  if (cambios.fecha_vencimiento != null) {
    cambios.fecha_vencimiento = fechaInventario(cambios.fecha_vencimiento, 'fecha_vencimiento');
  }
  if (cambios.ingrediente_nombre === '') cambios.ingrediente_nombre = null;
  const filtro = { user_nombre: req.usuarioId };
  const anterior = await obtenerOFallar(Inventario, req.params.itemId, filtro);
  const version = anterior.version ?? 0;
  if (cuerpo.version !== undefined && cuerpo.version !== version) {
    throw new ApiError(409, 'El lote cambió desde que lo consultaste. Recárgalo antes de volver a editar.', {
      conflicto: 'VERSION', inventario_id: anterior._id
    });
  }
  for (const campo of ['producto_personal', 'ingrediente_personal']) {
    if (Object.hasOwn(cambios, campo)) cambios[campo] = nombrePersonal(cambios[campo]);
  }
  for (const campo of ['producto_id', 'ingrediente_nombre']) {
    if (cambios[campo] === '') cambios[campo] = null;
  }
  validarAlimentoLote({ ...anterior, ...cambios });
  await validarReferencias(Inventario, cambios);

  const guardado = await Inventario.findOneAndUpdate(
    { ...filtro, _id: req.params.itemId }, { $set: { ...cambios, version: version + 1 } },
    { returnDocument: 'after', runValidators: true }
  ).select('+alerta_vencimiento_generada').lean();
  // La transacción revierte la edición si el lote pasa a coincidir con otro.
  const identidad = identidadLote(guardado);
  if (!isDeepStrictEqual(identidad, identidadLote(anterior))) {
    const existente = await Inventario.findOne({ ...identidad, _id: { $ne: guardado._id } })
      .sort({ _id: 1 }).select('_id').lean();
    if (existente) {
      throw new ApiError(409, 'Ya existe un lote con esos datos. Puedes ajustar la cantidad en el lote existente.', {
        inventario_id: existente._id
      });
    }
  }

  if (anterior.fecha_vencimiento?.getTime() !== guardado.fecha_vencimiento?.getTime()
      || anterior.nevera_id !== guardado.nevera_id || anterior.producto_id !== guardado.producto_id || anterior.producto_personal !== guardado.producto_personal
      || anterior.estado !== guardado.estado || (anterior.cantidad > 0) !== (guardado.cantidad > 0)) {
    if (guardado.alerta_vencimiento_generada !== undefined) {
      await Inventario.updateOne({ ...filtro, _id: guardado._id }, { $unset: { alerta_vencimiento_generada: 1 } });
      delete guardado.alerta_vencimiento_generada;
    }
    await desactualizarAvisos(req.usuarioId, { inventario_id: guardado._id, tipo: 'VENCIMIENTO' });
  }

  const itemActualizado = Inventario.hydrate(guardado);
  await registrarHistorial(itemActualizado, 'ACTUALIZADO',
    `Se actualizó el alimento de la nevera ${itemActualizado.nevera_id}`);

  await revisarVencimientoGuardado(guardado);

  return responseFormat(true, 'Alimento actualizado exitosamente', presentarLote(itemActualizado.toObject()));
});

mutacion('delete', '/api/inventario/:itemId', async req => {
  const itemEliminado = await eliminarPorId(Inventario, req.params.itemId, { user_nombre: req.usuarioId });

  await desactualizarAvisos(req.usuarioId, { inventario_id: itemEliminado._id });
  await registrarHistorial(itemEliminado, 'ELIMINADO', 'Se eliminó físicamente el alimento del inventario');

  return responseFormat(true, 'Alimento eliminado exitosamente', presentarLote(itemEliminado.toObject()));
});

// 7. Historial de Inventario
app.get('/api/historial_inventario', async (req, res, next) => {
  try {
    const filtro = await filtroPropietario(HistorialInventario, req.usuarioId);
    const consulta = HistorialInventario.find(filtro).sort({ fecha: -1, _id: -1 }).lean();
    const paginacion = opcionesPaginacion(req.query);
    consulta.skip(paginacion.salto).limit(paginacion.limite);
    const historial = await consulta;
    res.status(200).json(responseFormat(true, 'Historial de inventario obtenido', historial));
  } catch (error) {
    next(error);
  }
});

app.get('/api/historial_inventario/:id', async (req, res, next) => {
  try {
    const registro = await obtenerOFallar(HistorialInventario, req.params.id,
      await filtroPropietario(HistorialInventario, req.usuarioId));
    res.status(200).json(responseFormat(true, 'Registro de historial obtenido', registro));
  } catch (error) {
    next(error);
  }
});

// 8. Patrones Predictivos
mutacion('post', '/api/patrones_predictivos', async req => {
  const { _id, user_nombre, frecuencia_compra_dias, probabilidad_desperdicio } = cuerpoConCampos(req.body, ['_id']);
  exigirPropietario(req.usuarioId, user_nombre);
  await validarReferencias(PatronPredictivo, { user_nombre: req.usuarioId });
  const metricas = validarMetricasPatron({ frecuencia_compra_dias, probabilidad_desperdicio });
  const nuevoPatron = new PatronPredictivo({ _id, user_nombre: req.usuarioId, ...metricas });
  await nuevoPatron.save();
  return responseFormat(true, 'Patrón predictivo creado exitosamente', nuevoPatron);
});

app.get('/api/patrones_predictivos', async (req, res, next) => {
  try {
    exigirPropietario(req.usuarioId, req.query.user_nombre);
    const filtro = { user_nombre: req.usuarioId };
    const { datos, extras } = await consultarLista(PatronPredictivo, req.query, ['_id'], filtro);
    res.status(200).json({ ...responseFormat(true, 'Patrones predictivos obtenidos', datos), ...extras });
  } catch (error) {
    next(error);
  }
});

app.get('/api/patrones_predictivos/:id', async (req, res, next) => {
  try {
    const patron = await obtenerOFallar(PatronPredictivo, req.params.id, { user_nombre: req.usuarioId });
    res.status(200).json(responseFormat(true, 'Patrón predictivo obtenido', patron));
  } catch (error) {
    next(error);
  }
});

// Bloqueada (409) si algún plan de comidas usa este patrón
mutacion('delete', '/api/patrones_predictivos/:id', async req => {
  const patronEliminado = await eliminarPorId(PatronPredictivo, req.params.id, { user_nombre: req.usuarioId });
  return responseFormat(true, 'Patrón predictivo eliminado exitosamente', patronEliminado);
});

// 9. Ingredientes
app.post('/api/ingredientes', async (req, res, next) => {
  try {
    const nuevoIngrediente = new Ingrediente(camposTextoCatalogo(req.body, ['_id']));
    await nuevoIngrediente.save();
    res.status(200).json(responseFormat(true, 'Ingrediente creado exitosamente', nuevoIngrediente));
  } catch (error) {
    next(error);
  }
});

app.get('/api/ingredientes', async (req, res, next) => {
  try {
    const { datos, extras } = await consultarLista(Ingrediente, req.query, ['_id']);
    res.json({ ...responseFormat(true, 'Lista de ingredientes obtenida', datos), ...extras });
  } catch (error) {
    next(error);
  }
});

app.get('/api/ingredientes/:id', async (req, res, next) => {
  try {
    const ingrediente = await obtenerOFallar(Ingrediente, req.params.id);
    res.status(200).json(responseFormat(true, 'Ingrediente obtenido exitosamente', ingrediente));
  } catch (error) {
    next(error);
  }
});

mutacion('delete', '/api/ingredientes/:id', async req => {
  const ingredienteEliminado = await eliminarPorId(Ingrediente, req.params.id);
  return responseFormat(true, 'Ingrediente eliminado exitosamente', ingredienteEliminado);
});

const DIA_MS = 86_400_000;
const ZONA_COLOMBIA_MS = 5 * 3_600_000;

function validarMetricasPatron({ frecuencia_compra_dias: frecuencia, probabilidad_desperdicio: riesgo }) {
  if (frecuencia != null && (!Number.isSafeInteger(frecuencia) || frecuencia < 1 || frecuencia > 3650)) {
    throw new ApiError(400, 'La frecuencia debe ser un entero entre 1 y 3650 días.');
  }
  if (riesgo != null && (!Number.isFinite(riesgo) || riesgo < 0 || riesgo > 1)) {
    throw new ApiError(400, 'La probabilidad debe ser un número entre 0 y 1.');
  }
  return { frecuencia_compra_dias: frecuencia ?? undefined, probabilidad_desperdicio: riesgo ?? undefined };
}

async function estimarPatron(usuarioId, ingrediente, personal) {
  const campo = personal ? 'snapshot_datos.ingrediente_personal' : 'snapshot_datos.ingrediente_nombre';
  const historial = await HistorialInventario.find({
    'snapshot_datos.user_nombre': usuarioId,
    [campo]: personal ?? ingrediente,
    fecha: { $gte: new Date(Date.now() - 365 * DIA_MS) }
  }).sort({ fecha: -1, _id: -1 }).limit(1000).maxTimeMS(3500)
    .select('fecha accion entrada inventario_id snapshot_datos.estado snapshot_datos.cantidad').lean();

  const diasCompra = new Set();
  const estadosFinales = new Map();
  for (const registro of historial) {
    const { estado, cantidad } = registro.snapshot_datos ?? {};
    if (registro.entrada === true || (registro.entrada === undefined && registro.accion === 'CREADO' && cantidad > 0)) {
      diasCompra.add(Math.floor((registro.fecha.getTime() - ZONA_COLOMBIA_MS) / DIA_MS));
    }
    if (registro.inventario_id) {
      const id = String(registro.inventario_id);
      if (!estadosFinales.has(id)) estadosFinales.set(id, estado);
    }
  }

  const dias = [...diasCompra].sort((a, b) => a - b);
  const intervalos = dias.slice(1).map((dia, index) => dia - dias[index]).sort((a, b) => a - b);
  const mitad = Math.floor(intervalos.length / 2);
  const frecuencia = intervalos.length
    ? Math.round((intervalos[mitad] + intervalos[Math.floor((intervalos.length - 1) / 2)]) / 2)
    : null;
  const finalizados = [...estadosFinales.values()].filter(estado => estado === 'CONSUMIDO' || estado === 'DESPERDICIADO');
  const desperdiciados = finalizados.filter(estado => estado === 'DESPERDICIADO').length;
  return {
    frecuencia_compra_dias: frecuencia,
    probabilidad_desperdicio: finalizados.length >= 3 ? desperdiciados / finalizados.length : null,
    dias_con_entradas: dias.length,
    lotes_finalizados: finalizados.length,
    lotes_desperdiciados: desperdiciados
  };
}

app.get('/api/meal_preps/estimacion', async (req, res) => {
  const ingrediente = req.query.ingrediente_nombre;
  const personal = nombrePersonal(req.query.ingrediente_personal);
  if ((ingrediente !== undefined && (typeof ingrediente !== 'string' || !ingrediente.trim() || ingrediente.length > 100)) ||
      Boolean(ingrediente) === Boolean(personal)) {
    throw new ApiError(400, 'Selecciona un ingrediente para calcular el patrón.');
  }
  await validarReferencias(MealPrep, { ingrediente_nombre: ingrediente });
  const estimacion = await estimarPatron(req.usuarioId, ingrediente, personal);
  res.json(responseFormat(true, 'Estimación obtenida', estimacion));
});

// 10. Meal Preps
async function datosPlan(body, usuarioId, anterior) {
  const { patron, patron_predictivo_id, ingrediente_nombre, nombre_receta, patron_automatico } = body ?? {};
  if (patron_automatico !== undefined && typeof patron_automatico !== 'boolean') {
    throw new ApiError(400, 'Indica si el patrón debe calcularse automáticamente.');
  }
  if (patron_automatico && (patron !== undefined || patron_predictivo_id !== undefined)) {
    throw new ApiError(400, 'El cálculo automático usa los datos del ingrediente seleccionado.');
  }
  const nombre = nombre_receta ?? anterior?.nombre_receta;
  const cambiaIngrediente = Object.hasOwn(body ?? {}, 'ingrediente_nombre') || Object.hasOwn(body ?? {}, 'ingrediente_personal');
  const ingrediente = cambiaIngrediente ? ingrediente_nombre || null : anterior?.ingrediente_nombre ?? null;
  const personal = cambiaIngrediente ? nombrePersonal(body.ingrediente_personal) : anterior?.ingrediente_personal ?? null;
  if (typeof nombre !== 'string' || !nombre.trim() || Boolean(ingrediente) === Boolean(personal)) {
    throw new ApiError(400, 'Ingresa el nombre del plan y elige un ingrediente.');
  }
  if (nombre_receta !== undefined && nombre.trim().length > 120) {
    throw new ApiError(400, 'El nombre del plan admite hasta 120 caracteres.');
  }
  await validarReferencias(MealPrep, { ingrediente_nombre: ingrediente });

  let patronId = patron_predictivo_id ?? anterior?.patron_predictivo_id;
  if (patron_automatico) {
    const metricas = validarMetricasPatron(await estimarPatron(usuarioId, ingrediente, personal));
    if (patronId) {
      const patronActual = await PatronPredictivo.findOne({ _id: patronId, user_nombre: usuarioId });
      if (!patronActual) throw new ApiError(200, MSG_NO_ENCONTRADO);
      patronActual.set(metricas);
      await patronActual.save();
    } else {
      const nuevo = await PatronPredictivo.create({ _id: `PATRON-${randomUUID()}`, user_nombre: usuarioId, ...metricas });
      patronId = nuevo._id;
    }
  } else if (patron !== undefined) {
    if (!patron || typeof patron !== 'object' || Array.isArray(patron) || patron_predictivo_id != null) {
      throw new ApiError(400, 'Elige un patrón existente o ingresa un patrón nuevo.');
    }
    const metricas = validarMetricasPatron(patron);
    const nuevo = await PatronPredictivo.create({
      _id: `PATRON-${randomUUID()}`,
      user_nombre: usuarioId,
      ...metricas
    });
    patronId = nuevo._id;
  } else {
    if (!patronId) throw new ApiError(400, 'Elige un patrón de compra para el plan.');
    await obtenerOFallar(PatronPredictivo, patronId, { user_nombre: usuarioId });
  }
  const filtro = { patron_predictivo_id: patronId };
  if (anterior) filtro._id = { $ne: anterior._id };
  if (await MealPrep.exists(filtro)) {
    throw new ApiError(200, 'Ya existe un plan de comidas asociado a este patrón predictivo.');
  }
  return { patron_predictivo_id: patronId, ingrediente_nombre: ingrediente, ingrediente_personal: personal, nombre_receta: nombre.trim() };
}

mutacion('post', '/api/meal_preps', async req => {
  const datos = await datosPlan(req.body, req.usuarioId);
  const nuevo = await MealPrep.create(datos);
  return responseFormat(true, 'Plan de comidas creado exitosamente', nuevo);
});

app.get('/api/meal_preps', async (req, res, next) => {
  try {
    const filtro = await filtroPropietario(MealPrep, req.usuarioId);
    const { datos, extras } = await consultarLista(MealPrep, req.query, ['nombre_receta', 'ingrediente_nombre', 'ingrediente_personal'], filtro);
    const patrones_en_uso = extras ? await MealPrep.distinct('patron_predictivo_id', filtro) : undefined;
    res.json({ ...responseFormat(true, 'Lista de planes obtenida', datos), ...extras, patrones_en_uso });
  } catch (error) {
    next(error);
  }
});

const IDEAS_POR_INGREDIENTE = new Map([
  ['leche', 'Café con leche'],
  ['papa', 'Puré de papa'],
  ['huevo', 'Arroz frito con huevo'],
  ['atun', 'Ensalada de atún'],
  ['pollo', 'Arepa rellena de pollo y aguacate'],
  ['salchicha', 'Perro caliente'],
  ['mora', 'Jugo de mora'],
  ['pulpa de mora', 'Jugo de mora']
]);

const LIMITE_INGREDIENTES_SUGERIDOS = 100;
app.get('/api/meal_preps/sugerencias', async (req, res) => {
  const lotes = await Inventario.aggregate([
    { $match: {
      user_nombre: req.usuarioId, estado: 'EN_NEVERA', cantidad: { $gt: 0 },
      $and: [
        { $or: [{ ingrediente_nombre: { $type: 'string' } }, { ingrediente_personal: { $type: 'string' } }] },
        { $or: [{ fecha_vencimiento: null }, { fecha_vencimiento: { $gte: new Date() } }] }
      ]
    } },
    { $set: { ordenVencimiento: { $ifNull: ['$fecha_vencimiento', new Date(8.64e15)] } } },
    { $sort: { ordenVencimiento: 1, _id: 1 } },
    { $group: { _id: { catalogo: { $ifNull: ['$ingrediente_nombre', null] }, personal: { $ifNull: ['$ingrediente_personal', null] } }, lote: { $first: {
      _id: '$_id', ingrediente_nombre: '$ingrediente_nombre', ingrediente_personal: '$ingrediente_personal', fecha_vencimiento: '$fecha_vencimiento',
      ordenVencimiento: '$ordenVencimiento'
    } } } },
    { $replaceWith: '$lote' },
    { $sort: { ordenVencimiento: 1, _id: 1 } },
    { $limit: LIMITE_INGREDIENTES_SUGERIDOS }
  ]).option({ maxTimeMS: 5000 });
  const ingredientes = lotes.map(lote => lote.ingrediente_nombre).filter(Boolean);
  const personales = lotes.map(lote => lote.ingrediente_personal).filter(Boolean);
  const planes = lotes.length ? await MealPrep.aggregate([
    { $match: { $or: [{ ingrediente_nombre: { $in: ingredientes } }, { ingrediente_personal: { $in: personales } }] } },
    { $lookup: {
      from: PatronPredictivo.collection.collectionName, localField: 'patron_predictivo_id',
      foreignField: '_id', pipeline: [{ $match: { user_nombre: req.usuarioId } }],
      as: 'patron'
    } },
    { $match: { 'patron.0': { $exists: true } } },
    { $sort: { _id: 1 } },
    { $group: { _id: { catalogo: { $ifNull: ['$ingrediente_nombre', null] }, personal: { $ifNull: ['$ingrediente_personal', null] } }, plan: { $first: {
      _id: '$_id', nombre_receta: '$nombre_receta'
    } } } }
  ]).option({ maxTimeMS: 5000 }) : [];
  const claveIngrediente = (catalogo, personal) => JSON.stringify([catalogo ?? null, personal ?? null]);
  const planesPorIngrediente = new Map(planes.map(({ _id, plan }) => [claveIngrediente(_id.catalogo, _id.personal), plan]));
  const sugerencias = [];
  for (const lote of lotes) {
    const ingrediente = lote.ingrediente_personal ?? lote.ingrediente_nombre;
    const plan = planesPorIngrediente.get(claveIngrediente(lote.ingrediente_nombre, lote.ingrediente_personal));
    const clave = ingrediente.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().trim();
    const nombre = plan?.nombre_receta ?? IDEAS_POR_INGREDIENTE.get(clave);
    if (nombre) {
      sugerencias.push({
        nombre_receta: nombre,
        ingrediente_nombre: lote.ingrediente_nombre ?? null,
        ingrediente_personal: lote.ingrediente_personal ?? null,
        inventario_id: lote._id,
        fecha_vencimiento: lote.fecha_vencimiento ?? null,
        plan_id: plan?._id ?? null
      });
    }
  }
  res.status(200).json(responseFormat(true, 'Sugerencias de comida obtenidas', sugerencias));
});

app.get('/api/meal_preps/:id', async (req, res, next) => {
  try {
    const mealPrep = await obtenerOFallar(MealPrep, req.params.id, await filtroPropietario(MealPrep, req.usuarioId));
    res.status(200).json(responseFormat(true, 'Plan obtenido', mealPrep));
  } catch (error) {
    next(error);
  }
});

mutacion('put', '/api/meal_preps/:id', async req => {
  const filtro = await filtroPropietario(MealPrep, req.usuarioId);
  const anterior = await obtenerOFallar(MealPrep, req.params.id, filtro);
  const cambios = await datosPlan(req.body, req.usuarioId, anterior);
  const actualizado = await MealPrep.findByIdAndUpdate(anterior._id, { $set: cambios }, {
    returnDocument: 'after', runValidators: true
  });
  return responseFormat(true, 'Plan de comidas actualizado', actualizado);
});

mutacion('delete', '/api/meal_preps/:id', async req => {
  const mealPrepEliminado = await eliminarPorId(MealPrep, req.params.id, await filtroPropietario(MealPrep, req.usuarioId));
  return responseFormat(true, 'Plan eliminado exitosamente', mealPrepEliminado);
});

// 11. Notificaciones
const ORDEN_AVISOS = { fecha: -1, _id: -1 };
const AVISOS_SIN_LEER = { leida: { $ne: true }, desactualizada: { $ne: true } };
const formatearVencimiento = new Intl.DateTimeFormat('es-CO', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/Bogota', hourCycle: 'h23'
});

function presentarAviso(aviso) {
  const { fecha_vencimiento, inventario_id, mensaje } = aviso;
  const fechaAnterior = inventario_id && typeof mensaje === 'string' && fecha_vencimiento instanceof Date
    && Number.isFinite(fecha_vencimiento.getTime()) ? fecha_vencimiento.toISOString() : null;
  return {
    ...aviso,
    desactualizada: aviso.desactualizada === true,
    mensaje: fechaAnterior ? mensaje.replace(fechaAnterior, formatearVencimiento.format(fecha_vencimiento)) : mensaje
  };
}

function aumentarRevisionAvisos(usuarioId) {
  return Usuario.updateOne({ _id: usuarioId }, { $inc: { revision_notificaciones: 1 } });
}

async function crearAviso(datos) {
  const aviso = await Notificacion.create(datos);
  await aumentarRevisionAvisos(aviso.user_nombre);
  return aviso;
}

async function desactualizarAvisos(usuarioId, filtro) {
  const resultado = await Notificacion.updateMany({ user_nombre: usuarioId, desactualizada: { $ne: true }, ...filtro },
    { $set: { desactualizada: true } });
  if (resultado.modifiedCount) await aumentarRevisionAvisos(usuarioId);
}

async function revisarAvisosLegados() {
  const anteriores = Notificacion.aggregate([
    { $match: { tipo: 'VENCIMIENTO', inventario_id: { $type: 'objectId' }, desactualizada: { $exists: false } } },
    { $lookup: { from: Inventario.collection.name, localField: 'inventario_id', foreignField: '_id', as: 'lote' } },
    { $set: { lote: { $first: '$lote' } } },
    { $match: { $expr: { $not: [{ $and: [
      { $eq: ['$lote.user_nombre', '$user_nombre'] },
      { $eq: ['$lote.fecha_vencimiento', '$fecha_vencimiento'] },
      { $eq: [{ $ifNull: ['$lote.nevera_id', NEVERA_PREDETERMINADA] }, { $ifNull: ['$nevera_id', NEVERA_PREDETERMINADA] }] },
      { $eq: [{ $ifNull: ['$lote.estado', 'EN_NEVERA'] }, 'EN_NEVERA'] },
      { $gt: ['$lote.cantidad', 0] }
    ] }] } } },
    { $project: { user_nombre: 1 } }
  ]).cursor();
  for await (const aviso of anteriores) {
    await enTransaccion(() => desactualizarAvisos(aviso.user_nombre, { _id: aviso._id, desactualizada: { $exists: false } }));
  }
}

let avisosLegadosListos;
function prepararAvisos() {
  if (!avisosLegadosListos) {
    avisosLegadosListos = revisarAvisosLegados().catch(error => {
      avisosLegadosListos = undefined;
      throw error;
    });
  }
  return avisosLegadosListos;
}

mutacion('post', '/api/notificaciones', async req => {
  const { user_nombre, mensaje, tipo, leida } = cuerpoConCampos(req.body, ['mensaje']);
  if (typeof mensaje !== 'string') throw new ApiError(400, 'Envía el mensaje como texto.');
  exigirPropietario(req.usuarioId, user_nombre);
  await validarReferencias(Notificacion, { user_nombre: req.usuarioId });
  const nuevaNoti = await crearAviso({ user_nombre: req.usuarioId, mensaje, tipo, leida });
  return responseFormat(true, 'Notificación creada exitosamente', nuevaNoti);
});

app.get('/api/notificaciones/resumen', async (req, res) => {
  const conocida = req.query.revision;
  if (conocida !== undefined && (typeof conocida !== 'string' || !/^\d+$/.test(conocida) || !Number.isSafeInteger(Number(conocida)))) {
    throw new ApiError(400, 'Envía una revisión de notificaciones válida.');
  }
  await prepararAvisos();
  const revision = req.usuario.revision_notificaciones ?? 0;
  const filtro = { user_nombre: req.usuarioId };
  const [sin_leer, recientes] = await Promise.all([
    Notificacion.countDocuments({ ...filtro, ...AVISOS_SIN_LEER }),
    conocida !== undefined && Number(conocida) === revision
      ? undefined
      : Notificacion.find(filtro).sort(ORDEN_AVISOS).limit(5).lean()
  ]);
  res.json(responseFormat(true, 'Resumen de notificaciones obtenido', {
    revision, sin_leer, ...(recientes && { recientes: recientes.map(presentarAviso) })
  }));
});

app.get('/api/notificaciones', async (req, res) => {
  const { tipo, lectura, user_nombre } = req.query;
  exigirPropietario(req.usuarioId, user_nombre);
  if (tipo !== undefined && !TIPOS_NOTIFICACION.includes(tipo)) throw new ApiError(400, 'Tipo de notificación inválido.');
  if (lectura !== undefined && !['sin_leer', 'leidas'].includes(lectura)) throw new ApiError(400, 'Estado de lectura inválido.');
  const paginacion = opcionesPaginacion(req.query);
  await prepararAvisos();
  const filtro = { user_nombre: req.usuarioId };
  if (tipo !== undefined) filtro.tipo = tipo;
  if (lectura === 'sin_leer') Object.assign(filtro, AVISOS_SIN_LEER);
  if (lectura === 'leidas') filtro.leida = true;
  const consulta = Notificacion.find(filtro).sort(ORDEN_AVISOS).lean();
  const { pagina, limite, salto } = paginacion;
  const avisos = await consulta.skip(salto).limit(limite + 1);
  res.json({
    ...responseFormat(true, 'Notificaciones obtenidas', avisos.slice(0, limite).map(presentarAviso)),
    paginacion: { pagina, limite, hay_siguiente: avisos.length > limite }
  });
});

app.get('/api/notificaciones/:id', async (req, res, next) => {
  try {
    await prepararAvisos();
    const notificacion = await obtenerOFallar(Notificacion, req.params.id, { user_nombre: req.usuarioId });
    res.status(200).json(responseFormat(true, 'Notificación obtenida', presentarAviso(notificacion)));
  } catch (error) {
    next(error);
  }
});

mutacion('patch', '/api/notificaciones/:id', async req => {
  const { leida } = req.body ?? {};
  if (typeof leida !== 'boolean') throw new ApiError(400, 'Indica si la notificación está leída.');
  const filtro = { user_nombre: req.usuarioId };
  const anterior = await obtenerOFallar(Notificacion, req.params.id, filtro);
  const actualizada = await Notificacion.findOneAndUpdate({ ...filtro, _id: req.params.id }, { $set: { leida } }, {
    returnDocument: 'after', runValidators: true
  });
  if (anterior.leida !== leida) await aumentarRevisionAvisos(req.usuarioId);
  return responseFormat(true, leida ? 'Notificación marcada como leída' : 'Notificación marcada como pendiente', presentarAviso(actualizada.toObject()));
});

mutacion('delete', '/api/notificaciones/:id', async req => {
  const notiEliminada = await eliminarPorId(Notificacion, req.params.id, { user_nombre: req.usuarioId });
  await aumentarRevisionAvisos(req.usuarioId);
  return responseFormat(true, 'Notificación eliminada', presentarAviso(notiEliminada.toObject()));
});

// ==========================================
// MIDDLEWARE GLOBAL DE MANEJO DE ERRORES
// ==========================================
function registrarErrorApi(solicitud, categoria, estado) {
  const registro = JSON.stringify({ evento: 'error_api', solicitud, categoria, estado });
  if (estado >= 500) console.error(registro);
  else console.warn(registro);
}

function registrarEventoSeguridad(accion, usuario) {
  console.info(JSON.stringify({ evento: 'seguridad', accion, usuario }));
}

const mensajesErrorHttp = {
  400: 'La solicitud no es válida.',
  413: 'El cuerpo de la solicitud supera el tamaño permitido.',
  415: 'El formato del cuerpo de la solicitud no es compatible.'
};

app.use((err, req, res, next) => {
  const solicitud = randomUUID();
  const responder = (estado, categoria, mensaje, datos) => {
    registrarErrorApi(solicitud, categoria, estado);
    return res.status(estado).json(responseFormat(false, mensaje, datos));
  };

  if (res.headersSent) {
    registrarErrorApi(solicitud, 'respuesta_incompleta', 500);
    return next(new Error('No se pudo completar la respuesta.'));
  }
  res.set('X-Request-Id', solicitud);
  if (err instanceof ApiError) return responder(err.status, 'regla_aplicacion', err.message, err.data);

  // Los rechazos de negocio conservan el contrato de respuesta de la API.
  if (err instanceof mongoose.Error.ValidationError) {
    const campos = Object.keys(err.errors).filter(campo => /^[a-z][a-z0-9_.]{0,63}$/i.test(campo));
    const mensaje = campos.length ? 'Revisa los siguientes campos. ' + campos.join(', ') + '.' : 'Revisa los datos ingresados.';
    return responder(200, 'validacion_datos', mensaje);
  }
  if (err.code === 11000) return responder(200, 'registro_duplicado', 'El identificador o alguno de los valores únicos ya existe.');
  if (err.type === 'entity.parse.failed') return responder(400, 'json_invalido', 'Envía un cuerpo JSON válido.');

  const estado = Number.isInteger(err.status) && err.status >= 400 && err.status < 500 ? err.status : 500;
  if (estado === 500) return responder(500, 'error_interno', 'Error interno del servidor');
  return responder(estado, 'solicitud_invalida', mensajesErrorHttp[estado] ?? mensajesErrorHttp[400]);
});

const HORA_MS = 60 * 60 * 1000;

function filtroAlertasVencimiento(ahora) {
  return {
    estado: 'EN_NEVERA',
    cantidad: { $gt: 0 },
    fecha_vencimiento: { $gte: ahora, $lte: new Date(ahora.getTime() + 72 * HORA_MS) },
    $expr: { $ne: [{ $ifNull: ['$alerta_vencimiento_generada', null] }, '$fecha_vencimiento'] }
  };
}

async function crearAlertaVencimiento(_id, filtro) {
  const item = await Inventario.findOneAndUpdate(
    { ...filtro, _id },
    [{ $set: { alerta_vencimiento_generada: '$fecha_vencimiento' } }],
    { returnDocument: 'after', updatePipeline: true }
  ).lean();
  if (!item) return;
  const producto = item.producto_id ? await Producto.findById(item.producto_id).select('nombre').lean() : null;
  await crearAviso({
    user_nombre: item.user_nombre,
    nevera_id: item.nevera_id,
    inventario_id: item._id,
    fecha_vencimiento: item.fecha_vencimiento,
    tipo: 'VENCIMIENTO',
    mensaje: `${item.producto_personal ?? producto?.nombre ?? item.producto_id} vence el ${formatearVencimiento.format(item.fecha_vencimiento)} (hora de Colombia) en la nevera ${item.nevera_id}.`
  });
}

async function revisarVencimientoGuardado(lote) {
  if (lote.estado !== 'EN_NEVERA' || !(lote.cantidad > 0) || !lote.fecha_vencimiento) return;
  if (lote.alerta_vencimiento_generada?.getTime() === lote.fecha_vencimiento.getTime()) return;
  const filtro = filtroAlertasVencimiento(new Date());
  const { $gte, $lte } = filtro.fecha_vencimiento;
  if (lote.fecha_vencimiento >= $gte && lote.fecha_vencimiento <= $lte) {
    await crearAlertaVencimiento(lote._id, filtro);
  }
}

async function generarAlertasVencimiento() {
  const filtro = filtroAlertasVencimiento(new Date());
  const pendientes = Inventario.find(filtro).select('_id').lean().cursor();
  for await (const { _id } of pendientes) {
    await enTransaccion(() => crearAlertaVencimiento(_id, filtro));
  }
}

function iniciarAlertas() {
  async function revisar() {
    try {
      await generarAlertasVencimiento();
    } catch (error) {
      console.error('No se pudieron generar las alertas de vencimiento:', error.message);
    } finally {
      setTimeout(revisar, HORA_MS).unref();
    }
  }
  void revisar();
}

conexion.then(iniciarAlertas).catch(() => {});
conexion.then(prepararInactividad).catch(() => {});
conexion.then(prepararAvisos).catch(error => console.error('No se pudieron revisar los avisos anteriores:', error.message));

// Inicialización del Servidor
const PORT = process.env.PORT || 3000;
const servidor = app.listen(PORT, enRender ? '0.0.0.0' : '127.0.0.1', () => {
  const { port } = servidor.address();
  console.log(`Servidor corriendo en http://localhost:${port}`);
  console.log(`Documentación interactiva disponible en http://localhost:${port}/api-docs`);
});
