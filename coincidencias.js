// Reglas para elegir la empresa y el trabajador en los selectores de Nubox.
// Solo se acepta la coincidencia exacta: un código o un RUT que solo esté *contenido* en otro
// (p. ej. "1001" dentro de "21001", o el RUT 2.345.678 dentro de 12.345.678) no cuenta.

const LETRA_O_NUMERO = /[\p{L}\p{N}]/u;

// Normaliza un texto de opción para compararlo: espacios colapsados y sin bordes.
function normalizarTexto(texto) {
  return String(texto ?? '').replace(/\s+/g, ' ').trim();
}

// La opción debe EMPEZAR con el código y el código debe terminar ahí: lo que sigue no puede ser
// letra, número ni un punto/coma seguido de número (eso sería un código más largo o un RUT).
// Ejemplos con código "1001": "1001 - Empresa" sí; "10012 - Otra", "21001 - Otra", "1001.5" no.
function coincideCodigoEmpresa(textoOpcion, codigo) {
  const texto = normalizarTexto(textoOpcion).toLocaleUpperCase('es-CL');
  const buscado = normalizarTexto(codigo).toLocaleUpperCase('es-CL');
  if (!buscado || !texto.startsWith(buscado)) return false;

  const resto = texto.slice(buscado.length);
  if (resto === '') return true;
  if (LETRA_O_NUMERO.test(resto[0])) return false;
  if (/^[.,]\p{N}/u.test(resto)) return false;
  return true;
}

// Separa un RUT "12.345.678-5" / "12345678-k" en cuerpo sin puntos ni ceros a la izquierda y DV
// en mayúscula. Devuelve null si no tiene ese formato.
function partirRut(rut) {
  const m = String(rut ?? '').replace(/[\s.]/g, '').toUpperCase().match(/^0*(\d+)-([\dK])$/);
  return m ? { cuerpo: m[1], dv: m[2] } : null;
}

// RUTs (cuerpo con o sin puntos, guion y DV) que aparecen en un texto. Un RUT no puede empezar
// ni terminar a mitad de otro número: antes no puede haber un dígito ni un punto, y después no
// puede haber letra, dígito, guion ni ".dígito".
const RUT_EN_TEXTO = /(?<![\p{N}.])(\d{1,3}(?:\.\d{3})+|\d+)-([\dkK])(?![\p{L}\p{N}-]|\.\p{N})/gu;

// La opción contiene exactamente ese RUT: mismo cuerpo y mismo dígito verificador. Un número sin
// DV (p. ej. el código de colaborador en «RUT - NOMBRE - código») no cuenta como RUT.
function coincideRut(textoOpcion, rut) {
  const buscado = partirRut(rut);
  if (!buscado) return false;
  for (const m of normalizarTexto(textoOpcion).matchAll(RUT_EN_TEXTO)) {
    const cuerpo = m[1].replace(/\./g, '').replace(/^0+/, '');
    if (cuerpo === buscado.cuerpo && m[2].toUpperCase() === buscado.dv) return true;
  }
  return false;
}

// Espera hasta que en la página haya exactamente UNA opción visible (role="option") que cumpla
// `coincide` y la elige. Si no aparece ninguna antes de `timeoutMs`, o hay más de una, lanza un
// error con `mensaje`. El RUT/código buscado nunca entra a un localizador de Playwright, así que
// tampoco puede aparecer en sus mensajes de error (que terminan en los logs).
// Se clickea el mismo nodo cuyo texto se comparó (no "la opción n° i"), para que un re-render
// de la lista entre la lectura y el click no lleve a elegir otra opción.
async function elegirOpcionExacta(page, coincide, { timeoutMs, mensaje, intervaloMs = 250 }) {
  const limite = Date.now() + timeoutMs;
  for (;;) {
    const nodos = await page.getByRole('option').elementHandles();
    try {
      const textos = await Promise.all(nodos.map((n) => n.innerText().catch(() => '')));
      const elegidos = nodos.filter((_, i) => coincide(textos[i]));
      if (elegidos.length > 1) throw new Error(`${mensaje} (más de una opción coincide)`);
      if (elegidos.length === 1) return await elegidos[0].click();
    } finally {
      await Promise.all(nodos.map((n) => n.dispose().catch(() => {})));
    }
    if (Date.now() >= limite) throw new Error(mensaje);
    await page.waitForTimeout(intervaloMs);
  }
}

module.exports = { coincideCodigoEmpresa, coincideRut, partirRut, elegirOpcionExacta };
