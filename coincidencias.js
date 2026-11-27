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
// Si falla, el error lleva `opciones`: el resumen anónimo (`resumir`) de lo último que se vio.
async function elegirOpcionExacta(page, coincide, { timeoutMs, mensaje, intervaloMs = 250, resumir }) {
  const limite = Date.now() + timeoutMs;
  const fallar = (texto, textos) => {
    const error = new Error(texto);
    if (resumir) error.opciones = resumir(textos);
    return error;
  };
  for (;;) {
    const nodos = await page.getByRole('option').elementHandles();
    let textos;
    try {
      textos = await Promise.all(nodos.map((n) => n.innerText().catch(() => '')));
      const elegidos = nodos.filter((_, i) => coincide(textos[i]));
      if (elegidos.length > 1) throw fallar(`${mensaje} (más de una opción coincide)`, textos);
      if (elegidos.length === 1) return await elegidos[0].click();
    } finally {
      await Promise.all(nodos.map((n) => n.dispose().catch(() => {})));
    }
    if (Date.now() >= limite) throw fallar(mensaje, textos);
    await page.waitForTimeout(intervaloMs);
  }
}

// ---------- Resúmenes anónimos de las opciones (para diagnosticar sin datos personales) ----------

// Forma de un texto sin su contenido: cada palabra pasa a "a" y cada dígito a "#".
// "12.345.678-5 Juana Prueba" → "##.###.###-# a a"; "C-010 - Empresa SpA" → "a-### - a a".
// Sin dígitos ni letras originales, no puede contener un RUT, un nombre ni un código.
function formaAnonima(texto) {
  return normalizarTexto(texto).slice(0, 40).replace(/\p{L}+/gu, 'a').replace(/\p{N}/gu, '#');
}

// Hasta `max` formas distintas, en el orden en que aparecen.
function formasDistintas(textos, max = 5) {
  return [...new Set(textos.map(formaAnonima))].slice(0, max);
}

// Cuántas opciones de empresa calzan exacto, cuántas empiezan o contienen el código sin calzar
// (pista de que el formato de Nubox es otro) y la forma de las primeras.
function resumirOpcionesEmpresa(textos, codigo) {
  const lista = textos || [];
  const buscado = normalizarTexto(codigo).toLocaleUpperCase('es-CL');
  const normal = lista.map((t) => normalizarTexto(t).toLocaleUpperCase('es-CL'));
  return {
    total: lista.length,
    exactas: lista.filter((t) => coincideCodigoEmpresa(t, codigo)).length,
    empiezan_con_codigo: buscado ? normal.filter((t) => t.startsWith(buscado)).length : 0,
    contienen_codigo: buscado ? normal.filter((t) => t.includes(buscado)).length : 0,
    formas: formasDistintas(lista)
  };
}

// Cuántas opciones de colaborador muestran un RUT, cuántas calzan exacto, cuántas tienen el mismo
// cuerpo con otro DV o contienen el cuerpo dentro de otro número, y la forma de las primeras.
function resumirOpcionesRut(textos, rut) {
  const lista = textos || [];
  const buscado = partirRut(rut);
  let conRut = 0, exactas = 0, otroDv = 0, contienenCuerpo = 0;
  for (const texto of lista) {
    const tokens = [...normalizarTexto(texto).matchAll(RUT_EN_TEXTO)].map((m) => ({
      cuerpo: m[1].replace(/\./g, '').replace(/^0+/, ''), dv: m[2].toUpperCase()
    }));
    if (tokens.length) conRut++;
    if (!buscado) continue;
    if (tokens.some((t) => t.cuerpo === buscado.cuerpo && t.dv === buscado.dv)) exactas++;
    else if (tokens.some((t) => t.cuerpo === buscado.cuerpo)) otroDv++;
    else if (texto.replace(/\./g, '').includes(buscado.cuerpo)) contienenCuerpo++;
  }
  return {
    total: lista.length,
    con_rut: conRut,
    exactas,
    mismo_cuerpo_otro_dv: otroDv,
    contienen_cuerpo_en_otro_numero: contienenCuerpo,
    formas: formasDistintas(lista)
  };
}

module.exports = {
  coincideCodigoEmpresa, coincideRut, partirRut, elegirOpcionExacta,
  formaAnonima, resumirOpcionesEmpresa, resumirOpcionesRut
};
