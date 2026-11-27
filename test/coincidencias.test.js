// Pruebas unitarias de las reglas de coincidencia exacta (empresa por código, trabajador por RUT).
// Cada caso indica también qué hacía el regex anterior (sin anclar), para dejar a la vista
// los casos que antes calzaban mal.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { coincideCodigoEmpresa, coincideRut, partirRut } = require('../coincidencias');

// Lo que hacía playwright.js antes de este cambio
const antesEmpresa = (texto, codigo) => new RegExp(codigo, 'i').test(texto);
const antesRut = (texto, rut) => new RegExp(rut.split('-')[0], 'i').test(texto);

test('empresa: solo calza el código exacto al inicio de la opción', () => {
  const casos = [
    // [texto de la opción, código pedido, ¿debe calzar?, ¿calzaba antes?]
    ['1001 - Empresa Demo SpA', '1001', true, true],
    ['  1001   -   Empresa Demo SpA ', '1001', true, true],
    ['1001', '1001', true, true],
    ['1001-Empresa Demo', '1001', true, true],
    ['1001. Empresa Demo', '1001', true, true],
    ['abc1 - Empresa', 'ABC1', true, true],
    // Formato de numero_cliente de gestion-contable (C-999 / N-999 / P-…)
    ['C-058 - Comercial Ejemplo SpA', 'C-058', true, true],
    ['C-058 Comercial Ejemplo SpA', 'c-058', true, true],
    ['C-0581 - Otra', 'C-058', false, true],
    ['AC-058 - Otra', 'C-058', false, true],
    ['N-058 - Otra', 'C-058', false, false],
    // Código contenido en otro más largo
    ['10012 - Empresa Contenedora SpA', '1001', false, true],
    ['21001 - Empresa Prefijo Ltda', '1001', false, true],
    ['21001 - Empresa Prefijo Ltda', '2100', false, true],
    ['10012 - Empresa Contenedora SpA', '0012', false, true],
    ['1001A - Sucursal', '1001', false, true],
    ['1001.5 - Otra', '1001', false, true],
    // El código aparece, pero no al inicio
    ['2002 - Holding 1001 SpA', '1001', false, true],
    // Caracteres que en un regex eran comodines
    ['1001 - Empresa Demo SpA', '10.1', false, true],
    ['1001 - Empresa Demo SpA', '.*', false, true],
    ['10.1 - Empresa', '10.1', true, true],
    // Código vacío nunca calza
    ['1001 - Empresa Demo SpA', '', false, true]
  ];
  for (const [texto, codigo, esperado, antes] of casos) {
    assert.equal(coincideCodigoEmpresa(texto, codigo), esperado, `"${texto}" vs "${codigo}"`);
    assert.equal(antesEmpresa(texto, codigo), antes, `(antes) "${texto}" vs "${codigo}"`);
  }
});

test('empresa: código numérico y caracteres que rompían el regex', () => {
  assert.equal(coincideCodigoEmpresa('1001 - Empresa', 1001), true);
  assert.equal(coincideCodigoEmpresa('(1001) Empresa', '(1001)'), true);
  assert.throws(() => antesEmpresa('(1001) Empresa', '(1001'), SyntaxError);
  assert.doesNotThrow(() => coincideCodigoEmpresa('(1001) Empresa', '(1001'));
});

test('trabajador: solo calza el RUT exacto', () => {
  const casos = [
    // [texto de la opción, RUT pedido, ¿debe calzar?, ¿calzaba antes?]
    ['12345678-5 Juana Prueba', '12345678-5', true, true],
    ['Juana Prueba (12.345.678-5)', '12345678-5', true, false],
    ['12345678-5 Juana Prueba', '12.345.678-5', true, false],
    // Sin DV en la opción no hay forma de confirmar el RUT exacto
    ['12345678 Juana Prueba', '12345678-5', false, true],
    ['1234567-K Pedro', '1234567-k', true, true],
    ['1234567-k Pedro', '1.234.567-K', true, false],
    // Formato «RUT - NOMBRE - código» de Nubox: el código de colaborador no se confunde con el RUT
    ['12345678-5 - JUANA PRUEBA - 7', '12345678-5', true, true],
    ['12.345.678-5 - JUANA PRUEBA - 7', '12345678-5', true, false],
    ['2345678-5 - PEDRO - 12345678', '12345678-5', false, true],
    // RUT de 7 dígitos contenido en uno de 8
    ['12345678-5 Juana Prueba', '2345678-5', false, true],
    ['12.345.678-5 Juana Prueba', '2.345.678-5', false, true],
    ['12345678-5 Juana Prueba', '1234567-8', false, true],
    // Mismo cuerpo, otro dígito verificador
    ['12345678-5 Juana Prueba', '12345678-K', false, true],
    ['12345678-5 Juana Prueba', '12345678-4', false, true],
    // Cuerpo seguido de más dígitos / dígitos antes
    ['123456789-0 Otro', '12345678-9', false, true],
    ['912345678 Otro', '12345678-5', false, true],
    ['12345678-55 Otro', '12345678-5', false, true],
    // RUT pedido con formato inválido: nunca calza
    ['12345678-5 Juana Prueba', '123456785', false, false]
  ];
  for (const [texto, rut, esperado, antes] of casos) {
    assert.equal(coincideRut(texto, rut), esperado, `"${texto}" vs "${rut}"`);
    assert.equal(antesRut(texto, rut), antes, `(antes) "${texto}" vs "${rut}"`);
  }
});

test('trabajador: elige solo a la persona correcta entre RUTs parecidos', () => {
  const opciones = ['12345678-5 Juana Prueba', '2345678-5 Pedro Corto', '12345678-K Otro DV'];
  const elegidas = (rut) => opciones.filter((t) => coincideRut(t, rut));
  assert.deepEqual(elegidas('2345678-5'), ['2345678-5 Pedro Corto']);
  assert.deepEqual(elegidas('12345678-5'), ['12345678-5 Juana Prueba']);
  assert.deepEqual(elegidas('12345678-k'), ['12345678-K Otro DV']);
  // Antes, "2345678" calzaba con las tres
  assert.equal(opciones.filter((t) => antesRut(t, '2345678-5')).length, 3);
});

test('partirRut normaliza puntos, ceros a la izquierda y DV en minúscula', () => {
  assert.deepEqual(partirRut('12.345.678-5'), { cuerpo: '12345678', dv: '5' });
  assert.deepEqual(partirRut(' 01234567-k '), { cuerpo: '1234567', dv: 'K' });
  assert.equal(partirRut('123456785'), null);
  assert.equal(partirRut(undefined), null);
  assert.equal(partirRut(12345678), null);
});

// Página falsa: solo lo que usa elegirOpcionExacta
function paginaFalsa(textos) {
  const clickeados = [];
  const page = {
    getByRole: () => ({
      elementHandles: async () => textos.map((t) => ({
        innerText: async () => t,
        click: async () => { clickeados.push(t); },
        dispose: async () => {}
      }))
    }),
    waitForTimeout: (ms) => new Promise((r) => setTimeout(r, ms))
  };
  return { page, clickeados };
}

test('elegirOpcionExacta: clickea la única opción exacta', async () => {
  const { elegirOpcionExacta } = require('../coincidencias');
  const { page, clickeados } = paginaFalsa(['10012 - Otra', '1001 - Empresa Demo', '21001 - Otra']);
  await elegirOpcionExacta(page, (t) => coincideCodigoEmpresa(t, '1001'), { timeoutMs: 100, mensaje: 'x' });
  assert.deepEqual(clickeados, ['1001 - Empresa Demo']);
});

test('elegirOpcionExacta: si ninguna calza, falla sin clickear nada al vencer el plazo', async () => {
  const { elegirOpcionExacta } = require('../coincidencias');
  const { page, clickeados } = paginaFalsa(['10012 - Otra', '21001 - Otra']);
  await assert.rejects(
    elegirOpcionExacta(page, (t) => coincideCodigoEmpresa(t, '1001'), { timeoutMs: 100, mensaje: 'Empresa no encontrada en Nubox', intervaloMs: 20 }),
    { message: 'Empresa no encontrada en Nubox' }
  );
  assert.deepEqual(clickeados, []);
});

test('elegirOpcionExacta: si más de una calza, falla en vez de elegir una al azar', async () => {
  const { elegirOpcionExacta } = require('../coincidencias');
  const { page, clickeados } = paginaFalsa(['12345678-5 Juana', '12.345.678-5 Juana (duplicada)']);
  await assert.rejects(
    elegirOpcionExacta(page, (t) => coincideRut(t, '12345678-5'), { timeoutMs: 100, mensaje: 'Trabajador no encontrado en Nubox' }),
    /más de una opción coincide/
  );
  assert.deepEqual(clickeados, []);
});
