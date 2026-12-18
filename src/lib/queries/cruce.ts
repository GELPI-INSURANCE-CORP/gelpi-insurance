import { supabase } from "@/lib/supabase";
import { uploadReporte, DuplicadoError } from "@/lib/queries/subir";

// El cruce de las ventas de una agente contra lo que las compañías de verdad pagaron.
//
// Arturo, 17 de diciembre de 2026, con el Excel de noviembre de Anabel: "que no se fije en el
// revenue que dice en el Excel, pero que revise contra el nombre del cliente, el carrier y el
// número de póliza con el premium, y que entonces busque contra los statements cuál fue el
// premium recibido y la comisión generada, para entonces yo decir: entró 45K en premium, generó
// 4.800 dólares, le tengo que pagar el 1%".
//
// Y dos reglas que vinieron después, las dos de Arturo:
//   - "las que ella vendió son todas las de este Excel": lo que el Book le acredita y no está en
//     ningún Excel suyo NO cuenta solo. Se le muestra aparte y él decide si es suya.
//   - "no puedo pagar dinero un mes y que al otro me lo quiten y dejar que el agente lo siga
//     ganando": las cancelaciones de lo que ya se le pagó se le descuentan, en el mes en que llegan.
//
// La lógica vive en la base (migración 20261218000001); acá solo se traen y se nombran los datos.

export type EstadoVenta =
  | "completa"
  | "parcial"
  | "no_llego"
  | "sin_statement"
  | "cancelada"
  | "cerrada"
  | "agregada";

export interface LineaDelCruce {
  lineaId: string;
  reporteId: string;
  periodo: string | null;
  mes: string | null;
  mesPago: string | null;
  compania: string | null;
  tipo: string;
  codigo: string | null;
  prima: number;
  primaCruce: number;
  comision: number;
  estado: string;
  agente: string | null;
  estimada: boolean;
}

export interface VentaCruce {
  ventaId: string;
  reporteId: string | null;
  origen: "excel" | "decision";
  fechaVenta: string | null;
  mesVenta: string | null;
  cliente: string;
  compania: string;
  aseguradora: string | null;
  ramo: string | null;
  numeroPoliza: string;
  numeroNormalizado: string;
  primaReportada: number;
  primaNueva: number;
  primaEndosos: number;
  primaBajas: number;
  primaRecibida: number;
  comision: number;
  recibidoEnElMes: number;
  comisionEnElMes: number;
  pendiente: number;
  meses: string | null;
  nLineas: number;
  otroAgente: string | null;
  lineasSinAgente: number;
  hayStatement: boolean;
  estado: EstadoVenta;
  cerradaNota: string | null;
  deMesAnterior: boolean;
  primaEstimada: boolean;
  detalle: LineaDelCruce[];
}

const num = (v: unknown) => Number(v ?? 0) || 0;
const txt = (v: unknown) => (v == null || v === "" ? null : String(v));

export async function getCruceAgente(agenteId: string, periodo: string): Promise<VentaCruce[]> {
  const { data, error } = await supabase.rpc("cruce_ventas_agente", {
    p_agente_id: agenteId,
    p_periodo: periodo,
  });
  if (error) throw error;
  return ((data ?? []) as Record<string, unknown>[]).map((d) => ({
    ventaId: String(d.venta_id),
    reporteId: txt(d.reporte_id),
    origen: d.origen === "decision" ? "decision" : "excel",
    fechaVenta: txt(d.fecha_venta),
    mesVenta: txt(d.mes_venta),
    cliente: txt(d.cliente) ?? "(no name)",
    compania: txt(d.compania) ?? "—",
    aseguradora: txt(d.aseguradora),
    ramo: txt(d.ramo),
    numeroPoliza: txt(d.numero_poliza) ?? "—",
    numeroNormalizado: String(d.numero_normalizado ?? ""),
    primaReportada: num(d.prima_reportada),
    primaNueva: num(d.prima_nueva),
    primaEndosos: num(d.prima_endosos),
    primaBajas: num(d.prima_bajas),
    primaRecibida: num(d.prima_recibida),
    comision: num(d.comision),
    recibidoEnElMes: num(d.recibido_en_el_mes),
    comisionEnElMes: num(d.comision_en_el_mes),
    pendiente: num(d.pendiente),
    meses: txt(d.meses),
    nLineas: num(d.n_lineas),
    otroAgente: txt(d.otro_agente),
    lineasSinAgente: num(d.lineas_sin_agente),
    hayStatement: Boolean(d.hay_statement),
    estado: (d.estado as EstadoVenta) ?? "completa",
    cerradaNota: txt(d.cerrada_nota),
    deMesAnterior: Boolean(d.de_mes_anterior),
    primaEstimada: Boolean(d.prima_estimada),
    detalle: ((d.detalle ?? []) as Record<string, unknown>[]).map((l) => ({
      lineaId: String(l.linea_id),
      reporteId: String(l.reporte_id),
      periodo: txt(l.periodo),
      mes: txt(l.mes),
      mesPago: txt(l.mes_pago),
      compania: txt(l.compania),
      tipo: String(l.tipo ?? "otro"),
      codigo: txt(l.codigo),
      prima: num(l.prima),
      primaCruce: num(l.prima_cruce),
      comision: num(l.comision),
      estado: String(l.estado ?? ""),
      agente: txt(l.agente),
      estimada: Boolean(l.estimada),
    })),
  }));
}

// Las cuentas del mes, en un solo lugar: la pantalla, el CSV y el PDF que se le manda a la
// agente tienen que decir exactamente lo mismo.
export interface ResumenCruce {
  pct: number;
  /** Ventas del Excel de este mes. */
  vendidas: number;
  primaVendida: number;
  /** De esas, las que alguna compañía ya pagó. */
  pagadas: number;
  /** Prima nueva y endosos que llegaron en el mes (todo lo positivo). */
  llegoEnElMes: number;
  /** Cancelaciones y créditos que llegaron en el mes (todo lo negativo). Es de ella. */
  chargebacksEnElMes: number;
  /** La base del pago: lo que llegó menos lo que le quitaron. */
  netoDelMes: number;
  comisionAgenciaEnElMes: number;
  aPagar: number;
  /** Lo reportado que todavía no llegó, de cualquier mes, sin las ventas cerradas a mano. */
  remanente: number;
  ventasConRemanente: number;
}

export function resumirCruce(ventas: VentaCruce[], periodo: string, pct: number): ResumenCruce {
  const delMes = ventas.filter((v) => v.origen === "excel" && v.mesVenta === periodo);
  let llego = 0;
  let quitado = 0;
  for (const v of ventas) {
    for (const l of v.detalle) {
      if ((l.mesPago ?? "").slice(0, 7) !== periodo) continue;
      if (l.primaCruce >= 0) llego += l.primaCruce;
      else quitado += l.primaCruce;
    }
  }
  const neto = ventas.reduce((t, v) => t + v.recibidoEnElMes, 0);
  const abiertas = ventas.filter(
    (v) => v.origen === "excel" && ["parcial", "no_llego", "sin_statement"].includes(v.estado) && v.pendiente > 0,
  );
  const r2 = (n: number) => Math.round(n * 100) / 100;
  return {
    pct,
    vendidas: delMes.length,
    primaVendida: r2(delMes.reduce((t, v) => t + v.primaReportada, 0)),
    pagadas: delMes.filter((v) => v.nLineas > 0 && v.primaNueva + v.primaEndosos > 0).length,
    llegoEnElMes: r2(llego),
    chargebacksEnElMes: r2(quitado),
    netoDelMes: r2(neto),
    comisionAgenciaEnElMes: r2(ventas.reduce((t, v) => t + v.comisionEnElMes, 0)),
    aPagar: r2((neto * pct) / 100),
    remanente: r2(abiertas.reduce((t, v) => t + v.pendiente, 0)),
    ventasConRemanente: abiertas.length,
  };
}

// ---------------------------------------------------------------------------
// Lo que le acreditan y no está en su Excel
// ---------------------------------------------------------------------------

export type CategoriaFuera = "baja" | "nueva" | "renovacion" | "otro";

export interface LineaFuera {
  lineaId: string;
  reporteId: string;
  periodo: string | null;
  compania: string | null;
  numeroPoliza: string | null;
  numeroNormalizado: string | null;
  cliente: string | null;
  tipo: string;
  codigo: string | null;
  negocioNuevo: boolean | null;
  prima: number;
  comision: number;
  categoria: CategoriaFuera;
  /** Le entró como negocio nuevo antes de este mes: se le pagó, así que el chargeback es suyo. */
  pagadaAntes: boolean;
  /** Cuánta prima le entró antes en esa póliza (para ver si el chargeback le quita más). */
  primaPagada: number;
}

export async function getFueraDelExcel(agenteId: string, periodo: string): Promise<LineaFuera[]> {
  const { data, error } = await supabase.rpc("cruce_fuera_del_excel", {
    p_agente_id: agenteId,
    p_periodo: periodo,
  });
  if (error) throw error;
  return ((data ?? []) as Record<string, unknown>[]).map((d) => ({
    lineaId: String(d.linea_id),
    reporteId: String(d.reporte_id),
    periodo: txt(d.periodo),
    compania: txt(d.compania),
    numeroPoliza: txt(d.numero_poliza),
    numeroNormalizado: txt(d.numero_normalizado),
    cliente: txt(d.cliente),
    tipo: String(d.tipo ?? "otro"),
    codigo: txt(d.codigo),
    negocioNuevo: d.negocio_nuevo == null ? null : Boolean(d.negocio_nuevo),
    prima: num(d.prima),
    comision: num(d.comision),
    categoria: (d.categoria as CategoriaFuera) ?? "otro",
    pagadaAntes: Boolean(d.pagada_antes),
    primaPagada: num(d.prima_pagada),
  }));
}

export interface DecisionPoliza {
  numeroNormalizado: string;
  numeroPoliza: string | null;
  cliente: string | null;
  compania: string | null;
  decision: "suya" | "no_suya";
  nota: string | null;
}

export async function listDecisiones(agenteId: string): Promise<DecisionPoliza[]> {
  const { data, error } = await supabase
    .from("cruce_poliza_decision")
    .select("numero_normalizado, numero_poliza, cliente, compania, decision, nota")
    .eq("agente_id", agenteId)
    .order("created_at", { ascending: false });
  if (error) throw error;
  return ((data ?? []) as Record<string, unknown>[]).map((d) => ({
    numeroNormalizado: String(d.numero_normalizado),
    numeroPoliza: txt(d.numero_poliza),
    cliente: txt(d.cliente),
    compania: txt(d.compania),
    decision: d.decision === "suya" ? "suya" : "no_suya",
    nota: txt(d.nota),
  }));
}

/** Varias líneas de una vez: así "todas las cancelaciones son de ella" es un solo clic. */
export async function decidirPolizas(
  agenteId: string,
  lineaIds: string[],
  decision: "suya" | "no_suya",
  nota?: string,
): Promise<void> {
  for (const id of lineaIds) {
    const { error } = await supabase.rpc("decidir_poliza_agente", {
      p_agente_id: agenteId,
      p_linea_id: id,
      p_decision: decision,
      p_nota: nota ?? null,
    });
    if (error) throw error;
  }
}

export async function quitarDecision(agenteId: string, numeroNormalizado: string): Promise<void> {
  const { error } = await supabase.rpc("quitar_decision_poliza", {
    p_agente_id: agenteId,
    p_numero_normalizado: numeroNormalizado,
  });
  if (error) throw error;
}

export async function cerrarVenta(ventaId: string, nota: string): Promise<void> {
  const { error } = await supabase.rpc("cerrar_venta", { p_venta_id: ventaId, p_nota: nota });
  if (error) throw error;
}

export async function reabrirVenta(ventaId: string): Promise<void> {
  const { error } = await supabase.rpc("reabrir_venta", { p_venta_id: ventaId });
  if (error) throw error;
}

// ---------------------------------------------------------------------------
// Agentes y subida del Excel
// ---------------------------------------------------------------------------

export interface AgenteCruce {
  id: string;
  nombre: string;
  pct: number;
  /** Meses con Excel subido, el más nuevo primero. Vacío si todavía no se subió ninguno. */
  meses: string[];
}

/**
 * Las agentes que cobran un % sobre la prima (las que tienen Excel de ventas), más cualquier otra
 * que ya tenga un Excel subido. Las que todavía no tienen ninguno igual aparecen: si no, el primer
 * Excel de una agente nueva no tendría dónde elegirse.
 */
export async function listAgentesCruce(): Promise<{ agentes: AgenteCruce[]; sinResolver: string | null }> {
  const [conVentas, todas] = await Promise.all([
    supabase.rpc("agentes_con_ventas"),
    supabase.from("agentes").select("id, nombre, pct_sobre_prima, activo").eq("activo", true),
  ]);
  if (conVentas.error) throw conVentas.error;
  if (todas.error) throw todas.error;
  const porId = new Map<string, AgenteCruce>();
  let sinResolver: string | null = null;
  for (const r of (conVentas.data ?? []) as Record<string, unknown>[]) {
    if (!r.agente_id) {
      sinResolver = txt(r.sin_resolver);
      continue;
    }
    porId.set(String(r.agente_id), {
      id: String(r.agente_id),
      nombre: String(r.agente ?? "").trim(),
      pct: num(r.pct),
      meses: ((r.meses ?? []) as string[]).filter(Boolean),
    });
  }
  for (const a of (todas.data ?? []) as Record<string, unknown>[]) {
    const pct = num(a.pct_sobre_prima);
    // Sin % o con 100%: no se les paga un porcentaje de lo que venden, así que no traen Excel de
    // ventas. Si algún día suben uno, igual aparecen por agentes_con_ventas().
    if (porId.has(String(a.id)) || pct <= 0 || pct >= 100) continue;
    porId.set(String(a.id), { id: String(a.id), nombre: String(a.nombre ?? "").trim(), pct, meses: [] });
  }
  const agentes = [...porId.values()].sort(
    (a, b) => b.meses.length - a.meses.length || a.nombre.localeCompare(b.nombre),
  );
  return { agentes, sinResolver };
}

export interface ResultadoSubida {
  reporteId: string;
  yaEstaba: boolean;
  estado: string;
  resumen: string | null;
  error: string | null;
  periodo: string | null;
  agenteId: string | null;
  agentes: string[];
  total: number;
  sinAgente: number;
  sinCompania: number;
}

/**
 * Un clic: sube el Excel de QQ, lo lee (sin IA, ver extraccionVentasQq en la Edge Function),
 * lo cruza contra el Book y devuelve de quién es y de qué mes, para abrirlo directo.
 */
export async function subirExcelVentas(file: File): Promise<ResultadoSubida> {
  let reporteId: string;
  let yaEstaba = false;
  try {
    ({ reporteId } = await uploadReporte({ file, tipo: "venta_interna" }));
  } catch (e) {
    // El mismo archivo otra vez no es un error para quien lo sube: quiere ver el cruce.
    if (e instanceof DuplicadoError && e.reporte) {
      reporteId = e.reporte.id;
      yaEstaba = true;
    } else {
      throw e;
    }
  }
  const [{ data: rep, error: e1 }, { data: lineas, error: e2 }] = await Promise.all([
    supabase.from("reportes").select("estado, resumen_ia, error, periodo, tipo").eq("id", reporteId).single(),
    supabase.from("lineas_venta").select("agente_id, agente_nombre_crudo, aseguradora_id").eq("reporte_id", reporteId),
  ]);
  if (e1) throw e1;
  if (e2) throw e2;
  const filas = (lineas ?? []) as { agente_id: string | null; agente_nombre_crudo: string | null; aseguradora_id: string | null }[];
  const cuenta = new Map<string, number>();
  for (const f of filas) if (f.agente_id) cuenta.set(f.agente_id, (cuenta.get(f.agente_id) ?? 0) + 1);
  const agenteId = [...cuenta.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  return {
    reporteId,
    yaEstaba,
    estado: String(rep?.estado ?? ""),
    resumen: txt(rep?.resumen_ia),
    error: txt(rep?.error),
    periodo: txt(rep?.periodo),
    agenteId,
    agentes: [...new Set(filas.map((f) => f.agente_nombre_crudo).filter(Boolean) as string[])],
    total: filas.length,
    sinAgente: filas.filter((f) => !f.agente_id).length,
    sinCompania: filas.filter((f) => !f.aseguradora_id).length,
  };
}
