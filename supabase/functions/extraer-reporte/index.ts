// Gelpi Insurance · extraer-reporte
// Edge Function: descarga el archivo de un `reporte`, lo manda a OpenAI (Responses API,
// modelo configurable — por defecto gpt-4o-mini, usando LA LLAVE DEL CLIENTE) para extraer
// datos estructurados, y carga el resultado en lineas_comision / lineas_venta / polizas /
// bonos según `reportes.tipo`.
//
// Contrato: POST { "reporte_id": "<uuid>" }  (JWT de usuario en Authorization, verify_jwt=true)
// Modo de prueba de conexión: POST { "test_ai": true }
//   (opcionalmente { "test_ai": true, "api_key": "...", "model": "..." } para probar una
//   llave/modelo ANTES de guardarlos en Configuración).
//
// Llave y modelo de OpenAI: se leen de la tabla `configuracion` (claves `openai_api_key` y
// `openai_model`, valores jsonb string), con fallback al secreto `OPENAI_API_KEY` del
// proyecto. Ver README.md de esta carpeta.

import { createClient, type SupabaseClient } from "jsr:@supabase/supabase-js@2";
import * as XLSX from "xlsx";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const OPENAI_URL = "https://api.openai.com/v1/responses";
const DEFAULT_MODEL = "gpt-4o-mini";
// Bien por debajo del wall-clock limit de la Edge Function: si OpenAI no responde en este
// tiempo, preferimos abortar y marcar el reporte en estado='error' (con mensaje claro) antes
// de que la plataforma mate el proceso y deje el reporte trabado en 'extrayendo' para siempre.
const OPENAI_FETCH_TIMEOUT_MS = 90_000;

// ---------------------------------------------------------------------------
// Tipos
// ---------------------------------------------------------------------------

type TipoTransaccion = "nueva" | "renovacion" | "endoso" | "cancelacion" | "ajuste" | "otro";
type Ramo =
  | "auto" | "hogar" | "comercial" | "motocicleta" | "bote" | "inquilinos"
  | "inundacion" | "umbrella" | "vida" | "otro" | null;

interface FilaComision {
  fila?: number;
  numero_poliza?: string | null;
  nombre_asegurado?: string | null;
  productor?: string | null;
  tipo_transaccion?: TipoTransaccion;
  ramo?: Ramo;
  prima?: number | string | null;
  tasa?: number | string | null;
  monto?: number | string | null;
  fecha_vigencia?: string | null;
  fecha_statement?: string | null;
  confianza?: number | null;
  campos_extra?: Record<string, unknown>;
}

interface FilaVenta {
  fila?: number;
  agente_nombre_crudo?: string | null;
  oficina_nombre_crudo?: string | null;
  cliente_nombre_crudo?: string | null;
  telefono?: string | null;
  email?: string | null;
  numero_poliza?: string | null;
  aseguradora_nombre_crudo?: string | null;
  ramo?: Ramo;
  fecha_venta?: string | null;
  fecha_vigencia?: string | null;
  prima?: number | string | null;
  confianza?: number | null;
  campos_extra?: Record<string, unknown>;
}

interface ExtraccionResultado {
  tipo_detectado?: string;
  aseguradora_detectada?: string | null;
  periodo?: string | null;
  mapeo_columnas?: Record<string, string>;
  columnas_sin_mapeo?: string[];
  confianza_promedio?: number | null;
  resumen?: string | null;
  filas?: (FilaComision | FilaVenta)[];
  total_filas_documento?: number | null;
}

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

class ReporteError extends Error {}

function coerceNumber(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  let s = String(v).trim();
  if (!s) return null;
  // Limpiar '$'/','/espacios ANTES de evaluar paréntesis/signo: en formato contable el '$'
  // puede quedar fuera del paréntesis (ej. "$(1,234.56)"), y si no se limpia primero el
  // patrón de paréntesis nunca matchea y el monto negativo se pierde (da NaN).
  //
  // El '%' se limpia igual. GEICO manda la tasa como texto — "15.00%" — y sin esto
  // Number("15.00%") es NaN: las 487 tasas del statement de agosto entraban en null. Queda 15,
  // que es la misma convención que ya usan las demás (United guarda 13 para el 13%).
  s = s.replace(/[$,%\s]/g, "");
  let negative = false;
  if (/^\(.*\)$/.test(s)) { negative = true; s = s.slice(1, -1); }
  if (s.startsWith("-")) { negative = true; s = s.slice(1); }
  if (!s || s === "-") return null;
  const n = Number(s);
  if (Number.isNaN(n)) return null;
  return negative ? -Math.abs(n) : n;
}

// ---------------------------------------------------------------------------
// Secciones dentro de un mismo archivo
// ---------------------------------------------------------------------------
// GEICO manda un solo archivo con dos bloques: "First Year Commission" (329 filas) y
// "Renewal Year Commission" (158). El rótulo de cada bloque es una fila de UNA sola celda —
// exactamente la clase de fila que los parsers descartan como separador. Y el statement no
// trae ninguna columna de tipo de transacción: el rótulo ES el único lugar donde dice que
// esas 158 filas son renovaciones. Descartándolo, entraban indistinguibles de las nuevas.
//
// Se guarda en una columna sintética que viaja con cada fila. El parser todavía no sabe si el
// archivo es de comisiones o de ventas, así que acá solo se conserva; quien lo interpreta es
// el armado del lote, más abajo.
const COL_SECCION = "_seccion_del_reporte";
// Marca interna, igual que COL_SECCION: no es una columna del archivo sino una nota del
// parser sobre qué hojas entraron y cuáles no. Viaja en la primera fila y se saca antes de
// guardar nada.
const COL_HOJAS = "_hojas_del_archivo";

// La fila de totales del pie. Kemper cierra su statement con "Grand Total:" y ahí repite la suma
// de cada columna: 16 celdas llenas, así que ningún filtro por "fila casi vacía" la agarra. Entró
// como una transacción más y el statement quedó EXACTAMENTE al doble — $10.734,34 en vez de
// $5.367,17, y la prima en $109.568,16 en vez de $54.784,08.
//
// Se exige que la celda sea SOLO la palabra (con dos puntos opcionales) y que esté en las primeras
// columnas: un asegurado que se llame "Total Quality Corp" no tiene por qué desaparecer.
// El plural inglés "Totals:" faltaba y se coló: National General cierra el bloque de CADA
// productor con esa fila, y las cuatro que tiene sumaron el statement entero otra vez —
// $2.104,86 en vez de $1.052,43. Kemper había pasado de casualidad, porque escribe "Grand
// Total:" en singular.
const PATRON_FILA_TOTAL = /^(grand\s+)?(sub\s*-?\s*)?total(s|es)?(\s+general)?\s*:?$/i;

function esFilaDeTotales(fila: unknown[] | undefined): boolean {
  const primeras = (fila ?? []).slice(0, 3);
  return primeras.some((c) => PATRON_FILA_TOTAL.test(String(c ?? "").trim()));
}

function tituloDeSeccion(fila: unknown[] | undefined): string | null {
  const vals = (fila ?? []).map((c) => String(c ?? "").trim()).filter((s) => s !== "");
  if (vals.length !== 1) return null;
  const s = vals[0];
  // Un rótulo es texto corto. Un subtotal suelto en su propia fila también ocupa una sola
  // celda, y ese no es una sección: por eso se exige que tenga letras y que no sea un número.
  if (s.length < 4 || s.length > 80) return null;
  if (!/[A-Za-z]{3}/.test(s)) return null;
  if (coerceNumber(s) !== null) return null;
  return s;
}

function coerceDate(v: unknown): string | null {
  if (!v) return null;
  // parseXlsx lee las hojas con cellDates, así que las celdas de fecha llegan como Date. Su
  // String() es "Wed Sep 09 2026 00:00:00 GMT…", que no matchea ninguno de los patrones de abajo
  // y se perdería la fecha.
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return null;
    const y = v.getFullYear();
    const m = String(v.getMonth() + 1).padStart(2, "0");
    const d = String(v.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  const s = String(v).trim();
  if (!s) return null;
  // ISO ya
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  // MM/DD/YYYY o M/D/YY
  const m1 = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (m1) {
    let [, mm, dd, yy] = m1;
    let year = yy.length === 2 ? Number(yy) + 2000 : Number(yy);
    return `${year}-${mm.padStart(2, "0")}-${dd.padStart(2, "0")}`;
  }
  // Excel serial date
  if (/^\d{4,6}(\.\d+)?$/.test(s)) {
    const serial = Number(s);
    if (serial > 20000 && serial < 60000) {
      const epoch = new Date(Date.UTC(1899, 11, 30));
      const d = new Date(epoch.getTime() + serial * 86400000);
      return d.toISOString().slice(0, 10);
    }
  }
  // AAAAMM: Progressive trae la columna "Month End" como 202608 — el mes al que corresponde el
  // statement, no una fecha completa. Sin este caso caía en el new Date() de abajo.
  const aaaamm = s.match(/^(\d{4})(\d{2})$/);
  if (aaaamm) {
    const anio = Number(aaaamm[1]);
    const mes = Number(aaaamm[2]);
    if (anio >= 1900 && anio <= 2200 && mes >= 1 && mes <= 12) return `${aaaamm[1]}-${aaaamm[2]}-01`;
  }

  // "Nov 30, 2026": así fecha el export de ventas de QQ. new Date() lo entiende, pero a la hora
  // local del servidor; se arma a mano para que el día nunca dependa de la zona horaria.
  const mesIngles = s.match(/^([A-Za-z]{3})[A-Za-z]*\.?\s+(\d{1,2}),?\s+(\d{4})$/);
  if (mesIngles) {
    const MESES_EN: Record<string, string> = {
      jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
      jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
    };
    const mm = MESES_EN[mesIngles[1].toLowerCase()];
    if (mm) return `${mesIngles[3]}-${mm}-${mesIngles[2].padStart(2, "0")}`;
  }

  // Nombres de mes en español, ANTES del new Date() de abajo. JavaScript no los conoce: a
  // new Date("Agosto 2026") no le da error — le da 2026-01-01, porque lee el año y descarta la
  // palabra que no entiende. Ese uno de enero después parece una fecha real y nadie lo cuestiona.
  //
  // Pasó de verdad: el statement de National General se subió con el período escrito "Agosto
  // 2026", su archivo no trae columna de fecha de transacción, y las 31 líneas quedaron fechadas
  // el 1 de enero. Parte de United también. Una fecha inventada es peor que no tener fecha,
  // porque manda la comisión al mes equivocado sin avisar.
  const MESES_ES: Record<string, string> = {
    enero: "01", febrero: "02", marzo: "03", abril: "04", mayo: "05", junio: "06",
    julio: "07", agosto: "08", septiembre: "09", setiembre: "09", octubre: "10",
    noviembre: "11", diciembre: "12",
  };
  const sinAcentos = s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  for (const [nombre, mm] of Object.entries(MESES_ES)) {
    if (!sinAcentos.includes(nombre)) continue;
    const anio = sinAcentos.match(/\b(19|20)\d{2}\b/);
    if (anio) return `${anio[0]}-${mm}-01`;
  }

  const d = new Date(s);
  // El rango es la parte importante, no el isNaN. new Date("202608") NO es inválida: JavaScript la
  // lee como el año 202608, y toISOString() devuelve "+202608-01-01…". Postgres rechaza eso con
  // "time zone displacement out of range" y, como las líneas se insertan por lote, una sola fila
  // así voltea el statement entero — pasó con Progressive: 178 líneas perdidas por una celda.
  if (Number.isNaN(d.getTime()) || d.getUTCFullYear() < 1900 || d.getUTCFullYear() > 2200) return null;
  // Y el último filtro: si el texto traía letras que no son un mes que JavaScript conozca, lo que
  // devolvió es el año con enero por defecto, no una fecha que estuviera escrita ahí. Se descarta.
  const esPrimeroDeEnero = d.getUTCMonth() === 0 && d.getUTCDate() === 1;
  const mencionaEnero = /\bene|\bjan/.test(sinAcentos);
  const traeLetras = /[a-z]/.test(sinAcentos);
  if (esPrimeroDeEnero && traeLetras && !mencionaEnero) return null;
  return d.toISOString().slice(0, 10);
}

const TIPO_TRANSACCION_CODES: Record<string, TipoTransaccion> = {
  NB: "nueva", NBS: "nueva", NEW: "nueva", N: "nueva", NUEVA: "nueva",
  RWL: "renovacion", REN: "renovacion", RN: "renovacion", RENEWAL: "renovacion", RENOVACION: "renovacion",
  END: "endoso", ENDT: "endoso", XLC: "endoso", ENDORSEMENT: "endoso", ENDOSO: "endoso",
  CAN: "cancelacion", CNL: "cancelacion", CXL: "cancelacion", CANCEL: "cancelacion", CANCELLATION: "cancelacion",
  CANCELACION: "cancelacion", CB: "cancelacion", CHARGEBACK: "cancelacion",
  ADJ: "ajuste", ADJUSTMENT: "ajuste", AJUSTE: "ajuste",
  // Kemper. Escribe los códigos con su propia forma y ninguno estaba en la tabla, así que las 14
  // cancelaciones y los 24 endosos de su statement de agosto entraban como "otro" — y una
  // cancelación que no se reconoce como tal no dispara el paso que la empareja con su original.
  ENDORSE: "endoso", CNXFINAL: "cancelacion", CNX: "cancelacion", CANC: "cancelacion",
  WRITEOFF: "ajuste", "WRITE OFF": "ajuste", REINSTATE: "ajuste", REISSUE: "ajuste",
};

// Cargos que la compañía le descuenta a la agencia: MVR, informes de suscripción, inspecciones.
// No son de ningún agente — los paga la agencia — pero sí son plata de este mes y tienen que
// restar del total.
//
// Cada compañía los llama distinto: Progressive manda "MVR FEE", Kemper manda "Fee-UWReports".
// Por eso se reconocen por patrón y, sobre todo, se guarda LA ETIQUETA ORIGINAL: saber que hubo
// un cargo de $142,35 no sirve de nada si no se puede ver de qué era.
const PATRON_CARGO_AGENCIA = /\bfees?\b|\bmvr\b|uw\s*report|underwrit|inspecci|inspection|motor\s*vehicle/i;

function etiquetaDeCargo(f: Record<string, unknown>): string | null {
  const candidatos: unknown[] = [f.tipo_transaccion, f.nombre_asegurado, f.ramo];
  const extra = (f.campos_extra as Record<string, unknown>) ?? {};
  candidatos.push(...Object.values(extra));
  for (const v of candidatos) {
    const t = String(v ?? "").trim();
    if (t && PATRON_CARGO_AGENCIA.test(t)) return t;
  }
  return null;
}

// El saldo que viene arrastrado del mes anterior y el pago con que se cancela. Kemper los manda
// como "Bal Forward" (+$6.920,64) y "EFT-Disburse" (−$6.920,64): se anulan entre sí, pero ninguno
// de los dos es plata producida este mes. United hace lo mismo con otra redacción.
const PATRON_SALDO_ANTERIOR =
  /bal(ance)?\s*forward|saldo\s*(anterior|arrastrado)|per[ií]odo\s+anterior|previous\s+(period|balance)|prior\s+(period|balance)|eft[\s-]*disburse|disbursement/i;

// La fila de referencia del período anterior. Se reconoce SOLO por el nombre que el prompt le pide
// a la IA que le ponga ("Pago período anterior (referencia)"), y no por "no tiene número de póliza"
// — porque los cargos de MVR tampoco lo tienen y esos SÍ son plata de este mes que hay que restar.
function esReferenciaPeriodoAnterior(f: Record<string, unknown>): boolean {
  const nombre = String(f.nombre_asegurado ?? "");
  if (/per[ií]odo\s+anterior|previous\s+period|prior\s+period/i.test(nombre)) return true;
  // Kemper no le pone nombre a esas filas: lo dice en el código de transacción ("Bal Forward",
  // "EFT-Disburse") y deja el asegurado en "-". Se mira ahí también, pero solo cuando la fila no
  // trae póliza: una póliza real con un código raro no es un saldo arrastrado.
  const sinPoliza = String(f.numero_poliza ?? "").replace(/[^A-Za-z0-9]/g, "") === "";
  if (!sinPoliza) return false;
  return PATRON_SALDO_ANTERIOR.test(String(f.tipo_transaccion ?? "")) ||
         PATRON_SALDO_ANTERIOR.test(nombre);
}

// Cómo entra cada fila al statement. Son tres destinos y no dos, porque un cargo de la compañía no
// es ni una comisión de alguien ni un saldo del mes pasado: es plata de este mes que no tiene
// dueño. Va a la cuenta de la casa ya resuelta, para que no aparezca como algo pendiente de
// decidir cuando no hay nada que decidir.
function clasificacionInicial(f: Record<string, unknown>): { estado: string; regla: string | null } {
  if (esReferenciaPeriodoAnterior(f)) return { estado: "descartado", regla: "no_es_de_este_mes" };
  const cargo = etiquetaDeCargo(f);
  const sinPoliza = String(f.numero_poliza ?? "").replace(/[^A-Za-z0-9]/g, "") === "";
  if (cargo && sinPoliza) {
    // Arturo, viendo $107 en la cuenta de la casa del statement de Ascendant: "¿qué cosa es eso?
    // [...] Si son los cargos de MVR, sí, ponlo como cargos de la casa, está bien. O que digan
    // MVR, para uno poder saber."
    //
    // Hasta acá todos los cargos de la compañía se guardaban con la misma regla, así que en
    // pantalla un MVR, un fee de inspección y un cargo de underwriting se veían iguales: "cargo
    // de la compañía" y nada más. El texto que los delató ya estaba calculado y se tiraba.
    // Ahora el MVR se distingue, que es el que se repite todos los meses y el que él busca.
    const esMvr = /\bmvr\b|motor\s*vehicle/i.test(cargo);
    return { estado: "cuenta_casa", regla: esMvr ? "cargo_mvr" : "cargo_de_la_compania" };
  }
  return { estado: "pendiente", regla: null };
}

// Las seis canastas en que cae todo. Se usan en dos lugares -- para reconocer un valor que ya
// viene traducido, y para no repetir abajo una palabra que ya es la nuestra -- y por eso viven
// en un solo sitio: una lista duplicada es una lista que algun dia dice dos cosas distintas.
const NUESTRAS_CANASTAS = ["nueva", "renovacion", "endoso", "cancelacion", "ajuste", "otro"];

function coerceTipoTransaccion(v: unknown): TipoTransaccion {
  if (!v) return "otro";
  const s = String(v).trim().toUpperCase();
  if (NUESTRAS_CANASTAS.includes(s.toLowerCase())) {
    return s.toLowerCase() as TipoTransaccion;
  }
  const exacto = TIPO_TRANSACCION_CODES[s];
  if (exacto) return exacto;

  // La tabla de arriba busca por código exacto, y eso alcanza para las compañías que mandan
  // abreviaturas ("NB", "RWL", "CAN"). Progressive escribe la frase entera y por eso no
  // encontraba nada: de sus 178 líneas de agosto, 108 entraban como "otro" — las 63 de
  // "New Business", las 28 de "Credit Endorsement", las 15 de "Cancel Pro Rate" y las 2 de
  // "Reinstatement". "Endorsement" y "Renewal" sí estaban, por eso esas sí se clasificaban.
  //
  // Una comisión que no se reconoce como cancelación no dispara el paso que la empareja con su
  // línea original, y una que no se reconoce como nueva no se puede separar de las renovaciones
  // para liquidarle al agente. Así que acá se busca por la palabra que la nombra.
  //
  // El orden importa: "Cancel Pro Rate" tiene que caer en cancelación antes de que algo más la
  // agarre, y "Credit Endorsement" en endoso.
  if (/\bnew\b|nuevo|nueva/.test(s.toLowerCase())) return "nueva";
  if (/cancel|cnx|\bcxl\b/.test(s.toLowerCase())) return "cancelacion";
  if (/endors|endoso/.test(s.toLowerCase())) return "endoso";
  if (/renew|renov/.test(s.toLowerCase())) return "renovacion";
  if (/reinstat|reactiva|write.?off|adjust|ajuste/.test(s.toLowerCase())) return "ajuste";
  return "otro";
}

// Cuando el statement no trae columna de tipo de transacción, el rótulo de la sección es la
// única fuente que hay. GEICO parte el archivo en "First Year Commission" y "Renewal Year
// Commission" y no lo dice en ningún otro lado. Es solo un respaldo: si la fila trae su propio
// tipo, ese manda siempre — la sección nunca pisa un dato explícito del archivo.
function tipoDeTransaccion(f: Record<string, unknown>): TipoTransaccion {
  const propio = coerceTipoTransaccion(f.tipo_transaccion);
  if (propio !== "otro") return propio;
  const extra = f.campos_extra as Record<string, unknown> | undefined;
  const seccion = String(extra?.[COL_SECCION] ?? "").toLowerCase();
  if (!seccion) return propio;
  if (/renewal|renovaci/.test(seccion)) return "renovacion";
  if (/first year|new business|nuevo negocio/.test(seccion)) return "nueva";
  if (/cancel/.test(seccion)) return "cancelacion";
  if (/endorse|endoso/.test(seccion)) return "endoso";
  return propio;
}

// La palabra que escribió la compañía, guardada tal cual.
//
// Arturo, 2 de diciembre, mirando el statement de Kemper: "te dice si es un endorse, un cnxfinal,
// una poliza new o un renewal, esa informacion hace falta en el transaccion code... creo que falta
// informacion". Tenía razón, y el problema no era la clasificación: Kemper manda ENDORSE /
// WriteOff / New / CnxFinal / Renewal y los cinco se reconocen bien. El problema es que después
// de traducirlos, el texto original se tiraba.
//
// Y eso borra diferencias que SÍ importan. "CnxFinal" (una cancelación definitiva) y un "Cancel"
// cualquiera terminaban los dos como "Cancellation". "WriteOff" (plata que la compañía da por
// perdida) quedaba igual que un "ADJ". Las seis canastas sirven para calcular; la palabra de la
// compañía sirve para auditar, que es justo lo que uno necesita cuando el número no cuadra.
//
// Es el mismo razonamiento que ya estaba escrito veinte líneas más arriba para la columna de
// sección — "el dato real se perdería" — solo que nunca se aplicó al código de transacción mismo.
//
// Se guarda únicamente cuando aporta: si el archivo ya venía con una de nuestras seis palabras,
// repetirla abajo no dice nada.
function codigoOriginal(f: Record<string, unknown>): Record<string, string> {
  const crudo = String(f.tipo_transaccion ?? "").trim();
  if (!crudo) return {};
  if (NUESTRAS_CANASTAS.includes(crudo.toLowerCase())) return {};
  return { _codigo_original: crudo };
}

// En el Book, el ramo no siempre llega mapeado: el modelo ve "LOB Class" y "Line of Business" y
// no tiene por qué saber que la segunda es el ramo. Medido sobre el Book de septiembre, 2.305 de
// 2.363 pólizas quedaron en "otro" — o sea, sin clasificar — y por eso las comerciales no se
// podían encontrar como comerciales en la pantalla.
//
// El orden importa. "Line of Business" trae el ramo de verdad ("Commercial Auto", "Condo",
// "Dwelling Fire"); "LOB Class" trae solo la familia ("Personal Lines", "Commercial Lines"), que
// alcanza para separar comercial de personal pero mandaría las 2.165 personales a "otro". Por eso
// la clase se mira última, como red de seguridad.
const COLUMNAS_RAMO = [/line\s*of\s*business/i, /coverage|producto|product/i, /\blob\b|clase|class/i];
function ramoDelLibro(f: Record<string, unknown>): Ramo {
  const directo = coerceRamo(f.ramo);
  if (directo && directo !== "otro") return directo;
  const extra = (f.campos_extra as Record<string, unknown>) ?? {};
  for (const patron of COLUMNAS_RAMO) {
    for (const [col, valor] of Object.entries(extra)) {
      if (!patron.test(col)) continue;
      const r = coerceRamo(valor);
      if (r && r !== "otro") return r;
    }
  }
  return directo ?? "otro";
}

const RAMOS: Ramo[] = ["auto", "hogar", "comercial", "motocicleta", "bote", "inquilinos", "inundacion", "umbrella", "vida", "otro"];
function coerceRamo(v: unknown): Ramo {
  if (!v) return null;
  const s = String(v).trim().toLowerCase();
  if ((RAMOS as string[]).includes(s)) return s as Ramo;
  if (/home|hogar|dwelling|ho[- ]?3/.test(s)) return "hogar";
  if (/comm|business|negocio|comercial/.test(s)) return "comercial";
  if (/moto/.test(s)) return "motocicleta";
  if (/boat|bote|marine/.test(s)) return "bote";
  if (/renter|inquilino/.test(s)) return "inquilinos";
  if (/flood|inundacion/.test(s)) return "inundacion";
  if (/umbrella/.test(s)) return "umbrella";
  if (/life|vida/.test(s)) return "vida";
  if (/auto|car|vehic/.test(s)) return "auto";
  return "otro";
}

// El nombre de un cliente se normaliza distinto que el resto de los textos: la base le saca las
// palabras de forma societaria. Tiene que ser IDÉNTICA a normalizar_nombre() de SQL, que es la que
// escribe clientes.nombre_normalizado desde un trigger.
//
// Cuando no coincidían pasaba esto, medido en el Book de septiembre: la base guardaba
// "AIR TECHNIK INC" como "AIR TECHNIK", el importador la buscaba como "AIR TECHNIK INC" y no la
// encontraba nunca. Dos daños por el mismo error. Uno: creaba un cliente nuevo en cada subida del
// Book, así que las empresas terminaron con 3 y 4 copias mientras las personas tenían una sola.
// Otro, peor: como la búsqueda fallaba, la póliza se guardaba con cliente_id en null — 101 pólizas
// sin dueño y con el nombre en blanco en la pantalla del Book. Eran justo las comerciales, porque
// son las únicas que llevan INC, LLC o CORP en el nombre.
const FORMAS_SOCIETARIAS = /\b(LLC|INC|CORP|LTD|CO)\b/g;
function normalizarNombreCliente(s: string | null | undefined): string {
  if (!s) return "";
  return s
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .toUpperCase()
    .replace(FORMAS_SOCIETARIAS, " ")
    .replace(/[^A-Z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizarTexto(s: string | null | undefined): string {
  if (!s) return "";
  return s
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function base64FromBytes(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  // @ts-ignore btoa está disponible en Deno
  return btoa(binary);
}

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

// ---------------------------------------------------------------------------
// Dejar el reporte vacío antes de volver a cargarlo
// ---------------------------------------------------------------------------

// Reglas cuyo agente lo puso una persona, no el motor. Tiene que coincidir con REGLAS_MANUALES de
// src/lib/queries/subir.ts: son las decisiones que no se pueden perder al recargar.
const REGLAS_MANUALES = new Set(["manual", "override_manual", "alta_manual", "cuenta_casa", "no_es_de_este_mes"]);

// Extraer no agrega líneas: las reemplaza. Pero el borrado vivía solo en la pantalla que llama a
// esta función, así que cualquier otra forma de dispararla — un reintento, un clic doble que
// esquive el freno, o una llamada directa a la función — insertaba encima de lo que ya estaba y
// dejaba el statement cargado dos veces. Pasó de verdad con United: 189 líneas viejas + 219
// nuevas = 408, y la mitad marcada como duplicado sospechoso.
//
// Ahora limpia la propia función, que es la única que sabe con certeza que está por insertar. Va
// pegado al insert y no al principio: si la extracción falla a mitad de camino, los datos viejos
// siguen ahí en vez de quedar el reporte en cero.
async function limpiarLineasPrevias(admin: SupabaseClient, reporteId: string): Promise<void> {
  // MVR y cotizaciones van PRIMERO, antes de cualquier salida temprana. Estaban al final, debajo
  // de un `return` que se dispara cuando el reporte no tiene lineas de comision ni de venta — que
  // es exactamente el caso de un MVR y de un QuoteReport. O sea: volver a leer uno de esos
  // archivos no borraba nada y los 389 cargos se insertaban encima de los 389 que ya estaban. El
  // boton de reprocesar habria duplicado el reporte entero y el total por oficina habria salido
  // al doble sin que nada se quejara.
  //
  // Sin rescate de trabajo manual, a proposito: un MVR no se reasigna a mano como una comision —
  // si el cruce lo puso en la oficina equivocada, lo que se corrige es la cotizacion o el Book, no
  // el cargo de 8 dolares. Las excepciones de costo se van solas: linea_costo_id es ON DELETE
  // CASCADE. Y los costos se borran ANTES que las cotizaciones porque lineas_costo.cotizacion_id
  // apunta a lineas_cotizacion.
  // Y SE MIRA SI EL BORRADO FUNCIONO. Estas dos lineas no chequeaban su error mientras el insert
  // que viene justo despues si lo chequea, y esa asimetria es exactamente la forma de duplicar un
  // reporte en silencio: si el delete se cae — por timeout, que es lo que le estaba pasando a este
  // mismo archivo — el insert igual apila 434 cargos encima de los 434 que ya estaban, y como mas
  // abajo se escribe `total_lineas: batch.length`, el reporte sigue jurando 434 mientras la tabla
  // tiene 868. Las dos pantallas se contradicen y nada se queja. Visto en vivo el 7 de noviembre:
  // la pantalla de MVR marcaba 868 cargos por $5,014.08, el doble clavado del archivo.
  //
  // Mejor que falle la carga a que entre el doble: un error se ve y se reintenta, una plata
  // duplicada se le cobra a las oficinas.
  const { error: errCosto } = await admin.from("lineas_costo").delete().eq("reporte_id", reporteId);
  if (errCosto) throw new ReporteError(`Limpiando lineas_costo: ${errCosto.message}`);
  const { error: errCot } = await admin.from("lineas_cotizacion").delete().eq("reporte_id", reporteId);
  if (errCot) throw new ReporteError(`Limpiando lineas_cotizacion: ${errCot.message}`);

  // ESTAS DOS LECTURAS TAMBIEN SE MIRAN, y son mas peligrosas que los borrados de abajo. Si la
  // consulta falla, `comision` viene null, las dos listas salen vacias, y tres lineas mas abajo
  // el `return` se dispara como si el reporte estuviera limpio. O sea: un error de lectura se
  // disfraza de "no habia nada que borrar", el llamador inserta encima de lo que ya estaba, y el
  // statement queda cargado dos veces. Es el camino que dejo 189 lineas viejas + 219 nuevas = 408
  // en el United de agosto, con la mitad marcada como duplicado sospechoso.
  const { data: comision, error: errLeerComision } = await admin
    .from("lineas_comision")
    .select("id, poliza_id, agente_id, oficina_id, regla_match")
    .eq("reporte_id", reporteId);
  if (errLeerComision) throw new ReporteError(`Leyendo lineas_comision: ${errLeerComision.message}`);
  const { data: venta, error: errLeerVenta } = await admin
    .from("lineas_venta").select("id").eq("reporte_id", reporteId);
  if (errLeerVenta) throw new ReporteError(`Leyendo lineas_venta: ${errLeerVenta.message}`);

  const idsComision = (comision ?? []).map((l) => l.id as string);
  const idsVenta = (venta ?? []).map((l) => l.id as string);
  if (idsComision.length === 0 && idsVenta.length === 0) return;

  // Antes de borrar, lo decidido a mano se guarda en el Book. Sin esto, borrar sería una forma
  // nueva de perder el trabajo del usuario: las líneas nuevas salen del archivo y no tienen cómo
  // saber qué se había resuelto. Con el agente escrito en la póliza, el motor lo vuelve a
  // encontrar solo por número de póliza.
  for (const l of comision ?? []) {
    if (!REGLAS_MANUALES.has((l.regla_match as string) ?? "") || !l.agente_id || !l.poliza_id) continue;
    // Si el rescate falla se para aqui. Seguir seria borrar la linea un segundo despues sin
    // haber guardado a quien se le habia asignado a mano: el trabajo de una tarde, perdido y
    // sin aviso.
    const { error: errRescate } = await admin
      .from("polizas")
      .update({ agente_id: l.agente_id, oficina_id: l.oficina_id })
      .eq("id", l.poliza_id as string);
    if (errRescate) {
      throw new ReporteError(`Guardando la asignacion manual en el Book: ${errRescate.message}`);
    }
  }

  // Las excepciones apuntan a las líneas, así que se van primero.
  for (const ids of chunk(idsComision, 200)) {
    const { error } = await admin.from("excepciones").delete().in("linea_comision_id", ids);
    if (error) throw new ReporteError(`Limpiando excepciones de comision: ${error.message}`);
  }
  for (const ids of chunk(idsVenta, 200)) {
    const { error } = await admin.from("excepciones").delete().in("linea_venta_id", ids);
    if (error) throw new ReporteError(`Limpiando excepciones de venta: ${error.message}`);
  }
  // Las lineas escritas a mano NO se borran: no estan en el archivo, asi que volver a leerlo no
  // las traeria de vuelta. La base ademas lo impide con un trigger, pero el filtro va igual —
  // depender de que la otra punta tire un error para hacer lo correcto es una mala forma de
  // tener razon.
  const { error: errBorrarComision } = await admin
    .from("lineas_comision").delete().eq("reporte_id", reporteId).neq("origen", "manual");
  if (errBorrarComision) throw new ReporteError(`Limpiando lineas_comision: ${errBorrarComision.message}`);
  const { error: errBorrarVenta } = await admin
    .from("lineas_venta").delete().eq("reporte_id", reporteId);
  if (errBorrarVenta) throw new ReporteError(`Limpiando lineas_venta: ${errBorrarVenta.message}`);
}

// ---------------------------------------------------------------------------
// Capa de texto de un PDF
// ---------------------------------------------------------------------------

// Pedirle a la IA que "mire" un PDF y transcriba la tabla es la parte más frágil de todo el
// proceso. Medido sobre el statement de United: el documento tiene 218 filas y suma $13,611.70;
// la IA devolvía 188 y $11,859.02 — se perdían $1,752.68 — y cada reproceso devolvía un
// subconjunto distinto, así que ni siquiera daba el mismo número dos veces.
//
// Pero ese PDF no es un escaneo: trae su propia capa de texto, exacta. Leyéndola y pasándole a la
// IA el texto ya armado, deja de transcribir y solo tiene que mapear columnas, que es lo que sí
// hace bien. Si el PDF no tiene capa de texto (un escaneo de verdad), esto devuelve páginas
// vacías y el llamador vuelve a mandar el archivo como antes.
//
// Lo enredado es que el texto de un PDF viene suelto, sin renglones: cada pedacito trae su
// coordenada y hay que reagruparlos. Y en un statement apaisado como el de United las páginas
// vienen rotadas, así que dentro de un renglón lo que se mantiene constante es la X, no la Y —
// agrupar por Y ahí devuelve las columnas mezcladas entre sí en vez de las filas.
async function textoDePaginasPdf(bytes: Uint8Array): Promise<string[]> {
  const { getDocumentProxy } = await import("unpdf");
  // Copia: pdf.js se queda con el buffer y lo deja inutilizable, y el original todavía hace
  // falta por si hay que caer al modo archivo.
  const pdf = await getDocumentProxy(bytes.slice());
  const paginas: string[] = [];

  for (let n = 1; n <= pdf.numPages; n++) {
    const page = await pdf.getPage(n);
    const contenido = await page.getTextContent();
    // deno-lint-ignore no-explicit-any
    const items = (contenido.items as any[]).filter((i) => typeof i.str === "string" && i.str.trim());
    if (items.length === 0) {
      paginas.push("");
      continue;
    }

    // La matriz del texto dice si está rotado: en vertical el desplazamiento cae en b, no en a.
    const rotado = items.filter((i) => Math.abs(i.transform[1]) > Math.abs(i.transform[0])).length >
      items.length / 2;
    // deno-lint-ignore no-explicit-any
    const claveDe = (i: any) => Math.round(rotado ? i.transform[4] : i.transform[5]);
    // deno-lint-ignore no-explicit-any
    const ordenDe = (i: any) => (rotado ? -i.transform[5] : i.transform[4]);

    let min = Infinity;
    let max = -Infinity;
    let anchoTotal = 0;
    let charsTotal = 0;
    for (const i of items) {
      const o = ordenDe(i);
      if (o < min) min = o;
      if (o > max) max = o;
      if (typeof i.width === "number" && i.width > 0) {
        anchoTotal += i.width;
        charsTotal += i.str.length;
      }
    }
    // Las columnas se conservan con espacios en vez de juntar todo con un separador: así la tabla
    // le llega a la IA alineada igual que en el papel, y las filas de continuación (un endoso que
    // cuelga de la póliza de arriba) se ven arrancando a mitad de renglón. La escala se calibra
    // sola con el ancho real de los caracteres de esta página, para que un carácter del PDF sea
    // más o menos un carácter de texto en cualquier tamaño de letra.
    const anchoChar = charsTotal > 0 && anchoTotal > 0 ? anchoTotal / charsTotal : 5;
    const escala = Math.min(1 / anchoChar, 400 / Math.max(1, max - min));

    // deno-lint-ignore no-explicit-any
    const grupos = new Map<number, any[]>();
    for (const i of items) {
      const k = claveDe(i);
      const g = grupos.get(k);
      if (g) g.push(i);
      else grupos.set(k, [i]);
    }

    const lineas: string[] = [];
    for (const k of [...grupos.keys()].sort((a, b) => b - a)) {
      const fila = grupos.get(k)!.sort((a, b) => ordenDe(a) - ordenDe(b));
      let linea = "";
      for (const i of fila) {
        const col = Math.round((ordenDe(i) - min) * escala);
        if (col > linea.length) linea += " ".repeat(col - linea.length);
        linea += i.str;
      }
      const limpia = linea.replace(/\s+$/, "");
      if (limpia.trim()) lineas.push(limpia);
    }
    paginas.push(lineas.join("\n"));
  }

  // El statement de United Auto sale de un mainframe de IBM y su PDF trae la capa de texto en
  // EBCDIC, no en ASCII. Ver deEbcdic() abajo. Se decide UNA VEZ mirando el documento entero y
  // no pagina por pagina: la ultima pagina de United trae cuatro renglones de totales y sola no
  // alcanzaria para decidir, y un archivo mitad traducido es peor que uno sin traducir.
  return pareceEbcdic(paginas.join("\n")) ? paginas.map(deEbcdic) : paginas;
}

// ---------------------------------------------------------------------------
// EBCDIC: el statement de United Auto viene del mainframe
// ---------------------------------------------------------------------------
//
// Arturo, 7 de diciembre: "el statement de United Auto me esta dando error, no lo esta leyendo
// bien". No era el lector de PDF ni la IA: el archivo entero esta en EBCDIC, el juego de
// caracteres de los mainframes de IBM. La fuente que United incrusta en el PDF usa los valores
// EBCDIC como codigos de glifo, asi que pdf.js devuelve los bytes tal cual y lo que sale es:
//
//     @Ù¤@Ä£z@ñòaðôaòö ... äÕÉãÅÄ@ÉÕâäÙÁÕÃÅ@ÇÙÖä×
//
// que leido como EBCDIC es:
//
//      Run Date: 12/04/26 ...  UNITED INSURANCE GROUP
//
// O sea que el archivo SIEMPRE estuvo entero y perfecto; nadie lo estaba leyendo. A la IA le
// llegaba esa sopa y devolvia lo que podia, que es como el mismo archivo daba un resultado
// distinto en cada reproceso -- lo que Arturo venia peleando desde noviembre, dandole a
// reprocesar hasta que "de momento funciono".
//
// Medido sobre el archivo de noviembre: 188 transacciones, $118,230.75 de prima y $15,286.46 de
// comision, todo legible una vez traducido.
//
// Tabla IBM-037, solo el rango imprimible.
const EBCDIC_A_ASCII: string[] = (() => {
  const t = new Array(256).fill(" ");
  const signos: Record<number, string> = {
    0x40: " ", 0x4a: "[", 0x4b: ".", 0x4c: "<", 0x4d: "(", 0x4e: "+", 0x4f: "|",
    0x50: "&", 0x5a: "]", 0x5b: "$", 0x5c: "*", 0x5d: ")", 0x5e: ";", 0x5f: "^",
    0x60: "-", 0x61: "/", 0x6b: ",", 0x6c: "%", 0x6d: "_", 0x6e: ">", 0x6f: "?",
    0x79: "`", 0x7a: ":", 0x7b: "#", 0x7c: "@", 0x7d: "'", 0x7e: "=", 0x7f: '"',
  };
  for (const [k, v] of Object.entries(signos)) t[Number(k)] = v;
  const tramo = (desde: number, letras: string) => {
    for (let i = 0; i < letras.length; i++) t[desde + i] = letras[i];
  };
  tramo(0x81, "abcdefghi"); tramo(0x91, "jklmnopqr"); tramo(0xa2, "stuvwxyz");
  tramo(0xc1, "ABCDEFGHI"); tramo(0xd1, "JKLMNOPQR"); tramo(0xe2, "STUVWXYZ");
  tramo(0xf0, "0123456789");
  return t;
})();

// Las letras y digitos de EBCDIC viven en 0x81-0xA9, 0xC1-0xE9 y 0xF0-0xF9, que leidos como
// Latin-1 son todos acentuadas raras. Un texto en castellano tiene acentos, pero sueltos; este
// los tiene en vez de las letras.
const RANGO_EBCDIC = /[\u0081-\u0089\u0091-\u0099¢-©Á-ÉÑ-Ùâ-éð-ù]/;

function pareceEbcdic(texto: string): boolean {
  let ebc = 0;
  let ascii = 0;
  let arrobas = 0;
  for (const c of texto) {
    if (RANGO_EBCDIC.test(c)) ebc++;
    else if (/[A-Za-z]/.test(c)) ascii++;
    // En EBCDIC el espacio es 0x40, que leido como Latin-1 es "@". Por eso un archivo asi viene
    // sembrado de arrobas donde deberia haber espacios, y es la senal mas facil de reconocer.
    if (c === "@") arrobas++;
  }
  // Las tres condiciones juntas: hace falta material para decidir, las letras raras tienen que
  // GANARLE a las normales (no solo aparecer), y tiene que estar la marca de las arrobas. Un
  // statement en castellano con acentos no pasa ninguna de las dos ultimas.
  return ebc > 200 && ebc > ascii * 2 && arrobas > ebc / 20;
}

function deEbcdic(texto: string): string {
  let out = "";
  for (const c of texto) {
    const n = c.charCodeAt(0);
    // El salto de linea y el espacio NO se traducen: no vienen del documento, los puso
    // textoDePaginasPdf para armar las columnas. Pasarlos por la tabla rompe la alineacion,
    // que es justamente lo que hace legible la tabla para la IA.
    if (c === "\n" || c === "\r" || c === " ") out += c;
    else out += n < 256 ? EBCDIC_A_ASCII[n] : " ";
  }
  return out;
}

// ---------------------------------------------------------------------------
// United Automobile: el statement se lee sin IA
// ---------------------------------------------------------------------------
//
// Arturo, 7 de diciembre: "arreglame el programa de lectura del statement de United Auto".
//
// Decodificar el EBCDIC (deEbcdic, arriba) hizo que el texto saliera legible, pero las filas
// seguian perdiendose: un reproceso trajo 153 de 188 y el siguiente 157. Cada intento devolvia
// un numero distinto, que es la firma de que el problema no estaba en el prompt.
//
// El motivo esta en el PDF, no en el modelo. La capa de texto mete DOS transacciones en un mismo
// renglon cuando el mainframe las imprimio juntas:
//
//   ... 113.88   13.00 01 UAE -000286174  11/02/26  CANCEL (PRORATE)  YENI MARTINEZ  2,219.00- ...
//                      ^^^^^^^^^^^^^^^^^^^^^^^^^^^^ la segunda transaccion arranca aca
//
// y a veces sin ni un espacio de separacion ("13.0011/11/26"). Un renglon de texto no es una
// fila, y pedirle a un modelo que corte por el medio donde no hay marca visible es pedirle que
// adivine. Por eso fallaba distinto cada vez.
//
// Pero este statement no necesita que nadie adivine: sale de un mainframe de IBM con columnas de
// ancho fijo y siempre el mismo orden -- termino, referencia, fecha, flag, descripcion,
// asegurado, prima, comision, debido, porcentaje -- y termina SIEMPRE en el porcentaje, que es la
// marca que permite cortar una fila de la siguiente sin ambiguedad. Eso se parsea con una
// expresion regular y da el mismo resultado todas las veces.
//
// Medido contra los totales que el propio statement declara al pie, los seis numeros dan exacto:
//
//                      lineas        prima       comision
//   New Business          151     90.828,84      11.724,21
//   Renewal *R             36     27.401,91       3.562,25
//   Total                 187    118.230,75      15.286,46
//
// (United dice "Transactions processed: 188" y la 188 es la fila "Commission Disbursement", el
// cheque que mandaron, que no es una comision y por eso no entra.)
//
// RED DE SEGURIDAD: antes de devolver nada se comprueba que la suma de lo parseado cuadre al
// centavo con los totales impresos. Si United cambia el formato manana, la cuenta no va a dar y
// esta funcion devuelve null, con lo cual el statement vuelve a procesarse con la IA como antes.
// Es mejor volver al camino viejo que guardar numeros que nadie verifico.
//
// La clasificacion NO se decide aca: se guarda la palabra de United tal cual
// ("COMM AS COLLECTED", "CANCEL (PRORATE)", "REINSTATE") y la resuelve coerceTipoTransaccion()
// como venia haciendolo, asi que ni la liquidacion ni las canastas cambian. Lo unico que cambia
// es que ya no se pierden filas, y que ahora queda guardada la palabra original del archivo.

const UNITED_NUM = String.raw`-?[\d,]*\.\d{2}-?`;

// Una transaccion. El prefijo (termino + referencia) falta en los renglones de continuacion:
// son otra transaccion de la MISMA poliza y heredan su numero y su flag de renovacion.
const UNITED_FILA = new RegExp(
  String.raw`(?:(\d{2})\s+([A-Z]{2,4})\s*-\s*(\d+)\s+)?` + // termino + referencia (opcional)
    String.raw`(\d{2}/\d{2}/\d{2})\s+` + //                  fecha de la transaccion
    String.raw`(\*R\s+)?` + //                               flag de renovacion
    String.raw`([A-Z][A-Z()\- ]*?)\s{2,}` + //               descripcion ("NEW BUSINESS")
    String.raw`(\S[^\n]*?)\s{2,}` + //                       nombre del asegurado
    String.raw`(${UNITED_NUM})\s+` + //                      prima
    String.raw`(${UNITED_NUM})\s+` + //                      comision (con el signo al reves)
    String.raw`(${UNITED_NUM})\s+` + //                      monto debido
    String.raw`(\d{1,3}\.\d{2})`, //                         porcentaje: el final de la fila
  "g",
);

// "Transactions processed:   188  Written premium:   $118,230.75   Commission:    $15,286.46-"
const UNITED_TOTALES =
  /Transactions\s+processed:\s*([\d,]+)\s+Written\s+premium:\s*\$?(-?[\d,]*\.\d{2}-?)\s+Commission:\s*\$?(-?[\d,]*\.\d{2}-?)/i;

// Los montos del mainframe llevan el signo ATRAS ("158.21-"), no adelante.
function numeroMainframe(s: string | undefined): number {
  if (!s) return 0;
  const t = s.trim();
  const negativo = t.endsWith("-");
  const v = parseFloat(t.replace(/[,\-]/g, ""));
  if (!Number.isFinite(v)) return 0;
  return negativo ? -v : v;
}

const centavos = (x: number) => Math.round(x * 100);

function extraerUnitedAuto(texto: string): ExtraccionResultado | null {
  // Firma del reporte: el nombre de la compania y el numero de reporte del mainframe.
  if (!/UNITED\s+INSURANCE\s+GROUP/i.test(texto)) return null;
  if (!/UAIB430P|Insurance\s+Billing\s+System/i.test(texto)) return null;

  const filas: Record<string, unknown>[] = [];
  let referencia = "";
  let prefijo = "";
  let esRenovacion = false;

  for (const m of texto.matchAll(UNITED_FILA)) {
    const [, termino, pre, numero, fecha, flagR, descripcion, nombre, prima, comision, , pct] = m;

    if (pre && numero) {
      prefijo = pre;
      referencia = `${pre}-${numero}`;
      // El flag vive en el renglon de la poliza; los de continuacion lo heredan. Sin esto, las
      // cuatro filas de DWAYNE O ROBERTS (una renovacion, una cancelacion, una reactivacion y
      // otra cancelacion) contaban como negocio nuevo y el reparto daba 155/32 en lugar de
      // 151/36, con $998 de prima del lado equivocado.
      esRenovacion = !!flagR;
    }

    const primaNum = numeroMainframe(prima);
    // United imprime la comision desde SU lado del libro: lo que la agencia gana es plata que
    // ellos deben, y la escriben en negativo. Nosotros la guardamos al revés.
    const comisionNum = -numeroMainframe(comision);

    const extra: Record<string, unknown> = {};
    if (prefijo) extra.Program = prefijo;
    if (esRenovacion) extra["Renewal flag"] = "*R";
    if (termino) extra.Term = termino;

    filas.push({
      fila: filas.length + 1,
      numero_poliza: referencia || null,
      nombre_asegurado: nombre.trim(),
      tipo_transaccion: descripcion.trim(), // la palabra de United, sin traducir
      prima: primaNum,
      monto: comisionNum,
      tasa: parseFloat(pct),
      fecha_vigencia: fecha,
      campos_extra: extra,
    });
  }

  if (filas.length === 0) return null;

  // Los totales impresos al pie. Sin ellos no hay con que comprobar, y sin comprobar no se
  // devuelve nada: que lo lea la IA, como antes.
  const t = texto.match(UNITED_TOTALES);
  if (!t) {
    console.error("United Automobile: el statement no trae la línea de totales, lo lee la IA.");
    return null;
  }

  const primaDeclarada = numeroMainframe(t[2]);
  const comisionDeclarada = -numeroMainframe(t[3]);
  const transaccionesDeclaradas = parseInt(t[1].replace(/,/g, ""), 10);

  const primaSuma = filas.reduce((a, f) => a + (f.prima as number), 0);
  const comisionSuma = filas.reduce((a, f) => a + (f.monto as number), 0);

  if (
    centavos(primaSuma) !== centavos(primaDeclarada) ||
    centavos(comisionSuma) !== centavos(comisionDeclarada)
  ) {
    console.error(
      `United Automobile: lo parseado no cuadra con los totales del statement ` +
        `(prima ${primaSuma.toFixed(2)} vs ${primaDeclarada.toFixed(2)}, ` +
        `comisión ${comisionSuma.toFixed(2)} vs ${comisionDeclarada.toFixed(2)}). Lo lee la IA.`,
    );
    return null;
  }

  const periodo = texto.match(/Accounting\s+Period:\s*(\d{2}\/\d{2}\/\d{2})/i)?.[1] ?? null;
  const renovaciones = filas.filter(
    (f) => (f.campos_extra as Record<string, unknown>)["Renewal flag"],
  ).length;

  console.log(
    `United Automobile leído sin IA: ${filas.length} filas, prima ${primaSuma.toFixed(2)}, ` +
      `comisión ${comisionSuma.toFixed(2)} — cuadra al centavo con los totales del statement ` +
      `(declara ${transaccionesDeclaradas} transacciones, de las cuales una es el cheque).`,
  );

  return {
    tipo_detectado: "comision",
    aseguradora_detectada: "United Automobile",
    periodo,
    mapeo_columnas: {
      Reference: "numero_poliza",
      "Insured name": "nombre_asegurado",
      "Trans Description": "tipo_transaccion",
      "Trans Amount": "prima",
      "Commission Amount": "monto",
      Percentage: "tasa",
      Date: "fecha_vigencia",
    },
    columnas_sin_mapeo: [],
    confianza_promedio: 1,
    resumen:
      `Leído sin IA con el parser de United Automobile: ${filas.length} transacciones ` +
      `(${renovaciones} renovaciones marcadas *R), prima $${primaSuma.toFixed(2)}, ` +
      `comisión $${comisionSuma.toFixed(2)}. Cuadra al centavo con los totales que el propio ` +
      `statement declara al pie.`,
    filas: filas as ExtraccionResultado["filas"],
    total_filas_documento: filas.length,
  };
}

// ---------------------------------------------------------------------------
// El Excel de ventas de las agentes (export de QQ): se lee sin IA
// ---------------------------------------------------------------------------
// Arturo, 17 de diciembre de 2026, con el Excel de noviembre de Anabel: "que no se fije en el
// revenue que dice en el Excel, pero que revise contra el nombre del cliente, el carrier y el
// número de póliza con el premium". Con la IA haciendo el mapeo había dos trampas servidas:
//
//   - "Revenue" es lo que QQ calcula que gana la agencia. Tiene forma de prima y no lo es. Si la
//     IA la tomara por "prima", el cruce compararía comisión contra prima y nada cuadraría.
//   - "Lead source" trae nombres de PERSONAS ("Arturo Gelpi", "Greter Rodriguez", "ELIANYS
//     ESPINA"): quién refirió al cliente. La agente es "Producer". Confundirlas manda la venta a
//     otra persona.
//
// El export de QQ siempre trae las mismas columnas, así que se reconoce por los encabezados y se
// lee con un mapeo fijo. Revenue, Lead source e Items quedan guardados en campos_extra, a la vista,
// pero no se usan para nada.
const COLUMNAS_VENTAS_QQ: Record<string, string> = {
  "sold date": "fecha_venta",
  "customer": "cliente_nombre_crudo",
  "policy type": "ramo",
  "carrier": "aseguradora_nombre_crudo",
  "premium": "prima",
  "producer": "agente_nombre_crudo",
  "policy #": "numero_poliza",
};

function mapeoVentasQq(headers: string[]): Record<string, string> | null {
  const mapeo: Record<string, string> = {};
  for (const h of headers) {
    const campo = COLUMNAS_VENTAS_QQ[h.trim().toLowerCase()];
    if (campo && !Object.values(mapeo).includes(campo)) mapeo[h] = campo;
  }
  return Object.keys(mapeo).length === Object.keys(COLUMNAS_VENTAS_QQ).length ? mapeo : null;
}

function extraccionVentasQq(
  filas: Record<string, unknown>[],
  headers: string[],
  mapeo: Record<string, string>,
): ExtraccionResultado {
  const columna = (campo: string) => Object.keys(mapeo).find((k) => mapeo[k] === campo) ?? "";
  const porMes = new Map<string, number>();
  const productores = new Set<string>();
  let prima = 0;
  let conDatos = 0;
  for (const f of filas) {
    const poliza = String(f[columna("numero_poliza")] ?? "").trim();
    const cliente = String(f[columna("cliente_nombre_crudo")] ?? "").trim();
    if (!poliza && !cliente) continue;
    conDatos++;
    const fecha = coerceDate(f[columna("fecha_venta")]);
    if (fecha) porMes.set(fecha.slice(0, 7), (porMes.get(fecha.slice(0, 7)) ?? 0) + 1);
    const productor = String(f[columna("agente_nombre_crudo")] ?? "").trim();
    if (productor) productores.add(productor);
    prima += coerceNumber(f[columna("prima")]) ?? 0;
  }
  // El período es el mes que más ventas tiene: un Excel de noviembre puede traer una venta del 1
  // de diciembre si se exportó tarde, y eso no lo convierte en un reporte de diciembre.
  const periodo = [...porMes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  return {
    tipo_detectado: "venta_interna",
    aseguradora_detectada: null,
    periodo,
    mapeo_columnas: mapeo,
    columnas_sin_mapeo: headers.filter((h) => !mapeo[h]),
    confianza_promedio: 1,
    resumen:
      `Excel de ventas de QQ leído sin IA: ${conDatos} ventas por $${prima.toFixed(2)} de prima` +
      (productores.size ? ` (${[...productores].join(", ")})` : "") +
      `. La columna Revenue no se usa: se le paga por lo que la compañía de verdad pagó.`,
    filas: [],
  };
}

// ---------------------------------------------------------------------------
// Parsers CSV / XLSX
// ---------------------------------------------------------------------------

function parseCsv(text: string): Record<string, string>[] {
  // Parser CSV simple con soporte de comillas.
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const cleaned = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  for (let i = 0; i < cleaned.length; i++) {
    const c = cleaned[i];
    if (inQuotes) {
      if (c === '"') {
        if (cleaned[i + 1] === '"') { field += '"'; i++; } else { inQuotes = false; }
      } else field += c;
    } else {
      if (c === '"') inQuotes = true;
      else if (c === ",") { row.push(field); field = ""; }
      else if (c === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
      else field += c;
    }
  }
  if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row); }
  // Igual que parseXlsx: algunos reportes (ej. "Active Book of Business by Class") traen
  // varias filas de título/filtros ("POLICY CLASS (All)", "AGENT (All)", ...) antes de la
  // fila real de encabezados, y subtítulos de sección intercalados entre los datos. Se
  // detecta el encabezado real como la primera fila con varias celdas no vacías (las de
  // metadata traen una sola), no simplemente la primera fila no vacía.
  const MIN_CELDAS_ENCABEZADO = 4;
  const MIN_CELDAS_FILA = 3;
  const contarNoVacias = (fila: string[] | undefined) =>
    (fila ?? []).filter((c) => c.trim() !== "").length;
  const idxEncabezado = rows.findIndex((fila) => contarNoVacias(fila) >= MIN_CELDAS_ENCABEZADO);
  if (idxEncabezado === -1) return [];
  const headers = rows[idxEncabezado].map((h) => h.trim());
  const out: Record<string, string>[] = [];
  // Igual que parseXlsx: el rótulo de sección es una fila de una sola celda y hasta ahora se
  // perdía. Se rastrea desde el principio porque el primero suele estar arriba del encabezado.
  let seccion: string | null = null;
  for (let i = 0; i < idxEncabezado; i++) seccion = tituloDeSeccion(rows[i]) ?? seccion;
  const firmaEncabezado = rows[idxEncabezado].map((h) => h.trim()).join("|");
  for (let i = idxEncabezado + 1; i < rows.length; i++) {
    const r = rows[i];
    const rotulo = tituloDeSeccion(r);
    if (rotulo) { seccion = rotulo; continue; }
    if (esFilaDeTotales(r)) continue; // el pie que repite la suma de cada columna
    if (contarNoVacias(r) < MIN_CELDAS_FILA) continue; // fila vacía o separador
    if (r.map((h) => h.trim()).join("|") === firmaEncabezado) continue; // encabezado repetido por sección
    const obj: Record<string, string> = {};
    headers.forEach((h, idx) => { obj[h || `col_${idx}`] = (r[idx] ?? "").trim(); });
    // Fila con más columnas que encabezados (típicamente una coma sin escapar en un campo de
    // texto): en vez de descartar los valores sobrantes en silencio, preservarlos con una
    // clave marcada — quedan sin mapeo y caen en campos_extra para poder diagnosticarlos.
    for (let extraIdx = headers.length; extraIdx < r.length; extraIdx++) {
      obj[`_csv_col_extra_${extraIdx}`] = (r[extraIdx] ?? "").trim();
    }
    if (seccion) obj[COL_SECCION] = seccion;
    out.push(obj);
  }
  return out;
}

function parseXlsx(bytes: Uint8Array): Record<string, unknown>[] {
  // cellDates: las celdas de fecha llegan como Date en vez de serial, y coerceDate las entiende.
  const wb = XLSX.read(bytes, { type: "array", cellDates: true });
  const porHoja: { nombre: string; headers: string[]; filas: Record<string, unknown>[] }[] = [];
  const MIN_CELDAS_ENCABEZADO = 4;
  const MIN_CELDAS_FILA = 3;
  for (const sheetName of wb.SheetNames) {
    const sheet = wb.Sheets[sheetName];
    // Algunos reportes (ej. "Active Book of Business by Class") traen varias filas de
    // título/filtros ("POLICY CLASS (All)", "AGENT (All)", ...) antes de la fila real de
    // encabezados, y a veces subtítulos de sección intercalados entre los datos ("LOB
    // Class: Personal Lines (228 records)"). Si se asume que la fila 1 siempre es el
    // encabezado, esas filas de metadata terminan tratadas como datos y las columnas
    // quedan corridas. Se lee la hoja como matriz cruda, se detecta la fila de
    // encabezados como la primera con varias celdas no vacías (las de metadata traen
    // una sola), y se descartan como filas de metadata/separador las que después
    // tengan muy pocas celdas llenas.
    // raw: true devuelve el valor real de la celda en vez del texto que Excel muestra. Con
    // raw:false, un statement cuyas celdas traen formato de porcentaje (el .xls de Responsive)
    // llegaba como "16682%" donde el valor es 166.82 y "2170%" donde son $21.70: coerceNumber
    // no puede parsear eso, devuelve null, y las 52 filas quedaron con monto 0 — el statement
    // entero sin un peso. El valor crudo no miente; el formato es cosa de la planilla.
    const matriz = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "", raw: true }) as unknown[][];
    const contarNoVacias = (fila: unknown[] | undefined) =>
      (fila ?? []).filter((c) => String(c ?? "").trim() !== "").length;
    const idxEncabezado = matriz.findIndex((fila) => contarNoVacias(fila) >= MIN_CELDAS_ENCABEZADO);
    if (idxEncabezado === -1) continue; // hoja sin datos reconocibles
    const headers = matriz[idxEncabezado].map((h, i) => {
      const s = String(h ?? "").trim();
      return s || `col_${i}`;
    });
    const filas: Record<string, unknown>[] = [];
    // El rótulo de la PRIMERA sección está arriba del encabezado (GEICO: "First Year
    // Commission" en la fila 7, encabezado en la 8), así que se lo busca desde el principio
    // del archivo y no desde donde arrancan los datos.
    let seccion: string | null = null;
    for (let i = 0; i < idxEncabezado; i++) seccion = tituloDeSeccion(matriz[i]) ?? seccion;
    const comoEncabezado = (fila: unknown[]) =>
      fila.map((h, idx) => String(h ?? "").trim() || `col_${idx}`).join("|");
    const firmaEncabezado = comoEncabezado(matriz[idxEncabezado]);
    for (let i = idxEncabezado + 1; i < matriz.length; i++) {
      const fila = matriz[i];
      const rotulo = tituloDeSeccion(fila);
      if (rotulo) { seccion = rotulo; continue; }
      if (esFilaDeTotales(fila)) continue; // el pie que repite la suma de cada columna
      if (contarNoVacias(fila) < MIN_CELDAS_FILA) continue; // fila vacía o separador
      // Cada sección vuelve a repetir el encabezado. Sin esto entraría como una fila de datos
      // cuyos valores son los nombres de las columnas: una línea de comisión en cero por
      // sección, con el texto "Policy #" donde debería ir un número de póliza.
      if (comoEncabezado(fila) === firmaEncabezado) continue;
      const obj: Record<string, unknown> = {};
      headers.forEach((h, idx) => { obj[h] = fila[idx] ?? ""; });
      if (seccion) obj[COL_SECCION] = seccion;
      filas.push(obj);
    }
    porHoja.push({ nombre: sheetName, headers, filas });
  }

  // Muchos statements traen una hoja de resumen junto a la de detalle. El de Progressive tiene
  // "Detailed" (178 transacciones) y "Summary" (14 filas: AGENT TOTAL, AUTO, BOAT…). Juntarlas
  // mete 14 filas basura con columnas que no significan nada.
  //
  // La regla anterior era: se queda la hoja con más datos, y de las otras solo entran las que
  // tengan EXACTAMENTE los mismos encabezados. Eso dejaba fuera el resumen, pero también dejaba
  // fuera hojas de detalle de verdad. El statement de Progressive de julio de Miami Lakes tiene
  // "AUTO" (70 líneas) y "RENTERS" (5 líneas, \$28.85) con columnas distintas: entró AUTO y
  // RENTERS se perdió en silencio. Las cuatro pólizas de esa hoja no existen en todo el sistema.
  //
  // Perder plata sin avisar es peor que colar unas filas de resumen, que se ven como excepciones
  // en cero y alguien las descarta. Así que ahora el criterio es al revés: entra toda hoja que
  // parezca de detalle, y de detalle significa que tiene una columna de número de póliza con
  // algún valor. El resumen de Progressive no la tiene; RENTERS sí ("Policy #").
  if (porHoja.length === 0) return [];
  porHoja.sort((a, b) => b.filas.length - a.filas.length);
  const principal = porHoja[0];
  const firma = (h: string[]) => h.join("|").toLowerCase();
  const PATRON_COL_POLIZA = /p[oó]liza|policy|contract|certificado|certificate/i;

  const pareceDetalle = (hoja: { headers: string[]; filas: Record<string, unknown>[] }) => {
    const col = hoja.headers.find((h) => PATRON_COL_POLIZA.test(h));
    if (!col) return false;
    return hoja.filas.some((f) => String(f[col] ?? "").trim() !== "");
  };

  const out = [...principal.filas];
  const incluidas: string[] = [];
  const salteadas: string[] = [];
  for (const hoja of porHoja.slice(1)) {
    if (firma(hoja.headers) === firma(principal.headers) || pareceDetalle(hoja)) {
      out.push(...hoja.filas);
      incluidas.push(`${hoja.nombre} (${hoja.filas.length})`);
    } else {
      salteadas.push(`${hoja.nombre} (${hoja.filas.length})`);
    }
  }

  // Queda anotado en la primera fila para que el resumen del reporte lo pueda contar. Una hoja
  // que se descarta sin decirlo es exactamente como se perdieron los \$28.85 de RENTERS.
  if (out.length > 0 && (incluidas.length > 0 || salteadas.length > 0)) {
    out[0][COL_HOJAS] = JSON.stringify({
      principal: `${principal.nombre} (${principal.filas.length})`,
      incluidas,
      salteadas,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Schema de salida estructurada para OpenAI
// ---------------------------------------------------------------------------

const CAMPOS_COMISION = [
  "numero_poliza", "nombre_asegurado", "productor", "tipo_transaccion", "ramo",
  "prima", "tasa", "monto", "fecha_vigencia", "fecha_statement",
] as const;

const CAMPOS_VENTA = [
  "agente_nombre_crudo", "oficina_nombre_crudo", "cliente_nombre_crudo", "telefono", "email",
  "numero_poliza", "aseguradora_nombre_crudo", "ramo", "fecha_venta", "fecha_vigencia", "prima",
] as const;

// Cargos por MVR. Cada compañía manda el suyo con otro formato — Progressive titula las columnas
// "Named Insured / Driver Name / Order Date / Amount", y United, Kemper y Responsive las titulan
// distinto. Por eso el mapeo lo hace el modelo, igual que con los statements: así se sube el MVR
// de cualquier compañía sin tocar código.
//
// Un renglón es un CONDUCTOR, no una póliza: una familia de cuatro conductores son cuatro cargos.
// En el archivo de agosto de Progressive eran 389 renglones para 190 casos.
const CAMPOS_MVR = [
  "asegurado_crudo", "conductor_crudo", "estado_us", "fecha_orden", "tipo_costo", "monto",
  "agente_texto", "cotizacion_crudo", "monto_credito",
] as const;

// El QuoteReport del sistema de la agencia. Siempre viene igual, pero pasa por el mismo mapeo
// que todo lo demás para no tener dos caminos distintos que mantener.
const CAMPOS_COTIZACION = [
  "pila_crudo", "apellido_crudo", "agente_texto", "oficina_texto", "carrier_texto",
  "estado_cotizacion", "fecha",
] as const;

// Qué juego de campos usa cada tipo de reporte. Antes esto era un booleano `esVenta`, que
// alcanzaba cuando había dos formas; ahora hay cuatro.
type Variante = "comision" | "venta" | "mvr" | "cotizacion";

function varianteDeTipo(tipo: string | null | undefined): Variante {
  if (tipo === "venta_interna" || tipo === "actualizacion_abb") return "venta";
  if (tipo === "mvr") return "mvr";
  if (tipo === "cotizaciones") return "cotizacion";
  return "comision";
}

const CAMPOS_DE_VARIANTE: Record<Variante, readonly string[]> = {
  comision: CAMPOS_COMISION,
  venta: CAMPOS_VENTA,
  mvr: CAMPOS_MVR,
  cotizacion: CAMPOS_COTIZACION,
};

// El modelo devuelve el mapeo como texto libre y a veces inventa un nombre descriptivo en vez del
// campo exacto. Pasó con el Book: mapeó la columna "Current Premium" a `prima_actual`, que no
// existe, así que la prima se tiraba a campos_extra y 2.281 de las 2.331 pólizas quedaron sin
// prima — con el dashboard mostrando un "premium total" armado con 50 pólizas. Traducir los
// alias obvios recupera el dato en vez de perderlo.
//
// Deliberadamente NO está "prima_anualizada": el Book trae las dos columnas y la que vale para una
// póliza vigente es la actual. Si las dos apuntaran a `prima`, ganaría la última del archivo.
const ALIAS_CAMPOS: Record<string, string> = {
  prima_actual: "prima",
  prima_vigente: "prima",
  premium: "prima",
  monto_comision: "monto",
  tasa_comision: "tasa",
  porcentaje_comision: "tasa",
  numero_de_poliza: "numero_poliza",
  poliza: "numero_poliza",
  asegurado: "nombre_asegurado",
};

// OpenAI structured outputs (json_schema, strict:true) exige que TODO objeto tenga
// additionalProperties:false y que TODAS sus properties estén en "required" (los campos
// "opcionales" se modelan como nullable). Además no soporta objetos de forma libre
// (additionalProperties:true), así que `mapeo_columnas` y `campos_extra` -que son mapas de
// forma variable- viajan como STRING con JSON codificado y se parsean después
// (normalizarExtraccion) para reconstruir exactamente el mismo `ExtraccionResultado` que
// antes devolvía la tool-use original.

function buildFilaSchema(variante: Variante): Record<string, unknown> {
  const campoExtraProp = {
    type: "string",
    description: "JSON codificado (objeto plano) con las columnas sin mapeo de esta fila. Usar '{}' si no hay ninguna.",
  };

  if (variante === "mvr") {
    const mvrProps: Record<string, unknown> = {
      fila: { type: ["integer", "null"] },
      // Progressive lo manda cortado a 13 caracteres y a veces dice "N/A" (los comerciales).
      asegurado_crudo: { type: ["string", "null"], description: "Named Insured, tal cual viene. 'N/A' si el archivo no lo trae." },
      conductor_crudo: { type: ["string", "null"], description: "Driver Name, tal cual viene." },
      estado_us: { type: ["string", "null"], description: "Estado de 2 letras: FL, TX, NJ, NY, KY. La tarifa depende de él." },
      fecha_orden: { type: ["string", "null"], description: "YYYY-MM-DD" },
      tipo_costo: { type: ["string", "null"], description: "Ej: 'Personal Lines MVR', 'Commercial Lines MVR', 'Loss Hist Chargeback'." },
      cotizacion_crudo: { type: ["string", "null"], description: "Numero de cotizacion o quote, tal cual viene (ej. Kemper manda 'Quote ID')." },
      agente_texto: { type: ["string", "null"], description: "Columna de productor o agente CON NOMBRE de persona, si el archivo la trae (ej. National General manda 'Quoting Producer'). NO uses una columna que traiga un codigo numerico de agencia." },
      monto: { type: ["number", "string", "null"], description: "Lo que la compania COBRA por el reporte. Puede ser 0. Si hay una columna de tarifa y otra de cobrado (Kemper: Cost y Charges), aca va la de COBRADO." },
      monto_credito: { type: ["number", "string", "null"], description: "La columna de CREDITO o devolucion de la misma fila, si el archivo la trae (United: 'Mvr Credit', viene en negativo cuando el cliente pago el MVR). Copiala tal cual, en negativo. Null si el archivo no tiene esa columna. NO la restes vos: el sistema hace la cuenta." },
      confianza: { type: ["number", "null"] },
      campos_extra: campoExtraProp,
    };
    return { type: "object", properties: mvrProps, required: Object.keys(mvrProps), additionalProperties: false };
  }

  if (variante === "cotizacion") {
    const cotProps: Record<string, unknown> = {
      fila: { type: ["integer", "null"] },
      pila_crudo: { type: ["string", "null"], description: "Nombre de pila del cliente (ClientFirstName)." },
      apellido_crudo: { type: ["string", "null"], description: "Apellido del cliente (ClientLastName)." },
      agente_texto: { type: ["string", "null"], description: "Quién hizo la cotización (QuoteCreatedBy)." },
      oficina_texto: { type: ["string", "null"], description: "Oficina (AgencyName)." },
      carrier_texto: { type: ["string", "null"], description: "Compañía cotizada (Carrier)." },
      estado_cotizacion: { type: ["string", "null"], description: "Submitted / Quoted / Sold / Incomplete." },
      fecha: { type: ["string", "null"], description: "YYYY-MM-DD (CreatedDate)" },
      confianza: { type: ["number", "null"] },
      campos_extra: campoExtraProp,
    };
    return { type: "object", properties: cotProps, required: Object.keys(cotProps), additionalProperties: false };
  }

  const filaProps: Record<string, unknown> = variante === "venta"
    ? {
        fila: { type: ["integer", "null"] },
        agente_nombre_crudo: { type: ["string", "null"] },
        oficina_nombre_crudo: { type: ["string", "null"] },
        cliente_nombre_crudo: { type: ["string", "null"] },
        telefono: { type: ["string", "null"] },
        email: { type: ["string", "null"] },
        numero_poliza: { type: ["string", "null"] },
        aseguradora_nombre_crudo: { type: ["string", "null"] },
        ramo: { type: ["string", "null"], enum: [...RAMOS, null] },
        fecha_venta: { type: ["string", "null"], description: "YYYY-MM-DD" },
        fecha_vigencia: { type: ["string", "null"], description: "YYYY-MM-DD" },
        prima: { type: ["number", "string", "null"] },
        confianza: { type: ["number", "null"] },
        campos_extra: campoExtraProp,
      }
    : {
        fila: { type: ["integer", "null"] },
        numero_poliza: { type: ["string", "null"] },
        nombre_asegurado: { type: ["string", "null"] },
        productor: { type: ["string", "null"] },
        tipo_transaccion: { type: "string", enum: ["nueva", "renovacion", "endoso", "cancelacion", "ajuste", "otro"] },
        ramo: { type: ["string", "null"], enum: [...RAMOS, null] },
        prima: { type: ["number", "string", "null"] },
        tasa: { type: ["number", "string", "null"] },
        monto: { type: ["number", "string", "null"] },
        fecha_vigencia: { type: ["string", "null"], description: "YYYY-MM-DD" },
        fecha_statement: { type: ["string", "null"], description: "YYYY-MM-DD" },
        confianza: { type: ["number", "null"] },
        campos_extra: campoExtraProp,
      };

  return {
    type: "object",
    properties: filaProps,
    required: Object.keys(filaProps),
    additionalProperties: false,
  };
}

function buildJsonSchema(variante: Variante): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      tipo_detectado: {
        type: "string",
        description:
          "Tipo de reporte detectado: comision_aseguradora, chargebacks, produccion, cancelaciones, renovaciones, resumen_anual, venta_interna, bono_contingencia, actualizacion_abb, mvr, cotizaciones u otro.",
      },
      aseguradora_detectada: { type: ["string", "null"] },
      periodo: { type: ["string", "null"], description: "Ej: 2026-08 o 'Agosto 2026'" },
      mapeo_columnas: {
        type: "string",
        description:
          "JSON codificado (objeto plano) columna_origen -> campo_destino. El campo_destino tiene que ser EXACTAMENTE " +
          `uno de estos: ${CAMPOS_DE_VARIANTE[variante].join(", ")}. ` +
          "No inventes nombres ni les agregues adjetivos: una columna que no encaje exactamente en uno de esos " +
          "campos va en columnas_sin_mapeo, no en el mapeo. Usar '{}' si no aplica.",
      },
      columnas_sin_mapeo: { type: "array", items: { type: "string" } },
      confianza_promedio: { type: ["number", "null"] },
      resumen: { type: ["string", "null"] },
      filas: {
        type: "array",
        description:
          "Dejar vacío ([]) cuando sólo se pide mapeo de columnas (CSV/XLSX); completar todas las filas cuando el documento es PDF/imagen.",
        items: buildFilaSchema(variante),
      },
      total_filas_documento: {
        type: ["integer", "null"],
        description:
          "Solo para PDF/imagen: si el documento indica en algún resumen/pie de página cuántas transacciones o filas tiene en total (ej. 'Transactions processed: 219'), poné ese número acá para poder verificar que 'filas' las incluya todas. Si el documento no trae ese total, dejar null.",
      },
    },
    required: [
      "tipo_detectado",
      "aseguradora_detectada",
      "periodo",
      "mapeo_columnas",
      "columnas_sin_mapeo",
      "confianza_promedio",
      "resumen",
      "filas",
      "total_filas_documento",
    ],
    additionalProperties: false,
  };
}

function safeJsonParse<T>(s: unknown, fallback: T): T {
  if (typeof s !== "string" || !s.trim()) return fallback;
  try {
    const v = JSON.parse(s);
    return (v ?? fallback) as T;
  } catch {
    return fallback;
  }
}

// Rescata un dato que SÍ vino en el archivo pero que el modelo no mandó al campo correcto: lo
// busca por el nombre de la columna entre las que quedaron sin mapear. Se usa en las dos ramas
// que dependen de nombres propios -- cotizaciones y MVR -- porque en las dos un campo vacío no
// degrada el resultado, lo anula: sin agente la cotización no identifica nada, y sin nombre el
// cargo no se puede atribuir a ninguna oficina. Las dos veces que pasó fue el reporte entero,
// no unas filas sueltas: 1393 cotizaciones sin agente y 389 MVR sin nombre.
function delExtra(f: Record<string, unknown>, patron: RegExp): string | null {
  const crudo = f.campos_extra;
  const obj = typeof crudo === "string" ? safeJsonParse<Record<string, unknown>>(crudo, {}) : crudo;
  if (!obj || typeof obj !== "object") return null;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (!patron.test(k.replace(/[\s_-]/g, ""))) continue;
    const s = String(v ?? "").trim();
    if (s) return s;
  }
  return null;
}

// Reconstruye el mismo shape de `ExtraccionResultado` que se usaba con la tool-use original,
// deshaciendo la codificación a string de mapeo_columnas/campos_extra.
function normalizarExtraccion(raw: any): ExtraccionResultado {
  const filas = Array.isArray(raw?.filas)
    ? raw.filas.map((f: any) => ({
        ...f,
        campos_extra: safeJsonParse<Record<string, unknown>>(f?.campos_extra, {}),
      }))
    : [];
  return {
    tipo_detectado: raw?.tipo_detectado,
    aseguradora_detectada: raw?.aseguradora_detectada ?? null,
    periodo: raw?.periodo ?? null,
    mapeo_columnas: safeJsonParse<Record<string, string>>(raw?.mapeo_columnas, {}),
    columnas_sin_mapeo: Array.isArray(raw?.columnas_sin_mapeo) ? raw.columnas_sin_mapeo : [],
    confianza_promedio: raw?.confianza_promedio ?? null,
    resumen: raw?.resumen ?? null,
    filas,
    total_filas_documento: typeof raw?.total_filas_documento === "number" ? raw.total_filas_documento : null,
  };
}

const SYSTEM_PROMPT = `Sos el motor de extracción de datos de Gelpi Insurance, una agencia de seguros de Florida (auto, hogar, comercial).
Vas a recibir uno de estos tipos de documentos:
- Statements de comisión de aseguradoras (Progressive, GEICO, Citizens, Bristol West, National General, Travelers, Infinity, Kemper, United Automobile, Universal Property, Heritage, Tower Hill, Foremost, Safeco, Liberty Mutual, Allstate, State Farm, Mercury, Direct Auto, Assurance America, etc.): filas de comisión por póliza, con nuevo negocio (NB/NBS), renovación (RWL), endoso (END/XLC), cancelación/chargeback (CAN/CNL, montos negativos), ajustes.
- Reportes de producción, cancelaciones, renovaciones o resúmenes anuales de la misma naturaleza.
- Reportes de ventas internas de la agencia (venta_interna): cada fila es una venta hecha por un agente/oficina de Gelpi.
- Statements de bono o contingencia de una aseguradora (bono_contingencia): un monto total, a veces desglosado por agente/productor.
- El "Active Business Book" (actualizacion_abb): el libro maestro de pólizas vigentes con cliente, aseguradora, agente y oficina asignados.
- Reportes de cargos por MVR (mvr): lo que una aseguradora le cobra a la agencia por correr reportes de manejo (Motor Vehicle Record) y de siniestros (CLUE). Cada una manda el suyo distinto: Progressive titula "MVR Chargeback" y trae Named Insured / Driver Name / State / Order Date / Chargeback Type / Amount; National General trae Drivers Name / DL State / Order Date / TransType / Amount / Quoting Producer y NO trae asegurado; Kemper manda un "Point of Sale Detail" con Producer Code / State / Line Of Business / Program / Date Ordered / Quote ID / "Name Insured / Driver Name" / Report Type / Cost / Date Uploaded / Charges; United manda "Quote Id# / Driver Name / License Number / Agency / Transaction / Comments / User Id / Entry Date / Mvr Charge / Mvr Credit". LO QUE NO PUEDE FALTAR ES EL NOMBRE: el del asegurado y el del conductor son lo unico que permite saber de quien es el cargo, y un reporte sin nombres no sirve para nada. Si el archivo trae cualquier columna con un nombre de persona, mapeala -- a asegurado_crudo la del titular, a conductor_crudo la del conductor -- antes que mandarla a campos_extra; si viene UNA sola columna con los dos (Kemper), mandala a asegurado_crudo tal cual, con el sufijo "[NI]" incluido si lo trae, que el sistema lo interpreta. UN RENGLON ES UN CONDUCTOR, no una poliza: si una familia tiene cuatro conductores, son cuatro renglones. CUANDO HAY DOS COLUMNAS DE PLATA, mapea A MONTO LA DEL CARGO y deja la otra en campos_extra SIN TOCARLA, que el sistema hace la cuenta: en Kemper el cargo es "Charges" y NO "Cost"; en United el cargo es "Mvr Charge" y el credito es "Mvr Credit" (viene en negativo cuando el cliente pago el MVR y la agencia no lo paga). El monto suele ser chico (0 a 15 dolares) y MUCHOS VIENEN EN CERO -- un cero no es un error, es un reporte que no cobraron, y hay que traerlo igual; si vienen en negativo, traelos en negativo tal cual, el signo lo arregla el sistema. El tipo de reporte (MVR, CLUE, "Loss Hist Chargeback") va a tipo_costo. Si el archivo trae numero de cotizacion, Quote ID o "Quote Id#", va a cotizacion_crudo: varias filas con el mismo numero son la misma cotizacion y el sistema las usa juntas. Si el asegurado viene "N/A" o vacio, dejalo tal cual: no lo inventes ni lo copies del conductor. Si hay una columna de productor o agente CON NOMBRE DE PERSONA (ej. "Quoting Producer"), va a agente_texto; si lo que hay es un codigo numerico de agencia (ej. el Producer Code 5539583 de Kemper, que es uno solo para toda la agencia), dejalo en campos_extra; el "User Id" de United (NLOBO1, VIDAL03, 101418) va a campos_extra, que el sistema lo busca ahi. NO TRAIGAS las filas que no son un cargo de una persona: los encabezados del archivo ("Producer Code:", "Report Period:", "Generated On", "70 records found."), ni los totales del pie ("Grand Totals", "Total", "REQUESTED", "COLLECTED FROM INSURED", "MVR CONVERSION PERCENTAGE", "COST TO AGENT IF CONVERSION BELOW 40%"). Sumarlas duplicaria el total del reporte.
- Reportes de cotizaciones (cotizaciones): el QuoteReport del sistema de la agencia. Una fila por cotización. EL MAPEO DE ESTE TIPO ES FIJO Y NO HAY QUE INTERPRETARLO — el archivo siempre trae estos títulos exactos y van a estos campos, sin excepción:
    ClientFirstName -> pila_crudo
    ClientLastName  -> apellido_crudo
    QuoteCreatedBy  -> agente_texto      (ESTE ES EL MÁS IMPORTANTE: es el único dato del archivo que dice qué agente hizo la cotización, y sin él todo el reporte es inútil porque no se puede identificar a quién pertenece cada MVR. Si existe una columna con ese nombre, SIEMPRE va acá.)
    AgencyName      -> oficina_texto
    Carrier         -> carrier_texto
    QuoteStatus     -> estado_cotizacion
    CreatedDate     -> fecha
  Las demás columnas del archivo (teléfono, dirección, póliza, LOB, notas) van a columnas_sin_mapeo, no al mapeo.

Tu trabajo es mapear las columnas del archivo a los campos destino que te pide la herramienta "registrar_extraccion" y devolver metadatos (tipo de reporte, aseguradora, período). Cuando se te indique explícitamente, también devolvés cada fila ya extraída.
Reglas:
- Fechas siempre en formato ISO YYYY-MM-DD.
- Montos como número; los chargebacks/cancelaciones son montos NEGATIVOS.
- tipo_transaccion: traducí códigos de aseguradora (NB/NBS/NEW->nueva, RWL/REN->renovacion, END/ENDT/XLC->endoso, CAN/CNL/CXL/CB->cancelacion, ADJ->ajuste) o dejá "otro".
- Algunas compañías no usan códigos sino frases enteras. Ascendant escribe así, y se traduce así:
    "Policy Cancelled On <fecha>"  -> cancelacion
    "Policy Reinstated"            -> ajuste
    "Policy Expired"               -> cancelacion
    "MVR Charges"                  -> ajuste   (es un cargo que la compañía descuenta, no comisión de una venta)
    "Premium Paid"                 -> ajuste
    "Advance Commission Payment"   -> otro
  Lo último NO es un olvido y no hay que "mejorarlo": Ascendant usa esa misma frase para pólizas
  nuevas Y para renovaciones, y el archivo no trae nada que las distinga. Marcarla como "nueva"
  le pagaría al agente por renovaciones. Queda en "otro" a propósito, para que una persona la
  clasifique.
- monto cuando hay VARIAS columnas de comisión (ej. Progressive trae "Gross Comm" y "Net Due Agent", o "Agency Due"): elegí SIEMPRE la NETA, la que la aseguradora realmente deposita después de sus descuentos, porque es la que tiene que cuadrar contra el cheque. En la mayoría de las filas las dos coinciden; donde difieren, la neta es la correcta. Caso real: la fila "MVR FEE" de Progressive tiene Gross Comm = 0 y Net Due Agent = -1534, que es el cargo que la aseguradora le descuenta a la agencia — tomando la bruta ese descuento desaparecía y el total no cuadraba con el depósito.
- Kemper manda "Current Com." (la comisión de la fila) y "Total Net Amount" (esa comisión más los cargos que la compañía descuenta). La neta es "Total Net Amount": es la que incluye los fees y la que cuadra con el depósito. Su "Com. Pct." viene como fracción (0.1 = 10%): devolvela tal cual está en la celda, el sistema la convierte.
- Appalachian Underwriters manda un PDF titulado "COMMISSION STATEMENT" con estas columnas: Policy Number / Insured / Effective Date / Total Premium / Collected / Collected Premium Due / Agent Rate / Agent Comm / Previous Paid / Net Comm Due. Tiene dos trampas y las dos cuestan plata:
    monto = "Net Comm Due", NUNCA "Agent Comm". Son distintas cuando la poliza paga en cuotas: "Agent Comm" es la comision acumulada de esa poliza y "Previous Paid" lo que ya te pagaron antes, asi que Net Comm Due = Agent Comm - Previous Paid es lo unico que te deben ESTE periodo. Tomando Agent Comm le cobrarias dos veces a la compania la misma comision, mes tras mes.
    prima = "Collected", NO "Total Premium". La comision sale de lo cobrado, no de la prima de la poliza: $209.47 cobrados al 15% dan $31.42, aunque la prima total sea $808. Si pones Total Premium, prima x tasa deja de dar el monto y el agente cobraria por plata que el cliente todavia no pago. El "Total Premium" va a campos_extra, que es un dato util pero no es la base.
  tasa = "Agent Rate" (viene como "10.00%"). El periodo del reporte sale de "Commission Paid Date" (ej. 8/18/2026 -> agosto 2026), no de las Effective Date de las filas, que son de meses anteriores.
  Los nombres de los asegurados vienen CORTADOS a unos 24 caracteres ("KEVIN ALVAREZ DEL PINO D", "A&A HOME RENOVATION SE"): copialos tal cual, cortados. No los completes ni los adivines.
  Un numero de poliza puede venir partido en dos renglones por el ancho de la columna ("2ACPFL17S03911" arriba y "2900" abajo): es UN solo numero, 2ACPFL17S039112900. Pegalos.
  NO traigas la fila "TOTALS:" ni la linea "TOTAL COMMISSIONS PAID THIS PERIOD": son el pie del documento. El "Agent ID" (ej. P73362) es el codigo de la agencia entera, no de un productor: va a campos_extra, no a productor_crudo.
  tipo_transaccion: el archivo NO dice si es nueva o renovacion, asi que va "otro" y lo clasifica una persona -- igual que con Ascendant. Lo unico que si se sabe: una fila con "Previous Paid" mayor que cero es una cuota posterior de una poliza que ya se reporto antes, no negocio nuevo.
- Filas que NO son una transacción de póliza y vienen sin número de póliza: los saldos arrastrados ("Bal Forward", "Balance Forward") y los pagos con que se cancelan ("EFT-Disburse", "Disbursement") no son plata producida este mes; los cargos de la compañía ("MVR FEE", "Fee-UWReports", inspecciones) SÍ lo son y tienen que restar. En los dos casos copiá el texto del código de transacción TAL CUAL viene en tipo_transaccion, sin traducirlo ni inventarle un nombre: el sistema lo usa para clasificarlas y para mostrar de qué era el cargo.
- Algunas aseguradoras (ej. United Automobile) incluyen en el statement una fila de referencia con el total ya pagado en el período anterior, sin póliza real asociada (número de póliza en ceros como "00000000000", o vacío). Esa fila no es una transacción nueva de este período: clasificala como tipo_transaccion="ajuste" y poné en nombre_asegurado EXACTAMENTE "Pago período anterior (referencia)" — ese texto es la señal que usa el sistema para dejarla fuera del total, porque no es plata de este período. No inventes un número de póliza. OJO: esto NO aplica a cargos como "MVR FEE" o fees administrativos, que sí son plata que la aseguradora descuenta este mes y tienen que sumar.
- EL STATEMENT DE UNITED AUTOMOBILE ESCRIBE LA COMISION CON EL SIGNO AL REVES, y el signo va ATRAS del numero ("158.21-"), que es como escribe los negativos un mainframe. United lo mira desde SU lado: lo que la agencia GANA es plata que ELLOS DEBEN, asi que la imprimen en negativo. Mirá los ejemplos de su propio archivo: "NEW BUSINESS ... 1,217.00  158.21-" (una poliza nueva de $1.217 que deja $158,21 de comision A FAVOR de la agencia) y "CANCEL (PRORATE) ... 876.00-  113.88" (una cancelacion que le SACA $113,88 a la agencia). La regla es simple y vale para TODAS sus filas: el signo de la comision es el contrario del de la prima. EN NUESTRA CONVENCION la comision ganada va POSITIVA y la devuelta va NEGATIVA, o sea al reves que el archivo: en el campo monto poné el signo DADO VUELTA respecto de lo que imprime United. Si no, el negocio nuevo entraria restando y las cancelaciones sumando, que es exactamente al reves de la realidad. La prima va TAL CUAL viene, sin dar vuelta nada. Para comprobarlo, el archivo trae sus propios totales al pie: "Transactions processed: 188  Written premium: $118,230.75  Commission: $15,286.46-" y "Current balance $15,286.46-" -- ese total es lo que United le debe a la agencia este mes, o sea POSITIVO para nosotros, y la suma de los montos tiene que dar eso. NO traigas como filas los renglones de totales ("New Business :", "Transactions processed:", "Prior balance", "Commission disbursements", "Current balance"): son el resumen, no transacciones, y sumarlos duplicaria el statement.
- numero_poliza: incluí SIEMPRE el prefijo de letras del número de póliza. Si la referencia viene como "01 UAD -610794900", el número de póliza es "UAD-610794900" (el "01" inicial es un código de línea, no parte de la póliza); nunca devuelvas solo "-610794900".
- fecha_vigencia vs fecha_statement: fecha_vigencia es cuándo la PÓLIZA empieza a cubrir ("Policy Effective Date", "Eff Date", "Vigencia"); fecha_statement es cuándo la aseguradora PROCESÓ ese movimiento ("Transaction Date", "Processed Date", "Paid Date"). Si el archivo trae las dos, mapeá cada una a la suya y no las mezcles: el sistema usa la de transacción para distinguir dos comisiones iguales de la misma póliza pagadas en días distintos, que son legítimas, de un duplicado real.
- CRÍTICO al extraer filas de un PDF/imagen con una tabla larga: transcribí TODAS las filas de TODAS las páginas, una por una, sin resumir, sin muestrear ni saltear ninguna aunque haya decenas o cientos. No es aceptable devolver solo una parte de la tabla. Si el documento trae en algún resumen/pie de página cuántas transacciones tiene en total (ej. "Transactions processed: 219"), reportá ese número en total_filas_documento — se usa para verificar que no falte ninguna fila.
- Cualquier columna que no tenga un campo destino claro, listala en columnas_sin_mapeo y, si te piden las filas completas, guardá su valor en campos_extra.
- Sé conservador con la confianza (0-100): bajala si el archivo es ambiguo o está mal escaneado.`;

// ---------------------------------------------------------------------------
// Llamada a OpenAI (Responses API)
// ---------------------------------------------------------------------------

async function callOpenAIRaw(opts: {
  apiKey: string;
  model: string;
  content: unknown[];
  schema: Record<string, unknown>;
  maxTokens: number;
}): Promise<string> {
  const body = {
    model: opts.model,
    instructions: SYSTEM_PROMPT,
    input: [{ role: "user", content: opts.content }],
    text: {
      format: {
        type: "json_schema",
        name: "registrar_extraccion",
        strict: true,
        schema: opts.schema,
      },
    },
    max_output_tokens: opts.maxTokens,
  };

  let resp: Response;
  try {
    resp = await fetch(OPENAI_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${opts.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(OPENAI_FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
      throw new ReporteError("OpenAI no respondió a tiempo (timeout). Probá de nuevo o con un archivo más chico.");
    }
    throw err;
  }

  if (!resp.ok) {
    const errText = await resp.text().catch(() => resp.statusText);
    throw new ReporteError(`OpenAI API error ${resp.status}: ${errText.slice(0, 500)}`);
  }
  const data = await resp.json();

  if (data.status === "failed") {
    throw new ReporteError(`OpenAI: la respuesta falló (${data.error?.message ?? "desconocido"}).`);
  }
  if (data.status === "incomplete") {
    // La respuesta se cortó antes de terminar (típicamente por max_output_tokens con un
    // documento de muchas filas). No tiene sentido reintentar con el mismo contenido y el
    // mismo límite de tokens -truncaría en el mismo punto-, así que cortamos acá con un
    // mensaje explícito en vez de dejar que el JSON parcial falle como "JSON inválido".
    const reason = data.incomplete_details?.reason;
    if (reason === "max_output_tokens") {
      throw new ReporteError(
        "El documento tiene demasiadas filas para extraer en una sola pasada (la respuesta de OpenAI se truncó por el límite de tokens). Probá dividir el archivo en partes más chicas.",
      );
    }
    throw new ReporteError(`OpenAI: la respuesta quedó incompleta (${reason ?? "motivo desconocido"}).`);
  }

  let outputText: string | undefined;
  for (const item of data.output ?? []) {
    if (item.type !== "message") continue;
    for (const c of item.content ?? []) {
      if (c.type === "refusal") {
        throw new ReporteError(`OpenAI rechazó procesar el documento: ${c.refusal}`);
      }
      if (c.type === "output_text" && typeof c.text === "string") {
        outputText = c.text;
      }
    }
  }
  if (!outputText && typeof data.output_text === "string") outputText = data.output_text;
  if (!outputText) {
    throw new ReporteError("OpenAI no devolvió contenido de texto en la respuesta.");
  }
  return outputText;
}

async function callOpenAI(opts: {
  apiKey: string;
  model: string;
  variante: Variante;
  content: unknown[];
  maxTokens?: number;
}): Promise<ExtraccionResultado> {
  const schema = buildJsonSchema(opts.variante);
  const maxTokens = opts.maxTokens ?? 8192;

  let raw = await callOpenAIRaw({ apiKey: opts.apiKey, model: opts.model, content: opts.content, schema, maxTokens });
  let parsed = safeJsonParse<any>(raw, null);

  if (!parsed) {
    // Reintento único: pedirle solo JSON válido (defensa extra; con json_schema strict esto
    // no debería pasar salvo truncamiento por max_output_tokens u otra rareza del modelo).
    const retryContent = [
      ...opts.content,
      {
        type: "input_text",
        text:
          "Tu respuesta anterior no era JSON válido. Respondé ÚNICAMENTE con el JSON que cumple " +
          "exactamente el schema indicado, sin texto adicional, sin bloques de código ni comentarios.",
      },
    ];
    raw = await callOpenAIRaw({ apiKey: opts.apiKey, model: opts.model, content: retryContent, schema, maxTokens });
    parsed = safeJsonParse<any>(raw, null);
    if (!parsed) {
      throw new ReporteError("OpenAI no devolvió JSON válido tras un reintento.");
    }
  }

  return normalizarExtraccion(parsed);
}

async function testOpenAIConnection(
  apiKey: string,
  model: string,
): Promise<{ ok: boolean; model: string; latency_ms?: number; error?: string }> {
  const start = Date.now();
  try {
    const resp = await fetch(OPENAI_URL, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        input: [{ role: "user", content: [{ type: "input_text", text: "Respondé solo OK" }] }],
        max_output_tokens: 16,
      }),
      signal: AbortSignal.timeout(20_000),
    });
    const latency_ms = Date.now() - start;
    if (!resp.ok) {
      const errText = await resp.text().catch(() => resp.statusText);
      return { ok: false, model, error: `OpenAI API error ${resp.status}: ${errText.slice(0, 300)}` };
    }
    await resp.json().catch(() => null);
    return { ok: true, model, latency_ms };
  } catch (err) {
    return { ok: false, model, error: err instanceof Error ? err.message : String(err) };
  }
}

// Lee la llave/modelo de OpenAI de la tabla `configuracion` (claves openai_api_key /
// openai_model, valores jsonb — a veces viajan como STRING con JSON codificado, hay que
// parsearlos), con fallback al secreto OPENAI_API_KEY del proyecto. `overrideKey`/`overrideModel`
// permiten probar una llave/modelo antes de guardarlos (botón "Probar conexión").
function parseConfigValor(v: unknown): unknown {
  if (typeof v === "string") {
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  }
  return v;
}

async function getOpenAIConfig(
  admin: SupabaseClient,
  overrideKey?: string,
  overrideModel?: string,
): Promise<{ apiKey: string | null; model: string }> {
  let apiKey = overrideKey ?? null;
  let model = overrideModel ?? null;

  if (!apiKey || !model) {
    const { data } = await admin
      .from("configuracion")
      .select("clave, valor")
      .in("clave", ["openai_api_key", "openai_model"]);
    for (const row of data ?? []) {
      const val = parseConfigValor(row.valor);
      if (row.clave === "openai_api_key" && !apiKey && typeof val === "string" && val.trim()) apiKey = val.trim();
      if (row.clave === "openai_model" && !model && typeof val === "string" && val.trim()) model = val.trim();
    }
  }

  if (!apiKey) apiKey = Deno.env.get("OPENAI_API_KEY") ?? null;
  if (!model) model = DEFAULT_MODEL;
  return { apiKey, model };
}

// ---------------------------------------------------------------------------
// Handler principal
// ---------------------------------------------------------------------------

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: CORS_HEADERS });
  }
  if (req.method !== "POST") {
    return json({ error: "Método no permitido, usá POST." }, 405);
  }

  const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
  const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!SUPABASE_URL || !SERVICE_ROLE_KEY) {
    return json({ error: "Falta configuración de Supabase en el entorno de la función." }, 500);
  }
  const admin: SupabaseClient = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

  // Verificación de identidad: verify_jwt=true (default de la plataforma, sin override en
  // config.toml) sólo valida que el JWT esté firmado con el secreto del proyecto — la anon key
  // pública (embebida en el bundle estático de GitHub Pages) también cumple eso. Hay que
  // resolver el usuario real detrás del token ANTES de tocar `configuracion`/`reportes` o de
  // llamar a OpenAI, y cubrir esto también en la rama test_ai (no requiere reporte_id).
  const authHeader = req.headers.get("authorization") ?? "";
  const authToken = authHeader.replace(/^Bearer\s+/i, "").trim();
  if (!authToken) {
    return json({ error: "No autenticado." }, 401);
  }
  const { data: authData, error: authErr } = await admin.auth.getUser(authToken);
  if (authErr || !authData?.user) {
    return json({ error: "No autenticado." }, 401);
  }

  let bodyJson: any = null;
  try {
    bodyJson = await req.json().catch(() => null);
  } catch {
    return json({ error: "Body inválido, se espera JSON { reporte_id }." }, 400);
  }

  // Modo de prueba de conexión (botón "Probar conexión" en Configuración → Conexión de IA).
  // No toca ningún reporte; si vienen api_key/model en el body, se prueban ESOS valores en
  // vez de los guardados (para validar antes de guardar).
  if (bodyJson?.test_ai === true) {
    const overrideKey =
      typeof bodyJson.api_key === "string" && bodyJson.api_key.trim() ? bodyJson.api_key.trim() : undefined;
    const overrideModel =
      typeof bodyJson.model === "string" && bodyJson.model.trim() ? bodyJson.model.trim() : undefined;
    const { apiKey, model } = await getOpenAIConfig(admin, overrideKey, overrideModel);
    if (!apiKey) {
      return json({ ok: false, error: "Falta configurar la llave de OpenAI en Configuración → Conexión de IA" }, 200);
    }
    const result = await testOpenAIConnection(apiKey, model);
    return json(result, 200);
  }

  let reporteId: string | undefined = bodyJson?.reporte_id;
  if (!reporteId || typeof reporteId !== "string") {
    return json({ error: "Falta reporte_id (uuid) en el body." }, 400);
  }

  try {
    // 1. Leer reporte y marcar extrayendo
    const { data: reporte, error: repErr } = await admin
      .from("reportes")
      .select("*")
      .eq("id", reporteId)
      .single();
    if (repErr || !reporte) {
      return json({ error: `Reporte no encontrado: ${repErr?.message ?? reporteId}` }, 404);
    }

    const { apiKey: OPENAI_API_KEY, model: OPENAI_MODEL } = await getOpenAIConfig(admin);
    if (!OPENAI_API_KEY) {
      const msg = "Falta configurar la llave de OpenAI en Configuración → Conexión de IA";
      await admin.from("reportes").update({ estado: "error", error: msg }).eq("id", reporteId);
      return json({ error: msg }, 500);
    }

    // EL REPORTE SE RECLAMA, NO SE ANUNCIA.
    //
    // Arturo, 2 de diciembre: el statement de GEICO de noviembre entro TRES veces -- 936 x 3 =
    // 2808 lineas en un solo reporte.
    //
    // Esta linea existia, pero solo ESCRIBIA 'extrayendo'. Nadie leia ese estado antes de
    // arrancar, asi que dos clics en "Reintentar extraccion" lanzaban dos extracciones del mismo
    // reporte EN PARALELO. Y entonces el orden se entrelaza:
    //
    //     corrida A: borra (vacio)   -> inserta 936
    //     corrida B: borra (vacio, porque A todavia no habia insertado) -> inserta 936
    //     corrida C: borra (vacio, idem) -> inserta 936                  = 2808
    //
    // Por eso el chequeo de error del borrado nunca salto: cada borrado SI funciono, solo que
    // sobre una tabla que todavia estaba vacia. La guardia que cuenta las lineas al final fue
    // la que lo atrapo, y eso es una red, no una solucion: atrapa el desastre despues de que
    // ya pasó, y deja el reporte roto para que alguien lo borre a mano.
    //
    // Ahora el reporte se RECLAMA con un update condicional, que es atomico: la primera corrida
    // se lo lleva y las demas no encuentran fila que actualizar y se van. Sin candados nuevos ni
    // tablas nuevas, solo leyendo el estado que ya se escribia.
    //
    // LA VALVULA DE ESCAPE son los 15 minutos. Si una corrida se muere a mitad -- la Edge
    // Function tiene su propio wall-clock y OpenAI puede colgarse -- el reporte quedaria
    // marcado 'extrayendo' para siempre y nadie podria volver a subirlo nunca. Pasados 15
    // minutos se da por abandonada y se puede reclamar de nuevo. 15 porque el techo de la
    // llamada a OpenAI son 10.
    const haceRato = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    const { data: reclamado, error: errReclamo } = await admin
      .from("reportes")
      .update({ estado: "extrayendo", error: null })
      .eq("id", reporteId)
      .or(`estado.neq.extrayendo,updated_at.lt.${haceRato}`)
      .select("id");
    if (errReclamo) throw new ReporteError(`Reclamando el reporte: ${errReclamo.message}`);
    if (!reclamado || reclamado.length === 0) {
      return json({
        error:
          "Ese archivo ya se esta procesando ahora mismo. Espera a que termine -- si lo mandas " +
          "de nuevo, las dos corridas se pisan y el statement queda cargado dos veces. Si lleva " +
          "mas de 15 minutos trabado, volve a intentarlo y se retoma.",
      }, 409);
    }

    // 2. Descargar archivo
    const { data: fileBlob, error: dlErr } = await admin.storage.from("reportes").download(reporte.storage_path);
    if (dlErr || !fileBlob) {
      throw new ReporteError(`No se pudo descargar el archivo del storage: ${dlErr?.message ?? "desconocido"}`);
    }
    const arrayBuffer = await fileBlob.arrayBuffer();
    const bytes = new Uint8Array(arrayBuffer);
    const sizeMb = bytes.byteLength / (1024 * 1024);
    if (sizeMb > 30) {
      throw new ReporteError(`Archivo demasiado grande (${sizeMb.toFixed(1)} MB, máx ~30 MB).`);
    }

    const nombreArchivo = (reporte.nombre_archivo || reporte.storage_path || "").toLowerCase();
    const mime = (reporte.mime || "").toLowerCase();
    const ext = nombreArchivo.split(".").pop() || "";

    const esCsv = ext === "csv" || mime.includes("csv");
    const esXlsx = ["xlsx", "xls"].includes(ext) || mime.includes("spreadsheet") || mime.includes("excel");
    const esPdf = ext === "pdf" || mime.includes("pdf");
    const esImagen = ["png", "jpg", "jpeg", "webp", "gif"].includes(ext) || mime.startsWith("image/");

    if (!esCsv && !esXlsx && !esPdf && !esImagen) {
      throw new ReporteError(`Tipo de archivo no soportado (mime=${mime || "?"}, ext=${ext || "?"}).`);
    }

    // El tipo 'venta_interna' determina qué variante de tool usar; si el reporte
    // vino como 'otro' recién sabremos con certeza después de leer tipo_detectado,
    // pero para CSV/XLSX igual necesitamos elegir la tool ANTES de llamar al modelo,
    // así que usamos el tipo declarado como mejor estimación.
    // 'actualizacion_abb' también necesita el schema de venta: son los únicos campos
    // (aseguradora/cliente/agente/oficina por fila) que procesarAbb() puede consumir; sin
    // ellos, un ABB en PDF/imagen no tiene forma de resolver aseguradora por fila y
    // termina procesando 0 pólizas.
    const varianteEsperada = varianteDeTipo(reporte.tipo);

    let extraccion: ExtraccionResultado;
    let filasCrudas: Record<string, unknown>[] = [];
    let headers: string[] = [];
    let esVentasQq = false;

    if (esCsv || esXlsx) {
      filasCrudas = esCsv ? parseCsv(new TextDecoder("utf-8").decode(bytes)) : parseXlsx(bytes);
      if (filasCrudas.length === 0) {
        throw new ReporteError("El archivo no tiene filas de datos.");
      }
      // La union de las claves de TODAS las filas, no las de la primera. Un archivo con dos
      // hojas de detalle (el Progressive de Miami Lakes trae AUTO y RENTERS) tiene dos juegos de
      // columnas, y con los de la primera hoja el modelo nunca se entera de que existe el otro:
      // mapea bien AUTO y deja RENTERS sin mapear, que es como no haberla leido.
      const clavesVistas = new Set<string>();
      for (const f of filasCrudas) for (const k of Object.keys(f)) clavesVistas.add(k);
      headers = [...clavesVistas].filter((h) => h !== COL_HOJAS);

      // La muestra tambien tiene que tener filas de cada juego de columnas. Las primeras 30 son
      // todas de la hoja mas grande; se agregan ejemplos de las filas cuyas claves el modelo
      // todavia no vio.
      const muestra = filasCrudas.slice(0, 30);
      const yaEnMuestra = new Set(muestra.flatMap((f) => Object.keys(f)));
      for (const f of filasCrudas.slice(30)) {
        if (Object.keys(f).some((k) => !yaEnMuestra.has(k))) {
          muestra.push(f);
          for (const k of Object.keys(f)) yaEnMuestra.add(k);
          if (muestra.length >= 40) break;
        }
      }
      const textoMuestra =
        `Encabezados (${headers.length}): ${JSON.stringify(headers)}\n\n` +
        `Primeras ${muestra.length} filas (de ${filasCrudas.length} totales) en JSON:\n` +
        JSON.stringify(muestra, null, 0);

      // El Excel de ventas de QQ no pasa por la IA: se reconoce por sus columnas y se lee con un
      // mapeo fijo (ver extraccionVentasQq).
      const mapeoQq = mapeoVentasQq(headers);
      if (mapeoQq) esVentasQq = true;
      extraccion = mapeoQq ? extraccionVentasQq(filasCrudas, headers, mapeoQq) : await callOpenAI({
        apiKey: OPENAI_API_KEY,
        model: OPENAI_MODEL,
        variante: varianteEsperada,
        maxTokens: 4096,
        content: [
          {
            type: "input_text",
            text:
              `Archivo: ${reporte.nombre_archivo} (tipo declarado: ${reporte.tipo}).\n` +
              `Es una hoja de cálculo/CSV de ${filasCrudas.length} filas. NO necesito las filas completas: dejá "filas": [] ` +
              `y completá solamente tipo_detectado, aseguradora_detectada, periodo, mapeo_columnas (columna_origen -> campo_destino), ` +
              `columnas_sin_mapeo, confianza_promedio y resumen.\n\n${textoMuestra}`,
          },
        ],
      });
    } else {
      const mediaType = esPdf
        ? "application/pdf"
        : ext === "png"
        ? "image/png"
        : ext === "webp"
        ? "image/webp"
        : ext === "gif"
        ? "image/gif"
        : "image/jpeg";

      // Con un PDF largo (statements de aseguradora con decenas/cientos de filas
      // repetitivas) el modelo tiende a dejar de transcribir a mitad de camino sin avisar —
      // no es un límite de tokens (eso ya se detecta como "incomplete" más arriba), simplemente
      // deja de leer. Partir el PDF en páginas individuales y pedirle a la IA una extracción
      // por página reduce mucho ese problema: cada llamada solo tiene que leer una página, no
      // el documento entero. Import dinámico + try/catch a propósito: si pdf-lib no puede
      // partir este PDF en particular (estructura rara, PDF encriptado, etc.) o directamente no
      // carga en este runtime, seguimos con el documento entero en un solo llamado — el mismo
      // comportamiento que había antes de este cambio — en vez de romper toda la extracción.
      let paginasBytes: Uint8Array[] = [bytes];
      if (esPdf) {
        try {
          const { PDFDocument } = await import("pdf-lib");
          const pdfDoc = await PDFDocument.load(bytes);
          const numPaginas = pdfDoc.getPageCount();
          if (numPaginas > 1) {
            const partes: Uint8Array[] = [];
            for (let i = 0; i < numPaginas; i++) {
              const nuevoPdf = await PDFDocument.create();
              const [pagina] = await nuevoPdf.copyPages(pdfDoc, [i]);
              nuevoPdf.addPage(pagina);
              partes.push(await nuevoPdf.save());
            }
            paginasBytes = partes;
          }
        } catch (splitErr) {
          console.error("No se pudo partir el PDF en páginas, se procesa entero:", splitErr);
        }
      }

      const totalPaginas = paginasBytes.length;

      // Capa de texto del PDF: si sale, la IA recibe la tabla ya transcrita y solo tiene que
      // mapear columnas. Es la diferencia entre leer 188 filas de United y leer las 218.
      let textoPaginas: string[] | null = null;
      if (esPdf) {
        try {
          const t = await textoDePaginasPdf(bytes);
          // Un escaneo devuelve la capa vacía o cuatro caracteres sueltos: ahí el texto no sirve
          // y hay que mandarle el archivo a la IA igual que antes. Se tolera una página flaca
          // (una carátula, un pie suelto) sin descartar todo el documento.
          const utiles = t.filter((p) => p.trim().length > 80).length;
          if (utiles > 0 && utiles >= t.length - 1) {
            // Si pdf-lib no pudo partir el PDF, va todo el texto en un solo llamado.
            textoPaginas = t.length === totalPaginas ? t : [t.join("\n\n")];
          }
        } catch (txtErr) {
          console.error("No se pudo leer la capa de texto del PDF, se manda el archivo:", txtErr);
        }
      }

      const extraerPagina = (paginaBytes: Uint8Array, i: number) => {
        const sufijoPagina = totalPaginas > 1 ? ` (página ${i + 1} de ${totalPaginas})` : "";
        const dondeEsta = totalPaginas > 1 ? "esta página" : "el documento";
        const texto = textoPaginas ? textoPaginas[i] ?? "" : null;

        if (texto) {
          return callOpenAI({
            apiKey: OPENAI_API_KEY,
            model: OPENAI_MODEL,
            variante: varianteEsperada,
            maxTokens: 16384,
            content: [{
              type: "input_text",
              text: `Archivo: ${reporte.nombre_archivo}${sufijoPagina} (tipo declarado: ${reporte.tipo}).\n` +
                `Abajo va el texto de ${dondeEsta}, sacado de la capa de texto del propio PDF: un renglón por línea, ` +
                `y las columnas alineadas con espacios en la misma posición que en el papel. Es el texto exacto, ` +
                `no hay que adivinar ni transcribir nada — pasá TODAS las filas de datos al array "filas", una por ` +
                `renglón, sin saltear ninguna ni resumir.\n` +
                `Ojo con los renglones de continuación: arrancan a mitad de línea, sin número de póliza, y pertenecen ` +
                `a la póliza del renglón de arriba — copiales ese número.\n` +
                `Ignorá encabezados, pies de página y renglones de totales. Si en el documento aparece cuántas ` +
                `transacciones tiene, reportalo en total_filas_documento.\n` +
                `Completá también tipo_detectado, aseguradora_detectada, periodo, mapeo_columnas, columnas_sin_mapeo, ` +
                `confianza_promedio y resumen.\n\n${texto}`,
            }],
          });
        }

        const b64 = base64FromBytes(paginaBytes);
        const dataUrl = `data:${mediaType};base64,${b64}`;
        const instructionText =
          `Archivo: ${reporte.nombre_archivo}${sufijoPagina} (tipo declarado: ${reporte.tipo}). ` +
          `Extraé TODAS las filas/registros que encuentres en ${dondeEsta}, ` +
          `completando el array "filas" por completo — no resumas ni muestrees, aunque tenga muchas filas repetitivas. ` +
          `Si acá aparece un total de transacciones en el resumen/pie de página, reportalo en total_filas_documento. ` +
          `Completá también tipo_detectado, aseguradora_detectada, periodo, mapeo_columnas, columnas_sin_mapeo, confianza_promedio y resumen.`;
        const block = esPdf
          ? { type: "input_file", filename: reporte.nombre_archivo || "reporte.pdf", file_data: dataUrl }
          : { type: "input_image", image_url: dataUrl };

        return callOpenAI({
          apiKey: OPENAI_API_KEY,
          model: OPENAI_MODEL,
          variante: varianteEsperada,
          // Techo real de salida de gpt-4o-mini (Responses API); con 8192 un statement con
          // ~100+ filas ya truncaba el array "filas" a mitad de camino.
          maxTokens: 16384,
          content: [{ type: "input_text", text: instructionText }, block],
        });
      };

      const combinar = (paginas: ExtraccionResultado[]): ExtraccionResultado => {
        if (paginas.length === 1) return paginas[0];
        // Combinar las filas de todas las páginas en un solo resultado. El resto de los
        // metadatos (tipo, aseguradora, período, mapeo) se toman de la primera página porque
        // son los mismos en todo el documento. total_filas_documento normalmente solo viene en
        // la página que trae el resumen final (no necesariamente la primera).
        const filasCombinadas: Record<string, unknown>[] = [];
        for (const r of paginas) {
          for (const f of (r.filas ?? []) as Record<string, unknown>[]) {
            filasCombinadas.push({ ...f, fila: filasCombinadas.length + 1 });
          }
        }
        const totalReportado = paginas.map((r) => r.total_filas_documento).find((n) => n != null) ?? null;
        return { ...paginas[0], filas: filasCombinadas, total_filas_documento: totalReportado } as ExtraccionResultado;
      };

      // United Automobile no pasa por la IA cuando se puede leer solo. extraerUnitedAuto()
      // devuelve null si el statement no es de United o si lo parseado no cuadra al centavo con
      // los totales que el propio archivo declara al pie, y entonces sigue el camino de siempre.
      // Cuando devuelve filas, trae su propio total_filas_documento igual a lo que extrajo, asi
      // que la segunda pasada de abajo no se dispara: no hay nada que reintentar.
      const unitedSinIA = textoPaginas ? extraerUnitedAuto(textoPaginas.join("\n")) : null;

      let porPagina = unitedSinIA
        ? [unitedSinIA]
        : await Promise.all(paginasBytes.map(extraerPagina));
      extraccion = combinar(porPagina);

      // Segunda pasada cuando el documento dice tener más filas de las que se extrajeron. El
      // modelo no es determinístico: una página que en un intento se corta, en otro suele salir
      // completa. Se reintenta todo el documento una sola vez y, página por página, se conserva
      // el intento que trajo MÁS filas (nunca menos que lo que ya teníamos).
      const esperadasDoc = extraccion.total_filas_documento;
      const filasPrimeraPasada = (extraccion.filas ?? []).length;
      if (totalPaginas > 1 && esperadasDoc != null && esperadasDoc > 0 && filasPrimeraPasada < esperadasDoc) {
        try {
          const segunda = await Promise.all(paginasBytes.map(extraerPagina));
          const mejores = porPagina.map((p, i) => {
            const a = (p.filas ?? []).length;
            const b = (segunda[i]?.filas ?? []).length;
            return b > a ? segunda[i] : p;
          });
          const combinadoMejor = combinar(mejores);
          if ((combinadoMejor.filas ?? []).length > filasPrimeraPasada) {
            porPagina = mejores;
            extraccion = combinadoMejor;
          }
        } catch (segundaErr) {
          // Si la segunda pasada falla (rate limit, timeout), nos quedamos con la primera.
          console.error("Segunda pasada de extracción falló, se usa la primera:", segundaErr);
        }
      }
    }

    const tipoDetectado = extraccion.tipo_detectado || reporte.tipo;
    // El Excel de ventas de QQ es un reporte de ventas aunque se haya subido con otro tipo: leerlo
    // como statement metería las ventas de la agente como si fueran comisión cobrada.
    const tipoEfectivo = esVentasQq
      ? "venta_interna"
      : reporte.tipo && reporte.tipo !== "otro" ? reporte.tipo : tipoDetectado;

    // Resolver aseguradora_id si falta
    let aseguradoraId: string | null = reporte.aseguradora_id ?? null;
    if (!aseguradoraId && extraccion.aseguradora_detectada) {
      const { data: asegMatch } = await admin
        .from("aseguradoras")
        .select("id, nombre")
        .ilike("nombre", `%${extraccion.aseguradora_detectada}%`)
        .limit(1);
      if (asegMatch && asegMatch.length > 0) aseguradoraId = asegMatch[0].id;
    }

    // Actualización base de metadatos del reporte (se termina de completar según el tipo)
    // Que hojas entraron y cuales no, al principio del resumen. Una hoja descartada sin decirlo
    // es como se perdieron los $28.85 de RENTERS en el Progressive de julio: el total daba
    // "bien" porque nadie sabia que faltaba una hoja.
    let notaHojas = "";
    {
      const marca = filasCrudas.find((f) => f[COL_HOJAS])?.[COL_HOJAS];
      if (typeof marca === "string") {
        try {
          const h = JSON.parse(marca) as { principal: string; incluidas: string[]; salteadas: string[] };
          const partes = ["Hoja principal: " + h.principal];
          if (h.incluidas.length) partes.push("también se leyeron: " + h.incluidas.join(", "));
          if (h.salteadas.length) {
            partes.push("SE SALTEARON por no parecer de detalle: " + h.salteadas.join(", "));
          }
          notaHojas = partes.join(" · ") + ". ";
        } catch { /* la marca es nuestra; si no parsea, no vale la pena romper por eso */ }
      }
      for (const f of filasCrudas) delete f[COL_HOJAS];
    }
    const metaUpdate: Record<string, unknown> = {
      mapeo_columnas: extraccion.mapeo_columnas ?? null,
      columnas_detectadas: headers.length ? headers : extraccion.columnas_sin_mapeo ?? null,
      confianza_promedio: extraccion.confianza_promedio ?? null,
      resumen_ia: (notaHojas + (extraccion.resumen ?? "")).trim() || null,
      periodo: reporte.periodo ?? extraccion.periodo ?? null,
    };
    if (aseguradoraId && !reporte.aseguradora_id) metaUpdate.aseguradora_id = aseguradoraId;
    if (esVentasQq && reporte.tipo !== "venta_interna") metaUpdate.tipo = "venta_interna";

    // -----------------------------------------------------------------------
    // Construir filas finales aplicando el mapeo (para CSV/XLSX) o usando las
    // filas que ya devolvió el modelo (PDF/imagen).
    // -----------------------------------------------------------------------
    function filasDesdeMapeo(): Record<string, unknown>[] {
      const mapeo = extraccion.mapeo_columnas ?? {};
      return filasCrudas.map((raw, idx) => {
        const out: Record<string, unknown> = { fila: idx + 1, campos_extra: {} as Record<string, unknown> };
        for (const [colOrigen, valor] of Object.entries(raw)) {
          // La sección no es una columna del archivo sino una marca que puso el parser. Se
          // guarda siempre en campos_extra: si el modelo decidiera mapearla a tipo_transaccion
          // llegaría el texto "Renewal Year Commission" donde va un código, y el dato real se
          // perdería. Acá la lee tipoDeTransaccion(), que sabe qué hacer con ella.
          if (colOrigen === COL_SECCION) {
            (out.campos_extra as Record<string, unknown>)[colOrigen] = valor;
            continue;
          }
          const crudo = mapeo[colOrigen];
          const campoDestino = crudo ? ALIAS_CAMPOS[crudo] ?? crudo : crudo;
          if (campoDestino && (CAMPOS_COMISION as readonly string[]).concat(CAMPOS_VENTA).includes(campoDestino)) {
            out[campoDestino] = valor;
          } else {
            (out.campos_extra as Record<string, unknown>)[colOrigen] = valor;
          }
        }
        return out;
      });
    }

    const usarFilasDelModelo = (esPdf || esImagen) && Array.isArray(extraccion.filas) && extraccion.filas.length > 0;
    const filasFinal: Record<string, unknown>[] = usarFilasDelModelo
      ? (extraccion.filas as Record<string, unknown>[]).map((f, idx) => ({ fila: f.fila ?? idx + 1, ...f }))
      : filasDesdeMapeo();

    // Freno de seguridad: en documentos PDF/imagen largos y repetitivos, el modelo a veces
    // devuelve una respuesta "completa" (sin error de OpenAI) pero con solo una fracción de
    // las filas reales — no es un truncamiento por límite de tokens (eso ya se detecta arriba
    // como incomplete), sino que el modelo deja de transcribir antes de terminar. Cuando el
    // documento reporta su propio total de transacciones, lo comparamos y preferimos fallar
    // con un mensaje claro antes que guardar un statement a medias como si estuviera completo.
    // Dos umbrales a propósito: por debajo del 75% falta tanto que guardar sería peor que no
    // hacer nada (el caso real fue 7 de 219). Entre 75% y 95% puede ser una diferencia de
    // criterio sobre qué cuenta como "transacción" en el resumen del documento, y bloquear todo
    // por eso deja al usuario sin ver un centavo de su statement: se guarda, pero con un aviso
    // visible en el resumen para que sepa que puede faltar algo.
    if (usarFilasDelModelo && extraccion.total_filas_documento != null && extraccion.total_filas_documento > 0) {
      const esperadas = extraccion.total_filas_documento;
      const extraidas = filasFinal.length;
      if (extraidas < esperadas * 0.75) {
        throw new ReporteError(
          `La IA extrajo solo ${extraidas} de ${esperadas} filas que el documento dice tener — probablemente se salteó filas de un documento largo. No se guardó nada para evitar un statement incompleto. Reintentá la extracción.`,
        );
      }
      if (extraidas < esperadas * 0.95) {
        metaUpdate.resumen_ia =
          `⚠ Revisar: se extrajeron ${extraidas} de las ${esperadas} filas que el documento dice tener. ` +
          `Puede faltar alguna transacción. ${metaUpdate.resumen_ia ?? ""}`.trim();
      }
    }

    // -----------------------------------------------------------------------
    // Ramas por tipo de reporte
    // -----------------------------------------------------------------------
    if (tipoEfectivo === "mvr") {
      // RED DE SEGURIDAD, igual que en las cotizaciones y por el mismo motivo. El MVR de
      // Progressive de septiembre entró con sus 389 filas y las 389 SIN UN SOLO NOMBRE: el
      // modelo mapeó el monto y nada más. Sin nombre no hay contra qué cruzar, así que los 389
      // cargos quedaron sin dueño, y sin dueño no hay agente, sin agente no hay oficina y sin
      // oficina no hay nada que repartir. La pantalla solo podía mostrar "sin identificar"
      // porque era literalmente todo lo que había.
      //
      // Cada compañía titula sus columnas distinto pero todas traen lo mismo, así que cuando el
      // campo mapeado viene vacío se busca la columna por su nombre entre las que quedaron sin
      // mapear. Un dato que SÍ está en el archivo no se puede perder porque el modelo eligió mal.
      const batch = filasFinal.map((f) => {
        // National General trae "Gov State" Y "DL State", y en ese orden. La tarifa del MVR depende
        // de la licencia, no del estado de la poliza, asi que se pide primero la de la licencia.
        const estado = (f.estado_us as string | null)
          ?? delExtra(f, /dlstate|licensestate/i)
          ?? delExtra(f, /govstate|^state$/i);

        // CUIDADO CON LAS DOS COLUMNAS DE PLATA. Ninguna compañía manda una sola cifra.
        //
        // Kemper manda Cost y Charges: Cost es la tarifa del reporte y Charges lo que descuenta
        // de verdad. Más de la mitad de sus filas valen $5.00 o $1.85 y cobran $0.00 porque no
        // las facturaron: en septiembre, $572.15 contra $399.65.
        //
        // United manda "Mvr Charge" y "Mvr Credit": cobra 8.35 y, cuando el cliente lo pagó, lo
        // devuelve con -8.35 en la MISMA fila. Lo que la agencia paga es la suma de las dos. En
        // septiembre fueron 65 pedidos ($542.75) menos 27 devueltos ($225.45) = $317.30.
        //
        // En los dos casos, tomar la primera columna que aparece le cobraría a las oficinas
        // plata que nadie les cobró. Acá: la cifra neta manda, la tarifa es el último recurso.
        // El credito sale de su propio campo declarado y, si el modelo no lo mando ahi, de la
        // columna suelta. Depender solo de campos_extra no alcanzo: en el archivo de United de
        // septiembre el modelo puso el credito en 60 de las 70 filas y en 10 no, asi que esas 10
        // se cobraron enteras. $83.50 de mas sobre $317.30 -- un cuarto del archivo.
        const credito =
          coerceNumber(f.monto_credito)
          ?? coerceNumber(delExtra(f, /mvrcredit|^credit$|^credito$/i))
          ?? 0;
        const cargo =
          coerceNumber(f.monto)
          ?? coerceNumber(delExtra(f, /^charges$|mvrcharge|chargeamount|^amount$|^monto$/i))
          ?? coerceNumber(delExtra(f, /^cost$|^charge$/i))
          ?? 0;

        // Los nombres. Progressive manda asegurado y conductor en columnas separadas; Kemper los
        // manda en UNA sola ("Name Insured / Driver Name") y marca al titular con un sufijo [NI].
        // Ese sufijo hay que sacarlo sí o sí: "WENDY PEREZ [NI]" no pega contra "WENDY PEREZ" ni
        // en las cotizaciones ni en el Book, y el cargo quedaría sin dueño por tres letras.
        const SUFIJO_NI = /\s*\[\s*NI\s*\]\s*$/i;
        const limpiar = (s: string | null | undefined) =>
          (typeof s === "string" ? s.replace(SUFIJO_NI, "").trim() : "") || null;

        let aseg = (f.asegurado_crudo as string | null)
          ?? delExtra(f, /namedinsured|nameinsured|insuredname|^insured$/i);
        let cond = (f.conductor_crudo as string | null)
          ?? delExtra(f, /driversname|drivername|^driver$/i);

        // Columna única con las dos cosas: el [NI] dice cuál de las dos es.
        if (!aseg && !cond) {
          const unico = delExtra(f, /insured.*driver|driver.*insured|^name$/i);
          if (unico && SUFIJO_NI.test(unico)) aseg = unico;
          else cond = unico;
        } else if (!aseg && cond && SUFIJO_NI.test(cond)) {
          aseg = cond;
          cond = null;
        }

        // EL PIE DE PAGINA NO ES UN CARGO. El prompt le pide al modelo que no traiga los totales
        // del archivo, y aun asi trajo dos de United: "REQUESTED 65 $542.75" y "COLLECTED FROM
        // INSURED 27 $225.45", con el 65 y el 27 metidos como si fueran nombres de conductor.
        // Pedirselo no alcanza; se verifica.
        //
        // La regla es dura y simple: un cargo es de una PERSONA. Si el renglon trae algo en el
        // lugar del nombre y ese algo no tiene una sola letra -- "65", "27", "$ 542.75" -- no es
        // una persona. Un renglon sin ningun nombre SI pasa, porque ese es un caso real (los
        // comerciales de Progressive) y tiene que verse en la pantalla, no desaparecer.
        const nombreJunto = `${aseg ?? ""} ${cond ?? ""}`.trim();
        const esTotal = /^(requested|collected|grand\s*total|totals?|mvr\s*(count|cost|conversion)|cost\s*to\s*agent)/i;
        if (nombreJunto && (!/\p{L}/u.test(nombreJunto) || esTotal.test(nombreJunto))) return null;

        return {
          reporte_id: reporteId,
          fila: f.fila ?? null,
          // "Report Type" de Kemper dice CLUE o MVR, y son cargos distintos que conviven en el
          // mismo archivo (102 CLUE y 44 MVR en septiembre). Guardarlo deja verlos por separado
          // en vez de un bulto de "cargos".
          tipo_costo:
            ((f.tipo_costo as string | null)
              ?? delExtra(f, /reporttype|transtype|chargebacktype/i)
              ?? delExtra(f, /^product$|^type$/i)) || "mvr",
          asegurado_crudo: limpiar(aseg),
          conductor_crudo: limpiar(cond),
          estado_us: typeof estado === "string" ? estado.trim().toUpperCase().slice(0, 2) : null,
          fecha_orden: coerceDate(f.fecha_orden) ?? coerceDate(delExtra(f, /dateordered|orderdate|fechaorden|^date$/i)),
          // El número de cotización, cuando la compañía lo manda. Vale oro: Kemper pone varias
          // filas con el mismo Quote ID -- el titular y cada conductor de esa misma cotización --
          // y los conductores no aparecen en el Book porque la póliza no es de ellos. Sabiendo
          // que son la misma cotización, el dueño que se encuentra para uno vale para todos.
          cotizacion_crudo:
            ((f.cotizacion_crudo as string | null) ?? delExtra(f, /quoteid|quotenum|numerocotizacion/i)) || null,
          // El productor que trae el archivo NO dice de quién es el cargo, y guardarlo como si lo
          // dijera sería cobrarle a la persona equivocada. National General manda "Quoting
          // Producer" con el usuario que estaba logueado: Thalía cotiza bajo el usuario de
          // Arturo, así que sus MVR le caerían a él. Y Kemper manda un solo código, 5539583, para
          // toda la agencia — por eso acá se piden nombres y no códigos. Se guarda porque sirve
          // de pista cuando el cliente no aparece en ninguna cotización, pero el cruce contra el
          // cliente manda siempre. Esa regla vive en matchear_costo(), no acá.
          agente_texto:
            ((f.agente_texto as string | null) ??
              delExtra(f, /quotingproducer|quotecreatedby/i) ??
              delExtra(f, /producername|^producer$/i) ??
              // United no manda nombre: manda el usuario que corrio el MVR (NLOBO1, VIDAL03,
              // LLANESN) y el codigo de la agencia (101418) cuando lo corrio alguien desde el
              // login compartido. Se guarda, pero solo sirve si ese codigo esta dado de alta
              // como alias de un agente; si no, no identifica a nadie y el cruce sigue de largo.
              delExtra(f, /^userid$/i)) || null,
          // Un MVR en cero NO es un dato faltante: es un MVR que la compañía no cobró. En el
          // archivo de agosto de Progressive eran 100 de 389, y en el de Kemper son más de la
          // mitad. Si esto fuera `?? null` la columna (not null default 0) los convertiría igual,
          // pero dejarlo explícito evita que mañana alguien "arregle" el default y empiece a
          // perder renglones.
          // El neto, CON SU SIGNO. Un negativo no siempre es un cargo escrito al reves: en el
          // archivo de United hay 5 filas con cargo 0.00 y credito -8.35, que son devoluciones
          // de MVR cobrados en un mes anterior. Tomando el valor absoluto, esas devoluciones se
          // convertian en cargos: $41.75 cobrados que no se cobran, y $41.75 que te devuelven
          // sin restar. $83.50 sobre un archivo de $317.30 -- un cuarto de mas.
          //
          // La convencion de signo de cada compania se resuelve DESPUES, mirando el archivo
          // entero, no fila por fila.
          monto: cargo + credito,
        };
      }).filter((b): b is Exclude<typeof b, null> => b !== null);

      // LA CONVENCION DE SIGNO SE DECIDE POR ARCHIVO, NO POR FILA.
      //
      // National General escribe -1.00 en todas sus filas: su forma de decir "la agencia paga un
      // dolar". Progressive y Kemper escriben el mismo cargo en positivo. Y United usa el signo
      // para algo de verdad: tiene cargos positivos, cargos neteados a cero, y devoluciones
      // negativas de meses anteriores, todo en el mismo archivo.
      //
      // Por eso la regla no puede ser "todo en positivo" (perderia las devoluciones de United)
      // ni "respetar el signo" (cobraria en negativo todo National General). Se mira el archivo
      // entero: si TODAS sus cifras distintas de cero son negativas, es una convencion y se da
      // vuelta. Si hay mezcla, los signos significan algo y se respetan.
      const montosNoCero = batch.filter((b) => b.monto !== 0).map((b) => b.monto);
      const todasNegativas = montosNoCero.length > 0 && montosNoCero.every((m) => m < 0);
      if (todasNegativas) for (const b of batch) b.monto = -b.monto;

      await limpiarLineasPrevias(admin, reporteId!);
      for (const b of chunk(batch, 500)) {
        const { error: insErr } = await admin.from("lineas_costo").insert(b);
        if (insErr) throw new ReporteError(`Insertando lineas_costo: ${insErr.message}`);
      }

      // La misma cuenta que en los statements de comision, y aqui no es hipotetica: el 7 de
      // noviembre la pantalla de MVR llego a marcar 868 cargos por $5,014.08, el doble exacto
      // de un archivo de 434 por $2,507.04.
      const { count: cargosQueQuedaron, error: errContarCostos } = await admin
        .from("lineas_costo")
        .select("id", { count: "exact", head: true })
        .eq("reporte_id", reporteId);
      if (errContarCostos) throw new ReporteError(`Contando lineas_costo: ${errContarCostos.message}`);
      if ((cargosQueQuedaron ?? 0) > batch.length) {
        // Se vacia antes de fallar, por lo mismo que en los statements de comision: una guardia
        // que detecta el problema y deja al usuario sin salida es peor que no detectarlo.
        const { error: errLimpiar } = await admin
          .from("lineas_costo").delete().eq("reporte_id", reporteId);
        throw new ReporteError(
          `El MVR quedo cargado dos veces: el archivo trae ${batch.length} cargos y en la base ` +
          `habia ${cargosQueQuedaron}. No se repartio nada. ` +
          (errLimpiar
            ? `Y tampoco se pudo vaciar el reporte (${errLimpiar.message}): hay que borrarlo a mano.`
            : `El reporte ya quedo vacio, asi que podes volver a subir el archivo y listo.`),
        );
      }

      await admin.from("reportes").update({ ...metaUpdate, total_lineas: batch.length }).eq("id", reporteId);

      // EL REPARTO VA POR TANDAS.
      //
      // Buscarle dueno a un cargo cuesta 64 ms medidos: hay que recorrer las 6,091 cotizaciones
      // cargadas y los 3,098 clientes del Book. Por 434 cargos son 28 segundos, y en una sola
      // llamada eso se pasaba del limite y volvia con:
      //
      //     procesar_costos: canceling statement due to statement timeout
      //
      // Lo caro no es que tarde, es que al cancelarse se cancela ENTERO: los 434 cargos quedaban
      // en 'pendiente' y la pantalla los mostraba todos en "Falta decidir", que desde afuera se
      // ve igual que si el archivo no se hubiera leido.
      //
      // De a 120, cada llamada es su propia transaccion: lo repartido QUEDA repartido y la
      // siguiente sigue donde quedo. Y no es solo para hoy — esto crece todos los meses, porque
      // el padron de cotizaciones nunca se achica.
      for (let vuelta = 1; ; vuelta++) {
        const { error: rpcErr } = await admin.rpc("procesar_costos", {
          p_reporte_id: reporteId,
          p_limite: 120,
        });
        if (rpcErr) throw new ReporteError(`procesar_costos: ${rpcErr.message}`);

        const { count, error: errCount } = await admin
          .from("lineas_costo")
          .select("id", { count: "exact", head: true })
          .eq("reporte_id", reporteId)
          .eq("estado", "pendiente");
        if (errCount) throw new ReporteError(`Contando pendientes: ${errCount.message}`);
        if (!count) break;

        // Freno duro. matchear_costo siempre saca la linea de 'pendiente', asi que esto no
        // deberia dispararse nunca; si se dispara es que hay una linea que no avanza, y dar
        // vueltas para siempre seria peor que fallar y decirlo.
        if (vuelta > 100) {
          throw new ReporteError(`procesar_costos no avanza: quedan ${count} cargos pendientes`);
        }
      }
    } else if (tipoEfectivo === "cotizaciones") {
      // RED DE SEGURIDAD. La primera vez que Arturo subió el QuoteReport entraron las 1393
      // filas pero las 1393 sin agente: el modelo no mapeó "QuoteCreatedBy" a agente_texto, y
      // sin eso ningún MVR se puede identificar — los 389 cargos quedaron sin dueño.
      //
      // El QuoteReport sale siempre del mismo sistema con los mismos títulos, así que no hay
      // razón para que un dato que SÍ está en el archivo se pierda porque el modelo no eligió
      // bien el destino. Si el campo mapeado viene vacío, se busca la columna por su nombre
      // entre las que quedaron sin mapear.
      const batch = filasFinal.map((f) => {
        const pila = ((f.pila_crudo as string | null) ?? delExtra(f, /clientfirstname|firstname|nombre/i)) || null;
        const apellido = ((f.apellido_crudo as string | null) ?? delExtra(f, /clientlastname|lastname|apellido/i)) || null;
        return {
          reporte_id: reporteId,
          fila: f.fila ?? null,
          nombre_crudo: [pila, apellido].filter(Boolean).join(" ").trim() || null,
          pila_crudo: pila,
          apellido_crudo: apellido,
          // El agente es el campo que de verdad importa: sin él la cotización no sirve para
          // identificar ningún MVR. Por eso es el que más vale la pena rescatar.
          agente_texto:
            ((f.agente_texto as string | null) ?? delExtra(f, /quotecreatedby|createdby|producer|agent/i)) || null,
          oficina_texto:
            ((f.oficina_texto as string | null) ?? delExtra(f, /agencyname|agency|oficina/i)) || null,
          carrier_texto: ((f.carrier_texto as string | null) ?? delExtra(f, /^carrier$|compania/i)) || null,
          estado_cotizacion:
            ((f.estado_cotizacion as string | null) ?? delExtra(f, /quotestatus|status|estado/i)) || null,
          fecha: coerceDate(f.fecha) ?? coerceDate(delExtra(f, /createddate|quotedate|fecha/i)),
        };
      });

      await limpiarLineasPrevias(admin, reporteId!);
      for (const b of chunk(batch, 500)) {
        const { error: insErr } = await admin.from("lineas_cotizacion").insert(b);
        if (insErr) throw new ReporteError(`Insertando lineas_cotizacion: ${insErr.message}`);
      }

      await admin.from("reportes").update({ ...metaUpdate }).eq("id", reporteId);

      // procesar_cotizaciones() cierra el reporte (estado y contadores) y de paso reintenta los
      // MVR que habían quedado sin dueño. Las dos cosas van en la base y no acá: quien cierra el
      // reporte en este sistema es siempre la función que procesa las líneas -- procesar_ventas
      // y procesar_matching hacen lo mismo -- y así el botón de reintentar también sirve.
      const { error: rpcErr } = await admin.rpc("procesar_cotizaciones", { p_reporte_id: reporteId });
      if (rpcErr) throw new ReporteError(`procesar_cotizaciones: ${rpcErr.message}`);
    } else if (tipoEfectivo === "venta_interna") {
      const batch = filasFinal.map((f) => ({
        reporte_id: reporteId,
        fila: f.fila ?? null,
        agente_nombre_crudo: f.agente_nombre_crudo ?? null,
        oficina_nombre_crudo: f.oficina_nombre_crudo ?? null,
        cliente_nombre_crudo: f.cliente_nombre_crudo ?? null,
        telefono: f.telefono ?? null,
        email: f.email ?? null,
        numero_poliza: f.numero_poliza ?? null,
        aseguradora_nombre_crudo: f.aseguradora_nombre_crudo ?? null,
        ramo: coerceRamo(f.ramo),
        fecha_venta: coerceDate(f.fecha_venta),
        fecha_vigencia: coerceDate(f.fecha_vigencia),
        prima: coerceNumber(f.prima),
        campos_extra: f.campos_extra ?? {},
        confianza: f.confianza ?? extraccion.confianza_promedio ?? null,
      }));

      await limpiarLineasPrevias(admin, reporteId!);
      await limpiarLineasPrevias(admin, reporteId!);
      for (const b of chunk(batch, 500)) {
        const { error: insErr } = await admin.from("lineas_venta").insert(b);
        if (insErr) throw new ReporteError(`Insertando lineas_venta: ${insErr.message}`);
      }

      await admin.from("reportes").update({ ...metaUpdate, total_lineas: batch.length }).eq("id", reporteId);
      const { error: rpcErr } = await admin.rpc("procesar_ventas", { p_reporte_id: reporteId });
      if (rpcErr) throw new ReporteError(`procesar_ventas: ${rpcErr.message}`);
    } else if (tipoEfectivo === "actualizacion_abb") {
      await procesarAbb(admin, reporteId!, reporte, filasFinal, aseguradoraId, metaUpdate);
    } else if (tipoEfectivo === "bono_contingencia") {
      await procesarBono(admin, reporteId!, reporte, filasFinal, aseguradoraId, extraccion, metaUpdate);
    } else {
      // comision_aseguradora / chargebacks / produccion / cancelaciones / renovaciones / resumen_anual

      // Reparar números de póliza sin prefijo alfabético usando el Book de la misma aseguradora.
      // En statements tipo "01 UAD -610794900" el extractor a veces se queda solo con
      // "-610794900" y pierde el "UAD"; el Book tiene "UAD610794900", así que el match exacto
      // por numero_normalizado nunca cruza. Si el bloque numérico coincide con UNA sola póliza
      // de esta aseguradora en el Book, usamos ese número completo.
      if (aseguradoraId) {
        const soloDigitos = (v: unknown) => String(v ?? "").replace(/\D/g, "").replace(/^0+/, "");
        const sinPrefijo = filasFinal.filter((f) => f.numero_poliza && !/[A-Za-z]/.test(String(f.numero_poliza)) && soloDigitos(f.numero_poliza));
        if (sinPrefijo.length > 0) {
          const { data: polizasAseg } = await admin.from("polizas").select("numero_normalizado").eq("aseguradora_id", aseguradoraId);
          const porDigitos = new Map<string, string[]>();
          for (const p of polizasAseg ?? []) {
            const d = soloDigitos(p.numero_normalizado);
            if (!d) continue;
            if (!porDigitos.has(d)) porDigitos.set(d, []);
            porDigitos.get(d)!.push(p.numero_normalizado);
          }
          let reparadas = 0;
          for (const f of sinPrefijo) {
            const candidatos = porDigitos.get(soloDigitos(f.numero_poliza));
            if (candidatos && candidatos.length === 1) {
              f.numero_poliza = candidatos[0];
              reparadas++;
            }
          }
          if (reparadas > 0) {
            metaUpdate.resumen_ia = `${metaUpdate.resumen_ia ?? ""} (${reparadas} número(s) de póliza completados con el prefijo del Book)`.trim();
          }
        }
      }

      // Normalizar el signo de las comisiones. Algunas aseguradoras (ej. United Automobile)
      // muestran la comisión ganada como NEGATIVA (es "lo que te debemos" desde su contabilidad)
      // y el chargeback como positivo — exactamente al revés de la convención del sistema
      // (positivo = ganado, negativo = chargeback). Si las líneas del statement son
      // mayoritariamente negativas, es esa convención invertida: se da vuelta el signo de todas.
      // Solo aplica al statement general de comisiones; un reporte de tipo "chargebacks" es
      // legítimamente todo negativo.
      if (tipoEfectivo === "comision_aseguradora") {
        const montos = filasFinal.map((f) => coerceNumber(f.monto) ?? 0).filter((m) => m !== 0);
        const negativos = montos.filter((m) => m < 0).length;
        if (montos.length >= 10 && negativos / montos.length >= 0.75) {
          for (const f of filasFinal) {
            const m = coerceNumber(f.monto);
            if (m != null && m !== 0) f.monto = -m;
          }
          metaUpdate.resumen_ia = `${metaUpdate.resumen_ia ?? ""} (Signos normalizados: esta aseguradora muestra las comisiones ganadas como negativas; se invirtieron para que positivo = ganado)`.trim();
        }
      }

      // Hay aseguradoras que guardan la tasa como fracción: Progressive pone 0.1 donde son 10% y
      // 0.09 donde son 9%. Guardarla tal cual hace que la pantalla diga "0.1%". No alcanza con
      // "si es menor que 1, multiplicá": una comisión real del 0.5% existe. Se comprueba contra
      // los números de la propia fila — si monto/prima da ese mismo valor, la fracción es la
      // lectura correcta y recién ahí se convierte.
      const tasaNormalizada = (f: Record<string, unknown>): number | null => {
        const tasa = coerceNumber(f.tasa);
        const prima = coerceNumber(f.prima);
        const monto = coerceNumber(f.monto);
        if (tasa === null || tasa <= 0 || tasa >= 1) return tasa;
        if (!prima || prima === 0 || monto === null) return tasa;
        return Math.abs(Math.abs(monto / prima) - tasa) < 0.005 ? tasa * 100 : tasa;
      };

      // United Automobile escribe la comision con el signo al reves: lo mira desde SU lado, asi
      // que lo que la agencia GANA es plata que ELLOS DEBEN y lo imprimen negativo. En su
      // archivo de noviembre: "NEW BUSINESS 1,217.00  158.21-" y "CANCEL (PRORATE) 876.00-
      // 113.88". Esto ya esta explicado en el prompt, pero el 7 de diciembre el modelo lo
      // ignoro: el reproceso entro 153 lineas y el statement sumo -$8.084,07 cuando United
      // declara +$15.286,46. Pedirselo no alcanza, hay que imponerlo.
      //
      // Y se ve el mismo dano en los meses ya cerrados: septiembre quedo en -$1.950,57 y
      // octubre en -$1.232,41. Un statement de comisiones NUNCA puede ser negativo.
      //
      // La regla no da vuelta el signo (eso dependeria de que el modelo no lo hubiera dado
      // vuelta ya, y a veces lo hace): IMPONE la relacion que define nuestra convencion -- la
      // comision tiene el MISMO signo que la prima. Se gana comision sobre prima positiva, se
      // devuelve sobre prima negativa. Asi queda igual venga el archivo como venga, y aplicarla
      // dos veces da lo mismo que aplicarla una.
      if (aseguradoraId) {
        const { data: aseg } = await admin
          .from("aseguradoras").select("nombre").eq("id", aseguradoraId).maybeSingle();
        if (/united\s*auto/i.test((aseg?.nombre as string) ?? "")) {
          let corregidas = 0;
          for (const f of filasFinal) {
            // La fila de referencia del periodo anterior no es una comision: no suma al total
            // y su signo es el del pago que United ya hizo. No se toca.
            if (esReferenciaPeriodoAnterior(f)) continue;
            const prima = coerceNumber(f.prima);
            const monto = coerceNumber(f.monto);
            // Sin prima no hay de donde deducir el signo, y los cargos de la agencia (MVR, fees)
            // vienen justamente asi: sin prima. Esos quedan como estan.
            if (prima === null || monto === null || prima === 0 || monto === 0) continue;
            const correcto = prima < 0 ? -Math.abs(monto) : Math.abs(monto);
            if (correcto !== monto) {
              f.monto = correcto;
              corregidas++;
            }
          }
          if (corregidas > 0) {
            console.log(`United Automobile: ${corregidas} comisiones con el signo al reves, corregidas.`);
          }
        }
      }

      const batch = filasFinal.map((f) => ({
        reporte_id: reporteId,
        fila: f.fila ?? null,
        numero_poliza_crudo: f.numero_poliza ?? null,
        nombre_asegurado_crudo: f.nombre_asegurado ?? null,
        productor_crudo: f.productor ?? null,
        tipo_transaccion: tipoDeTransaccion(f),
        ramo: coerceRamo(f.ramo),
        prima: coerceNumber(f.prima),
        tasa: tasaNormalizada(f),
        monto: coerceNumber(f.monto) ?? 0,
        fecha_vigencia: coerceDate(f.fecha_vigencia),
        fecha_statement: coerceDate(f.fecha_statement) ?? coerceDate(reporte.periodo),
        // La etiqueta del cargo se guarda tal cual la escribió la compañía. Sin eso, en la
        // pantalla queda un renglón de "-$142,35" sin decir de qué era, y cada compañía lo llama
        // distinto: no hay forma de deducirlo después.
        // El código original se agrega SIEMPRE, encima de la cadena de arriba, porque es
        // independiente de que la fila sea una referencia o un cargo: es lo que decía el archivo.
        campos_extra: {
          ...(esReferenciaPeriodoAnterior(f)
            ? { ...((f.campos_extra as Record<string, unknown>) ?? {}), categoria_ajuste: "referencia" }
            : etiquetaDeCargo(f) && clasificacionInicial(f).regla === "cargo_de_la_compania"
            ? { ...((f.campos_extra as Record<string, unknown>) ?? {}), cargo: etiquetaDeCargo(f) }
            : ((f.campos_extra as Record<string, unknown>) ?? {})),
          ...codigoOriginal(f),
        },
        confianza: f.confianza ?? extraccion.confianza_promedio ?? null,
        // United pone arriba del statement cuánto pagó el mes ANTERIOR. No es plata de este mes,
        // pero se sumaba al total: un statement de $13,611.70 se mostraba como $9,111.38.
        // Marcarla a mano no alcanzaba, porque reprocesar borra las líneas y la marca se perdía —
        // el usuario la marcó tres veces y volvió tres veces. Entra ya descartada, y como
        // procesar_matching solo toca las 'pendiente', el motor ni la mira: sobrevive al reproceso.
        // Las dos columnas van SIEMPRE, aunque sea en null. PostgREST arma el INSERT con la union
        // de las claves de todo el lote: si una sola fila trae `estado` y las demas no, a esas les
        // manda NULL en vez de dejar correr el default, y la columna es NOT NULL. El lote entero se
        // cae. Paso tal cual con United: una sola fila de referencia tumbo las 189.
        estado: clasificacionInicial(f).estado,
        regla_match: clasificacionInicial(f).regla,
      }));

      // Estaba escrita dos veces seguidas. La segunda no hacia dano porque la primera ya habia
      // dejado el reporte vacio, pero volvia a recorrer las lineas para nada.
      await limpiarLineasPrevias(admin, reporteId!);
      for (const b of chunk(batch, 500)) {
        const { error: insErr } = await admin.from("lineas_comision").insert(b);
        if (insErr) throw new ReporteError(`Insertando lineas_comision: ${insErr.message}`);
      }

      // SE CUENTA LO QUE QUEDO. Arturo, 8 de noviembre: "el statement de United de octubre le
      // tuve que dar reprocesar en varias ocasiones porque no cargaba, lo cargaba mal, hasta que
      // de momento funciono".
      //
      // Un reproceso tiene que REEMPLAZAR el statement, nunca sumarse al anterior. Arriba ya se
      // mira el error de cada borrado, pero eso solo cubre los fallos que la base reporta. Esto
      // cubre el resto: si al final hay mas lineas de las que trae el archivo, algo quedo de la
      // vuelta anterior y el reporte vale el doble. Antes nadie lo comprobaba, y como mas abajo
      // se escribe `total_lineas: batch.length`, el reporte juraba 192 mientras la tabla tenia
      // 384 -- las dos pantallas en desacuerdo y ninguna quejandose.
      //
      // Falla y se queda a medias a proposito: un reporte en error se ve y se reintenta; uno
      // cerrado con el doble de plata se le cobra a las oficinas.
      // Se cuentan SOLO las que vinieron del archivo. Las escritas a mano no se borran al
      // recargar -- no estan en el archivo, asi que volver a leerlo no las traeria de vuelta --
      // y contarlas haria saltar la alarma en todo reporte que tenga una, que es justo el
      // reporte al que mas cuidado hay que tenerle.
      const { count: cuantasQuedaron, error: errContar } = await admin
        .from("lineas_comision")
        .select("id", { count: "exact", head: true })
        .eq("reporte_id", reporteId)
        .neq("origen", "manual");
      if (errContar) throw new ReporteError(`Contando lineas_comision: ${errContar.message}`);
      if ((cuantasQuedaron ?? 0) > batch.length) {
        // SE LIMPIA ANTES DE FALLAR.
        //
        // Esta guardia detectaba el desastre y despues te lo dejaba encima: las lineas de mas se
        // quedaban en la tabla, el reporte quedaba en 'error', y el mensaje decia "borra el
        // reporte y subilo de nuevo" -- que el 2 de diciembre era justo lo unico que no
        // funcionaba, porque borrar un statement grande se moria a los 8 segundos. Arturo perdio
        // la mañana atrapado entre una guardia mia y un timeout mio.
        //
        // Detectar un problema y dejar al usuario sin salida es peor que no detectarlo. Ahora se
        // vacia el reporte antes de fallar: queda en error pero LIMPIO, y volver a subirlo
        // alcanza. Un callejon sin salida se convierte en un reintento.
        const { error: errLimpiar } = await admin
          .from("lineas_comision").delete().eq("reporte_id", reporteId).neq("origen", "manual");
        throw new ReporteError(
          `El statement quedo cargado dos veces: el archivo trae ${batch.length} lineas y en la ` +
          `base habia ${cuantasQuedaron} que no son manuales. No se cerro nada. ` +
          (errLimpiar
            ? `Y tampoco se pudo vaciar el reporte (${errLimpiar.message}): hay que borrarlo a mano.`
            : `El reporte ya quedo vacio, asi que podes volver a subir el archivo y listo.`),
        );
      }

      await admin.from("reportes").update({ ...metaUpdate, estado: "extraido", total_lineas: batch.length }).eq("id", reporteId);
      const { error: rpcErr } = await admin.rpc("procesar_matching", { p_reporte_id: reporteId });
      if (rpcErr) throw new ReporteError(`procesar_matching: ${rpcErr.message}`);
    }

    const { data: finalReporte } = await admin.from("reportes").select("*").eq("id", reporteId).single();
    return json({ ok: true, reporte: finalReporte });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("extraer-reporte error:", msg);
    if (reporteId) {
      await admin.from("reportes").update({ estado: "error", error: msg.slice(0, 500) }).eq("id", reporteId).then(
        () => {},
        () => {},
      );
    }
    return json({ error: msg.slice(0, 500) }, 500);
  }
});

// ---------------------------------------------------------------------------
// actualizacion_abb: nueva versión del Active Business Book
// ---------------------------------------------------------------------------

async function procesarAbb(
  admin: SupabaseClient,
  reporteId: string,
  reporte: any,
  filas: Record<string, unknown>[],
  aseguradoraIdReporte: string | null,
  metaUpdate: Record<string, unknown>,
) {
  // Cachear agentes/oficinas para resolución por similitud en JS.
  const [{ data: agentes }, { data: oficinas }, { data: aseguradoras }] = await Promise.all([
    admin.from("agentes").select("id, nombre, oficina_id").eq("activo", true),
    admin.from("oficinas").select("id, nombre"),
    admin.from("aseguradoras").select("id, nombre, grupo"),
  ]);
  // La compañía madre de cada aseguradora. Kemper no emite pólizas: las emiten sus compañías
  // suscriptoras (Response, Response Worldwide, Warner, Infinity), y el Book guarda la que emitió
  // mientras el statement lo manda Kemper. Es la misma póliza. Sin esto, cada subida del Book que
  // nombraba otra compañía del grupo creaba una segunda fila con el mismo número (ver migración
  // 20261218000002: eran 36).
  const grupoPorAseguradora = new Map<string, string>(
    (aseguradoras ?? []).map((a: any) => [a.id as string, (a.grupo as string | null) ?? (a.id as string)]),
  );
  const grupoDe = (id: string) => grupoPorAseguradora.get(id) ?? id;
  const agentesNorm = (agentes ?? []).map((a: any) => ({ ...a, n: normalizarTexto(a.nombre) }));
  const oficinasNorm = (oficinas ?? []).map((o: any) => ({ ...o, n: normalizarTexto(o.nombre) }));
  const aseguradorasNorm = (aseguradoras ?? []).map((a: any) => ({ ...a, n: normalizarTexto(a.nombre) }));
  // Nombres alternativos de aseguradora: la misma compañía llega escrita distinto según la fuente
  // ("Response Ins Co" en el Book, "Responsive" en el statement). Sin esto se crean duplicadas y
  // las pólizas quedan bajo una mientras el statement busca contra la otra.
  const { data: aliasAseg } = await admin.from("aseguradora_alias").select("aseguradora_id, texto");
  const aliasAseguradoraPorTexto = new Map<string, string>(
    (aliasAseg ?? []).map((a: any) => [normalizarTexto(a.texto), a.aseguradora_id as string]),
  );

  function resolverAgente(nombre: string | null | undefined) {
    if (!nombre) return { agenteId: null as string | null, oficinaId: null as string | null };
    const n = normalizarTexto(nombre);
    const exact = agentesNorm.find((a) => a.n === n);
    if (exact) return { agenteId: exact.id, oficinaId: exact.oficina_id };
    const partial = agentesNorm.find((a) => a.n.includes(n) || n.includes(a.n));
    if (partial) return { agenteId: partial.id, oficinaId: partial.oficina_id };
    return { agenteId: null, oficinaId: null };
  }
  function resolverOficina(nombre: string | null | undefined) {
    if (!nombre) return null;
    const n = normalizarTexto(nombre);
    const exact = oficinasNorm.find((o) => o.n === n) ?? oficinasNorm.find((o) => o.n.includes(n) || n.includes(o.n));
    return exact ? exact.id : null;
  }
  function resolverAseguradora(nombre: string | null | undefined) {
    if (!nombre) return aseguradoraIdReporte;
    const n = normalizarTexto(nombre);
    // Los alias primero y por igualdad exacta: son nombres que alguien mapeó a mano a una
    // aseguradora concreta, así que valen más que cualquier parecido que podamos adivinar.
    const alias = aliasAseguradoraPorTexto.get(n);
    if (alias) return alias;
    const exact = aseguradorasNorm.find((a) => a.n === n) ?? aseguradorasNorm.find((a) => a.n.includes(n) || n.includes(a.n));
    return exact ? exact.id : aseguradoraIdReporte;
  }

  // Tiene que ser IDÉNTICA a la función SQL normalizar_poliza() (la usa el trigger
  // polizas_normalizar_trg antes de cada insert/update): separa letras/dígitos y recorta los
  // ceros a la izquierda del bloque numérico. Antes esta función hacía solo
  // toUpperCase()+quitar símbolos, sin tocar los ceros — entonces "UAE000279928" (como viene
  // en el statement) y "UAE279928" (como quedó guardado, ya normalizado por el trigger) no
  // coincidían nunca en la búsqueda de abajo, y cada reimportación creaba una póliza duplicada
  // en vez de actualizar la que ya existía.
  function normalizarPoliza(p: string | null | undefined): string | null {
    const s = String(p ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!s) return null;
    const letras = s.match(/^[A-Z]*/)?.[0] ?? "";
    const digitos = s.slice(letras.length);
    if (digitos === "") return letras || null;
    return letras + (digitos.replace(/^0+/, "") || "0");
  }

  // 1. Marcar versiones anteriores como históricas y crear la nueva.
  await admin.from("abb_versiones").update({ estado: "historica" }).eq("estado", "vigente");
  const { data: nuevaVersion, error: versErr } = await admin
    .from("abb_versiones")
    .insert({ archivo_path: reporte.storage_path, subido_por: reporte.subido_por, estado: "vigente" })
    .select()
    .single();
  if (versErr || !nuevaVersion) throw new ReporteError(`Creando abb_versiones: ${versErr?.message}`);

  // 2. Resolver cada fila en memoria (sin ir a la base todavía). Antes esto se hacía fila por
  // fila con 3-4 idas y vueltas a la base por fila (buscar/crear cliente, buscar/crear
  // póliza): con un libro real de ~2000 pólizas son miles de llamadas secuenciales, y la
  // función se queda sin tiempo de ejecución de la plataforma a mitad de camino — corta en un
  // número arbitrario de filas sin ningún error, porque nunca llega a la actualización final
  // de `reportes` (quedaba en "extrayendo" para siempre). Ahora se resuelve todo en memoria y
  // se lee/escribe la base en lotes chicos, sin importar cuántas filas traiga el archivo.
  interface FilaAbb {
    numeroPoliza: string;
    numeroNormalizado: string;
    aseguradoraId: string;
    nombreAsegurado: string;
    nombreNorm: string;
    telefono: string | null;
    email: string | null;
    agenteId: string | null;
    oficinaId: string | null;
    ramo: string;
    fechaVigencia: string | null;
    fechaVencimiento: string | null;
    prima: number | null;
  }
  const prepPorClave = new Map<string, FilaAbb>();
  let sinNumeroPoliza = 0;
  let sinAseguradora = 0;
  // Nombres de agente que el archivo trae pero que no matchean con ningún agente cargado. Antes se
  // descartaban en silencio y el usuario terminaba con cientos de pólizas sin dueño sin ninguna
  // pista de por qué; ahora se cuentan para poder nombrarlos al final.
  const agentesNoReconocidos = new Map<string, number>();

  // Aseguradoras que el Book trae y que todavía no existen: se dan de alta solas. Antes, cada fila
  // de una compañía nueva se descartaba en silencio (fueron 199 de un archivo de 2208), y después
  // su statement no conciliaba nada porque sus pólizas nunca habían entrado. Crear la aseguradora
  // no compromete nada — es apenas un nombre — y es la única forma de que el libro entre completo
  // sin tener que acordarse de darlas de alta a mano antes de subirlo.
  const asegFaltantes = new Map<string, string>(); // normalizado -> nombre tal cual viene
  for (const f of filas) {
    const nom = (f.aseguradora_nombre_crudo as string) ?? (f.campos_extra as any)?.aseguradora ?? null;
    const limpio = String(nom ?? "").trim();
    if (!limpio) continue;
    if (resolverAseguradora(limpio)) continue;
    asegFaltantes.set(normalizarTexto(limpio), limpio);
  }
  const aseguradorasCreadas: string[] = [];
  if (asegFaltantes.size > 0) {
    const { data: creadas, error: errAseg } = await admin
      .from("aseguradoras")
      .insert(Array.from(asegFaltantes.values()).map((nombre) => ({ nombre })))
      .select("id, nombre");
    if (errAseg) throw new ReporteError(`Creando aseguradoras nuevas del libro: ${errAseg.message}`);
    for (const a of creadas ?? []) {
      aseguradorasNorm.push({ ...a, n: normalizarTexto(a.nombre) } as any);
      aseguradorasCreadas.push(a.nombre);
    }
  }

  for (const f of filas) {
    const numeroPoliza = (f.numero_poliza as string) ?? null;
    const numeroNormalizado = numeroPoliza ? normalizarPoliza(numeroPoliza) : null;
    if (!numeroPoliza || !numeroNormalizado) {
      sinNumeroPoliza++;
      continue;
    }

    const asegNombre = (f.aseguradora_nombre_crudo as string) ?? (f.campos_extra as any)?.aseguradora ?? null;
    const aseguradoraId = resolverAseguradora(asegNombre as string | null);
    if (!aseguradoraId) {
      sinAseguradora++;
      continue; // sin aseguradora no podemos respetar la unique (aseguradora_id, numero_normalizado)
    }

    const nombreAsegurado = (f.nombre_asegurado as string) ?? (f.cliente_nombre_crudo as string) ?? "Sin nombre";
    const agenteNombre = (f.productor as string) ?? (f.agente_nombre_crudo as string) ?? (f.campos_extra as any)?.agente ?? null;
    const oficinaNombre = (f.oficina_nombre_crudo as string) ?? (f.campos_extra as any)?.oficina ?? null;
    const { agenteId, oficinaId: oficinaPorAgente } = resolverAgente(agenteNombre as string | null);
    const oficinaId = resolverOficina(oficinaNombre as string | null) ?? oficinaPorAgente;
    if (agenteNombre && !agenteId) {
      const crudo = String(agenteNombre).trim();
      if (crudo) agentesNoReconocidos.set(crudo, (agentesNoReconocidos.get(crudo) ?? 0) + 1);
    }

    // Si dos filas del mismo archivo son la misma póliza (mismo número dentro de la misma
    // compañía madre), se queda con la última — igual que antes, cuando se procesaba fila por
    // fila y la segunda terminaba actualizando el registro que había dejado la primera.
    prepPorClave.set(`${grupoDe(aseguradoraId)}|${numeroNormalizado}`, {
      numeroPoliza,
      numeroNormalizado,
      aseguradoraId,
      nombreAsegurado,
      nombreNorm: normalizarNombreCliente(nombreAsegurado),
      telefono: (f.telefono as string) ?? null,
      email: (f.email as string) ?? null,
      agenteId,
      oficinaId,
      ramo: ramoDelLibro(f),
      fechaVigencia: coerceDate(f.fecha_vigencia),
      fechaVencimiento: coerceDate((f as any).fecha_vencimiento),
      prima: coerceNumber(f.prima),
    });
  }
  const prep = Array.from(prepPorClave.values());

  const LOOKUP_CHUNK = 150; // conservador para no pasarse del largo de URL en filtros .in()
  const WRITE_CHUNK = 500;
  async function enLotes<T>(items: T[], size: number, fn: (trozo: T[]) => Promise<void>) {
    for (let i = 0; i < items.length; i += size) await fn(items.slice(i, i + size));
  }

  // 3. Resolver clientes en lote: buscar por nombre_normalizado, crear los que falten.
  const nombresUnicos = Array.from(new Set(prep.map((p) => p.nombreNorm).filter(Boolean)));
  const clienteIdPorNombre = new Map<string, string>();
  await enLotes(nombresUnicos, LOOKUP_CHUNK, async (trozo) => {
    const { data, error } = await admin.from("clientes").select("id, nombre_normalizado").in("nombre_normalizado", trozo);
    if (error) throw new ReporteError(`Buscando clientes: ${error.message}`);
    for (const c of data ?? []) if (c.nombre_normalizado) clienteIdPorNombre.set(c.nombre_normalizado, c.id);
  });
  const primeraPorNombre = new Map<string, FilaAbb>();
  for (const p of prep) if (p.nombreNorm && !primeraPorNombre.has(p.nombreNorm)) primeraPorNombre.set(p.nombreNorm, p);
  const nombresNuevos = nombresUnicos.filter((n) => !clienteIdPorNombre.has(n));
  await enLotes(nombresNuevos, WRITE_CHUNK, async (trozo) => {
    const filasNuevas = trozo.map((n) => {
      const ref = primeraPorNombre.get(n)!;
      return { nombre: ref.nombreAsegurado, telefono: ref.telefono, email: ref.email };
    });
    const { data, error } = await admin.from("clientes").insert(filasNuevas).select("id, nombre_normalizado");
    if (error) throw new ReporteError(`Creando clientes: ${error.message}`);
    for (const c of data ?? []) if (c.nombre_normalizado) clienteIdPorNombre.set(c.nombre_normalizado, c.id);
  });

  // 4. Resolver pólizas ya existentes en lote (misma clave que la unique de la tabla).
  const numerosUnicos = Array.from(new Set(prep.map((p) => p.numeroNormalizado)));
  // Primero la compañía exacta; si no está, cualquier fila del mismo grupo. Así la póliza que
  // el Book trae como "Response Worldwide" encuentra la que ya existía como "Kemper" y la
  // actualiza, en vez de crear otra al lado. Cambiarle la compañía no choca con la unique: si
  // hubiera una fila con la compañía exacta, la habría encontrado el primer mapa.
  const existentePorClave = new Map<string, string>();
  const existentePorGrupo = new Map<string, string>();
  await enLotes(numerosUnicos, LOOKUP_CHUNK, async (trozo) => {
    const { data, error } = await admin.from("polizas").select("id, aseguradora_id, numero_normalizado").in("numero_normalizado", trozo);
    if (error) throw new ReporteError(`Buscando pólizas existentes: ${error.message}`);
    for (const p of data ?? []) {
      existentePorClave.set(`${p.aseguradora_id}|${p.numero_normalizado}`, p.id);
      const kg = `${grupoDe(p.aseguradora_id)}|${p.numero_normalizado}`;
      if (!existentePorGrupo.has(kg)) existentePorGrupo.set(kg, p.id);
    }
  });

  // 5. Armar filas a guardar y separarlas: nuevas (insert) vs existentes (upsert por id). No
  // se mezclan en un mismo lote porque `id` es NOT NULL — mandar esa columna vacía en una fila
  // nueva del mismo lote rompe el insert de todo el lote, no solo el de esa fila.
  const nuevas: Record<string, unknown>[] = [];
  const actualizaciones: Record<string, unknown>[] = [];
  // Pólizas que ya existían y cuyo agente el archivo NO trae reconocible. Van en su propio lote,
  // SIN las columnas agente_id/oficina_id, para que el upsert no las toque y quede el agente que
  // ya tenían. Antes iban en el mismo lote con agente_id = null y cada subida del Book borraba en
  // silencio las asignaciones hechas a mano en Conciliación — el trabajo del mes anterior.
  // Van aparte y no con una columna menos dentro del mismo lote porque PostgREST arma el UPDATE
  // con el juego de claves del lote: una fila con menos columnas no se salta, se manda como null.
  const actualizacionesSinAgente: Record<string, unknown>[] = [];
  let creadas = 0;
  let actualizadas = 0;
  let agenteRespetado = 0;
  for (const p of prep) {
    const idExistente =
      existentePorClave.get(`${p.aseguradoraId}|${p.numeroNormalizado}`) ??
      existentePorGrupo.get(`${grupoDe(p.aseguradoraId)}|${p.numeroNormalizado}`);
    const fila: Record<string, unknown> = {
      cliente_id: clienteIdPorNombre.get(p.nombreNorm) ?? null,
      numero_poliza: p.numeroPoliza,
      aseguradora_id: p.aseguradoraId,
      ramo: p.ramo,
      fecha_vigencia: p.fechaVigencia,
      fecha_vencimiento: p.fechaVencimiento,
      prima: p.prima,
      origen: "import",
      abb_version_id: nuevaVersion.id,
    };
    if (idExistente) {
      if (p.agenteId) {
        actualizaciones.push({ id: idExistente, ...fila, agente_id: p.agenteId, oficina_id: p.oficinaId });
      } else {
        actualizacionesSinAgente.push({ id: idExistente, ...fila });
        agenteRespetado++;
      }
      actualizadas++;
    } else {
      // En una póliza nueva no hay nada que preservar: si no se reconoció el agente queda vacía y
      // el nombre sale en la lista de no reconocidos para que el usuario lo enseñe una vez.
      nuevas.push({ ...fila, agente_id: p.agenteId, oficina_id: p.oficinaId });
      creadas++;
    }
  }

  await enLotes(nuevas, WRITE_CHUNK, async (trozo) => {
    const { error } = await admin.from("polizas").insert(trozo);
    if (error) throw new ReporteError(`Creando pólizas: ${error.message}`);
  });
  await enLotes(actualizaciones, WRITE_CHUNK, async (trozo) => {
    const { error } = await admin.from("polizas").upsert(trozo, { onConflict: "id" });
    if (error) throw new ReporteError(`Actualizando pólizas: ${error.message}`);
  });
  await enLotes(actualizacionesSinAgente, WRITE_CHUNK, async (trozo) => {
    const { error } = await admin.from("polizas").upsert(trozo, { onConflict: "id" });
    if (error) throw new ReporteError(`Actualizando pólizas (sin tocar el agente): ${error.message}`);
  });

  // Si había filas pero ninguna se pudo cargar, no lo marquemos como 'cerrado' exitoso: eso
  // oculta el problema (ver "Libro actualizado: 0 pólizas procesadas." sin ningún error visible).
  // La causa dominante puede ser falta de numero_poliza o aseguradora no resuelta: contamos
  // cada una por separado (sinNumeroPoliza / sinAseguradora) y elegimos el mensaje según cuál
  // explica más filas salteadas, en vez de asumir siempre que fue la aseguradora.
  const sinResultados = filas.length > 0 && creadas + actualizadas === 0;
  const errorMsg = sinNumeroPoliza >= sinAseguradora
    ? "No se pudo resolver el número de póliza de ninguna fila del libro. Revisá que el archivo incluya el número de póliza por fila."
    : "No se pudo resolver la aseguradora de ninguna fila del libro. Revisá que el archivo incluya la aseguradora por póliza.";

  // Los nombres que no se reconocieron se dicen por su nombre y ordenados por cuántas pólizas
  // arrastra cada uno: esa es la lista corta que hay que mapear una sola vez para que dejen de
  // caer pólizas sin dueño todos los meses. Decir sólo "260 pólizas sin agente" no sirve de nada.
  // Las aseguradoras que se dieron de alta solas se nombran: el usuario tiene que enterarse de que
  // aparecieron compañías nuevas en su libro, aunque no haya tenido que hacer nada.
  // Las filas que no entraron se dicen con su motivo. La pantalla ya mostraba "13 filas sin cuadrar
  // (ni OK ni en excepción)", que deja al usuario con un número y ninguna forma de saber qué pasó ni
  // qué revisar. El motivo es dato que ya teníamos contado y nos lo estábamos guardando.
  const salteadas = sinNumeroPoliza + sinAseguradora;
  const motivosSalteadas = [
    sinNumeroPoliza > 0 ? `${sinNumeroPoliza} sin número de póliza` : null,
    sinAseguradora > 0 ? `${sinAseguradora} sin aseguradora en la fila` : null,
  ].filter(Boolean);
  const avisoSalteadas = salteadas > 0
    ? ` No entraron ${salteadas} fila(s): ${motivosSalteadas.join(" y ")}. Sin esos datos no se puede identificar la póliza.`
    : "";

  const avisoAseguradoras = aseguradorasCreadas.length
    ? ` Se dieron de alta ${aseguradorasCreadas.length} aseguradora(s) que no existían: ${aseguradorasCreadas.join(", ")}.`
    : "";

  const noReconocidos = Array.from(agentesNoReconocidos.entries()).sort((a, b) => b[1] - a[1]);
  const avisoAgentes = noReconocidos.length
    ? ` ⚠ No se reconocieron ${noReconocidos.length} nombre(s) de agente del archivo: ` +
      noReconocidos.slice(0, 10).map(([n, c]) => `"${n}" (${c} póliza${c === 1 ? "" : "s"})`).join(", ") +
      (noReconocidos.length > 10 ? `, y ${noReconocidos.length - 10} más` : "") +
      `. Revisá que estén cargados en Agentes con ese mismo nombre.` +
      (agenteRespetado > 0
        ? ` Se conservó el agente que ya tenían ${agenteRespetado} póliza(s) en vez de dejarlas sin dueño.`
        : "")
    : "";

  await admin
    .from("reportes")
    .update({
      ...metaUpdate,
      estado: sinResultados ? "error" : "cerrado",
      error: sinResultados ? errorMsg : null,
      total_lineas: filas.length,
      total_ok: creadas + actualizadas,
      resumen_ia:
        `${metaUpdate.resumen_ia ?? ""} (ABB: ${creadas} pólizas nuevas, ${actualizadas} actualizadas)${avisoSalteadas}${avisoAseguradoras}${avisoAgentes}`.trim(),
    })
    .eq("id", reporteId);
}

// ---------------------------------------------------------------------------
// bono_contingencia
// ---------------------------------------------------------------------------

async function procesarBono(
  admin: SupabaseClient,
  reporteId: string,
  reporte: any,
  filas: Record<string, unknown>[],
  aseguradoraId: string | null,
  extraccion: ExtraccionResultado,
  metaUpdate: Record<string, unknown>,
) {
  const montos = filas.map((f) => coerceNumber(f.monto) ?? coerceNumber(f.prima) ?? 0);
  const montoTotal = montos.reduce((a, b) => a + b, 0);

  const { data: bono, error: bonoErr } = await admin
    .from("bonos")
    .insert({
      tipo: aseguradoraId ? "contingencia_aseguradora" : "otro",
      nombre: extraccion.resumen ?? reporte.nombre_archivo,
      aseguradora_id: aseguradoraId,
      periodo: reporte.periodo ?? extraccion.periodo ?? null,
      monto_total: montoTotal,
      regla_reparto: "manual",
      estado: "pendiente",
      reporte_id: reporteId,
    })
    .select()
    .single();
  if (bonoErr || !bono) throw new ReporteError(`Creando bono: ${bonoErr?.message}`);

  // Si el statement trae detalle por productor, intentamos repartir por agente.
  const { data: agentes } = await admin.from("agentes").select("id, nombre").eq("activo", true);
  const agentesNorm = (agentes ?? []).map((a: any) => ({ ...a, n: normalizarTexto(a.nombre) }));

  const porAgente = new Map<string, number>();
  filas.forEach((f, idx) => {
    const nombre = (f.productor as string) ?? (f.nombre_asegurado as string) ?? null;
    if (!nombre) return;
    const n = normalizarTexto(nombre);
    const match = agentesNorm.find((a) => a.n === n) ?? agentesNorm.find((a) => a.n.includes(n) || n.includes(a.n));
    if (!match) return;
    const monto = montos[idx] ?? 0;
    porAgente.set(match.id, (porAgente.get(match.id) ?? 0) + monto);
  });

  if (porAgente.size > 0) {
    const repartoBatch = Array.from(porAgente.entries()).map(([agente_id, monto]) => ({
      bono_id: bono.id,
      agente_id,
      monto,
      motivo: "Detalle por productor del statement de bono/contingencia.",
    }));
    const { error: repErr } = await admin.from("bono_reparto").insert(repartoBatch);
    if (repErr) throw new ReporteError(`Creando bono_reparto: ${repErr.message}`);
    await admin.from("bonos").update({ estado: "repartido" }).eq("id", bono.id);
  }

  await admin
    .from("reportes")
    .update({ ...metaUpdate, estado: "cerrado", total_lineas: filas.length, total_ok: filas.length })
    .eq("id", reporteId);
}
