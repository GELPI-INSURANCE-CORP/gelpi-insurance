// =========================================================
// Partir una lista en tandas
// =========================================================
// Arturo, 2 de diciembre: "si le doy reprocesar dice que no se pudo reprocesar".
//
// El reproceso mandaba esto desde el navegador:
//
//     .in("linea_comision_id", idsComision)      // los 936 ids de golpe
//
// Un uuid son 36 caracteres mas las comas: 936 ids son unos 34 KB de URL en una sola peticion,
// porque PostgREST pone el filtro en la query string. Los gateways cortan muy por debajo de eso.
// Por eso fallaba justo ahora y no antes: el GEICO de noviembre con 936 lineas es el statement
// mas grande que ha pasado por el sistema (el anterior eran 809, y nunca se reproceso).
//
// Lo llamativo es que la Edge Function YA hacia esto bien -- `chunk(idsComision, 200)` esta ahi
// desde hace tiempo. La copia que corre en el navegador nunca aprendio la leccion. Dos caminos
// para el mismo trabajo, uno arreglado y el otro no: por eso vive aca y no dentro de una pantalla.
//
// 200 por tanda, el mismo numero que usa la Edge Function: unos 7 KB de URL, con margen de sobra.
export const TAMANO_DE_TANDA = 200;

export function chunk<T>(arr: T[], size: number = TAMANO_DE_TANDA): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}
