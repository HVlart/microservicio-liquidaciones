// Nubox simulado para pruebas locales. Reproduce solo lo que recorre playwright.js:
// login, menú de Remuneraciones, selector de empresa, período, colaborador, menú "Acciones"
// y la descarga del PDF.
const http = require('http');

const CREDENCIALES = { rut: '11111111-1', clave: 'clave-prueba' };
// Además de la empresa y la trabajadora "reales" hay entradas que contienen el código o el RUT
// buscados, para comprobar que solo se elige la coincidencia exacta:
// - "10012" contiene "0012" en medio y "21001" empieza con "2100" (código más largo).
// - "12345678-5" contiene el RUT de 7 dígitos "2345678" (y su cuerpo con otro DV).
const EMPRESAS = [
  { codigo: '1001', nombre: '1001 - Empresa Demo SpA' },
  { codigo: '10012', nombre: '10012 - Empresa Contenedora SpA' },
  { codigo: '21001', nombre: '21001 - Empresa Prefijo Ltda' }
];
const COLABORADORES = {
  '1001': [{ rut: '12345678-5', nombre: '12345678-5 Juana Prueba' }],
  '10012': [{ rut: '12345678-5', nombre: '12345678-5 Juana Prueba' }],
  '21001': [{ rut: '12345678-5', nombre: '12345678-5 Juana Prueba' }]
};
// Liquidaciones existentes: empresa|período(MM/YYYY)|rut → id del documento.
// Cada empresa entrega un PDF distinto, para detectar si se descargó el de otra.
const LIQUIDACIONES = new Map([
  ['1001|10/2026|12345678-5', 'abc123'],
  ['10012|10/2026|12345678-5', 'empresa-10012'],
  ['21001|10/2026|12345678-5', 'empresa-21001']
]);

// PDF mínimo válido
const PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n' +
  '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n' +
  '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]>>endobj\n' +
  'trailer<</Root 1 0 R>>\n%%EOF\n',
  'latin1'
);
// PDF válido pero distinto para los documentos de las otras empresas
const pdfDe = (id) => (id === 'abc123' ? PDF : Buffer.concat([PDF, Buffer.from(`%${id}\n`, 'latin1')]));

const PAGINA_LOGIN = `<!doctype html><html><body>
<h1>Nubox simulado</h1>
<input id="rut" aria-label="Ingresa tu rut">
<input id="clave" type="password" aria-label="Ingresa tu contraseña">
<button id="ingresar">Ingresar</button>
<p id="mensaje"></p>
<script>
document.getElementById('ingresar').onclick = async () => {
  const r = await fetch('/api/login', { method: 'POST', body: JSON.stringify({
    rut: document.getElementById('rut').value, clave: document.getElementById('clave').value }) });
  if (r.ok) location.href = '/app'; else document.getElementById('mensaje').textContent = 'Credenciales inválidas';
};
</script></body></html>`;

const PAGINA_APP = `<!doctype html><html><body>
<span id="rem">Remuneraciones 2</span>
<div id="menu" hidden><button id="mov">Movimientos</button></div>
<div id="submenu" hidden><button id="liq">Liquidaciones de Sueldo</button></div>
<div id="vista" hidden>
  <div id="page-header"><input id="empresa" aria-label="Empresa"></div>
  <ul id="lista-empresas" role="listbox" hidden></ul>
  <input id="desde" aria-label="MM/YYYY"> <input id="hasta" aria-label="MM/YYYY">
  <input id="colab" aria-label="Todos los colaboradores">
  <ul id="lista-colab" role="listbox" hidden></ul>
  <div id="resultado"></div>
</div>
<script>
const $ = (id) => document.getElementById(id);
let empresa = null;
$('rem').onclick = () => { $('menu').hidden = false; };
$('mov').onclick = () => { $('submenu').hidden = false; };
$('liq').onclick = () => { $('vista').hidden = false; };
function llenar(lista, items, alElegir) {
  lista.innerHTML = '';
  for (const item of items) {
    const li = document.createElement('li');
    li.setAttribute('role', 'option');
    li.textContent = item.nombre;
    li.onclick = () => { lista.hidden = true; alElegir(item); };
    lista.appendChild(li);
  }
  lista.hidden = false;
}
$('empresa').onclick = async () => {
  const items = await (await fetch('/api/empresas')).json();
  llenar($('lista-empresas'), items, (e) => { empresa = e.codigo; $('empresa').value = e.nombre; });
};
$('colab').onclick = async () => {
  const items = await (await fetch('/api/colaboradores?empresa=' + encodeURIComponent(empresa))).json();
  llenar($('lista-colab'), items, async (c) => {
    $('colab').value = c.nombre;
    const q = new URLSearchParams({ empresa, periodo: $('desde').value, rut: c.rut });
    const r = await (await fetch('/api/liquidacion?' + q)).json();
    $('resultado').innerHTML = r.id ? '<button id="acciones">Acciones</button>' : '<p>Sin resultados</p>';
    if (r.id) $('acciones').onclick = () => abrirMenu(r.id);
  });
};
function abrirMenu(id) {
  $('resultado').insertAdjacentHTML('beforeend',
    '<div role="menu"><div role="menuitem" id="mi-pdf" tabindex="-1">Descargar PDF</div></div>' +
    '<div id="formatos" hidden><div id="papel">Papel blanco hoja completa</div></div>' +
    '<div id="dialogo" hidden><button id="descargar">Descargar PDF</button></div>');
  $('mi-pdf').onmouseenter = () => { $('formatos').hidden = false; };
  $('papel').onclick = () => { $('dialogo').hidden = false; };
  $('descargar').onclick = () => { fetch('/reportes/liquidacion-' + id + '.pdf'); };
}
</script></body></html>`;

function crearNuboxSimulado() {
  // Escenario configurable por prueba
  // - menuRenombrado: Nubox cambió el nombre del botón "Liquidaciones de Sueldo".
  // - modalBloqueante: tras el login aparece un aviso que tapa toda la pantalla.
  // - empresasCodigoAlFinal: las opciones de empresa muestran el código al final, no al inicio.
  const escenario = { loginStatus: 200, pdfInvalido: false, menuRenombrado: false, modalBloqueante: false, empresasCodigoAlFinal: false };
  const paginaApp = () => {
    let pagina = PAGINA_APP;
    if (escenario.menuRenombrado) pagina = pagina.replace('>Liquidaciones de Sueldo<', '>Liquidaciones<');
    if (escenario.modalBloqueante) {
      pagina = pagina.replace('</body>',
        '<div role="dialog" aria-modal="true" style="position:fixed;inset:0;background:rgba(0,0,0,.4);z-index:10">Aviso importante</div></body>');
    }
    return pagina;
  };
  const peticiones = { nubox: 0 }; // peticiones recibidas: permite comprobar que no se consultó Nubox

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    peticiones.nubox++;
    let cuerpo = '';
    req.on('data', (c) => { cuerpo += c; });
    req.on('end', () => {
      const html = (status, contenido) => {
        res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
        res.end(contenido);
      };
      const json = (status, datos) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(datos));
      };

      if (url.pathname === '/Login') {
        if (escenario.loginStatus !== 200) return html(escenario.loginStatus, '<h1>Servicio no disponible</h1>');
        return html(200, PAGINA_LOGIN);
      }
      if (url.pathname === '/api/login') {
        const { rut, clave } = JSON.parse(cuerpo || '{}');
        const ok = rut === CREDENCIALES.rut && clave === CREDENCIALES.clave;
        return json(ok ? 200 : 401, { ok });
      }
      if (url.pathname === '/app') return html(200, paginaApp());
      if (url.pathname === '/api/empresas') {
        if (!escenario.empresasCodigoAlFinal) return json(200, EMPRESAS);
        return json(200, EMPRESAS.map((e) => ({ ...e, nombre: e.nombre.replace(/^(\S+) - (.*)$/, '$2 ($1)') })));
      }
      if (url.pathname === '/api/colaboradores') {
        return json(200, COLABORADORES[url.searchParams.get('empresa')] || []);
      }
      if (url.pathname === '/api/liquidacion') {
        const clave = [url.searchParams.get('empresa'), url.searchParams.get('periodo'), url.searchParams.get('rut')].join('|');
        return json(200, LIQUIDACIONES.has(clave) ? { id: LIQUIDACIONES.get(clave) } : {});
      }
      if (url.pathname.startsWith('/reportes/')) {
        const id = url.pathname.match(/liquidacion-(.+)\.pdf$/)?.[1];
        res.writeHead(200, { 'content-type': 'application/pdf' });
        return res.end(escenario.pdfInvalido ? '<html>Sesión expirada</html>' : pdfDe(id));
      }
      html(404, 'no encontrado');
    });
  });

  return {
    escenario,
    peticiones,
    PDF,
    iniciar: () => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`))),
    detener: () => new Promise((resolve) => server.close(resolve))
  };
}

module.exports = { crearNuboxSimulado, CREDENCIALES };
