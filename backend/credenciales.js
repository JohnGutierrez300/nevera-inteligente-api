const { createHash, randomBytes, scrypt, timingSafeEqual } = require('node:crypto');
const { promisify } = require('node:util');

const derivar = promisify(scrypt);
const formatoHash = /^scrypt(?:\$(v2))?\$([a-f0-9]{32})\$([a-f0-9]{128})$/;
// Perfil de OWASP con 16 MiB por derivación, adecuado para memoria limitada.
const costoActual = { N: 2 ** 14, r: 8, p: 5 };
const clavesPredecibles = new Set([
  '123456', '12345678', '123456789', 'abc123', 'admin123', 'bienvenido123',
  'changeme123', 'contrasena123', 'letmein123', 'password1', 'password12',
  'password123', 'password1234', 'qwerty123', 'qwerty12345', 'welcome123'
]);

function esClavePredecible(clave) {
  return clavesPredecibles.has(clave.toLowerCase().replace(/[^a-z0-9]/g, ''));
}

function huella(valor) {
  return createHash('sha256').update(valor).digest('hex');
}

async function protegerClave(clave) {
  const sal = randomBytes(16).toString('hex');
  const hash = await derivar(clave, sal, 64, costoActual);
  return `scrypt$v2$${sal}$${hash.toString('hex')}`;
}

async function verificarClave(clave, almacenada) {
  const partes = formatoHash.exec(almacenada);
  if (!partes) {
    // Las cuentas existentes guardaban literalmente el valor que enviaba el cliente.
    return {
      valida: timingSafeEqual(Buffer.from(huella(clave)), Buffer.from(huella(almacenada))),
      anterior: true
    };
  }
  const [, version, sal, hash] = partes;
  const calculado = version ? await derivar(clave, sal, 64, costoActual) : await derivar(clave, sal, 64);
  return { valida: timingSafeEqual(calculado, Buffer.from(hash, 'hex')), anterior: !version };
}

module.exports = { esClavePredecible, huella, protegerClave, verificarClave };
