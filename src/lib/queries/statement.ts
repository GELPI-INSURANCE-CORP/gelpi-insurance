import { supabase } from "@/lib/supabase";
import type { Reporte } from "@/lib/queries/subir";

// Los tres grupos que se muestran arriba del detalle de un statement. Deliberadamente son 3 y no
// los 5 estados internos de una línea: lo que el usuario necesita decidir es "¿esto ya tiene
// dueño?", "¿tengo que decidir algo?" o "¿esto no lo reconoce el sistema?".
// "excluida" es aparte de los tres: son líneas que el statement muestra pero que NO son plata de
// este mes — el caso real es United, que arriba de todo pone cuánto te pagó el mes pasado. Esa
// línea no puede sumar ni restar: con ella contada, un statement de $13,611.70 se mostraba como
// $9,111.38 y no cuadraba contra el depósito.
export type GrupoLinea = "aprobado" | "pendiente" | "sin_asignar" | "excluida";

const ESTADOS_APROBADOS = ["conciliado_auto", "conciliado_confirmado", "cuenta_casa"];

export function grupoDeEstado(estado: string): GrupoLinea {
  if (estado === "descartado") return "excluida";
  if (ESTADOS_APROBADOS.includes(estado)) return "aprobado";
  if (estado === "sin_identificar") return "sin_asignar";
  return "pendiente";
}

// Una fecha que la compania mando pero que nadie mapeo a su propia columna. Kemper, United y
// Ascendant no traen vigencia en ninguna columna conocida; Progressive manda "Policy Expiration
// Date" y nadie la pedia. En vez de una lista de nombres por compania -- que habria que ampliar
// con cada archivo nuevo -- se busca por lo que la clave DICE.
//
// Y se pasa a ISO antes de devolverla: Progressive escribe "03/06/2027", que mide exactamente 10
// caracteres, y fecha() le agrega "T00:00:00" a todo lo que mida 10. Sin esto, la pantalla
// mostraria "Invalid Date". Lo que no se entiende vuelve null, que se ve como un guion.
//
// Ese ultimo detalle es tambien el seguro: aunque una clave enganche de mas, el valor tiene que
// TENER FORMA DE FECHA para salir. Una columna de plata que se colara por el nombre no pasa.
function delExtra(l: Record<string, unknown>, que: RegExp): string | null {
  const extra = (l.campos_extra as Record<string, unknown>) ?? {};
  for (const [clave, valor] of Object.entries(extra)) {
    if (!que.test(clave) || valor == null) continue;
    const texto = String(valor).trim();
    if (!texto) continue;
    if (/^\d{4}-\d{2}-\d{2}/.test(texto)) return texto.slice(0, 10);
    const m = texto.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
    if (m) return `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  }
  return null;
}

// Igual que delExtra pero para texto suelto: no le exige forma de fecha, solo que la clave
// enganche y que haya algo escrito. Un guion no es un valor — Kemper manda "-" en las filas que
// no tienen programa — y por eso se descarta igual que el vacio. Se recorta a 40 porque esto va
// en un renglon chico debajo del dato principal, no en una columna propia.
function textoDelExtra(l: Record<string, unknown>, que: RegExp): string | null {
  const extra = (l.campos_extra as Record<string, unknown>) ?? {};
  for (const [clave, valor] of Object.entries(extra)) {
    if (!que.test(clave) || valor == null) continue;
    const texto = String(valor).trim();
    if (texto && texto !== "-") return texto.slice(0, 40);
  }
  return null;
}

export interface LineaStatement {
  id: string;
  fila: number | null;
  // "manual" cuando la escribio una persona y no vino en el archivo de la compania: no se borra
  // al reprocesar, y en la tabla lleva su marca para que se sepa de donde salio el numero.
  origen: string;
  numeroPoliza: string | null;
  cliente: string | null;
  clienteBook: string | null;
  polizaBook: string | null;
  polizaId: string | null;
  // Cuando la linea se marco como gasto de la agencia (MVR, fee, ajuste): la clave de la categoria
  categoriaAjuste: string | null;
  tipoTransaccion: string;
  prima: number | null;
  tasa: number | null;
  monto: number;
  fechaStatement: string | null;
  // La fecha en que la poliza entro en vigencia, que es distinta de la fecha de la
  // transaccion. Arturo la necesita para saber de cuando es la poliza que se esta pagando:
  // un statement de agosto puede traer comision de una poliza que empezo en marzo.
  fechaVigencia: string | null;
  // Hasta cuando corre la poliza. Ninguna compania la mapea a una columna propia, pero
  // Progressive y Next la mandan igual y queda en campos_extra: de ahi se rescata.
  fechaVencimiento: string | null;
  // El agente TAL CUAL lo escribe la compania en su archivo. No es lo mismo que `agente`, que
  // es a quien el sistema le adjudico la linea: cuando difieren, esa diferencia es el dato.
  productorCrudo: string | null;
  // auto / hogar / comercial / ... Sirve para saber si la poliza es comercial o personal.
  ramo: string | null;
  // La palabra que escribio la compania en su columna de codigo de transaccion, antes de que el
  // sistema la tradujera a una de las seis canastas. Kemper escribe "CnxFinal", "WriteOff",
  // "ENDORSE": la canasta sirve para calcular, la palabra para auditar.
  codigoOriginal: string | null;
  // El programa o plan con que la compania vendio la poliza (Kemper: BVP, Low Cost,
  // Commercial_GL, Value Added). Venia en el archivo y no se mostraba. En Kemper es ademas lo
  // UNICO que dice si la poliza es comercial, porque no manda columna de ramo: sus 490 lineas
  // tienen ramo nulo y las 490 tienen programa.
  programa: string | null;
  estadoLinea: string;
  grupo: GrupoLinea;
  // Con qué regla la resolvió el motor, o por qué no pudo. El estado dice "pendiente"; esto dice
  // de qué se trata, que es lo que decide cómo se resuelve.
  regla: string | null;
  agenteId: string | null;
  agente: string | null;
  oficinaId: string | null;
  oficina: string | null;
  score: number | null;
  // Datos de la excepción abierta sobre esta línea (si hay)
  excepcionId: string | null;
  excepcionTipo: string | null;
  explicacion: string | null;
  agenteSugeridoId: string | null;
  scoreSugerencia: number | null;
  agenteSugerido: string | null;
  oficinaSugeridaId: string | null;
}

export interface ResumenAgenteStatement {
  agenteId: string;
  nombre: string;
  lineas: number;
  monto: number;
}

export interface StatementDetalle {
  reporte: Reporte;
  lineas: LineaStatement[];
  montoAprobado: number;
  montoPendiente: number;
  montoSinAsignar: number;
  countAprobado: number;
  countPendiente: number;
  countSinAsignar: number;
  montoExcluido: number;
  countExcluida: number;
  porAgente: ResumenAgenteStatement[];
}

// PostgREST corta cada respuesta en max_rows (1000) sin avisar; un statement grande puede
// pasarse, así que paginamos con orden estable.
async function fetchTodo<T>(tabla: string, columnas: string, reporteId: string): Promise<T[]> {
  const pageSize = 1000;
  const out: T[] = [];
  let from = 0;
  for (;;) {
    const { data, error } = await supabase
      .from(tabla)
      .select(columnas)
      .eq("reporte_id", reporteId)
      .order("id", { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) throw error;
    const page = (data ?? []) as T[];
    out.push(...page);
    if (page.length < pageSize) break;
    from += pageSize;
  }
  return out;
}

export async function getStatementDetalle(reporteId: string): Promise<StatementDetalle> {
  const [{ data: reporte, error: errRep }, lineasRaw, excepcionesRaw] = await Promise.all([
    supabase
      .from("reportes")
      .select("*, aseguradora:aseguradoras(nombre)")
      .eq("id", reporteId)
      .single(),
    fetchTodo<Record<string, unknown>>(
      "v_lineas_comision",
      "id, fila, numero_poliza_crudo, nombre_asegurado_crudo, productor_crudo, ramo, tipo_transaccion, prima, tasa, monto, fecha_statement, fecha_vigencia, estado, regla_match, score, agente_id, agente, oficina_id, oficina, cliente, poliza_abb, poliza_id, campos_extra, origen",
      reporteId
    ),
    fetchTodo<Record<string, unknown>>(
      "v_excepciones",
      "id, tipo, linea_comision_id, explicacion, estado, agente_sugerido_id, agente_sugerido, oficina_sugerida_id, score",
      reporteId
    ),
  ]);
  if (errRep) throw errRep;

  const excPorLinea = new Map<string, Record<string, unknown>>();
  for (const e of excepcionesRaw) {
    if (e.estado !== "pendiente") continue;
    const lid = e.linea_comision_id as string | null;
    if (lid) excPorLinea.set(lid, e);
  }

  const lineas: LineaStatement[] = lineasRaw.map((l) => {
    const id = l.id as string;
    const exc = excPorLinea.get(id);
    const estadoLinea = (l.estado as string) ?? "pendiente";
    return {
      id,
      fila: (l.fila as number) ?? null,
      origen: (l.origen as string) ?? "archivo",
      numeroPoliza: (l.numero_poliza_crudo as string) ?? null,
      cliente: (l.nombre_asegurado_crudo as string) ?? null,
      clienteBook: (l.cliente as string) ?? null,
      polizaBook: (l.poliza_abb as string) ?? null,
      polizaId: (l.poliza_id as string) ?? null,
      categoriaAjuste: ((l.campos_extra as Record<string, unknown>) ?? {}).categoria_ajuste as string ?? null,
      tipoTransaccion: (l.tipo_transaccion as string) ?? "otro",
      prima: (l.prima as number) ?? null,
      tasa: (l.tasa as number) ?? null,
      monto: Number(l.monto ?? 0),
      fechaStatement: (l.fecha_statement as string) ?? null,
      fechaVigencia: (l.fecha_vigencia as string) ?? delExtra(l, /efect|\beff|vigen|inicio/i),
      fechaVencimiento: delExtra(l, /expir|\bexp\b|venc|hasta/i),
      productorCrudo: (l.productor_crudo as string) ?? null,
      ramo: (l.ramo as string) ?? null,
      codigoOriginal: textoDelExtra(l, /^_codigo_original$/),
      // Clave exacta a proposito: "Producer Code" tambien contiene "code" y no es el programa.
      programa: textoDelExtra(l, /^program(a|me)?$/i),
      estadoLinea,
      grupo: grupoDeEstado(estadoLinea),
      regla: (l.regla_match as string) ?? null,
      agenteId: (l.agente_id as string) ?? null,
      agente: (l.agente as string) ?? null,
      oficinaId: (l.oficina_id as string) ?? null,
      oficina: (l.oficina as string) ?? null,
      score: (l.score as number) ?? null,
      excepcionId: (exc?.id as string) ?? null,
      excepcionTipo: (exc?.tipo as string) ?? null,
      explicacion: (exc?.explicacion as string) ?? null,
      agenteSugeridoId: (exc?.agente_sugerido_id as string) ?? null,
      // El score de la EXCEPCION y no el de la linea: son dos numeros distintos. El de la linea
      // es que tan bien matcheo ella sola; este es la confianza del agente que se esta
      // sugiriendo, que es lo unico que puede decidir si vale la pena ofrecer "Confirm".
      scoreSugerencia: exc?.score == null ? null : Number(exc.score),
      agenteSugerido: (exc?.agente_sugerido as string) ?? null,
      oficinaSugeridaId: (exc?.oficina_sugerida_id as string) ?? null,
    };
  });

  const sumaDe = (g: GrupoLinea) => lineas.filter((l) => l.grupo === g).reduce((s, l) => s + l.monto, 0);
  const cuentaDe = (g: GrupoLinea) => lineas.filter((l) => l.grupo === g).length;

  const porAgenteMap = new Map<string, ResumenAgenteStatement>();
  for (const l of lineas) {
    if (l.grupo !== "aprobado" || !l.agenteId) continue;
    const actual = porAgenteMap.get(l.agenteId) ?? {
      agenteId: l.agenteId,
      nombre: l.agente ?? "(no name)",
      lineas: 0,
      monto: 0,
    };
    actual.lineas += 1;
    actual.monto += l.monto;
    porAgenteMap.set(l.agenteId, actual);
  }

  return {
    reporte: reporte as unknown as Reporte,
    lineas,
    montoAprobado: sumaDe("aprobado"),
    montoPendiente: sumaDe("pendiente"),
    montoSinAsignar: sumaDe("sin_asignar"),
    countAprobado: cuentaDe("aprobado"),
    countPendiente: cuentaDe("pendiente"),
    countSinAsignar: cuentaDe("sin_asignar"),
    montoExcluido: sumaDe("excluida"),
    countExcluida: cuentaDe("excluida"),
    porAgente: Array.from(porAgenteMap.values()).sort((a, b) => b.monto - a.monto),
  };
}

// Cierra el statement. Solo se permite cuando ya no queda nada por decidir: si quedan líneas
// pendientes o sin asignar, cerrarlo escondería plata sin dueño detrás de un estado "Cerrado".
export async function finalizarStatement(reporteId: string): Promise<void> {
  const { error } = await supabase.from("reportes").update({ estado: "cerrado" }).eq("id", reporteId);
  if (error) throw error;
}

export async function reabrirStatement(reporteId: string): Promise<void> {
  const { error } = await supabase.from("reportes").update({ estado: "matcheado" }).eq("id", reporteId);
  if (error) throw error;
}

// Categorías de las líneas que no son comisión de nadie. Se guardan con una clave fija (no con el
// texto que se muestra) para poder desglosarlas después: "cuánto me cobraron de MVR este año" es
// una pregunta que se responde agrupando por esta clave, y no se puede responder agrupando por una
// nota escrita a mano, donde el mismo concepto aparece como "MVR", "mvr", "M.V.R." y "vehiculos".
export const CATEGORIAS_AJUSTE: { value: string; label: string; ayuda: string }[] = [
  { value: "mvr", label: "MVR", ayuda: "Charge for running a vehicle report on a quote" },
  { value: "ajuste_aseguradora", label: "Carrier adjustment", ayuda: "Corrections or refunds made by the carrier" },
  { value: "cargo_administrativo", label: "Administrative charge", ayuda: "Dues, fees or charges on the agency's account" },
  { value: "otro", label: "Other", ayuda: "Anything other than an agent's commission" },
  // Distinta de las de arriba: las otras son plata que se movió este mes y suma en el total como
  // gasto de la agencia. Esta NO es plata de este mes — el statement solo la menciona.
  { value: "referencia", label: "Earlier month's payment (reference)", ayuda: "It shows up on the statement but it is not this month's money: it neither adds nor subtracts" },
];

// Las categorías que sacan la línea del statement en vez de cobrarla a la agencia.
const CATEGORIAS_EXCLUYENTES = ["referencia"];

// Marca una línea como gasto/ajuste de la agencia: deja de buscar agente y pasa a la cuenta de la
// casa, conservando su monto en el statement. La categoría se guarda en la línea, aparte de la
// nota, para que un reporte futuro pueda sumarlas por concepto.
export async function marcarLineaComoAjuste(params: {
  excepcionId: string | null;
  lineaId: string;
  categoria: string;
  nota: string;
}): Promise<void> {
  const etiqueta = CATEGORIAS_AJUSTE.find((c) => c.value === params.categoria)?.label ?? params.categoria;
  const nota = params.nota.trim();
  const motivo = nota ? `${etiqueta} — ${nota}` : etiqueta;
  const excluye = CATEGORIAS_EXCLUYENTES.includes(params.categoria);

  if (excluye) {
    // No es plata de este mes, así que no puede ir a la cuenta de la casa: eso la sumaría al
    // total igual. Se descarta la línea — sigue en el statement, visible y con su monto, pero
    // fuera de todas las cuentas.
    const { error } = await supabase
      .from("lineas_comision")
      .update({ estado: "descartado", regla_match: "no_es_de_este_mes", agente_id: null, oficina_id: null })
      .eq("id", params.lineaId);
    if (error) throw error;
    if (params.excepcionId) {
      await supabase
        .from("excepciones")
        .update({ estado: "resuelta", accion: "excluida_no_es_de_este_mes", nota: motivo, resuelta_en: new Date().toISOString() })
        .eq("id", params.excepcionId);
    }
  } else if (params.excepcionId) {
    const { error: errRpc } = await supabase.rpc("resolver_excepcion", {
      p_excepcion_id: params.excepcionId,
      p_accion: "cuenta_casa",
      p_agente_id: null,
      p_oficina_id: null,
      p_poliza_id: null,
      p_motivo: motivo,
      p_cliente: null,
    });
    if (errRpc) throw errRpc;
  } else {
    // Línea sin excepción abierta (por ejemplo una cancelación que quedó "en espera", que el
    // motor deja en ese estado sin abrir excepción). resolver_excepcion no sirve acá.
    const { data: casa } = await supabase.from("agentes").select("id, oficina_id").eq("es_casa", true).maybeSingle();
    const { error } = await supabase
      .from("lineas_comision")
      .update({
        estado: "cuenta_casa",
        regla_match: "cuenta_casa",
        agente_id: casa?.id ?? null,
        // Sin oficina. Un cargo de la compania -- el MVR FEE de Progressive, los fees de
        // Kemper -- no lo produjo ninguna oficina, y ponerle la del agente de la casa hacia que
        // apareciera restandole produccion a CORP: tres meses seguidos de Progressive le
        // sacaron ,982.80. El agente de la casa si se conserva, para poder encontrarla.
        // La base lo fuerza igual (trigger de 20261003000003); va explicito para que se lea.
        oficina_id: null,
      })
      .eq("id", params.lineaId);
    if (error) throw error;
  }

  // La categoría va en campos_extra de la línea, no solo en la nota de la excepción: la línea es lo
  // que sobrevive y lo que se suma en los reportes. Se lee y se reescribe el objeto entero para no
  // pisar lo que el extractor haya guardado ahí del archivo original.
  const { data: linea } = await supabase.from("lineas_comision").select("campos_extra").eq("id", params.lineaId).single();
  const extra = (linea?.campos_extra ?? {}) as Record<string, unknown>;
  const { error: errLinea } = await supabase
    .from("lineas_comision")
    .update({ campos_extra: { ...extra, categoria_ajuste: params.categoria, nota_ajuste: nota || null } })
    .eq("id", params.lineaId);
  if (errLinea) throw errLinea;
}

// Corrige el agente de una línea que YA está conciliada. Las acciones de Conciliación
// (resolver_excepcion) solo sirven mientras hay una excepción abierta; una vez que la línea se
// concilió — sola o a mano — no quedaba forma de tocarla. Pero el sistema acierta ~3 de cada 4, y
// entre el cuarto restante hay casos donde cree que acertó y no: esa plata termina en el cheque de
// alguien, así que tiene que poder corregirse.
export async function reasignarLinea(params: {
  lineaId: string;
  polizaId: string | null;
  agenteIdNuevo: string;
  agenteAnterior: string | null;
  agenteNuevo: string;
  motivo: string;
}): Promise<void> {
  const motivo = params.motivo.trim();
  // El motivo se exige solo cuando se le saca la linea a un agente que ya la tenia: ahi hay que
  // poder explicar por que la plata cambio de dueno. Asignar una que no tenia dueno no es corregir
  // a nadie, y pedir un motivo ahi solo agrega friccion.
  if (!motivo && params.agenteAnterior) {
    throw new Error("Give a reason: this line was already assigned to " + params.agenteAnterior + ".");
  }

  const { data: agente, error: errAg } = await supabase
    .from("agentes")
    .select("oficina_id")
    .eq("id", params.agenteIdNuevo)
    .single();
  if (errAg) throw errAg;

  const { error: errLinea } = await supabase
    .from("lineas_comision")
    .update({
      agente_id: params.agenteIdNuevo,
      oficina_id: agente?.oficina_id ?? null,
      estado: "conciliado_confirmado",
      regla_match: "override_manual",
    })
    .eq("id", params.lineaId);
  if (errLinea) throw errLinea;

  // El cambio se escribe también en la póliza del Book: si no, el mes que viene el statement
  // vuelve a caer en el agente equivocado y hay que corregirlo de nuevo, todos los meses.
  if (params.polizaId) {
    const { error: errPol } = await supabase
      .from("polizas")
      .update({ agente_id: params.agenteIdNuevo, oficina_id: agente?.oficina_id ?? null })
      .eq("id", params.polizaId);
    if (errPol) throw errPol;
  }

  // Queda registrado quién cobraba antes y por qué se cambió. Sin esto, dentro de seis meses nadie
  // puede explicar por qué una comisión salió de una cuenta y entró en otra.
  const { data: usuario } = await supabase.auth.getUser();
  await supabase.from("auditoria").insert({
    entidad: "lineas_comision",
    entidad_id: params.lineaId,
    accion: "reasignar_agente",
    campo: "agente_id",
    valor_anterior: params.agenteAnterior,
    valor_nuevo: params.agenteNuevo,
    usuario: usuario?.user?.id ?? null,
    motivo,
  });
}

export interface ResultadoAsignacion {
  ok: boolean;
  poliza_creada: boolean;
  cliente_creado: boolean;
  numero_poliza?: string;
  motivo?: string;
}

// Asigna el agente Y deja el dato guardado en el Book. Es la diferencia entre arreglar este mes y
// arreglarlo para siempre: la línea se borra al reprocesar, la póliza no. Si la póliza no existía
// se crea con el número y el asegurado que trae el propio statement, reusando el cliente si ya
// estaba; si existía pero sin agente, se le pone. A partir de ahí el motor la encuentra sola por
// número de póliza, que es su paso más confiable.
export async function asignarLineaCreandoPoliza(
  lineaId: string,
  agenteId: string,
  motivo?: string
): Promise<ResultadoAsignacion> {
  const { data, error } = await supabase.rpc("asignar_linea_creando_poliza", {
    p_linea_id: lineaId,
    p_agente_id: agenteId,
    p_motivo: motivo ?? null,
  });
  if (error) throw error;
  return data as ResultadoAsignacion;
}

// =========================================================
// Varios statements mirados como uno
// =========================================================
// Arturo quiere seleccionar los statements finalizados de un mes y verlos juntos, como hace
// Apizeal. NO se fusiona nada: los reportes siguen existiendo enteros y por separado, que es lo
// único que deja cuadrar contra el total que declaró cada compañía. Esto es una lectura a través
// de varios, y los ids viajan en la URL.

export interface LineaConsolidada {
  id: string;
  reporteId: string;
  compania: string;
  periodo: string | null;
  numeroPoliza: string | null;
  cliente: string | null;
  fechaVigencia: string | null;
  tipoTransaccion: string;
  prima: number | null;
  monto: number;
  agente: string | null;
  oficina: string | null;
  estadoLinea: string;
  grupo: GrupoLinea;
}

export interface StatementConsolidado {
  reportes: { id: string; compania: string; periodo: string | null; monto: number }[];
  lineas: LineaConsolidada[];
  // Si los statements elegidos no son todos del mismo mes hay que decirlo: los totales por mes
  // son los que alimentan el royalty, y un consolidado a caballo entre dos meses se lee como si
  // fuera uno solo si nadie avisa.
  periodosDistintos: string[];
}

export async function getStatementsConsolidados(reporteIds: string[]): Promise<StatementConsolidado> {
  if (reporteIds.length === 0) return { reportes: [], lineas: [], periodosDistintos: [] };

  // v_reportes y no la tabla reportes: monto_total es una columna calculada de la vista, no
  // existe en la tabla base. Pedirsela a reportes devuelve 400 y el consolidado no carga.
  const { data: cabeceras, error: errCab } = await supabase
    .from("v_reportes")
    .select("id, periodo, monto_total, aseguradora:aseguradoras(nombre)")
    .in("id", reporteIds);
  if (errCab) throw errCab;

  // Una sola consulta para todas las líneas de todos los reportes. Paginada igual que la de un
  // statement solo: con seis compañías de un mes se pasan los mil registros sin esfuerzo, y sin
  // paginar Supabase corta en silencio y el total queda corto sin que nadie lo note.
  const lineasRaw: Record<string, unknown>[] = [];
  const pageSize = 1000;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await supabase
      .from("v_lineas_comision")
      .select(
        "id, reporte_id, numero_poliza_crudo, nombre_asegurado_crudo, tipo_transaccion, prima, monto, fecha_vigencia, estado, agente, oficina, cliente"
      )
      .in("reporte_id", reporteIds)
      // Fuera las descartadas. Son las que alguien marco como que no pertenecen al statement,
      // y monto_total de v_reportes tampoco las cuenta: incluirlas hacia que el total del
      // consolidado no diera la suma de los chips que tiene encima. Medido sobre los cuatro
      // statements de agosto: 0,471.34 contra 4,971.66, exactamente las 3 lineas
      // descartadas (-,500.32). Un total que no cuadra con su propio encabezado es peor que
      // no tenerlo.
      .neq("estado", "descartado")
      .order("id", { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) throw error;
    const page = (data ?? []) as Record<string, unknown>[];
    lineasRaw.push(...page);
    if (page.length < pageSize) break;
  }

  type Cab = { id: string; periodo: string | null; monto_total: number | null; aseguradora: { nombre: string } | null };
  const porId = new Map<string, Cab>(((cabeceras ?? []) as unknown as Cab[]).map((c) => [c.id, c]));

  const lineas: LineaConsolidada[] = lineasRaw.map((l) => {
    const cab = porId.get(String(l.reporte_id));
    const estadoLinea = (l.estado as string) ?? "pendiente";
    return {
      id: String(l.id),
      reporteId: String(l.reporte_id),
      compania: cab?.aseguradora?.nombre ?? "No carrier",
      periodo: cab?.periodo ?? null,
      numeroPoliza: (l.numero_poliza_crudo as string) ?? null,
      cliente: (l.cliente as string) ?? (l.nombre_asegurado_crudo as string) ?? null,
      fechaVigencia: (l.fecha_vigencia as string) ?? null,
      tipoTransaccion: (l.tipo_transaccion as string) ?? "otro",
      prima: l.prima == null ? null : Number(l.prima),
      monto: Number(l.monto ?? 0),
      agente: (l.agente as string) ?? null,
      oficina: (l.oficina as string) ?? null,
      estadoLinea,
      grupo: grupoDeEstado(estadoLinea),
    };
  });

  const reportes = ((cabeceras ?? []) as unknown as Cab[]).map((c) => ({
    id: c.id,
    compania: c.aseguradora?.nombre ?? "No carrier",
    periodo: c.periodo,
    monto: Number(c.monto_total ?? 0),
  }));

  return {
    reportes,
    lineas,
    periodosDistintos: [...new Set(reportes.map((r) => r.periodo).filter((p): p is string => Boolean(p)))],
  };
}

// =========================================================
// La línea a mano
// =========================================================
// Ningún archivo viene completo: la compañía se olvida una comisión, manda un ajuste por
// teléfono, o paga algo que no figura en el PDF. Sin esto la única salida es no cargarlo, y
// entonces el statement del sistema no cuadra con el cheque.
export interface LineaManual {
  asegurado: string;
  numeroPoliza?: string | null;
  tipo?: string;
  prima?: number | null;
  tasa?: number | null;
  monto: number;
  fechaVigencia?: string | null;
  agenteId?: string | null;
  motivo?: string | null;
}

export async function agregarLineaManual(reporteId: string, l: LineaManual): Promise<string> {
  const { data, error } = await supabase.rpc("agregar_linea_manual", {
    p_reporte_id: reporteId,
    p_asegurado: l.asegurado,
    p_numero_poliza: l.numeroPoliza || null,
    p_tipo: l.tipo || "otro",
    p_prima: l.prima ?? null,
    p_tasa: l.tasa ?? null,
    p_monto: l.monto,
    p_fecha_vigencia: l.fechaVigencia || null,
    p_agente_id: l.agenteId || null,
    p_motivo: l.motivo || null,
  });
  if (error) throw new Error(error.message || "Could not add the line.");
  return String(data);
}

export async function borrarLineaManual(lineaId: string, motivo?: string | null): Promise<void> {
  const { error } = await supabase.rpc("borrar_linea_manual", {
    p_linea_id: lineaId,
    p_motivo: motivo ?? null,
  });
  if (error) throw new Error(error.message || "Could not delete the line.");
}
