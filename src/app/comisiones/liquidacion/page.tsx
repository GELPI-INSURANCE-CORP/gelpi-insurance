"use client";

import { Fragment, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Download, AlertTriangle, ChevronRight, Lock, Unlock, GitCompare } from "lucide-react";
import { Card, Select, TextInput, Button, Badge, Loading, EmptyState, Banner } from "@/components/agentes/ui";
import { money, fechaHora } from "@/lib/format";
import {
  getLiquidacion,
  actualizarPctSplit,
  actualizarPctSobrePrima,
  cerrarLiquidacion,
  reabrirLiquidacion,
  periodoActual,
  getAlertasDelLibro,
  type Liquidacion,
  type AlertaDelLibro,
} from "@/lib/queries/liquidacion";
import DetalleAgenteDrawer from "@/components/liquidacion/DetalleAgenteDrawer";
import AlertasLibroPanel from "@/components/liquidacion/AlertasLibroPanel";
import { BOM_CSV } from "@/lib/csv";
import { porQue } from "@/lib/errores";

const MESES = [
  "enero", "febrero", "marzo", "abril", "mayo", "junio",
  "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre",
];

function etiquetaPeriodo(periodo: string): string {
  const [anio, mes] = periodo.split("-").map(Number);
  const nombre = MESES[mes - 1] ?? periodo;
  return `${nombre.charAt(0).toUpperCase()}${nombre.slice(1)} ${anio}`;
}

// Últimos 18 meses hacia atrás desde el mes actual.
function periodosDisponibles(): string[] {
  const out: string[] = [];
  const hoy = new Date();
  for (let i = 0; i < 18; i++) {
    const d = new Date(hoy.getFullYear(), hoy.getMonth() - i, 1);
    out.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`);
  }
  return out;
}

// Ninguna compañía le paga a la agencia más de ~20% de la prima. Un % de prima por encima de eso
// no es una comisión, es un error de tipeo: Luis Manuel tenía 100 y su "payout" salía igual a todo
// su premium (-$1,555.26 en noviembre 2026). Se trata como si faltara: no se suma al total, se
// pide corregirlo con nombre y no deja cerrar el mes.
const PCT_PRIMA_MAX = 25;
function pctDudoso(f: { esDuenoOficina: boolean; pctPrima: number | null }): boolean {
  return !f.esDuenoOficina && f.pctPrima != null && f.pctPrima > PCT_PRIMA_MAX;
}

function LiquidacionContent() {
  const [periodo, setPeriodo] = useState(periodoActual);
  const [data, setData] = useState<Liquidacion | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [soloActivos, setSoloActivos] = useState(true);
  // % en edición por agente (texto libre mientras escribe; se guarda al salir del campo)
  const [pctEditado, setPctEditado] = useState<Record<string, string>>({});
  // El % sobre premium, que es la base de pago buena. Va aparte del de comisión porque son dos
  // números distintos que conviven mientras se comparan los dos cálculos.
  const [pctPrimaEditado, setPctPrimaEditado] = useState<Record<string, string>>({});
  // Qué oficinas están desplegadas. Arrancan cerradas: la pantalla abre con una línea por
  // oficina y se entra a la que interese.
  const [oficinasAbiertas, setOficinasAbiertas] = useState<Set<string>>(new Set());
  // Qué agente está abierto en el panel de detalle. Se guarda el id y el nombre juntos para no
  // tener que buscarlo de nuevo en la lista cuando el panel se dibuja.
  // "foco" es en qué caja abre el panel. Desde el premium se entra a ver todo; desde la columna
  // de sin clasificar se entra directo a lo que hay que resolver, que es la diferencia entre
  // "acá hay un problema" y "acá está el problema, resolvelo".
  // Las contradicciones del Book se cargan aparte del periodo: no dependen del mes elegido, y
  // si la consulta falla la pantalla de pago tiene que seguir andando igual.
  const [alertas, setAlertas] = useState<AlertaDelLibro[]>([]);
  // Cuál de las alertas se está mirando. Avisar de un problema sin dar dónde resolverlo no es
  // una alerta, es una preocupación.
  const [verAlerta, setVerAlerta] = useState<string | null>(null);
  const [verDetalle, setVerDetalle] = useState<
    { id: string; nombre: string; foco: "todas" | "sin_clasificar" } | null
  >(null);

  useEffect(() => {
    void getAlertasDelLibro().then(setAlertas);
  }, []);
  const [guardando, setGuardando] = useState<string | null>(null);
  const [cerrandoMes, setCerrandoMes] = useState(false);

  const cargar = useCallback(() => {
    setLoading(true);
    getLiquidacion(periodo)
      .then((d) => {
        setData(d);
        setPctEditado({});
        setPctPrimaEditado({});
        setError(null);
      })
      .catch((e) => setError(porQue(e, "Could not load the payout.")))
      .finally(() => setLoading(false));
  }, [periodo]);

  useEffect(() => cargar(), [cargar]);

  async function guardarPct(agenteId: string, valor: string) {
    const pct = Number(valor);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
      setError("The percentage has to be a number between 0 and 100.");
      setPctEditado((prev) => {
        const next = { ...prev };
        delete next[agenteId];
        return next;
      });
      return;
    }
    const actual = data?.filas.find((f) => f.agenteId === agenteId)?.pct;
    if (actual != null && pct === actual) return;
    setGuardando(agenteId);
    try {
      await actualizarPctSplit(agenteId, pct);
      cargar();
    } catch (e) {
      setError(porQue(e, "Could not save the percentage."));
    } finally {
      setGuardando(null);
    }
  }

  // Dejar el campo vacío borra el porcentaje (queda nulo, "sin definir") en vez de ponerlo en 0.
  // No es lo mismo: uno es que todavía no se decidió y el otro es que a esa persona no se le
  // paga, y la tabla los muestra distinto.
  async function guardarPctPrima(agenteId: string, valor: string) {
    const texto = valor.trim();
    const pct = texto === "" ? null : Number(texto);
    if (pct !== null && (!Number.isFinite(pct) || pct < 0 || pct > PCT_PRIMA_MAX)) {
      setError(
        `The percentage of premium has to be between 0 and ${PCT_PRIMA_MAX}. No carrier pays the agency more than that — 1 means 1% of the premium.`
      );
      setPctPrimaEditado((prev) => {
        const next = { ...prev };
        delete next[agenteId];
        return next;
      });
      return;
    }
    const actual = data?.filas.find((f) => f.agenteId === agenteId)?.pctPrima ?? null;
    if (pct === actual) return;
    setGuardando(agenteId);
    try {
      await actualizarPctSobrePrima(agenteId, pct);
      cargar();
    } catch (e) {
      setError(porQue(e, "Could not save the percentage of premium."));
    } finally {
      setGuardando(null);
    }
  }

  async function onCerrarMes() {
    if (!data) return;
    const dudosos = data.filas.filter(pctDudoso);
    if (dudosos.length > 0) {
      setError(
        `Fix the % of premium of ${dudosos.map((f) => `${f.nombre} (${f.pctPrima}%)`).join(", ")} before closing the month.`
      );
      return;
    }
    const aviso =
      data.sinAsignar !== 0
        ? `Ojo: quedan ${money(data.sinAsignar)} de comisión sin dueño que NO entran en este pago.\n\n`
        : "";
    const ok = window.confirm(
      `${aviso}Cerrar ${etiquetaPeriodo(periodo)} congela lo que se le paga a cada agente: ${money(
        data.totalAPagar
      )} en total.\n\nDespués de esto, cambiarle el % a un agente ya no va a mover este mes. ¿Continuar?`
    );
    if (!ok) return;
    setCerrandoMes(true);
    try {
      await cerrarLiquidacion(periodo);
      cargar();
    } catch (e) {
      setError(porQue(e, "Could not close the period."));
    } finally {
      setCerrandoMes(false);
    }
  }

  async function onReabrirMes() {
    const ok = window.confirm(
      `Reabrir ${etiquetaPeriodo(periodo)} borra la foto guardada y el mes vuelve a calcularse con los % de hoy.\n\nSi ya le pagaste a los agentes con esos números, los que veas después pueden no coincidir con lo que pagaste. ¿Continuar?`
    );
    if (!ok) return;
    setCerrandoMes(true);
    try {
      await reabrirLiquidacion(periodo);
      cargar();
    } catch (e) {
      setError(porQue(e, "Could not reopen the period."));
    } finally {
      setCerrandoMes(false);
    }
  }

  const filas = useMemo(() => {
    const todas = data?.filas ?? [];
    return soloActivos ? todas.filter((f) => f.activo) : todas;
  }, [data, soloActivos]);

  // Agrupadas por oficina. Arturo: *"no necesito tener toda esta cantidad de gente [...] que en
  // cada oficina yo entre y vea el agente de esa oficina"*. Con cincuenta agentes en una sola
  // lista no se lee nada; así la pantalla arranca con una línea por oficina y se abre la que
  // interese. Ordenadas por premium vendido, que es lo que decide el pago.
  const grupos = useMemo(() => {
    const porOficina = new Map<string, typeof filas>();
    for (const f of filas) {
      const actual = porOficina.get(f.oficinaNombre);
      if (actual) actual.push(f);
      else porOficina.set(f.oficinaNombre, [f]);
    }
    return [...porOficina.entries()]
      .map(([oficina, agentes]) => ({
        oficina,
        agentes,
        primaNuevo: agentes.reduce((s, a) => s + a.primaNuevo, 0),
        // Las dueñas quedan fuera del total a pagar: su premium se sigue viendo, porque es
        // producción de la oficina y cuenta para el royalty, pero no hay un cheque que girarles.
        aPagarPrima: agentes.reduce((s, a) => s + (a.esDuenoOficina || pctDudoso(a) ? 0 : a.aPagarPrima), 0),
        comisionNuevo: agentes.reduce((s, a) => s + a.comisionNuevo, 0),
        aPagar: agentes.reduce((s, a) => s + a.aPagar, 0),
        sinClasificar: agentes.reduce((s, a) => s + a.primaSinClasificar, 0),
        sinPct: agentes.filter((a) => (!a.esDuenoOficina && a.pctPrima == null && a.primaNuevo !== 0) || pctDudoso(a)).length,
      }))
      .sort((a, b) => b.primaNuevo - a.primaNuevo);
  }, [filas]);

  const totalNuevo = filas.reduce((s, f) => s + f.comisionNuevo, 0);
  // En PRIMA y no en comisión. Esta pantalla paga sobre prima: mostrar acá la comisión sin
  // clasificar contesta una pregunta que nadie está haciendo, y hace que la columna no se pueda
  // comparar con la de al lado.
  const totalSinClasificar = filas.reduce((s, f) => s + f.primaSinClasificar, 0);
  const totalAPagar = filas.reduce((s, f) => s + f.aPagar, 0);
  const totalPrimaNuevo = filas.reduce((s, f) => s + f.primaNuevo, 0);
  const totalAPagarPrima = filas.reduce((s, f) => s + (f.esDuenoOficina || pctDudoso(f) ? 0 : f.aPagarPrima), 0);
  const pctDudosos = filas.filter(pctDudoso);
  // Cuántos venden pero todavía no tienen definido el % sobre premium. Mientras ese número no
  // sea cero, el total a pagar de abajo está incompleto y hay que decirlo — con NOMBRE: "3 agents
  // have no %" obligaba a abrir las seis oficinas para encontrar a quién le faltaba.
  const sinPct = filas.filter((f) => !f.esDuenoOficina && f.pctPrima == null && f.primaNuevo !== 0);
  const faltaPct = sinPct.length;
  // Las alertas que pueden cambiar un pago van en rojo; las de orden del Book, en una línea gris.
  const alertasPago = alertas.filter((a) => a.nivel === "pago");
  const alertasLibro = alertas.filter((a) => a.nivel === "libro");

  function exportarCsv() {
    const header = [
      "Agent", "Office",
      "New business premium", "% of premium", "Payout",
      "Commission %", "New business", "Renewal", "Unclassified", "Total commission", "Payout (old calculation)",
    ];
    const lineas = filas.map((f) =>
      [
        f.nombre, f.oficinaNombre,
        f.primaNuevo.toFixed(2), f.pctPrima == null ? "" : f.pctPrima, f.aPagarPrima.toFixed(2),
        f.pct,
        f.comisionNuevo.toFixed(2), f.comisionRenovacion.toFixed(2),
        f.esDuenoOficina ? "owner" : f.primaSinClasificar.toFixed(2), f.comisionRecibida.toFixed(2), f.aPagar.toFixed(2),
      ]
        .map((c) => `"${String(c).replace(/"/g, '""')}"`)
        .join(",")
    );
    const csv = [header.join(","), ...lineas].join("\n");
    const url = URL.createObjectURL(new Blob([BOM_CSV + csv], { type: "text/csv;charset=utf-8;" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `liquidacion-${periodo}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <h1 className="text-lg font-semibold text-foreground">Agent payout</h1>
        {/* flex-wrap: en el telefono los cinco controles en una fila empujaban la pagina 200px a la derecha. */}
        <div className="flex flex-wrap items-center gap-2">
          <Select
            value={periodo}
            onChange={setPeriodo}
            options={periodosDisponibles().map((p) => ({ value: p, label: etiquetaPeriodo(p) }))}
          />
          <Button size="sm" onClick={() => setSoloActivos((v) => !v)}>
            {soloActivos ? "Show all" : "Solo activos"}
          </Button>
          {data?.cerrada ? (
            <Button size="sm" variant="secondary" onClick={onReabrirMes} disabled={cerrandoMes}>
              <Unlock className="w-3.5 h-3.5" />
              {cerrandoMes ? "Reabriendo…" : "Reopen month"}
            </Button>
          ) : (
            <Button size="sm" variant="secondary" onClick={onCerrarMes} disabled={cerrandoMes || filas.length === 0}>
              <Lock className="w-3.5 h-3.5" />
              {cerrandoMes ? "Cerrando…" : "Close month"}
            </Button>
          )}
          <Link
            href="/comisiones/cruce/"
            className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-border bg-surface px-3 text-[13px] hover:bg-background"
            title="Compare what was sold against what the carriers paid"
          >
            <GitCompare className="h-3.5 w-3.5" />
            Agent sales
          </Link>
          <Button size="sm" variant="primary" onClick={exportarCsv} disabled={filas.length === 0}>
            <Download className="w-3.5 h-3.5" />
            Export CSV
          </Button>
        </div>
      </div>

      {error && (
        <Banner tone="bad" action={<button type="button" className="text-xs underline" onClick={() => setError(null)}>Close</button>}>
          {error}
        </Banner>
      )}

      {data?.cerrada ? (
        <Banner tone="info">
          <Lock className="w-3.5 h-3.5 inline mr-1.5" />
          Mes cerrado el {fechaHora(data.cerradaEn)}. Estos son los números con los que se pagó: cambiarle el %
          a un agente de ahora en adelante no los va a mover. Para recalcularlo hay que reabrir el mes.
        </Banner>
      ) : (
        <Banner tone="info">
          Payout comes from <strong>New business premium</strong>: what the agent sold the client. Agents who
          send their Excel of sales (marked <em>her Excel</em>) are paid from it instead: what they sold and the
          carriers actually paid, minus chargebacks — click the amount to see each policy. The
          percentage is set per agent inside each office and saves itself. On the right, in grey, is the old
          calculation on the commission the agency earns, so you can compare. Only reconciled lines count.
          Once you pay, close the month to freeze these numbers.
        </Banner>
      )}

      {/* Mientras falten porcentajes el total de abajo está incompleto, y eso hay que decirlo
          antes de que alguien lo use para pagar. */}
      {!data?.cerrada && faltaPct > 0 && (
        <Banner tone="warn">
          <AlertTriangle className="w-3.5 h-3.5 inline mr-1.5" />
          No % of premium set for{" "}
          {sinPct.map((f, i) => (
            <Fragment key={f.agenteId}>
              {i > 0 && (i === sinPct.length - 1 ? " and " : ", ")}
              <button
                type="button"
                className="font-medium underline decoration-dotted underline-offset-2 hover:no-underline"
                title={`Open ${f.oficinaNombre} to set ${f.nombre}'s %`}
                onClick={() => setOficinasAbiertas((prev) => new Set(prev).add(f.oficinaNombre))}
              >
                {f.nombre}
              </button>{" "}
              <span className="text-muted">({f.oficinaNombre.replace(/^GELPI INSURANCE\s*/i, "") || f.oficinaNombre})</span>
            </Fragment>
          ))}
          . They sold this month, so type their % in the row (0 if they are not paid on premium). Until then
          their payout is blank and not in the total.
        </Banner>
      )}
      {!data?.cerrada && pctDudosos.length > 0 && (
        <Banner tone="bad">
          <AlertTriangle className="w-3.5 h-3.5 inline mr-1.5" />
          {pctDudosos.map((f, i) => (
            <Fragment key={f.agenteId}>
              {i > 0 && (i === pctDudosos.length - 1 ? " and " : ", ")}
              <button
                type="button"
                className="font-medium underline decoration-dotted underline-offset-2 hover:no-underline"
                title={`Open ${f.oficinaNombre} to fix ${f.nombre}'s %`}
                onClick={() => setOficinasAbiertas((prev) => new Set(prev).add(f.oficinaNombre))}
              >
                {f.nombre}
              </button>{" "}
              <span className="text-muted">({f.pctPrima}% of premium)</span>
            </Fragment>
          ))}
          {pctDudosos.length === 1 ? " has" : " have"} a % that would pay the whole premium — more than the carrier
          pays the agency. Type the right % in the row (1 means 1%). Until then it is not in the total and the month
          cannot be closed.
        </Banner>
      )}

      {/* Arriba de todo y antes de cualquier numero: si el Book se contradice, lo que hay abajo
          puede estar mal y no se nota mirandolo. El caso que lo pidio es un agente que cambia de
          oficina y deja sus polizas viejas con la oficina anterior — ahi la plata se le va a la
          oficina que no es, y el royalty tambien. Normalmente no se ve nada acá. */}
      {alertasPago.map((a) => (
        <Banner
          key={a.tipo}
          tone="bad"
          action={
            <button
              type="button"
              onClick={() => setVerAlerta(a.tipo)}
              className="whitespace-nowrap text-xs font-medium underline hover:no-underline"
            >
              Decide {a.n === 1 ? "it" : `all ${a.n}`}
            </button>
          }
        >
          <AlertTriangle className="w-3.5 h-3.5 inline mr-1.5" />
          <strong>Before paying:</strong> {a.titulo}. {a.detalle}
          {a.monto !== 0 && <> · {money(a.monto)}</>}
        </Banner>
      ))}

      {/* Lo que no mueve plata no merece un banner rojo: una línea gris, y quien quiera lo abre. */}
      {alertasLibro.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-[12px] text-muted">
          {alertasLibro.map((a) => (
            <button
              key={a.tipo}
              type="button"
              onClick={() => setVerAlerta(a.tipo)}
              className="underline decoration-dotted underline-offset-2 hover:text-foreground"
              title={a.detalle}
            >
              To tidy in the Book: {a.n} · {a.titulo.toLowerCase()}
            </button>
          ))}
        </div>
      )}

      {data && data.sinAsignar !== 0 && (
        <Banner
          tone="warn"
          action={
            <a href="/comisiones/conciliacion/" className="text-xs underline">
              Ir a Conciliación
            </a>
          }
        >
          <AlertTriangle className="w-3.5 h-3.5 inline mr-1.5" />
          Hay {money(data.sinAsignar)} de comisión de este mes sin dueño asignado — no está incluida en los
          totales de abajo.
        </Banner>
      )}

      <Card>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] lg:min-w-[1080px] text-[13px]">
            <thead>
              <tr className="text-left text-muted bg-background/60">
                <th className="px-4 py-2.5 font-medium">Agent</th>
                {/* LA BASE DE PAGO: lo que vendió el cliente. Va primero porque es el número que
                    manda; lo que cobra la agencia es otra cosa y va después, en gris. */}
                <th className="px-4 py-2.5 font-medium text-right">New business premium</th>
                <th className="px-4 py-2.5 font-medium w-28">% of premium</th>
                <th className="px-4 py-2.5 font-medium text-right">Payout</th>
                {/* El cálculo viejo, para comparar los primeros meses. La línea a la izquierda
                    separa las dos cuentas para que no se lean como una sola. */}
                <th className="hidden lg:table-cell border-l border-border px-4 py-2.5 font-medium text-right text-muted">New business commission</th>
                <th className="hidden lg:table-cell px-4 py-2.5 font-medium text-muted w-24">Comm. %</th>
                <th className="hidden lg:table-cell px-4 py-2.5 font-medium text-right text-muted">Payout (old)</th>
                <th className="px-4 py-2.5 font-medium text-right">Unclassified premium</th>
              </tr>
            </thead>
            <tbody>
              {grupos.map((g) => {
                const abierta = oficinasAbiertas.has(g.oficina);
                return (
                  <Fragment key={g.oficina}>
                    {/* La línea de la oficina: sus totales, y el clic la abre. */}
                    <tr
                      className="cursor-pointer border-t border-border bg-background/60 hover:bg-background"
                      onClick={() =>
                        setOficinasAbiertas((prev) => {
                          const next = new Set(prev);
                          if (next.has(g.oficina)) next.delete(g.oficina);
                          else next.add(g.oficina);
                          return next;
                        })
                      }
                    >
                      <td className="px-4 py-2.5 font-semibold">
                        <span className="inline-flex items-center gap-2">
                          <ChevronRight
                            size={14}
                            className={abierta ? "rotate-90 transition-transform" : "transition-transform"}
                            aria-hidden
                          />
                          {g.oficina}
                          <span className="font-normal text-muted">
                            {g.agentes.length} agent{g.agentes.length === 1 ? "" : "s"}
                          </span>
                          {g.sinPct > 0 && (
                            <Badge tone="warn">
                              {g.sinPct} missing %
                            </Badge>
                          )}
                        </span>
                      </td>
                      <td className="px-4 py-2.5 text-right tabular-nums font-semibold">{money(g.primaNuevo)}</td>
                      <td />
                      <td className="px-4 py-2.5 text-right tabular-nums font-semibold">{money(g.aPagarPrima)}</td>
                      <td className="hidden lg:table-cell border-l border-border px-4 py-2.5 text-right tabular-nums text-muted">{money(g.comisionNuevo)}</td>
                      <td className="hidden lg:table-cell" />
                      <td className="hidden lg:table-cell px-4 py-2.5 text-right tabular-nums text-muted">{money(g.aPagar)}</td>
                      <td
                        className={
                          g.sinClasificar !== 0
                            ? "px-4 py-2.5 text-right tabular-nums text-warn-fg"
                            : "px-4 py-2.5 text-right tabular-nums text-muted"
                        }
                      >
                        {money(g.sinClasificar)}
                      </td>
                    </tr>

                    {abierta &&
                      g.agentes.map((f) => (
                        <tr key={f.agenteId} className="border-t border-border">
                          <td className="px-4 py-2.5 pl-6 md:pl-10 font-medium">
                            <span className="inline-flex flex-wrap items-center gap-1.5">
                              {f.nombre}
                              {!f.activo && <Badge tone="neutral">Inactivo</Badge>}
                              {f.excel && (
                                <span title="Paid from her Excel of sales, not from the Book">
                                  <Badge tone="brand">her Excel</Badge>
                                </span>
                              )}
                            </span>
                            {/* En el telefono la tabla se corre de lado y el pago queda fuera de la
                                pantalla. Lo que se vino a ver es cuanto pagarle: va debajo del nombre. */}
                            {!f.esDuenoOficina && (
                              <div className="sm:hidden mt-0.5 text-[12px] font-normal tabular-nums">
                                {f.pctPrima == null && f.primaNuevo !== 0 ? (
                                  <span className="text-warn-fg">missing %</span>
                                ) : pctDudoso(f) ? (
                                  <span className="text-bad-fg">check %</span>
                                ) : (
                                  <span className="text-muted">
                                    Pay <strong className="text-foreground">{money(f.aPagarPrima)}</strong>
                                  </span>
                                )}
                              </div>
                            )}
                          </td>

                          {/* El premium es la puerta al detalle: de acá sale el pago, así que tiene
                              que poder abrirse y ver de dónde. Texto plano cuando no hay nada, para
                              no ofrecer un clic que no lleva a ningún lado. */}
                          <td className="px-4 py-2.5 text-right tabular-nums">
                            {f.excel ? (
                              // Con Excel, el detalle es su cruce: lo que vendió, lo que llegó y lo
                              // que le quitaron, póliza por póliza. Es la misma pantalla de donde
                              // sale el PDF que se le manda, así que los números no pueden diferir.
                              <Link
                                href={`/comisiones/cruce/?agente=${f.agenteId}&mes=${periodo}`}
                                className="inline-flex flex-col items-end hover:text-brand"
                                title={`${f.nombre} is paid from her own Excel: what she sold and the carriers actually paid, minus chargebacks`}
                              >
                                <span className="font-medium underline decoration-dotted underline-offset-4">
                                  {money(f.primaNuevo)}
                                </span>
                                <span className="text-[11px] font-normal text-muted">
                                  {money(f.excel.llegoEnElMes)} arrived
                                  {f.excel.chargebacksEnElMes !== 0 && <> · {money(f.excel.chargebacksEnElMes)} chargebacks</>}
                                </span>
                              </Link>
                            ) : f.primaNuevo === 0 && f.comisionNuevo === 0 && f.comisionSinClasificar === 0 ? (
                              money(f.primaNuevo)
                            ) : (
                              <button
                                type="button"
                                onClick={() => setVerDetalle({ id: f.agenteId, nombre: f.nombre, foco: "todas" })}
                                className="tabular-nums font-medium underline decoration-dotted underline-offset-4 hover:text-brand"
                                title={`See everything ${f.nombre} sold in ${etiquetaPeriodo(periodo)}`}
                              >
                                {money(f.primaNuevo)}
                              </button>
                            )}
                          </td>

                          <td className="px-4 py-2.5">
                            {/* En un mes cerrado el % es parte del recibo, no un campo: dejarlo
                                editable daría a entender que cambiarlo corrige lo que ya se pagó. */}
                            {f.esDuenoOficina ? (
                              <Badge tone="brand">owner</Badge>
                            ) : data?.cerrada ? (
                              <span className="tabular-nums">{f.pctPrima == null ? "—" : `${f.pctPrima}%`}</span>
                            ) : (
                              <div className="flex items-center gap-1.5">
                                <TextInput
                                  value={pctPrimaEditado[f.agenteId] ?? (f.pctPrima == null ? "" : String(f.pctPrima))}
                                  onChange={(e) =>
                                    setPctPrimaEditado((prev) => ({ ...prev, [f.agenteId]: e.target.value }))
                                  }
                                  onBlur={() =>
                                    guardarPctPrima(
                                      f.agenteId,
                                      pctPrimaEditado[f.agenteId] ?? (f.pctPrima == null ? "" : String(f.pctPrima))
                                    )
                                  }
                                  inputMode="decimal"
                                  placeholder="—"
                                  className="w-16 h-8"
                                />
                                <span className="text-muted">%</span>
                                {guardando === f.agenteId && <span className="text-[11px] text-muted">saving…</span>}
                              </div>
                            )}
                          </td>

                          {/* Sin % definido no se muestra $0.00: eso se leería como "no le toca
                              nada" cuando lo que pasa es que falta configurarlo. */}
                          {/* A una dueña no se le gira un cheque por su producción: se queda con
                              lo que deja su oficina, menos el royalty. Mostrarle un "payout"
                              era invitar a pagar dos veces — y con el % en 100 que tenían, el
                              número que salía era el premium entero. */}
                          <td className="px-4 py-2.5 text-right tabular-nums font-medium">
                            {f.esDuenoOficina ? (
                              <span className="text-[12px] font-normal text-muted">no payout</span>
                            ) : f.pctPrima == null && f.primaNuevo !== 0 ? (
                              <span className="text-[12px] font-normal text-warn-fg">missing %</span>
                            ) : pctDudoso(f) ? (
                              <span className="text-[12px] font-normal text-bad-fg" title={`${f.pctPrima}% of premium would be ${money(f.aPagarPrima)}`}>
                                check %
                              </span>
                            ) : (
                              money(f.aPagarPrima)
                            )}
                          </td>

                          <td className="hidden lg:table-cell border-l border-border px-4 py-2.5 text-right tabular-nums text-muted">
                            {money(f.comisionNuevo)}
                          </td>
                          <td className="hidden lg:table-cell px-4 py-2.5 text-muted">
                            {data?.cerrada ? (
                              <span className="tabular-nums">{f.pct}%</span>
                            ) : (
                              <div className="flex items-center gap-1">
                                <TextInput
                                  value={pctEditado[f.agenteId] ?? String(f.pct)}
                                  onChange={(e) => setPctEditado((prev) => ({ ...prev, [f.agenteId]: e.target.value }))}
                                  onBlur={() => guardarPct(f.agenteId, pctEditado[f.agenteId] ?? String(f.pct))}
                                  inputMode="decimal"
                                  className="w-14 h-8"
                                />
                                <span className="text-muted">%</span>
                              </div>
                            )}
                          </td>
                          <td className="hidden lg:table-cell px-4 py-2.5 text-right tabular-nums text-muted">{money(f.aPagar)}</td>

                          {/* Se entra acá. Ver que a Heidi le faltan $16.380,91 por decidir no
                              sirve de nada si después hay que ir a buscarla a mano entre cientos
                              de líneas en otra pantalla — que es exactamente por lo que en seis
                              meses nadie clasificó nunca nada.

                              Solo se pinta cuando hay algo: un cero en amarillo en todas las
                              filas entrena a ignorar el color justo cuando importa. */}
                          <td className="px-4 py-2.5 text-right tabular-nums">
                            {f.primaSinClasificar === 0 ? (
                              <span className="text-muted">{money(0)}</span>
                            ) : (
                              <button
                                type="button"
                                onClick={() =>
                                  setVerDetalle({ id: f.agenteId, nombre: f.nombre, foco: "sin_clasificar" })
                                }
                                className="tabular-nums font-medium text-warn-fg underline decoration-dotted underline-offset-4 hover:text-foreground"
                                title={`Review and classify what is missing for ${f.nombre}`}
                              >
                                {money(f.primaSinClasificar)}
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                  </Fragment>
                );
              })}
            </tbody>
            {filas.length > 0 && (
              <tfoot>
                <tr className="border-t-2 border-border bg-background/60">
                  <td className="px-4 py-2.5 font-semibold">
                    Total {etiquetaPeriodo(periodo)} · {grupos.length} oficina{grupos.length === 1 ? "" : "s"} ·{" "}
                    {filas.length} agente{filas.length === 1 ? "" : "s"}
                  </td>
                  <td className="px-4 py-2.5 text-right tabular-nums font-semibold">{money(totalPrimaNuevo)}</td>
                  <td />
                  <td className="px-4 py-2.5 text-right tabular-nums font-semibold">{money(totalAPagarPrima)}</td>
                  <td className="hidden lg:table-cell border-l border-border px-4 py-2.5 text-right tabular-nums text-muted">
                    {money(totalNuevo)}
                  </td>
                  <td className="hidden lg:table-cell" />
                  <td className="hidden lg:table-cell px-4 py-2.5 text-right tabular-nums text-muted">{money(totalAPagar)}</td>
                  <td
                    className={
                      totalSinClasificar !== 0
                        ? "px-4 py-2.5 text-right tabular-nums font-semibold text-warn-fg"
                        : "px-4 py-2.5 text-right tabular-nums text-muted"
                    }
                  >
                    {money(totalSinClasificar)}
                  </td>
                </tr>
              </tfoot>
            )}
          </table>
          {loading && <Loading />}
          {!loading && filas.length === 0 && (
            <EmptyState title="No agents" subtitle="No agents to show for this period." />
          )}
        </div>
      </Card>

      {verAlerta && (
        <AlertasLibroPanel
          tipo={verAlerta}
          onClose={() => setVerAlerta(null)}
          // Resolver una alerta puede mover plata de un agente a otro: se recargan las dos cosas.
          onCambio={() => {
            void getAlertasDelLibro().then(setAlertas);
            cargar();
          }}
        />
      )}

      {verDetalle && (
        <DetalleAgenteDrawer
          agenteId={verDetalle.id}
          nombre={verDetalle.nombre}
          excel={data?.filas.find((x) => x.agenteId === verDetalle.id)?.excel ?? null}
          periodo={periodo}
          etiquetaPeriodo={etiquetaPeriodo(periodo)}
          focoInicial={verDetalle.foco}
          onClose={() => setVerDetalle(null)}
          // Clasificar cambia cuánto se le paga: la tabla de atrás tiene que reflejarlo sin que
          // haya que recargar la página a mano.
          onCambio={() => void cargar()}
        />
      )}
    </div>
  );
}

export default function LiquidacionPage() {
  return (
    <Suspense fallback={<Loading />}>
      <LiquidacionContent />
    </Suspense>
  );
}
