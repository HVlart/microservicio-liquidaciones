const { chromium } = require('playwright');
const {
  coincideCodigoEmpresa, coincideRut, elegirOpcionExacta, resumirOpcionesEmpresa, resumirOpcionesRut
} = require('./coincidencias');

const NUBOX_LOGIN_URL_DEFECTO = 'https://web.nubox.com/Login';
const NUBOX_PDF_ORIGEN_DEFECTO = 'https://app.nubox.com';
// Es el mismo valor que Playwright usa por defecto: en producción no cambia nada.
const TIMEOUT_ACCION_DEFECTO_MS = 30000;
// Espera explícita del botón "Acciones" (ya existía con este valor).
const TIMEOUT_ACCIONES_MS = 15000;

// Se lee en cada llamada para que las pruebas puedan apuntar a un Nubox simulado.
function configNubox() {
  return {
    loginUrl: process.env.NUBOX_LOGIN_URL || NUBOX_LOGIN_URL_DEFECTO,
    pdfOrigen: process.env.NUBOX_PDF_ORIGEN || NUBOX_PDF_ORIGEN_DEFECTO,
    timeoutAccionMs: Number(process.env.NUBOX_TIMEOUT_ACCION_MS) || TIMEOUT_ACCION_DEFECTO_MS
  };
}

function lanzarNavegador() {
  return chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });
}

// ---------- Diagnóstico ----------
// Todo lo que se agrega a un error para diagnosticarlo usa vocabulario fijo o formas anónimas
// (ver coincidencias.js): nunca RUT, nombres, correos ni textos de Nubox.

// Pasos del flujo, en orden.
const PASOS = ['login', 'menu', 'empresa', 'periodo', 'trabajador', 'acciones', 'descarga'];

// Textos de la pantalla de Nubox que usa el flujo. El diagnóstico solo dice cuáles están visibles.
const TEXTOS_CLAVE = [
  'Acceder de todas formas', 'Remuneraciones 2', 'Movimientos', 'Liquidaciones de Sueldo',
  'Todos los colaboradores', 'Acciones', 'Descargar PDF', 'Papel blanco hoja completa'
];

// Pistas que deja Playwright en el detalle del error (el log guarda solo la primera línea).
const PISTAS = [
  [/intercepts pointer events/, 'otro-elemento-tapa-el-clic'],
  [/element is not visible/, 'elemento-no-visible'],
  [/element is not enabled|element is disabled/, 'elemento-deshabilitado'],
  [/element is not stable/, 'elemento-en-movimiento'],
  [/strict mode violation/, 'varios-elementos-coinciden'],
  [/has been closed|Target closed/, 'navegador-cerrado']
];

function pistasDeError(error) {
  const mensaje = String(error?.message || '');
  const pistas = PISTAS.filter(([patron]) => patron.test(mensaje)).map(([, pista]) => pista);
  const red = mensaje.match(/net::(ERR_[A-Z_]+)/);
  if (red) pistas.push(`red-${red[1]}`);
  if (/Timeout \d+ms exceeded/.test(mensaje)) {
    // "locator resolved to" = Playwright encontró el elemento pero no pudo usarlo
    pistas.push(/locator resolved to/.test(mensaje) ? 'elemento-encontrado-pero-no-usable' : 'elemento-nunca-aparecio');
  }
  return pistas;
}

// Qué había en pantalla al fallar, sin contenido: ruta (dígitos como #), si sigue el formulario de
// login, qué textos clave del flujo están visibles y cuántos diálogos, botones, opciones e iframes
// hay. Tope de 3 s para no demorar la respuesta; si la página ya se cerró, devuelve lo que pudo.
async function diagnosticoPantalla(page) {
  if (!page) return null;
  const visible = (loc) => loc.first().isVisible().catch(() => false);
  const contar = (loc) => loc.count().catch(() => null);
  const leer = async () => {
    const d = {};
    try { d.ruta = new URL(page.url()).pathname.replace(/\p{N}/gu, '#').slice(0, 60); } catch { d.ruta = null; }
    d.formulario_login = await visible(page.getByRole('textbox', { name: 'Ingresa tu rut' }));
    d.textos_visibles = [];
    for (const texto of TEXTOS_CLAVE) {
      if (await visible(page.getByText(texto, { exact: true }))) d.textos_visibles.push(texto);
    }
    d.dialogos_visibles = await contar(page.locator('[role="dialog"]:visible, [aria-modal="true"]:visible'));
    d.botones_visibles = await contar(page.locator('button:visible, [role="button"]:visible'));
    d.opciones_visibles = await contar(page.getByRole('option'));
    d.iframes = await contar(page.locator('iframe'));
    return d;
  };
  let timer;
  try {
    return await Promise.race([
      leer(),
      new Promise((resolve) => { timer = setTimeout(() => resolve({ incompleto: true }), 3000); })
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Sigue el avance del flujo: paso y acción en curso, y cuánto tardó cada paso. Al fallar un paso,
// etiqueta el error con un código estable (error.codigo, sin tocar su mensaje) y con el
// diagnóstico: error.paso, error.accion, error.pistas, error.pantalla y error.duraciones.
function crearSeguimiento() {
  const seg = {
    page: null,
    pasoActual: null,
    accionActual: null,
    duraciones: {},
    accion(nombre) { seg.accionActual = nombre; },
    // Copia en `error` dónde iba el flujo (también para errores que no nacen en un paso, como
    // el aborto por tiempo o por desconexión del cliente).
    anotar(error) {
      if (!error || typeof error !== 'object' || error.paso) return;
      error.paso = seg.pasoActual;
      error.accion = seg.accionActual;
      error.duraciones = { ...seg.duraciones };
    },
    async paso(codigo, nombre, fn) {
      seg.pasoActual = nombre;
      seg.accionActual = null;
      const inicio = Date.now();
      try {
        return await fn();
      } catch (error) {
        if (error && typeof error === 'object') {
          if (!error.codigo) error.codigo = codigo;
          if (!error.paso) {
            seg.duraciones[nombre] = Date.now() - inicio;
            seg.anotar(error);
            error.pistas = pistasDeError(error);
            error.pantalla = await diagnosticoPantalla(seg.page);
          }
        }
        throw error;
      } finally {
        if (seg.duraciones[nombre] === undefined) seg.duraciones[nombre] = Date.now() - inicio;
      }
    }
  };
  return seg;
}

function nombreMesLiquidacion(mes, anio) {
  return new Intl.DateTimeFormat('es-CL', { month: 'long' }).format(new Date(anio, mes - 1));
}

function nombreArchivoLiquidacion(mes, anio) {
  return `Liquidacion_${nombreMesLiquidacion(mes, anio)}_${anio}.pdf`;
}

// Navegación por Nubox: inicia sesión, ubica la liquidación y descarga el PDF.
// No valida el contenido ni envía nada.
// `seg` (crearSeguimiento) registra en qué paso y acción va, para el diagnóstico.
async function descargarPdfLiquidacion(browser, { rut_trabajador, empresa_codigo, periodo }, seg) {
  const { loginUrl, pdfOrigen, timeoutAccionMs } = configNubox();
  const { accion } = seg;

  const context = await browser.newContext({ acceptDownloads: true });
  context.setDefaultTimeout(timeoutAccionMs);
  context.setDefaultNavigationTimeout(timeoutAccionMs);
  const page = await context.newPage();
  seg.page = page;

  // Capturar la URL del PDF monitoreando las responses
  let pdfUrl = null;
  page.on('response', async (response) => {
    const contentType = response.headers()['content-type'] || '';
    const url = response.url();
    if (
      (contentType.includes('application/pdf') || url.includes('.pdf')) &&
      url.startsWith(pdfOrigen)
    ) {
      console.log('PDF URL capturada');
      pdfUrl = url;
    }
  });

  // LOGIN: termina cuando la aplicación muestra "Remuneraciones 2" (si el login falló, no aparece)
  await seg.paso('NUBOX_NO_DISPONIBLE', 'login', async () => {
    accion('abrir-login');
    await page.goto(loginUrl);

    // Escribir RUT simulando tipeo real para que Nubox habilite el botón
    accion('campo-rut');
    await page.getByRole('textbox', { name: 'Ingresa tu rut' }).click();
    await page.getByRole('textbox', { name: 'Ingresa tu rut' }).type(process.env.NUBOX_RUT, { delay: 100 });

    // Click en contraseña y escribir
    accion('campo-clave');
    await page.getByRole('textbox', { name: 'Ingresa tu contraseña' }).click();
    await page.getByRole('textbox', { name: 'Ingresa tu contraseña' }).type(process.env.NUBOX_PASSWORD, { delay: 100 });

    // Esperar que el botón se habilite
    accion('boton-ingresar');
    await page.waitForTimeout(1000);
    await page.getByRole('button', { name: 'Ingresar' }).click();

    // Manejar sesión activa — opcional
    accion('aviso-sesion-activa');
    try {
      await page.getByRole('button', { name: 'Acceder de todas formas' }).waitFor({ timeout: 5000 });
      await page.getByRole('button', { name: 'Acceder de todas formas' }).click();
    } catch {
      // No apareció, continuar normal
    }

    accion('esperar-inicio');
    await page.getByText('Remuneraciones 2').waitFor();
  });

  // MENÚ: navegar a Liquidaciones de Sueldo y abrir el selector de empresa
  await seg.paso('NUBOX_NO_DISPONIBLE', 'menu', async () => {
    accion('menu-remuneraciones-2');
    await page.getByText('Remuneraciones 2').click();
    accion('boton-movimientos');
    await page.getByRole('button', { name: 'Movimientos' }).first().click();
    accion('liquidaciones-de-sueldo');
    await page.getByRole('button', { name: 'Liquidaciones de Sueldo' }).click();
    accion('abrir-selector-empresa');
    await page.locator('#page-header').getByRole('textbox').click();
  });

  // SELECCIONAR EMPRESA: la opción debe empezar con el código exacto (no "21001" para "1001")
  await seg.paso('EMPRESA_NO_ENCONTRADA', 'empresa', () => {
    accion('elegir-opcion');
    return elegirOpcionExacta(page, (texto) => coincideCodigoEmpresa(texto, empresa_codigo), {
      timeoutMs: timeoutAccionMs,
      mensaje: 'Empresa no encontrada en Nubox',
      resumir: (textos) => resumirOpcionesEmpresa(textos, empresa_codigo)
    });
  });

  // FILTRAR PERÍODO
  await seg.paso('NUBOX_NO_DISPONIBLE', 'periodo', async () => {
    accion('periodo-desde');
    await page.getByRole('textbox', { name: 'MM/YYYY' }).first().fill(periodo);
    await page.keyboard.press('Enter');
    accion('periodo-hasta');
    await page.getByRole('textbox', { name: 'MM/YYYY' }).nth(1).fill(periodo);
    await page.keyboard.press('Enter');

    accion('abrir-selector-colaboradores');
    await page.getByRole('textbox', { name: 'Todos los colaboradores' }).click();
  });

  // SELECCIONAR COLABORADOR: por RUT exacto (no "12.345.678-5" para "2.345.678-5")
  await seg.paso('TRABAJADOR_NO_ENCONTRADO', 'trabajador', () => {
    accion('elegir-opcion');
    return elegirOpcionExacta(page, (texto) => coincideRut(texto, rut_trabajador), {
      timeoutMs: timeoutAccionMs,
      mensaje: 'Trabajador no encontrado en Nubox',
      resumir: (textos) => resumirOpcionesRut(textos, rut_trabajador)
    });
  });

  // ESPERAR BOTÓN ACCIONES (si no aparece, no hay liquidación para ese período)
  await seg.paso('DOCUMENTO_NO_ENCONTRADO', 'acciones', () => {
    accion('esperar-boton-acciones');
    return page.getByRole('button', { name: 'Acciones' }).waitFor({ timeout: Math.min(TIMEOUT_ACCIONES_MS, timeoutAccionMs) });
  });

  // ABRIR MENÚ Y DESCARGAR PDF
  return seg.paso('NUBOX_NO_DISPONIBLE', 'descarga', async () => {
    accion('boton-acciones');
    await page.getByRole('button', { name: 'Acciones' }).click();
    accion('menu-descargar-pdf');
    await page.getByRole('menuitem', { name: 'Descargar PDF' }).hover();
    await page.waitForTimeout(500);
    accion('papel-blanco');
    await page.getByText('Papel blanco hoja completa').click();
    await page.waitForTimeout(500);
    accion('boton-descargar-pdf');
    await page.getByRole('button', { name: 'Descargar PDF' }).click();

    // Esperar que se capture la URL del PDF
    accion('capturar-url-pdf');
    await page.waitForTimeout(5000);

    if (!pdfUrl) {
      throw new Error('No se pudo capturar la URL del PDF');
    }

    // Descargar el PDF usando la URL capturada con las cookies de sesión
    accion('bajar-pdf');
    const pdfResponse = await page.request.get(pdfUrl);
    const buffer = await pdfResponse.body();
    return { buffer, status: pdfResponse.status() };
  });
}

// Modo "devolver": obtiene la liquidación y la entrega a quien llama, sin enviar correo.
// `signal` permite abortar (tiempo agotado o cliente desconectado): se cierra Chromium de
// inmediato y se lanza el motivo del aborto (un error con `codigo`).
async function obtenerLiquidacion({ rut_trabajador, empresa_codigo, mes, anio, signal }) {
  const periodo = `${String(mes).padStart(2, '0')}/${anio}`;

  if (signal?.aborted) throw signal.reason;

  const seg = crearSeguimiento();
  const browser = await lanzarNavegador();
  // Se anota el paso en curso antes de cerrar Chromium: así un TIEMPO_AGOTADO o un
  // CLIENTE_DESCONECTADO también dice dónde iba el flujo.
  const alAbortar = () => { seg.anotar(signal.reason); browser.close().catch(() => {}); };
  signal?.addEventListener('abort', alAbortar, { once: true });

  try {
    if (signal?.aborted) throw signal.reason;
    console.log(`Iniciando obtención (devolver): ${empresa_codigo} | ${periodo}`);

    const { buffer, status } = await descargarPdfLiquidacion(browser, { rut_trabajador, empresa_codigo, periodo }, seg);

    // Se verifica que lo descargado sea realmente un PDF.
    const esPdf = status >= 200 && status < 300 && buffer.subarray(0, 5).toString('latin1') === '%PDF-';
    if (!esPdf) {
      const error = new Error(`Respuesta de Nubox no es un PDF (HTTP ${status}, ${buffer.length} bytes)`);
      error.codigo = 'NUBOX_NO_DISPONIBLE';
      seg.accion('validar-pdf');
      seg.anotar(error);
      throw error;
    }

    return { pdf: buffer, nombre_archivo: nombreArchivoLiquidacion(mes, anio), duraciones: { ...seg.duraciones } };
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    throw error;
  } finally {
    signal?.removeEventListener('abort', alAbortar);
    await browser.close().catch(() => {});
  }
}

function normalizarRut(rut) {
  return String(rut).replace(/\./g, '').replace(/-/g, '').trim().toUpperCase();
}

function quitarAcentos(texto) {
  return texto.normalize('NFD').replace(/[̀-ͯ]/g, '');
}

function parsearNumero(texto) {
  return parseFloat(String(texto).replace(',', '.'));
}

function detectarColumnas(textosFila) {
  const normalizados = textosFila.map(t => quitarAcentos(t).toLowerCase());
  const idxRut = normalizados.findIndex(t => t.includes('rut'));
  const idxDisponibles = normalizados.findIndex(t => t.includes('disponible'));
  const idxUsados = normalizados.findIndex(t => t.includes('usado'));
  const idxSaldo = normalizados.findIndex(t => t.includes('saldo'));

  if (idxRut === -1 || idxDisponibles === -1 || idxUsados === -1 || idxSaldo === -1) {
    return null;
  }

  return { rut: idxRut, disponibles: idxDisponibles, usados: idxUsados, saldo: idxSaldo };
}

async function consultarSaldoVacaciones({ rut_trabajador, numero_cliente }) {
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  const context = await browser.newContext();
  const page = await context.newPage();

  try {
    console.log(`Consultando saldo de vacaciones: ${numero_cliente}`);

    // LOGIN
    await page.goto('https://web.nubox.com/Login');

    await page.getByRole('textbox', { name: 'Ingresa tu rut' }).click();
    await page.getByRole('textbox', { name: 'Ingresa tu rut' }).type(process.env.NUBOX_RUT, { delay: 100 });

    await page.getByRole('textbox', { name: 'Ingresa tu contraseña' }).click();
    await page.getByRole('textbox', { name: 'Ingresa tu contraseña' }).type(process.env.NUBOX_PASSWORD, { delay: 100 });

    await page.waitForTimeout(1000);
    await page.getByRole('button', { name: 'Ingresar' }).click();

    // Manejar sesión activa — opcional
    try {
      await page.getByRole('button', { name: 'Acceder de todas formas' }).waitFor({ timeout: 5000 });
      await page.getByRole('button', { name: 'Acceder de todas formas' }).click();
    } catch {
      // No apareció, continuar normal
    }

    // NAVEGAR A COMPROBANTES DE FERIADOS
    await page.getByText('Remuneraciones 2').click();
    await page.getByRole('button', { name: 'Movimientos' }).first().click();
    await page.getByRole('button', { name: 'Comprobantes de Feriados' }).click();

    const frame = page.frameLocator('iframe[name="remMovimientosComprobanteFeriado.asp"]');

    // SELECCIONAR EMPRESA (SujetoContable)
    const sujetoSelect = frame.locator('#SujetoContable');
    await sujetoSelect.waitFor({ timeout: 15000 });

    const opciones = sujetoSelect.locator('option');
    const textosOpciones = await opciones.allTextContents();
    // Código exacto al inicio: "12" no debe tomar "123 - Otra empresa"
    const indiceMatch = textosOpciones.findIndex(t => coincideCodigoEmpresa(t, numero_cliente));

    if (indiceMatch === -1) {
      throw new Error(`Empresa no encontrada en Nubox: ${numero_cliente}`);
    }

    const valorMatch = await opciones.nth(indiceMatch).getAttribute('value');
    await sujetoSelect.selectOption(valorMatch);

    // Esperar a que Nubox procese el postback del cambio de empresa (ASP clásico)
    await frame.locator('body').waitFor();
    await page.waitForTimeout(1500);

    // ABRIR REPORTE VACACIONES (abre un iframe nuevo y separado)
    await frame.getByRole('link', { name: 'Reporte Vacaciones' }).click();

    await page.waitForSelector('iframe[name="remReporteVacacionesFuncionarios.asp"]', { timeout: 15000 });
    const reporteFrame = page.frameLocator('iframe[name="remReporteVacacionesFuncionarios.asp"]');

    // ESPERAR CARGA DE TABLA (queda cargando unos segundos)
    await reporteFrame.getByText('Saldo', { exact: false }).first().waitFor({ timeout: 15000 });

    // BUSCAR FILA DEL TRABAJADOR (con soporte de paginación)
    const rutNormalizado = normalizarRut(rut_trabajador);
    let filaEncontrada = null;
    const MAX_PAGINAS = 20;

    for (let pagina = 0; pagina < MAX_PAGINAS && !filaEncontrada; pagina++) {
      // Tabla de resultados: debe contener las columnas "Rut" y "Saldo" a la vez,
      // para no confundirla con el selector de empresa (#SujetoContable) u otras tablas de layout
      const tablaResultados = reporteFrame.locator('table').filter({ hasText: 'Saldo' }).filter({ hasText: 'Rut' }).first();
      const filas = tablaResultados.locator('tr');
      const totalFilas = await filas.count();
      let indicesColumnas = null;

      for (let i = 0; i < totalFilas; i++) {
        const celdas = filas.nth(i).locator('th, td');
        const textosCelda = (await celdas.allTextContents()).map(t => t.trim());

        if (!indicesColumnas) {
          indicesColumnas = detectarColumnas(textosCelda);
          continue;
        }

        const rutFilaNormalizado = textosCelda[indicesColumnas.rut] ? normalizarRut(textosCelda[indicesColumnas.rut]) : null;

        if (rutFilaNormalizado === rutNormalizado) {
          filaEncontrada = {
            dias_acumulados: parsearNumero(textosCelda[indicesColumnas.disponibles]),
            dias_utilizados: parsearNumero(textosCelda[indicesColumnas.usados]),
            saldo_antes: parsearNumero(textosCelda[indicesColumnas.saldo]),
          };
          break;
        }
      }

      if (filaEncontrada) break;

      // Verificar si existe paginación
      const siguiente = reporteFrame.getByRole('link', { name: /siguiente|next|»|›/i })
        .or(reporteFrame.getByRole('button', { name: /siguiente|next|»|›/i }));

      const haySiguiente = await siguiente.count();
      if (haySiguiente === 0) break;

      const disabled = await siguiente.first().getAttribute('disabled');
      if (disabled !== null) break;

      await siguiente.first().click();
      await page.waitForTimeout(1000);
    }

    if (!filaEncontrada) {
      const error = new Error('Trabajador no encontrado en el reporte de vacaciones de Nubox');
      error.statusCode = 404;
      throw error;
    }

    console.log('Saldo de vacaciones encontrado');

    return {
      ...filaEncontrada,
      consultado_en: new Date().toISOString()
    };

  } finally {
    await browser.close();
  }
}

module.exports = { obtenerLiquidacion, consultarSaldoVacaciones, PASOS };
