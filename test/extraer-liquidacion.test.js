// Pruebas locales del endpoint /extraer-liquidacion contra un Nubox simulado.
// Ejecutar con: npm test   (requiere Chromium de Playwright instalado)
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { crearNuboxSimulado, CREDENCIALES } = require('./nubox-simulado');

const API_KEY = 'clave-api-pruebas';
const RUT = '12345678-5';
const CORREO = 'juana.prueba@example.com';
const NOMBRE = 'Juana Prueba';

const nubox = crearNuboxSimulado();
let baseUrl; // microservicio
let servidor;
const logs = [];

// Las variables se fijan ANTES de cargar el microservicio: dotenv no sobrescribe valores ya
// definidos, así que el .env local nunca hace que las pruebas toquen el Nubox real.
before(async () => {
  const nuboxUrl = await nubox.iniciar();
  Object.assign(process.env, {
    API_SECRET_KEY: API_KEY,
    NUBOX_LOGIN_URL: `${nuboxUrl}/Login`,
    NUBOX_PDF_ORIGEN: nuboxUrl,
    NUBOX_RUT: CREDENCIALES.rut,
    NUBOX_PASSWORD: CREDENCIALES.clave,
    NUBOX_TIMEOUT_ACCION_MS: '2000',
    MAX_NAVEGADORES: '1'
  });

  // Capturar logs para verificar que no contienen datos personales ni secretos
  for (const nivel of ['log', 'warn', 'error']) {
    console[nivel] = (...args) => { logs.push(args.map(String).join(' ')); };
  }

  const { app } = require('../index');
  await new Promise((resolve) => { servidor = app.listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${servidor.address().port}`;
});

after(async () => {
  await new Promise((resolve) => servidor.close(resolve));
  await nubox.detener();
});

function reiniciarEscenario() {
  Object.assign(nubox.escenario, {
    loginStatus: 200, pdfInvalido: false, menuRenombrado: false, modalBloqueante: false, empresasCodigoAlFinal: false
  });
  process.env.NUBOX_LOGIN_URL = process.env.NUBOX_PDF_ORIGEN + '/Login';
  delete process.env.TIEMPO_MAX_EXTRACCION_MS;
  delete process.env.TIEMPO_MAX_COLA_MS;
}

async function llamar(cuerpo, { apiKey = API_KEY } = {}) {
  const inicio = Date.now();
  const res = await fetch(`${baseUrl}/extraer-liquidacion`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(apiKey ? { 'x-api-key': apiKey } : {}) },
    body: JSON.stringify(cuerpo)
  });
  const texto = await res.text();
  return { status: res.status, headers: res.headers, texto, body: JSON.parse(texto), ms: Date.now() - inicio };
}

const devolver = (extra = {}) => ({
  modo_entrega: 'devolver', rut_trabajador: RUT, empresa_codigo: '1001', mes: 10, anio: 2026, ...extra
});

function assertError(r, status, codigo, reintentable) {
  assert.equal(r.status, status, r.texto);
  assert.equal(r.body.success, false);
  assert.equal(r.body.codigo, codigo);
  assert.equal(r.body.reintentable, reintentable);
  assert.equal(typeof r.body.error, 'string');
  // Sin datos personales en la respuesta
  assert.ok(!r.texto.includes('12345678'), 'la respuesta contiene el RUT');
  assert.ok(!/\d{7,8}-[\dkK]/.test(r.texto), 'la respuesta contiene un RUT');
}

// Última línea "devolver diagnostico" de los logs, con sus campos ya separados.
function ultimoDiagnostico() {
  const linea = [...logs].reverse().find((l) => l.startsWith('devolver diagnostico '));
  assert.ok(linea, 'no hay línea de diagnóstico');
  const campo = (nombre) => linea.match(new RegExp(` ${nombre}=(\\S+)`))?.[1];
  const i = linea.indexOf(' pantalla=');
  const j = linea.indexOf(' opciones=');
  const json = (texto) => (texto === '-' ? null : JSON.parse(texto));
  return {
    linea,
    codigo: campo('codigo'),
    paso: campo('paso'),
    accion: campo('accion'),
    version: campo('version'),
    pasos_ms: campo('pasos_ms'),
    pistas: (campo('pistas') || '-').split(','),
    pantalla: json(linea.slice(i + ' pantalla='.length, j)),
    opciones: json(linea.slice(j + ' opciones='.length))
  };
}

// El error indica el paso en la respuesta y en los logs (línea principal y de diagnóstico).
function assertPaso(r, paso, accion) {
  assert.equal(r.body.paso, paso, r.texto);
  const d = ultimoDiagnostico();
  assert.equal(d.codigo, r.body.codigo);
  assert.equal(d.paso, paso, d.linea);
  if (accion) assert.equal(d.accion, accion, d.linea);
  assert.equal(d.version, 'local');
  assert.ok(logs.some((l) => l.startsWith(`devolver error codigo=${r.body.codigo} paso=${paso} `)), 'falta el paso en la línea de error');
  return d;
}

// ---------- Validación y autenticación ----------

test('sin x-api-key → 401 NO_AUTORIZADO', async () => {
  const r = await llamar(devolver(), { apiKey: null });
  assert.equal(r.status, 401);
  assert.equal(r.body.codigo, 'NO_AUTORIZADO');
});

test('devolver con datos faltantes → 400 DATOS_INCOMPLETOS', async () => {
  assertError(await llamar(devolver({ rut_trabajador: undefined })), 400, 'DATOS_INCOMPLETOS', false);
  assertError(await llamar(devolver({ mes: '' })), 400, 'DATOS_INCOMPLETOS', false);
});

// ---------- modo_entrega obligatorio ----------
// Solo se acepta "devolver". Sin modo_entrega, con "enviar" (retirado) o con un valor desconocido
// se responde 400 sin consultar Nubox. Antes, la ausencia significaba "enviar" y terminaba en un
// correo real al trabajador; hoy el microservicio ya no tiene código para enviar correos.

// Cuerpo como el que mandaba el modo "enviar" antiguo (con correo y nombre del trabajador)
const cuerpoAntiguoEnviar = (extra = {}) => ({
  rut_trabajador: RUT, empresa_codigo: '1001', mes: 10, anio: 2026,
  correo_trabajador: CORREO, nombre_trabajador: NOMBRE, ...extra
});

async function sinConsultarNubox(fn) {
  const nuboxAntes = nubox.peticiones.nubox;
  await fn();
  // Margen para que una extracción iniciada por error alcance a pegarle a Nubox
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(nubox.peticiones.nubox, nuboxAntes, 'se consultó Nubox');
}

test('sin modo_entrega (con el cuerpo del antiguo "enviar") → 400 DATOS_INCOMPLETOS, sin consultar Nubox', async () => {
  reiniciarEscenario();
  await sinConsultarNubox(async () => {
    assertError(await llamar(cuerpoAntiguoEnviar()), 400, 'DATOS_INCOMPLETOS', false);
    assertError(await llamar(cuerpoAntiguoEnviar({ modo_entrega: null })), 400, 'DATOS_INCOMPLETOS', false);
    assertError(await llamar(cuerpoAntiguoEnviar({ modo_entrega: '' })), 400, 'DATOS_INCOMPLETOS', false);
    assertError(await llamar({}), 400, 'DATOS_INCOMPLETOS', false);
  });
});

test('modo_entrega "enviar" → 400 MODO_DESHABILITADO, sin consultar Nubox', async () => {
  reiniciarEscenario();
  await sinConsultarNubox(async () => {
    assertError(await llamar(cuerpoAntiguoEnviar({ modo_entrega: 'enviar' })), 400, 'MODO_DESHABILITADO', false);
    // También con un cuerpo incompleto: el modo se revisa antes que el resto de los datos
    assertError(await llamar({ modo_entrega: 'enviar' }), 400, 'MODO_DESHABILITADO', false);
  });
  assert.ok(logs.some((l) => l.includes('extraer-liquidacion rechazada codigo=MODO_DESHABILITADO')));
});

test('modo_entrega desconocido → 400 DATOS_INVALIDOS, sin consultar Nubox', async () => {
  reiniciarEscenario();
  await sinConsultarNubox(async () => {
    for (const modo of ['fax', 'ENVIAR', 'Devolver', ' enviar', 'enviar ', 1, true, ['enviar'], { modo: 'enviar' }]) {
      assertError(await llamar(cuerpoAntiguoEnviar({ modo_entrega: modo })), 400, 'DATOS_INVALIDOS', false);
    }
  });
});

test('datos con formato inválido → 400 DATOS_INVALIDOS', async () => {
  assertError(await llamar(devolver({ mes: 13 })), 400, 'DATOS_INVALIDOS', false);
  assertError(await llamar(devolver({ anio: '26' })), 400, 'DATOS_INVALIDOS', false);
  assertError(await llamar(devolver({ rut_trabajador: '123456785' })), 400, 'DATOS_INVALIDOS', false);
  assertError(await llamar(devolver({ modo_entrega: 'fax' })), 400, 'DATOS_INVALIDOS', false);
});

// ---------- Modo devolver: éxito ----------

test('devolver: éxito → 200 con el PDF en base64', async () => {
  reiniciarEscenario();
  const r = await llamar(devolver({ mes: '10', anio: '2026', correo_trabajador: CORREO }));
  assert.equal(r.status, 200, r.texto);
  assert.equal(r.body.success, true);
  assert.equal(r.body.modo_entrega, 'devolver');
  const d = r.body.documento;
  assert.equal(d.tipo, 'liquidacion_sueldo');
  assert.equal(d.periodo, '2026-10');
  assert.equal(d.mes, 10);
  assert.equal(d.anio, 2026);
  assert.equal(d.nombre_archivo, 'Liquidacion_octubre_2026.pdf');
  assert.equal(d.content_type, 'application/pdf');
  const pdf = Buffer.from(d.contenido_base64, 'base64');
  assert.ok(pdf.equals(nubox.PDF), 'el PDF devuelto no coincide con el de Nubox');
  assert.equal(d.tamano_bytes, pdf.length);
  assert.equal(d.sha256, crypto.createHash('sha256').update(pdf).digest('hex'));
  assert.equal(typeof r.body.duracion_ms, 'number');
  // El log de éxito dice qué versión atendió y cuánto tardó cada paso
  const ok = [...logs].reverse().find((l) => l.startsWith('devolver ok '));
  assert.match(ok, / version=local /);
  const pasos = ok.match(/pasos_ms=(\S+)/)[1].split(',').map((p) => p.split(':')[0]);
  assert.deepEqual(pasos, ['login', 'menu', 'empresa', 'periodo', 'trabajador', 'acciones', 'descarga']);
});

// ---------- Modo devolver: errores de Nubox ----------
// Cada error indica el paso (en la respuesta y en los logs) y una línea de diagnóstico con la
// acción en curso, pistas de Playwright, lo que había en pantalla y las opciones vistas, todo
// anónimo.

test('devolver: empresa inexistente → 404 EMPRESA_NO_ENCONTRADA, con resumen de opciones', async () => {
  reiniciarEscenario();
  const r = await llamar(devolver({ empresa_codigo: '9999' }));
  assertError(r, 404, 'EMPRESA_NO_ENCONTRADA', false);
  const d = assertPaso(r, 'empresa', 'elegir-opcion');
  assert.deepEqual(d.opciones, {
    total: 3, exactas: 0, empiezan_con_codigo: 0, contienen_codigo: 0,
    formas: ['#### - a a a', '##### - a a a'] // formas distintas: las dos de 5 dígitos se juntan
  });
});

test('devolver: trabajador inexistente → 404 TRABAJADOR_NO_ENCONTRADO, con resumen de opciones', async () => {
  reiniciarEscenario();
  const r = await llamar(devolver({ rut_trabajador: '11222333-9' }));
  assertError(r, 404, 'TRABAJADOR_NO_ENCONTRADO', false);
  const d = assertPaso(r, 'trabajador', 'elegir-opcion');
  assert.deepEqual(d.opciones, {
    total: 1, con_rut: 1, exactas: 0, mismo_cuerpo_otro_dv: 0, contienen_cuerpo_en_otro_numero: 0,
    formas: ['########-# a a']
  });
});

test('devolver: período sin liquidación → 404 DOCUMENTO_NO_ENCONTRADO', async () => {
  reiniciarEscenario();
  const r = await llamar(devolver({ mes: 9 }));
  assertError(r, 404, 'DOCUMENTO_NO_ENCONTRADO', false);
  const d = assertPaso(r, 'acciones', 'esperar-boton-acciones');
  assert.ok(d.pistas.includes('elemento-nunca-aparecio'), d.linea);
});

test('devolver: Nubox responde 503 → 502 NUBOX_NO_DISPONIBLE (paso login)', async () => {
  reiniciarEscenario();
  nubox.escenario.loginStatus = 503;
  const r = await llamar(devolver());
  assertError(r, 502, 'NUBOX_NO_DISPONIBLE', true);
  const d = assertPaso(r, 'login', 'campo-rut');
  assert.ok(d.pistas.includes('elemento-nunca-aparecio'), d.linea);
  assert.equal(d.pantalla.formulario_login, false);
});

test('devolver: menú de Nubox cambió → 502 NUBOX_NO_DISPONIBLE (paso menu, acción precisa)', async () => {
  reiniciarEscenario();
  nubox.escenario.menuRenombrado = true;
  const r = await llamar(devolver());
  assertError(r, 502, 'NUBOX_NO_DISPONIBLE', true);
  const d = assertPaso(r, 'menu', 'liquidaciones-de-sueldo');
  assert.ok(d.pistas.includes('elemento-nunca-aparecio'), d.linea);
  assert.ok(d.pantalla.textos_visibles.includes('Movimientos'), d.linea);
  assert.ok(!d.pantalla.textos_visibles.includes('Liquidaciones de Sueldo'), d.linea);
  // Los pasos anteriores terminaron y el que falló consumió el timeout de la acción (2 s)
  assert.match(d.pasos_ms, /^login:\d+,menu:\d+$/);
});

test('devolver: un aviso tapa la pantalla → la pista dice que otro elemento tapa el clic', async () => {
  reiniciarEscenario();
  nubox.escenario.modalBloqueante = true;
  const r = await llamar(devolver());
  assertError(r, 502, 'NUBOX_NO_DISPONIBLE', true);
  const d = assertPaso(r, 'menu', 'menu-remuneraciones-2');
  assert.ok(d.pistas.includes('otro-elemento-tapa-el-clic'), d.linea);
  assert.ok(d.pistas.includes('elemento-encontrado-pero-no-usable'), d.linea);
  assert.equal(d.pantalla.dialogos_visibles, 1, d.linea);
});

test('devolver: empresas con el código al final → el resumen lo deja a la vista', async () => {
  reiniciarEscenario();
  nubox.escenario.empresasCodigoAlFinal = true;
  const r = await llamar(devolver());
  assertError(r, 404, 'EMPRESA_NO_ENCONTRADA', false);
  const d = assertPaso(r, 'empresa', 'elegir-opcion');
  assert.equal(d.opciones.exactas, 0);
  assert.equal(d.opciones.empiezan_con_codigo, 0);
  assert.equal(d.opciones.contienen_codigo, 3); // "(1001)", "(10012)" y "(21001)"
  assert.equal(d.opciones.formas[0], 'a a a (####)');
});

test('devolver: Nubox inaccesible (conexión rechazada) → 502 NUBOX_NO_DISPONIBLE', async () => {
  reiniciarEscenario();
  // Puerto que estuvo libre: nadie escucha ahí, la conexión se rechaza.
  const libre = require('node:net').createServer();
  await new Promise((r) => libre.listen(0, '127.0.0.1', r));
  const puerto = libre.address().port;
  await new Promise((r) => libre.close(r));
  process.env.NUBOX_LOGIN_URL = `http://127.0.0.1:${puerto}/Login`;
  // En Windows el rechazo tarda ~2 s (reintentos de TCP): se amplía el timeout para que el
  // error sea el rechazo de conexión y no un timeout de navegación.
  process.env.NUBOX_TIMEOUT_ACCION_MS = '6000';
  try {
    const r = await llamar(devolver());
    assertError(r, 502, 'NUBOX_NO_DISPONIBLE', true);
    assert.ok(logs.some((l) => l.includes('ERR_CONNECTION_REFUSED')), 'no se registró el rechazo de conexión');
    const d = assertPaso(r, 'login', 'abrir-login');
    assert.ok(d.pistas.includes('red-ERR_CONNECTION_REFUSED'), d.linea);
  } finally {
    process.env.NUBOX_TIMEOUT_ACCION_MS = '2000';
  }
});

test('devolver: Nubox rechaza las credenciales → 502 NUBOX_NO_DISPONIBLE', async () => {
  reiniciarEscenario();
  const original = process.env.NUBOX_PASSWORD;
  process.env.NUBOX_PASSWORD = 'clave-incorrecta';
  try {
    const r = await llamar(devolver());
    assertError(r, 502, 'NUBOX_NO_DISPONIBLE', true);
    // Falla al esperar la aplicación, y la pantalla muestra que se quedó en el login
    const d = assertPaso(r, 'login', 'esperar-inicio');
    assert.equal(d.pantalla.formulario_login, true, d.linea);
    assert.ok(!d.pantalla.textos_visibles.includes('Remuneraciones 2'), d.linea);
  } finally {
    process.env.NUBOX_PASSWORD = original;
  }
});

test('devolver: Nubox entrega algo que no es PDF → 502 NUBOX_NO_DISPONIBLE', async () => {
  reiniciarEscenario();
  nubox.escenario.pdfInvalido = true;
  const r = await llamar(devolver());
  assertError(r, 502, 'NUBOX_NO_DISPONIBLE', true);
  assertPaso(r, 'descarga', 'validar-pdf');
});

// ---------- Coincidencia exacta de empresa y trabajador ----------
// El Nubox simulado tiene además las empresas "10012" y "21001" (cada una con su propia
// liquidación para la misma trabajadora). Antes, el selector usaba un regex sin anclar:
// "0012" elegía 10012, "2100" elegía 21001, y "2345678-5" o "12345678-K" elegían a 12345678-5.

test('devolver: código contenido en otro más largo → 404, no toma la otra empresa', async () => {
  reiniciarEscenario();
  assertError(await llamar(devolver({ empresa_codigo: '0012' })), 404, 'EMPRESA_NO_ENCONTRADA', false);
  assertError(await llamar(devolver({ empresa_codigo: '2100' })), 404, 'EMPRESA_NO_ENCONTRADA', false);
});

test('devolver: RUT contenido en otro o con otro DV → 404, no toma a otra persona', async () => {
  reiniciarEscenario();
  assertError(await llamar(devolver({ rut_trabajador: '2345678-5' })), 404, 'TRABAJADOR_NO_ENCONTRADO', false);
  assert.equal(ultimoDiagnostico().opciones.contienen_cuerpo_en_otro_numero, 1);
  assertError(await llamar(devolver({ rut_trabajador: '12345678-K' })), 404, 'TRABAJADOR_NO_ENCONTRADO', false);
  assert.equal(ultimoDiagnostico().opciones.mismo_cuerpo_otro_dv, 1);
});

test('devolver: con empresas de código parecido elige la exacta y su PDF', async () => {
  reiniciarEscenario();
  const r = await llamar(devolver({ empresa_codigo: '21001' }));
  assert.equal(r.status, 200, r.texto);
  const pdf = Buffer.from(r.body.documento.contenido_base64, 'base64');
  assert.ok(pdf.toString('latin1').includes('%empresa-21001'), 'se descargó el PDF de otra empresa');
});

test('devolver: RUT con puntos encuentra a la trabajadora', async () => {
  reiniciarEscenario();
  const r = await llamar(devolver({ rut_trabajador: '12.345.678-5' }));
  assert.equal(r.status, 200, r.texto);
  assert.ok(Buffer.from(r.body.documento.contenido_base64, 'base64').equals(nubox.PDF));
});

// ---------- Modo devolver: tiempos ----------

test('devolver: extracción excede el tiempo máximo → 504 TIEMPO_AGOTADO a tiempo', async () => {
  reiniciarEscenario();
  process.env.TIEMPO_MAX_EXTRACCION_MS = '3000';
  const r = await llamar(devolver());
  assertError(r, 504, 'TIEMPO_AGOTADO', true);
  assert.ok(r.ms < 4500, `respondió en ${r.ms} ms; debía cortar cerca de 3000 ms`);
  // Aunque el corte viene de afuera del flujo, se sabe en qué paso iba (a los 3 s, en el login)
  assertPaso(r, 'login');
});

test('devolver: cola llena más allá del máximo → 503 SERVICIO_OCUPADO; luego el cupo se libera', async () => {
  reiniciarEscenario();
  // MAX_NAVEGADORES=1: la primera solicitud ocupa el único cupo.
  // (Esto también comprueba que la prueba de TIEMPO_AGOTADO liberó su cupo al cerrar Chromium.)
  const primera = llamar(devolver());
  await new Promise((r) => setTimeout(r, 200));
  process.env.TIEMPO_MAX_COLA_MS = '500';
  const segunda = await llamar(devolver());
  assertError(segunda, 503, 'SERVICIO_OCUPADO', true);
  assert.equal(segunda.headers.get('retry-after'), '30');
  assert.ok(segunda.ms < 2000, `respondió en ${segunda.ms} ms; debía cortar cerca de 500 ms`);
  const r1 = await primera;
  assert.equal(r1.status, 200, r1.texto);
});

test('devolver: si quien llama corta la conexión, se cierra Chromium y se libera el cupo', async () => {
  reiniciarEscenario();
  const corte = new AbortController();
  const inicio = Date.now();
  const llamada = fetch(`${baseUrl}/extraer-liquidacion`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': API_KEY },
    body: JSON.stringify(devolver()),
    signal: corte.signal
  }).catch(() => 'cortada');
  setTimeout(() => corte.abort(), 1000);
  assert.equal(await llamada, 'cortada');
  // Con MAX_NAVEGADORES=1, una nueva solicitud solo obtiene cupo si la anterior lo liberó.
  process.env.TIEMPO_MAX_COLA_MS = '3000';
  const r = await llamar(devolver({ empresa_codigo: '9999' }));
  assertError(r, 404, 'EMPRESA_NO_ENCONTRADA', false);
  assert.ok(Date.now() - inicio < 15000, 'la solicitud cortada siguió ocupando el cupo');
  assert.ok(logs.some((l) => l.includes('devolver error codigo=CLIENTE_DESCONECTADO')));
});

// ---------- Sin código de correo ----------

test('el microservicio ya no envía correos: sin Resend ni variables de correo', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const raiz = path.join(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(raiz, 'package.json'), 'utf8'));
  assert.ok(!('resend' in (pkg.dependencies || {})), 'resend sigue en package.json');
  for (const archivo of ['index.js', 'playwright.js', 'errores.js', 'coincidencias.js']) {
    const codigo = fs.readFileSync(path.join(raiz, archivo), 'utf8');
    assert.doesNotMatch(codigo, /require\(['"]resend['"]\)|RESEND_API_KEY|FROM_EMAIL|emails\.send/, archivo);
  }
});

// ---------- Logs ----------

test('los logs no contienen datos personales ni secretos', () => {
  assert.ok(logs.length > 0);
  const todo = logs.join('\n');
  if (process.env.MOSTRAR_LOGS) process.stdout.write(`\n--- logs capturados ---\n${todo}\n`);
  for (const prohibido of ['12345678', '12.345.678', '2345678', '11222333', CORREO, NOMBRE, 'Juana',
    CREDENCIALES.rut, CREDENCIALES.clave, 'clave-incorrecta', API_KEY,
    // Nombres de empresas y textos de Nubox: el diagnóstico solo muestra formas anónimas
    'Demo', 'Contenedora', 'Prefijo', 'Aviso importante']) {
    assert.ok(!todo.includes(prohibido), `los logs contienen "${prohibido}"`);
  }
  // Hubo diagnósticos con resumen de opciones, y sus formas no tienen letras ni dígitos reales
  const diagnosticos = logs.filter((l) => l.startsWith('devolver diagnostico '));
  assert.ok(diagnosticos.some((l) => l.includes('"formas"')));
  for (const linea of diagnosticos) {
    for (const forma of linea.matchAll(/"formas":\[([^\]]*)\]/g)) assert.doesNotMatch(forma[1], /[b-zA-Z0-9]/, linea);
  }
  // Los errores del modo devolver se registran con su código
  assert.match(todo, /devolver error codigo=EMPRESA_NO_ENCONTRADA/);
  assert.match(todo, /devolver error codigo=TIEMPO_AGOTADO/);
});
