// =========================================================
// Qué salió mal, dicho de verdad
// =========================================================
// Arturo, 2 de diciembre: "si le doy reprocesar dice que no se pudo reprocesar, explícame por qué
// el error como tal". No se podía: la pantalla le estaba borrando el motivo.
//
// El patrón que estaba por toda la aplicación era este:
//
//     catch (e) { setError(e instanceof Error ? e.message : "No se pudo reprocesar el reporte."); }
//
// Y LOS ERRORES DE SUPABASE NO SON `Error`. Son objetos planos con message / hint / details / code.
// Así que `e instanceof Error` da false SIEMPRE y el usuario termina leyendo el texto genérico,
// que es justo el que no dice nada. El motivo real llegó hasta la pantalla y ahí se tiró.
//
// Un "no se pudo" sin motivo es peor que un error feo: con el motivo, Arturo sabe si falta subir
// un archivo, si hay un permiso mal, o si tiene que llamarme. Sin el motivo, adivina.
export function porQue(e: unknown, fallback = "No se pudo completar la operación."): string {
  if (e instanceof Error && e.message) return e.message;
  if (e && typeof e === "object") {
    const o = e as Record<string, unknown>;
    // message primero y después hint/details: el hint de Postgres suele traer la salida
    // ("perhaps you meant…", "add an explicit cast"), y details el dato que no cuadró.
    const partes = [o.message, o.hint, o.details].filter(
      (x): x is string => typeof x === "string" && x.trim().length > 0
    );
    if (partes.length) {
      const texto = partes.join(" — ");
      // El código de Postgres se adjunta cuando existe: "57014" es un timeout, "42501" un permiso.
      // Para mí vale más que toda la frase, y para él es lo que me tiene que leer por teléfono.
      return typeof o.code === "string" && o.code ? `${texto} [${o.code}]` : texto;
    }
  }
  return fallback;
}
