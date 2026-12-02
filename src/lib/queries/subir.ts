import { supabase } from "@/lib/supabase";
import { chunk } from "@/lib/lotes";
import type { RealtimeChannel } from "@supabase/supabase-js";

// =========================================================
// Tipos
// =========================================================

export type TipoReporte =
  | "comision_aseguradora"
  | "venta_interna"
  | "bono_contingencia"
  | "actualizacion_abb"
  | "produccion"
  | "cancelaciones"
  | "renovaciones"
  | "chargebacks"
  | "resumen_anual"
  | "mvr"
  | "cotizaciones"
  | "otro";

export type EstadoReporte =
  | "subido"
  | "extrayendo"
  | "extraido"
  | "matcheado"
  | "cerrado"
  | "error"
  | "bloqueado";

export interface Reporte {
  id: string;
  tipo: TipoReporte;
  aseguradora_id: string | null;
  nombre_archivo: string;
  storage_path: string;
  mime: string | null;
  hash_archivo: string;
  subido_por: string | null;
  periodo: string | null;
  // El reporte llegó en la misma subida que este otro, y la lista lo dibuja anidado adentro.
  // Es solo presentación: los dos son reportes independientes y se borran por separado.
  subido_con_id: string | null;
  estado: EstadoReporte;
  total_lineas: number;
  total_ok: number;
  total_excepciones: number;
  // Los tres de arriba se escriben al leer el archivo y no se vuelven a tocar, así que envejecen
  // apenas el usuario resuelve algo: un statement terminado seguía diciendo "38 OK · 14
  // excepciones" cuando ya eran 52 OK y 0 pendientes. Estos tres los calcula la vista v_reportes
  // en el momento de leerlos, así que no pueden quedar viejos. Son los que hay que mostrar.
  lineas_reales: number;
  ok_reales: number;
  pendientes_reales: number;
  fuera_reales: number;
  // El mes al que pertenece el statement, ya interpretado por la base: el período viene escrito
  // distinto cada vez ("Agosto 2026", "2026-08", "JULY 2026") y agrupar por ese texto ponía dos
  // statements del mismo mes en grupos separados. Null en Book y ventas internas: no son de un mes.
  mes_statement: string | null;
  // Cuánta plata trae el statement, sin las líneas que quedaron fuera (el pago del mes anterior
  // que United repite arriba del suyo no es plata de este mes). Es el dato que se viene a buscar.
  monto_total: number;
  // De esa plata, cuánta todavía no tiene dueño. Mismas líneas que cuenta pendientes_reales, en
  // dólares. Arturo: "poner los dólares sin asignar ahí afuera" — la lista decía "341" y para
  // enterarse de que eran $9,740.34 había que entrar al statement y sumarlos a mano.
  //
  // NO reemplaza al conteo, va al lado: una línea pendiente puede valer $0.00 (los cargos de MVR
  // en cero son normales), y con sólo los dólares esa fila se vería resuelta sin estarlo.
  monto_pendiente: number;
  confianza_promedio: number | null;
  mapeo_columnas: Record<string, string> | null;
  columnas_detectadas: string[] | null;
  resumen_ia: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  aseguradora?: { nombre: string } | null;
}

export interface LineaComision {
  id: string;
  reporte_id: string;
  fila: number | null;
  numero_poliza_crudo: string | null;
  numero_normalizado: string | null;
  nombre_asegurado_crudo: string | null;
  productor_crudo: string | null;
  tipo_transaccion: string;
  ramo: string | null;
  prima: number | null;
  tasa: number | null;
  monto: number;
  fecha_vigencia: string | null;
  fecha_statement: string | null;
  campos_extra: Record<string, unknown> | null;
  confianza: number | null;
  estado: string;
  score: number | null;
  candidatos: unknown;
  poliza_id: string | null;
  agente_id: string | null;
  oficina_id: string | null;
  // columnas extra de v_lineas_comision
  aseguradora?: string | null;
  agente?: string | null;
  oficina?: string | null;
  poliza_abb?: string | null;
  cliente?: string | null;
}

export interface LineaVenta {
  id: string;
  reporte_id: string;
  fila: number | null;
  agente_nombre_crudo: string | null;
  agente_id: string | null;
  oficina_nombre_crudo: string | null;
  oficina_id: string | null;
  cliente_nombre_crudo: string | null;
  telefono: string | null;
  email: string | null;
  numero_poliza: string | null;
  numero_normalizado: string | null;
  aseguradora_nombre_crudo: string | null;
  aseguradora_id: string | null;
  ramo: string | null;
  fecha_venta: string | null;
  fecha_vigencia: string | null;
  prima: number | null;
  campos_extra: Record<string, unknown> | null;
  confianza: number | null;
  estado_en_abb: "pendiente" | "nuevo" | "coincide" | "conflicto";
  poliza_id: string | null;
}

export interface Aseguradora {
  id: string;
  nombre: string;
}

export interface BonoRepartoRow {
  id: string;
  agente_id: string;
  agente: string | null;
  monto: number;
  motivo: string | null;
  pagado: boolean;
}

export interface BonoResumen {
  id: string;
  tipo: string;
  nombre: string | null;
  monto_total: number;
  estado: string;
  periodo: string | null;
  reparto: BonoRepartoRow[];
}

// =========================================================
// Hash de archivo
// =========================================================

export async function sha256Hex(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  const digest = await crypto.subtle.digest("SHA-256", buf);
  const bytes = Array.from(new Uint8Array(digest));
  return bytes.map((b) => b.toString(16).padStart(2, "0")).join("");
}

export interface ReporteExistente {
  id: string;
  estado: EstadoReporte;
  created_at: string;
  updated_at: string;
}

export async function buscarReportePorHash(hash: string): Promise<ReporteExistente | null> {
  const { data, error } = await supabase
    .from("reportes")
    .select("id, estado, created_at, updated_at")
    .eq("hash_archivo", hash)
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data;
}

// Mismo criterio en toda la app para decidir si un reporte "atascado" (crash o límite de
// wall-clock de la función de extracción, que muere sin escribir 'error') puede reintentarse:
// o quedó en 'error' explícito, o lleva más de este tiempo en 'extrayendo' sin novedad.
const MINUTOS_ATASCADO = 5;
export function esReporteReintentable(r: Pick<ReporteExistente, "estado" | "updated_at" | "created_at">): boolean {
  if (r.estado === "error") return true;
  if (r.estado !== "extrayendo") return false;
  const desde = new Date(r.updated_at ?? r.created_at).getTime();
  if (Number.isNaN(desde)) return false;
  return Date.now() - desde > MINUTOS_ATASCADO * 60 * 1000;
}

// =========================================================
// Subida
// =========================================================

export class DuplicadoError extends Error {
  reporte: ReporteExistente | null;
  constructor(reporte: ReporteExistente | null = null) {
    super("An identical file was already uploaded (same hash).");
    this.name = "DuplicadoError";
    this.reporte = reporte;
  }
}

export interface UploadReporteParams {
  file: File;
  tipo: TipoReporte;
  aseguradoraId?: string | null;
  periodo?: string | null;
}

export async function uploadReporte({
  file,
  tipo,
  aseguradoraId = null,
  periodo = null,
}: UploadReporteParams): Promise<{ reporteId: string }> {
  const hash = await sha256Hex(file);

  const existente = await buscarReportePorHash(hash);
  if (existente) {
    throw new DuplicadoError(existente);
  }

  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const nombreLimpio = file.name.replace(/[^A-Za-z0-9._-]/g, "_");
  const storagePath = `${tipo}/${yyyy}/${mm}/${hash}-${nombreLimpio}`;

  // upsert true, no false. La ruta lleva el hash del archivo, así que dos archivos distintos
  // nunca pisan la misma: si la ruta ya existe es porque es EL MISMO archivo, byte por byte.
  // Con upsert false, un archivo que quedó colgado en el storage —porque se borró el statement y
  // el objeto no— bloqueaba volver a subirlo para siempre, con un "ya existe" que no se podía
  // resolver desde la aplicación. Le pasó a Arturo con el GEICO de septiembre.
  const { error: uploadError } = await supabase.storage.from("reportes").upload(storagePath, file, {
    contentType: file.type || undefined,
    upsert: true,
  });
  if (uploadError) throw uploadError;

  const {
    data: { user },
  } = await supabase.auth.getUser();

  const { data, error: insertError } = await supabase
    .from("reportes")
    .insert({
      tipo,
      aseguradora_id: aseguradoraId,
      nombre_archivo: file.name,
      storage_path: storagePath,
      mime: file.type || null,
      hash_archivo: hash,
      subido_por: user?.id ?? null,
      periodo,
      estado: "subido",
    })
    .select("id")
    .single();
  if (insertError) throw insertError;

  const reporteId = data.id as string;

  try {
    await supabase.functions.invoke("extraer-reporte", { body: { reporte_id: reporteId } });
  } catch {
    // No dejamos que un fallo de invocación tumbe la subida — el archivo queda
    // en estado 'subido' y su fila lo muestra como pendiente de extracción.
    await supabase
      .from("reportes")
      .update({ estado: "error", error: "Could not start the automatic extraction." })
      .eq("id", reporteId);
  }

  return { reporteId };
}

// Marca que un reporte llegó en la misma subida que otro, para que la lista lo muestre anidado
// adentro en vez de como un renglón suelto. Es solo presentación: siguen siendo independientes.
export async function enlazarSubida(hijoId: string, padreId: string): Promise<void> {
  // Si falla no se corta nada: los dos archivos ya entraron y se procesaron. Lo único que se
  // pierde es que el QuoteReport se vea al lado en vez de adentro.
  await supabase.from("reportes").update({ subido_con_id: padreId }).eq("id", hijoId);
}

export async function reintentarExtraccion(reporteId: string): Promise<void> {
  await supabase.from("reportes").update({ estado: "subido", error: null }).eq("id", reporteId);
  await supabase.functions.invoke("extraer-reporte", { body: { reporte_id: reporteId } });
}

export async function actualizarPeriodoReporte(id: string, periodo: string | null): Promise<void> {
  const { error } = await supabase
    .from("reportes")
    .update({ periodo, updated_at: new Date().toISOString() })
    .eq("id", id);
  if (error) throw error;
}

// A diferencia de reintentarExtraccion (pensado para un reporte que nunca llegó a insertar
// nada — estado 'error' o trabado en 'extrayendo'), esto es para un reporte que SÍ terminó
// de procesar pero con datos incompletos o incorrectos (ej. la IA extrajo solo una fracción
// de las filas reales). Reintentar sin más duplicaría las líneas ya insertadas — por eso acá
// primero se borran las líneas y excepciones de este reporte antes de re-extraer desde cero.
// Solo sirve para tipos que insertan en lineas_comision/lineas_venta; actualizacion_abb y
// bono_contingencia tocan otras tablas (polizas, bonos) y necesitarían su propia limpieza.
// Reglas de match que significan "lo decidió una persona", no el motor.
const REGLAS_MANUALES = new Set(["manual", "override_manual", "alta_manual", "cuenta_casa", "no_es_de_este_mes"]);

export interface ImpactoReproceso {
  totalLineas: number;
  decisionesManuales: number;
  seConservan: number;
  sePierden: number;
}

// Qué se va a perder si se reprocesa. El aviso decía "esto borra las líneas y vuelve a leer el
// archivo", que es cierto pero no dice lo que importa: que se va el trabajo manual. Contarlo antes
// permite avisar con un número en vez de con una advertencia genérica que nadie lee.
export async function calcularImpactoReproceso(reporteId: string): Promise<ImpactoReproceso> {
  const { data, error } = await supabase
    .from("lineas_comision")
    .select("poliza_id, agente_id, regla_match")
    .eq("reporte_id", reporteId);
  if (error) throw error;
  const lineas = data ?? [];
  const manuales = lineas.filter((l) => REGLAS_MANUALES.has(l.regla_match ?? ""));
  const seConservan = manuales.filter((l) => l.agente_id && l.poliza_id).length;
  return {
    totalLineas: lineas.length,
    decisionesManuales: manuales.length,
    seConservan,
    sePierden: manuales.length - seConservan,
  };
}

export async function reprocesarReporte(reporteId: string): Promise<void> {
  // Guarda contra dos reprocesos simultáneos. Pasó de verdad: cada corrida borra las líneas al
  // empezar y las inserta al terminar, así que si la segunda arranca mientras la primera sigue
  // extrayendo (tarda minutos), la segunda borra cuando todavía no hay nada y al final las dos
  // insertan — el statement queda cargado dos veces y la mitad se marca como duplicado.
  const { data: actual, error: errActual } = await supabase
    .from("reportes")
    .select("estado, updated_at")
    .eq("id", reporteId)
    .single();
  if (errActual) throw errActual;
  if (actual && (actual.estado === "extrayendo" || actual.estado === "subido")) {
    const desde = new Date(actual.updated_at).getTime();
    const minutos = (Date.now() - desde) / 60000;
    if (minutos < 10) {
      throw new Error(
        `Este reporte ya se está procesando (empezó hace ${Math.max(1, Math.round(minutos))} min). Esperá a que termine antes de reprocesarlo de nuevo.`
      );
    }
  }

  const [{ data: lineasComision }, { data: lineasVenta }] = await Promise.all([
    supabase.from("lineas_comision").select("id, poliza_id, agente_id, oficina_id, regla_match").eq("reporte_id", reporteId),
    supabase.from("lineas_venta").select("id").eq("reporte_id", reporteId),
  ]);

  // Antes de borrar, se guarda en el Book lo que se decidió a mano. Reprocesar vuelve a leer el
  // archivo desde cero y las líneas nuevas no tienen forma de saber qué se había resuelto: en el
  // caso real se perdieron 29 asignaciones de un statement de United. Escribiendo el agente en la
  // póliza, el motor lo vuelve a encontrar solo en el paso de match por número de póliza, así que
  // la decisión sobrevive. Las líneas sin póliza en el Book no se pueden salvar — no hay dónde
  // anotarlo — y por eso el aviso al usuario tiene que decir cuántas son.
  const manuales = (lineasComision ?? []).filter(
    (l) => REGLAS_MANUALES.has(l.regla_match ?? "") && l.agente_id && l.poliza_id
  );
  for (const l of manuales) {
    await supabase
      .from("polizas")
      .update({ agente_id: l.agente_id, oficina_id: l.oficina_id })
      .eq("id", l.poliza_id as string);
  }

  const idsComision = (lineasComision ?? []).map((l) => l.id);
  const idsVenta = (lineasVenta ?? []).map((l) => l.id);
  // DE A TANDAS, no los 936 de golpe.
  //
  // Un uuid son 36 caracteres y PostgREST mete el filtro en la query string: 936 ids son unos
  // 34 KB de URL en una sola petición, y el gateway la rechaza mucho antes de llegar a la base.
  // Por eso el reproceso fallaba sólo en los statements grandes — el GEICO de noviembre, con 936
  // líneas, es el más grande que ha entrado al sistema.
  //
  // La Edge Function ya troceaba de 200 en 200 desde hace tiempo. Esta copia, la que corre en el
  // navegador, nunca aprendió la lección: dos caminos para el mismo trabajo, uno arreglado y el
  // otro no.
  for (const ids of chunk(idsComision)) {
    const { error } = await supabase.from("excepciones").delete().in("linea_comision_id", ids);
    if (error) throw error;
  }
  for (const ids of chunk(idsVenta)) {
    const { error } = await supabase.from("excepciones").delete().in("linea_venta_id", ids);
    if (error) throw error;
  }
  // Lo escrito a mano sobrevive al reproceso: no esta en el archivo, asi que volver a leerlo no
  // lo traeria de vuelta. La base lo impide igual con un trigger; el filtro esta aca para que el
  // camino normal no dependa de chocarse con un error.
  await supabase.from("lineas_comision").delete().eq("reporte_id", reporteId).neq("origen", "manual");
  await supabase.from("lineas_venta").delete().eq("reporte_id", reporteId);
  const { error: updErr } = await supabase
    .from("reportes")
    .update({ estado: "subido", error: null, total_lineas: 0, total_ok: 0, total_excepciones: 0 })
    .eq("id", reporteId);
  if (updErr) throw updErr;
  const { error: fnErr } = await supabase.functions.invoke("extraer-reporte", { body: { reporte_id: reporteId } });
  if (fnErr) throw fnErr;
}

// =========================================================
// Listados
// =========================================================

export interface FiltrosReportes {
  tipo?: string;
  aseguradoraId?: string;
  estado?: string;
  // Qué familia de archivos se pide. El Active Business Book no es un statement — es el padrón de
  // pólizas de la agencia — y mezclarlo en la lista de Comisiones confundía dos cosas distintas:
  // el usuario veía "Septiembre 2026 · 2 archivos" y los dos eran el Book. Ahora cada pantalla
  // pide lo suyo.
  familia?: "statements" | "book";
}

// El Book se sube y se consulta desde Book of Business. Todo lo demás son papeles que manda una
// compañía y se trabajan en Comisiones.
const TIPO_BOOK = "actualizacion_abb";

function construirQueryReportes(filtros: FiltrosReportes) {
  let q = supabase
    .from("v_reportes")
    .select(
      "id, tipo, aseguradora_id, nombre_archivo, storage_path, mime, hash_archivo, subido_por, periodo, estado, total_lineas, total_ok, total_excepciones, lineas_reales, ok_reales, pendientes_reales, fuera_reales, mes_statement, subido_con_id, monto_total, monto_pendiente, confianza_promedio, mapeo_columnas, columnas_detectadas, resumen_ia, error, created_at, updated_at, aseguradora:aseguradoras(nombre)"
    )
    .order("created_at", { ascending: false })
    .order("id", { ascending: true });

  if (filtros.familia === "book") q = q.eq("tipo", TIPO_BOOK);
  else if (filtros.familia === "statements") q = q.neq("tipo", TIPO_BOOK);
  if (filtros.tipo) q = q.eq("tipo", filtros.tipo);
  // El QuoteReport no es un statement y no va en esta lista. Arturo: "que el QuoteReport sea
  // como su base de datos... o me lo ponen en otra funcion, porque se ve feo en esa parte".
  // Tiene razon: no es plata, no se concilia y no se le paga a nadie — es el padron contra el
  // que se cruzan los MVR. Vive donde se usa, que es la pantalla del MVR, y aca estorba. Se
  // sigue pudiendo pedir explicitamente por tipo, para no dejarlo inalcanzable.
  if (filtros.tipo !== "cotizaciones") q = q.neq("tipo", "cotizaciones");
  if (filtros.aseguradoraId) q = q.eq("aseguradora_id", filtros.aseguradoraId);
  if (filtros.estado) q = q.eq("estado", filtros.estado);

  return q;
}

// PostgREST limita cada respuesta a max_rows (1000, ver supabase/config.toml). Con statements mensuales
// recurrentes la tabla `reportes` crece sin límite: recorremos todas las páginas para no ocultar en
// silencio los reportes más antiguos (hoy, con el volumen real, esto es una sola vuelta).
const PAGE_SIZE_REPORTES = 1000;

export async function listReportes(filtros: FiltrosReportes = {}): Promise<Reporte[]> {
  let rows: Reporte[] = [];
  let offset = 0;
  for (;;) {
    const { data, error } = await construirQueryReportes(filtros).range(offset, offset + PAGE_SIZE_REPORTES - 1);
    if (error) throw error;
    const page = (data ?? []) as unknown as Reporte[];
    rows = rows.concat(page);
    if (page.length < PAGE_SIZE_REPORTES) break;
    offset += PAGE_SIZE_REPORTES;
  }
  return rows;
}

// Un cargo de MVR, como se ve en el panel del reporte.
export interface LineaCostoVista {
  id: string;
  fila: number | null;
  asegurado_crudo: string | null;
  conductor_crudo: string | null;
  estado_us: string | null;
  fecha_orden: string | null;
  monto: number;
  estado: string;
  regla_match: string | null;
  score: number | null;
  es_comercial: boolean;
  agente: string | null;
  oficina: string | null;
}

// Una cotización del QuoteReport.
export interface LineaCotizacionVista {
  id: string;
  fila: number | null;
  nombre_crudo: string | null;
  agente_texto: string | null;
  oficina_texto: string | null;
  carrier_texto: string | null;
  estado_cotizacion: string | null;
  fecha: string | null;
  agente: string | null;
}

export async function getReporteLineas(
  reporteId: string,
  tipo: TipoReporte
): Promise<{
  comision: LineaComision[];
  venta: LineaVenta[];
  bono: BonoResumen | null;
  costo: LineaCostoVista[];
  cotizacion: LineaCotizacionVista[];
}> {
  // Los MVR y las cotizaciones viven en sus propias tablas. Sin estas dos ramas el panel
  // consultaba lineas_comision con ese reporte_id, no encontraba nada, y mostraba "todavía no
  // hay líneas extraídas" sobre 389 cargos que sí estaban cargados.
  if (tipo === "mvr") {
    const { data, error } = await supabase
      .from("lineas_costo")
      .select(
        "id, fila, asegurado_crudo, conductor_crudo, estado_us, fecha_orden, monto, estado, regla_match, score, es_comercial, agentes(nombre), oficinas(nombre)"
      )
      .eq("reporte_id", reporteId)
      .order("fila", { ascending: true });
    if (error) throw error;
    const filas = ((data ?? []) as unknown as Array<
      Omit<LineaCostoVista, "agente" | "oficina"> & {
        agentes: { nombre: string } | null;
        oficinas: { nombre: string } | null;
      }
    >).map((l) => ({ ...l, agente: l.agentes?.nombre ?? null, oficina: l.oficinas?.nombre ?? null }));
    return { comision: [], venta: [], bono: null, costo: filas, cotizacion: [] };
  }

  if (tipo === "cotizaciones") {
    const { data, error } = await supabase
      .from("lineas_cotizacion")
      .select(
        "id, fila, nombre_crudo, agente_texto, oficina_texto, carrier_texto, estado_cotizacion, fecha, agentes(nombre)"
      )
      .eq("reporte_id", reporteId)
      .order("fila", { ascending: true })
      .limit(2000);
    if (error) throw error;
    const filas = ((data ?? []) as unknown as Array<
      Omit<LineaCotizacionVista, "agente"> & { agentes: { nombre: string } | null }
    >).map((q) => ({ ...q, agente: q.agentes?.nombre ?? null }));
    return { comision: [], venta: [], bono: null, costo: [], cotizacion: filas };
  }

  if (tipo === "venta_interna") {
    const { data, error } = await supabase
      .from("lineas_venta")
      .select("*")
      .eq("reporte_id", reporteId)
      .order("fila", { ascending: true });
    if (error) throw error;
    return { comision: [], venta: (data ?? []) as unknown as LineaVenta[], bono: null , costo: [], cotizacion: [] };
  }

  if (tipo === "bono_contingencia") {
    // procesarBono (Edge Function) no inserta en lineas_comision: el resultado real vive en bonos/bono_reparto,
    // enlazado por bonos.reporte_id (bono_reparto no tiene reporte_id propio).
    const { data: bonoRow, error: bErr } = await supabase
      .from("bonos")
      .select("id, tipo, nombre, monto_total, estado, periodo")
      .eq("reporte_id", reporteId)
      .maybeSingle();
    if (bErr) throw bErr;
    if (!bonoRow) return { comision: [], venta: [], bono: null , costo: [], cotizacion: [] };
    const { data: repartoData, error: rErr } = await supabase
      .from("bono_reparto")
      .select("id, agente_id, monto, motivo, pagado, agentes(nombre)")
      .eq("bono_id", bonoRow.id);
    if (rErr) throw rErr;
    const reparto = ((repartoData ?? []) as unknown as Array<{
      id: string;
      agente_id: string;
      monto: number;
      motivo: string | null;
      pagado: boolean;
      agentes: { nombre: string } | null;
    }>).map((r) => ({
      id: r.id,
      agente_id: r.agente_id,
      agente: r.agentes?.nombre ?? null,
      monto: r.monto,
      motivo: r.motivo,
      pagado: r.pagado,
    }));
    return { comision: [], venta: [], bono: { ...(bonoRow as Omit<BonoResumen, "reparto">), reparto } , costo: [], cotizacion: [] };
  }

  // 'actualizacion_abb' tampoco inserta en lineas_comision (procesarAbb escribe directo en clientes/polizas),
  // y a diferencia de bono_contingencia no hay FK confiable reporte->pólizas (solo un archivo_path de texto en
  // abb_versiones, sin reporte_id): devolvemos vacío y el resumen agregado se muestra vía reportes.resumen_ia.
  if (tipo === "actualizacion_abb") {
    return { comision: [], venta: [], bono: null , costo: [], cotizacion: [] };
  }

  const { data, error } = await supabase
    .from("v_lineas_comision")
    .select("*")
    .eq("reporte_id", reporteId)
    .order("fila", { ascending: true });
  if (error) throw error;
  return { comision: (data ?? []) as unknown as LineaComision[], venta: [], bono: null , costo: [], cotizacion: [] };
}

export async function listAseguradoras(): Promise<Aseguradora[]> {
  const { data, error } = await supabase
    .from("aseguradoras")
    .select("id, nombre")
    .eq("activa", true)
    .order("nombre");
  if (error) throw error;
  return data ?? [];
}

// =========================================================
// Realtime
// =========================================================

export function subscribeReporteUpdates(
  reporteId: string,
  cb: (reporte: Reporte) => void
): RealtimeChannel {
  const channel = supabase
    .channel(`reporte-${reporteId}`)
    .on(
      "postgres_changes",
      { event: "UPDATE", schema: "public", table: "reportes", filter: `id=eq.${reporteId}` },
      (payload) => cb(payload.new as unknown as Reporte)
    )
    .subscribe();
  return channel;
}

export interface ResultadoBorrado {
  lineasBorradas: number;
  excepcionesBorradas: number;
  polizasPreservadas: number;
}

// Borra un statement mal subido y todo lo que colgaba de él. Exige un motivo, que queda
// guardado en auditoría junto con el resumen de lo que se llevó.
//
// Antes de borrar, la función de la base guarda en las pólizas los agentes que se habían
// asignado a mano, para que volver a subir el archivo no empiece de cero. Y al irse el registro
// se libera el hash, así que el mismo archivo se puede resubir — sin eso el sistema lo
// rechazaría por duplicado. Ver 20260927000003.
export async function borrarReporte(reporteId: string, motivo: string): Promise<ResultadoBorrado> {
  // La ruta del archivo hay que leerla ANTES: después del borrado la fila ya no está y no queda
  // forma de saber qué objeto limpiar.
  const { data: previo } = await supabase
    .from("reportes")
    .select("storage_path")
    .eq("id", reporteId)
    .maybeSingle();

  const { data, error } = await supabase.rpc("borrar_reporte", {
    p_reporte_id: reporteId,
    p_motivo: motivo,
  });
  if (error) throw error;

  // El archivo se borra DESPUÉS de que la base confirmó, y nunca antes: si se borrara primero y
  // el RPC fallara, quedaría un statement en el sistema apuntando a un archivo que ya no existe
  // — imposible de reprocesar y sin manera de recuperarlo.
  //
  // Y si esta limpieza falla no se rompe el borrado: la base ya está consistente, y lo único que
  // queda es un archivo huérfano que no estorba a nadie porque al subir se usa upsert.
  if (previo?.storage_path) {
    const { error: errStorage } = await supabase.storage.from("reportes").remove([previo.storage_path]);
    if (errStorage) console.warn("The statement was deleted, but its file stayed in storage:", errStorage.message);
  }

  const r = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | undefined;
  return {
    lineasBorradas: Number(r?.lineas_borradas ?? 0),
    excepcionesBorradas: Number(r?.excepciones_borradas ?? 0),
    polizasPreservadas: Number(r?.polizas_preservadas ?? 0),
  };
}
