"use client";

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import clsx from "clsx";
import { ChevronDown, ChevronRight, Download, FileText, RefreshCw, Undo2, Upload } from "lucide-react";
import {
  Badge,
  Banner,
  Button,
  Card,
  CardHead,
  Chip,
  EmptyState,
  Input,
  Kpi,
  Loading,
  Modal,
  Pagination,
  Select,
  TextArea,
  type Tone,
} from "@/components/agentes/ui";
import { money, fecha as fmtFecha, etiquetaPeriodo } from "@/lib/format";
import { BOM_CSV } from "@/lib/csv";
import { porQue } from "@/lib/errores";
import {
  cerrarVenta,
  decidirPolizas,
  getCruceAgente,
  getFueraDelExcel,
  listAgentesCruce,
  listDecisiones,
  quitarDecision,
  reabrirVenta,
  resumirCruce,
  subirExcelVentas,
  type AgenteCruce,
  type CategoriaFuera,
  type DecisionPoliza,
  type EstadoVenta,
  type LineaFuera,
  type ResultadoSubida,
  type VentaCruce,
} from "@/lib/queries/cruce";

// Las ventas de una agente contra lo que las compañías de verdad pagaron.
//
// Se usa así, todos los meses: se elige la agente, se aprieta "Upload her Excel" con el export de
// QQ, y la pantalla abre sola en su mes. Arriba dice cuánto se le paga; abajo, póliza por póliza,
// qué llegó, qué no, qué le cancelaron. Y "Statement PDF" arma el papel para mandárselo.
//
// Se copió la forma de /comisiones/statement a propósito (ver la memoria "una pantalla nueva se
// copia del statement"): buscador, chips de estado, "Filter by:", paginación y exportar. Y se
// pensó para el teléfono, porque Arturo lo pidió así: en pantalla chica la tabla se convierte en
// tarjetas, en vez de una tabla de once columnas que hay que arrastrar de costado.

const ESTADOS: Record<EstadoVenta, { label: string; tone: Tone; ayuda: string }> = {
  completa: { label: "Arrived", tone: "ok", ayuda: "The carrier paid what she reported" },
  parcial: { label: "Part arrived", tone: "warn", ayuda: "Part of the premium is still to come" },
  no_llego: { label: "Not arrived", tone: "bad", ayuda: "We have the carrier's statements and this policy is not in them" },
  sin_statement: {
    label: "No statement",
    tone: "neutral",
    ayuda: "No statement from this carrier has been uploaded for that month or later",
  },
  cancelada: { label: "Cancelled", tone: "bad", ayuda: "It was paid and then cancelled: it nets to zero or less" },
  cerrada: { label: "Closed", tone: "neutral", ayuda: "You closed what was still missing" },
  agregada: { label: "Added", tone: "info", ayuda: "Not in her Excel: you marked it as hers" },
};

const CATEGORIAS: Record<CategoriaFuera, { label: string; tone: Tone }> = {
  // "Chargeback" y no "Cancellation": aca caen tambien los endosos que bajan la prima, y una
  // linea que decia "Endorsement" con el sello "Cancellation" al lado se leia como un error.
  baja: { label: "Chargeback", tone: "bad" },
  nueva: { label: "New business", tone: "info" },
  renovacion: { label: "Renewal", tone: "neutral" },
  otro: { label: "Other", tone: "neutral" },
};

const TIPOS: Record<string, string> = {
  nueva: "New",
  renovacion: "Renewal",
  endoso: "Endorsement",
  cancelacion: "Cancellation",
  ajuste: "Adjustment",
  otro: "Other",
};

const FILAS_POR_PAGINA = [
  { value: "25", label: "25" },
  { value: "50", label: "50" },
  { value: "100", label: "100" },
];

type Filtro = "todas" | EstadoVenta | "chargebacks" | "abiertas";

function mesAnterior(): string {
  const d = new Date();
  d.setDate(1);
  d.setMonth(d.getMonth() - 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function ultimosMeses(n: number): string[] {
  const out: string[] = [];
  const hoy = new Date();
  for (let i = 0; i < n; i++) {
    const d = new Date(hoy.getFullYear(), hoy.getMonth() - i, 1);
    out.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`);
  }
  return out;
}

const esPeriodo = (s: string | null): s is string => !!s && /^\d{4}-\d{2}$/.test(s);

/** Las cancelaciones y créditos que pegan en el mes: son de ella y se le descuentan. */
function chargebacksDelMes(v: VentaCruce, periodo: string): number {
  return v.detalle
    .filter((l) => (l.mesPago ?? "").slice(0, 7) === periodo && l.primaCruce < 0)
    .reduce((t, l) => t + l.primaCruce, 0);
}

export default function CrucePage() {
  return (
    <Suspense fallback={<Loading />}>
      <Contenido />
    </Suspense>
  );
}

function Contenido() {
  const params = useSearchParams();
  const router = useRouter();
  const archivoRef = useRef<HTMLInputElement>(null);

  const [agentes, setAgentes] = useState<AgenteCruce[] | null>(null);
  const [sinResolver, setSinResolver] = useState<string | null>(null);
  const [agenteId, setAgenteId] = useState(params.get("agente") ?? "");
  const [periodo, setPeriodo] = useState(() => {
    const m = params.get("mes");
    return esPeriodo(m) ? m : "";
  });

  const [ventas, setVentas] = useState<VentaCruce[] | null>(null);
  const [fuera, setFuera] = useState<LineaFuera[]>([]);
  const [decisiones, setDecisiones] = useState<DecisionPoliza[]>([]);
  const [cargando, setCargando] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [subiendo, setSubiendo] = useState(false);
  const [subida, setSubida] = useState<ResultadoSubida | null>(null);

  const [busqueda, setBusqueda] = useState("");
  const [filtro, setFiltro] = useState<Filtro>("todas");
  const [companiaSel, setCompaniaSel] = useState("");
  const [pagina, setPagina] = useState(1);
  const [filasPorPagina, setFilasPorPagina] = useState("50");
  const [abiertas, setAbiertas] = useState<Set<string>>(new Set());

  const [cerrando, setCerrando] = useState<VentaCruce | null>(null);
  const [notaCierre, setNotaCierre] = useState("");
  const [guardando, setGuardando] = useState(false);

  const agente = agentes?.find((a) => a.id === agenteId) ?? null;

  // Las agentes, una vez. Si no vino ninguna en la URL, la primera con Excel subido.
  useEffect(() => {
    let vivo = true;
    listAgentesCruce()
      .then(({ agentes, sinResolver }) => {
        if (!vivo) return;
        setAgentes(agentes);
        setSinResolver(sinResolver);
        setAgenteId((actual) => actual || agentes[0]?.id || "");
      })
      .catch((e) => vivo && setError(porQue(e, "Could not load the agents.")));
    return () => {
      vivo = false;
    };
  }, []);

  // El mes por defecto es el último Excel que se le subió; sin Excel, el mes pasado.
  useEffect(() => {
    if (periodo || !agentes) return;
    setPeriodo(agente?.meses[0] ?? mesAnterior());
  }, [agentes, agente, periodo]);

  // La URL sigue a la pantalla: así un enlace mandado por WhatsApp abre la misma agente y el mismo
  // mes, y "volver" desde el PDF cae donde estaba.
  useEffect(() => {
    if (!agenteId || !periodo) return;
    const q = `?agente=${agenteId}&mes=${periodo}`;
    if (window.location.search !== q) router.replace(`/comisiones/cruce/${q}`, { scroll: false });
  }, [agenteId, periodo, router]);

  const cargar = useCallback(async () => {
    if (!agenteId || !periodo) return;
    setCargando(true);
    setError(null);
    try {
      const [v, f, d] = await Promise.all([
        getCruceAgente(agenteId, periodo),
        getFueraDelExcel(agenteId, periodo),
        listDecisiones(agenteId),
      ]);
      setVentas(v);
      setFuera(f);
      setDecisiones(d);
    } catch (e) {
      setError(porQue(e, "Could not load the cross-check."));
    } finally {
      setCargando(false);
    }
  }, [agenteId, periodo]);

  useEffect(() => {
    void cargar();
  }, [cargar]);

  useEffect(() => {
    setPagina(1);
  }, [busqueda, filtro, companiaSel, agenteId, periodo, filasPorPagina]);

  async function alElegirArchivo(file: File | undefined) {
    if (!file) return;
    setSubiendo(true);
    setSubida(null);
    setError(null);
    try {
      const r = await subirExcelVentas(file);
      setSubida(r);
      if (r.estado === "error") {
        setError(r.error ?? "The file could not be read.");
        return;
      }
      // Recargar la lista de agentes: la de este Excel ahora tiene un mes más.
      const lista = await listAgentesCruce();
      setAgentes(lista.agentes);
      setSinResolver(lista.sinResolver);
      if (r.agenteId) setAgenteId(r.agenteId);
      if (esPeriodo(r.periodo)) setPeriodo(r.periodo);
      setFiltro("todas");
      // Si la agente y el mes no cambiaron, el efecto no se dispara solo.
      if ((!r.agenteId || r.agenteId === agenteId) && (!esPeriodo(r.periodo) || r.periodo === periodo)) {
        await cargar();
      }
    } catch (e) {
      setError(porQue(e, "Could not upload the Excel."));
    } finally {
      setSubiendo(false);
      if (archivoRef.current) archivoRef.current.value = "";
    }
  }

  const resumen = useMemo(
    () => (ventas && periodo ? resumirCruce(ventas, periodo, agente?.pct ?? 0) : null),
    [ventas, periodo, agente],
  );

  const companias = useMemo(
    () => [...new Set((ventas ?? []).map((v) => v.aseguradora ?? v.compania))].sort(),
    [ventas],
  );

  const cuenta = useMemo(() => {
    const c: Record<string, number> = { todas: 0, chargebacks: 0, abiertas: 0 };
    for (const v of ventas ?? []) {
      c.todas++;
      c[v.estado] = (c[v.estado] ?? 0) + 1;
      if (periodo && chargebacksDelMes(v, periodo) < 0) c.chargebacks++;
      if (["parcial", "no_llego", "sin_statement"].includes(v.estado)) c.abiertas++;
    }
    return c;
  }, [ventas, periodo]);

  const filtradas = useMemo(() => {
    const q = busqueda.trim().toLowerCase();
    return (ventas ?? []).filter((v) => {
      if (filtro === "chargebacks" && !(periodo && chargebacksDelMes(v, periodo) < 0)) return false;
      if (filtro === "abiertas" && !["parcial", "no_llego", "sin_statement"].includes(v.estado)) return false;
      if (filtro !== "todas" && filtro !== "chargebacks" && filtro !== "abiertas" && v.estado !== filtro) return false;
      if (companiaSel && (v.aseguradora ?? v.compania) !== companiaSel) return false;
      if (!q) return true;
      return [v.cliente, v.numeroPoliza, v.compania, v.aseguradora ?? ""].some((s) => s.toLowerCase().includes(q));
    });
  }, [ventas, busqueda, filtro, companiaSel, periodo]);

  const pageSize = Number(filasPorPagina);
  const totalPaginas = Math.max(1, Math.ceil(filtradas.length / pageSize));
  const paginaActual = Math.min(pagina, totalPaginas);
  const visibles = filtradas.slice((paginaActual - 1) * pageSize, paginaActual * pageSize);

  const conOtroAgente = (ventas ?? []).filter((v) => v.otroAgente);

  function alternar(id: string) {
    setAbiertas((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  }

  async function confirmarCierre() {
    if (!cerrando) return;
    if (!notaCierre.trim()) return setError("Write why you are closing it: it stays on record.");
    setGuardando(true);
    setError(null);
    try {
      await cerrarVenta(cerrando.ventaId, notaCierre.trim());
      setCerrando(null);
      setNotaCierre("");
      await cargar();
    } catch (e) {
      setError(porQue(e, "Could not close it."));
    } finally {
      setGuardando(false);
    }
  }

  async function reabrir(v: VentaCruce) {
    setGuardando(true);
    try {
      await reabrirVenta(v.ventaId);
      await cargar();
    } catch (e) {
      setError(porQue(e, "Could not reopen it."));
    } finally {
      setGuardando(false);
    }
  }

  async function sacarAgregada(numero: string) {
    setGuardando(true);
    try {
      await quitarDecision(agenteId, numero);
      await cargar();
    } catch (e) {
      setError(porQue(e, "Could not undo it."));
    } finally {
      setGuardando(false);
    }
  }

  function bajarCsv() {
    if (!periodo) return;
    const esc = (s: unknown) => {
      const t = String(s ?? "");
      return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
    };
    const filas = [
      [
        "Sold", "Sale month", "Insured", "Carrier", "Policy #", "Reported premium", "New business",
        "Endorsements", "Cancellations", "Total arrived", "This month", "Commission this month",
        "Still to arrive", "Status", "Statements", "Note",
      ],
      ...filtradas.map((v) => [
        v.fechaVenta ?? "", v.mesVenta ?? "", v.cliente, v.aseguradora ?? v.compania, v.numeroPoliza,
        v.primaReportada.toFixed(2), v.primaNueva.toFixed(2), v.primaEndosos.toFixed(2), v.primaBajas.toFixed(2),
        v.primaRecibida.toFixed(2), v.recibidoEnElMes.toFixed(2), v.comisionEnElMes.toFixed(2),
        Math.max(0, v.pendiente).toFixed(2), ESTADOS[v.estado].label, v.meses ?? "",
        [v.cerradaNota, v.otroAgente ? `Also credited to ${v.otroAgente}` : null].filter(Boolean).join(" · "),
      ]),
    ];
    const blob = new Blob([BOM_CSV + filas.map((f) => f.map(esc).join(",")).join("\r\n")], {
      type: "text/csv;charset=utf-8",
    });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    const nombre = (agente?.nombre ?? "agent").replace(/[^A-Za-z0-9]+/g, "-");
    a.download = `sales-crosscheck-${nombre}-${periodo}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  const opcionesMes = useMemo(() => {
    const set = new Set([...(agente?.meses ?? []), ...ultimosMeses(13)]);
    if (periodo) set.add(periodo);
    return [...set]
      .sort()
      .reverse()
      .map((m) => ({
        value: m,
        label: `${etiquetaPeriodo(m)}${agente?.meses.includes(m) ? " · Excel ✓" : ""}`,
      }));
  }, [agente, periodo]);

  if (!agentes) return error ? <Banner tone="bad">{error}</Banner> : <Loading />;

  const barraPaginacion = (
    <div className="flex flex-wrap items-center justify-between">
      <div className="flex items-center gap-2 px-4 py-2 text-xs text-muted">
        <span>Rows per page:</span>
        <Select value={filasPorPagina} onChange={setFilasPorPagina} options={FILAS_POR_PAGINA} className="w-20" />
      </div>
      <div className="flex-1">
        <Pagination page={paginaActual} pageSize={pageSize} total={filtradas.length} onChange={setPagina} />
      </div>
    </div>
  );

  return (
    <div className="flex flex-col gap-4">
      <input
        ref={archivoRef}
        type="file"
        accept=".csv,.xlsx,.xls,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel"
        className="hidden"
        onChange={(e) => void alElegirArchivo(e.target.files?.[0])}
      />

      <Card>
        <CardHead
          title="Agent sales vs. what the carriers paid"
          subtitle="Her QQ Excel, policy by policy, against the statements. She is paid on what actually arrived, minus her chargebacks."
          actions={
            <>
              <Button variant="primary" onClick={() => archivoRef.current?.click()} disabled={subiendo}>
                <Upload size={14} />
                {subiendo ? "Reading her Excel…" : "Upload her Excel"}
              </Button>
              <Link
                href={agenteId && periodo ? `/comisiones/estado-agente/?agente=${agenteId}&mes=${periodo}` : "#"}
                className={clsx(
                  "inline-flex h-9 items-center gap-2 rounded-lg border border-border bg-surface px-3.5 text-[13px] font-medium text-foreground hover:bg-background",
                  (!ventas || ventas.length === 0) && "pointer-events-none opacity-40",
                )}
              >
                <FileText size={14} />
                Statement PDF
              </Link>
            </>
          }
        />
        <div className="flex flex-wrap items-center gap-2 px-5 py-3">
          <Select
            value={agenteId}
            onChange={(v) => {
              setAgenteId(v);
              setPeriodo(agentes.find((a) => a.id === v)?.meses[0] ?? periodo);
              setSubida(null);
            }}
            options={[
              ...(agenteId ? [] : [{ value: "", label: "Choose the agent…" }]),
              ...agentes.map((a) => ({
                value: a.id,
                label: `${a.nombre} · ${a.pct}%${a.meses.length ? "" : " · no Excel yet"}`,
              })),
            ]}
            className="w-full sm:w-72"
          />
          <Select value={periodo} onChange={setPeriodo} options={opcionesMes} className="w-full sm:w-60" />
          <Button variant="ghost" onClick={() => void cargar()} disabled={cargando}>
            <RefreshCw size={14} className={clsx(cargando && "animate-spin")} />
            Refresh
          </Button>
        </div>
      </Card>

      {subida && subida.estado !== "error" && (
        <Banner tone={subida.sinAgente > 0 ? "warn" : "info"}>
          <span className="font-medium">
            {subida.yaEstaba ? "That Excel was already uploaded — showing it." : "Excel read."}
          </span>{" "}
          {subida.resumen ?? `${subida.total} sales.`}
          {subida.sinAgente > 0 && (
            <>
              {" "}
              <b>
                {subida.sinAgente} sale{subida.sinAgente === 1 ? "" : "s"} with a producer the system does not know (
                {subida.agentes.join(", ")}).
              </b>{" "}
              Add that name as an alias of the agent in Settings and upload it again.
            </>
          )}
          {subida.sinCompania > 0 && (
            <>
              {" "}
              {subida.sinCompania} with a carrier that is not in the system: they show as &quot;No statement&quot; until
              that carrier is added.
            </>
          )}
        </Banner>
      )}
      {sinResolver && (
        <Banner tone="warn">
          There are uploaded sales whose producer the system could not match to an agent: <b>{sinResolver}</b>. They
          are not counted for anyone until that name is added as an alias.
        </Banner>
      )}
      {error && <Banner tone="bad">{error}</Banner>}

      {cargando && !ventas && <Loading />}

      {ventas && ventas.length === 0 && !cargando && (
        <EmptyState
          title={`No sales for ${agente?.nombre ?? "this agent"} in ${etiquetaPeriodo(periodo) ?? periodo}`}
          subtitle="Upload her QQ Excel for the month with the button above. It reads it, matches every policy against the statements and opens here by itself."
          action={
            <Button variant="primary" onClick={() => archivoRef.current?.click()} disabled={subiendo}>
              <Upload size={14} />
              Upload her Excel
            </Button>
          }
        />
      )}

      {ventas && ventas.length > 0 && resumen && (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
            <Kpi compact label="Sold (her Excel)" value={money(resumen.primaVendida)} sub={`${resumen.vendidas} policies`} />
            <Kpi
              compact
              label="Paid by the carriers"
              value={`${resumen.pagadas} of ${resumen.vendidas}`}
              sub="policies with money in"
              tone={resumen.pagadas < resumen.vendidas ? "warn" : "ok"}
            />
            <Kpi compact label="Arrived this month" value={money(resumen.llegoEnElMes)} sub="new business + endorsements" tone="ok" />
            <Kpi
              compact
              label="Chargebacks"
              value={money(resumen.chargebacksEnElMes)}
              sub="cancellations this month · hers"
              tone={resumen.chargebacksEnElMes < 0 ? "bad" : "muted"}
            />
            <Kpi
              compact
              destacado
              tone="brand"
              label="Pay this month"
              value={money(resumen.aPagar)}
              sub={`${resumen.pct}% of ${money(resumen.netoDelMes)} net`}
            />
            <Kpi
              compact
              label="Still to arrive"
              value={money(resumen.remanente)}
              sub={`${resumen.ventasConRemanente} policies · paid when it arrives`}
              tone={resumen.remanente > 0 ? "warn" : "muted"}
            />
          </div>

          {conOtroAgente.length > 0 && (
            <Banner tone="warn">
              {conOtroAgente.length} of her policies also have statement lines credited to another agent (
              {[...new Set(conOtroAgente.map((v) => v.otroAgente))].join(", ")}). Her Excel rules, so they count here —
              make sure they are not also paid to that agent in Agent payout.
            </Banner>
          )}

          <Card>
            <CardHead
              title={`${agente?.nombre ?? ""} · ${etiquetaPeriodo(periodo) ?? periodo}`}
              subtitle={`Her ${resumen.vendidas} sales of the month, plus earlier ones that moved this month or are still open`}
              actions={
                <Button size="sm" variant="ghost" onClick={bajarCsv} disabled={filtradas.length === 0}>
                  <Download size={14} />
                  Export to CSV
                </Button>
              }
            />
            <div className="flex flex-wrap items-center gap-2 border-b border-border p-3">
              <Input value={busqueda} onChange={setBusqueda} placeholder="Search insured, policy or carrier…" className="w-full sm:w-72" />
              <Chip active={filtro === "todas"} onClick={() => setFiltro("todas")}>
                All ({cuenta.todas})
              </Chip>
              {cuenta.abiertas > 0 && (
                <Chip active={filtro === "abiertas"} onClick={() => setFiltro("abiertas")}>
                  Missing money ({cuenta.abiertas})
                </Chip>
              )}
              {cuenta.chargebacks > 0 && (
                <Chip active={filtro === "chargebacks"} onClick={() => setFiltro("chargebacks")}>
                  Chargebacks ({cuenta.chargebacks})
                </Chip>
              )}
              {(Object.keys(ESTADOS) as EstadoVenta[])
                .filter((e) => (cuenta[e] ?? 0) > 0)
                .map((e) => (
                  <Chip key={e} active={filtro === e} onClick={() => setFiltro(e)}>
                    {ESTADOS[e].label} ({cuenta[e]})
                  </Chip>
                ))}
              <div className="flex-1" />
              <span className="text-xs text-muted">Filter by:</span>
              <Select
                value={companiaSel}
                onChange={setCompaniaSel}
                options={[{ value: "", label: "All carriers" }, ...companias.map((c) => ({ value: c, label: c }))]}
                className="w-full sm:w-52"
              />
            </div>

            {filtradas.length === 0 ? (
              <div className="px-5 py-10 text-center text-[13px] text-muted">Nothing with those filters.</div>
            ) : (
              <>
                {barraPaginacion}

                {/* Teléfono: tarjetas. */}
                <div className="flex flex-col divide-y divide-border border-t border-border md:hidden">
                  {visibles.map((v) => (
                    <TarjetaVenta
                      key={v.ventaId}
                      v={v}
                      periodo={periodo}
                      abierta={abiertas.has(v.ventaId)}
                      onAlternar={() => alternar(v.ventaId)}
                      acciones={
                        <Acciones
                          v={v}
                          guardando={guardando}
                          onCerrar={() => setCerrando(v)}
                          onReabrir={() => void reabrir(v)}
                          onSacar={() => void sacarAgregada(v.numeroNormalizado)}
                        />
                      }
                    />
                  ))}
                </div>

                {/* Computadora: la tabla. */}
                <div className="hidden overflow-x-auto md:block">
                  <table className="w-full min-w-[1080px] border-collapse text-[13px]">
                    <thead>
                      <tr className="bg-background">
                        <th className="w-8 border-b border-border" />
                        {[
                          ["Sold", "left"],
                          ["Insured", "left"],
                          ["Carrier", "left"],
                          ["Policy #", "left"],
                          ["Reported", "right"],
                          ["Arrived", "right"],
                          ["Chargebacks", "right"],
                          ["This month", "right"],
                          ["Still to arrive", "right"],
                          ["Status", "left"],
                        ].map(([h, al]) => (
                          <th
                            key={h}
                            className={clsx(
                              "whitespace-nowrap border-b border-border px-3 py-2.5 font-medium text-muted",
                              al === "right" ? "text-right" : "text-left",
                            )}
                          >
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {visibles.map((v) => (
                        <FilaVenta
                          key={v.ventaId}
                          v={v}
                          periodo={periodo}
                          abierta={abiertas.has(v.ventaId)}
                          onAlternar={() => alternar(v.ventaId)}
                          acciones={
                            <Acciones
                              v={v}
                              guardando={guardando}
                              onCerrar={() => setCerrando(v)}
                              onReabrir={() => void reabrir(v)}
                              onSacar={() => void sacarAgregada(v.numeroNormalizado)}
                            />
                          }
                        />
                      ))}
                    </tbody>
                  </table>
                </div>

                {barraPaginacion}
              </>
            )}
          </Card>
        </>
      )}

      {ventas && agenteId && (
        <FueraDelExcel
          agenteId={agenteId}
          agente={agente?.nombre ?? "her"}
          periodo={periodo}
          lineas={fuera}
          decisiones={decisiones}
          onCambio={cargar}
          onError={setError}
        />
      )}

      <Modal
        open={!!cerrando}
        onClose={() => {
          setCerrando(null);
          setNotaCierre("");
        }}
        title="Close what is still missing"
      >
        {cerrando && (
          <div className="flex flex-col gap-3 text-[13px]">
            <p className="m-0 text-muted">
              <b className="text-foreground">{cerrando.cliente}</b> · {cerrando.aseguradora ?? cerrando.compania} ·{" "}
              {cerrando.numeroPoliza}
              <br />
              Reported {money(cerrando.primaReportada)}, arrived {money(cerrando.primaRecibida)}. The{" "}
              {money(Math.max(0, cerrando.pendiente))} left stops showing as &quot;still to arrive&quot;. If the carrier
              pays it later, it is still paid to her in the month it arrives.
            </p>
            <TextArea
              rows={3}
              value={notaCierre}
              onChange={(e) => setNotaCierre(e.target.value)}
              placeholder="Why? e.g. the premium in her Excel was wrong, the carrier will not pay it…"
            />
            <div className="flex justify-end gap-2">
              <Button
                variant="ghost"
                onClick={() => {
                  setCerrando(null);
                  setNotaCierre("");
                }}
              >
                Cancel
              </Button>
              <Button variant="primary" onClick={() => void confirmarCierre()} disabled={guardando || !notaCierre.trim()}>
                Close it
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Una venta
// ---------------------------------------------------------------------------

function Acciones({
  v,
  guardando,
  onCerrar,
  onReabrir,
  onSacar,
}: {
  v: VentaCruce;
  guardando: boolean;
  onCerrar: () => void;
  onReabrir: () => void;
  onSacar: () => void;
}) {
  if (v.origen === "decision")
    return (
      <Button size="sm" variant="ghost" onClick={onSacar} disabled={guardando}>
        <Undo2 size={13} />
        Not hers after all
      </Button>
    );
  if (v.estado === "cerrada")
    return (
      <Button size="sm" variant="ghost" onClick={onReabrir} disabled={guardando}>
        <Undo2 size={13} />
        Reopen
      </Button>
    );
  if (["parcial", "no_llego", "sin_statement"].includes(v.estado) && v.pendiente > 0)
    return (
      <Button size="sm" onClick={onCerrar} disabled={guardando}>
        Close the {money(v.pendiente)} missing
      </Button>
    );
  return null;
}

function Detalle({ v, periodo, acciones }: { v: VentaCruce; periodo: string; acciones: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-2 text-[12px]">
      {v.detalle.length === 0 ? (
        <p className="m-0 text-muted">
          {v.estado === "sin_statement"
            ? "No statement from this carrier has been uploaded for that month or later. When it is uploaded, this policy is matched by itself."
            : v.estado === "no_llego"
              ? "The carrier's statements for that month are uploaded and this policy number is not in them. Ask the carrier, or check the number in her Excel."
              : "No statement lines yet."}
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[520px] border-collapse">
            <thead>
              <tr className="text-muted">
                <th className="py-1 pr-3 text-left font-medium">Statement</th>
                <th className="py-1 pr-3 text-left font-medium">Carrier</th>
                <th className="py-1 pr-3 text-left font-medium">Transaction</th>
                <th className="py-1 pr-3 text-right font-medium">Premium</th>
                <th className="py-1 pr-3 text-right font-medium">Commission</th>
                <th className="py-1 text-left font-medium">Paid to her in</th>
              </tr>
            </thead>
            <tbody>
              {v.detalle.map((l) => {
                const mesPago = (l.mesPago ?? "").slice(0, 7);
                return (
                  <tr key={l.lineaId} className={clsx("border-t border-border", mesPago === periodo && "bg-brand-tint/40")}>
                    <td className="py-1 pr-3">{etiquetaPeriodo(l.periodo) ?? fmtFecha(l.mes)}</td>
                    <td className="py-1 pr-3 text-muted">{l.compania ?? "—"}</td>
                    <td className="py-1 pr-3">
                      {TIPOS[l.tipo] ?? l.tipo}
                      {l.codigo && l.codigo !== l.tipo && <span className="text-muted"> · {l.codigo}</span>}
                    </td>
                    <td className={clsx("py-1 pr-3 text-right tabular-nums", l.primaCruce < 0 && "text-bad-fg")}>
                      {money(l.primaCruce)}
                      {l.estimada && (
                        <span
                          className="ml-1 text-muted"
                          title={`The carrier wrote ${money(l.prima)} (the earned premium). The premium taken back is estimated from the commission.`}
                        >
                          est.
                        </span>
                      )}
                    </td>
                    <td className={clsx("py-1 pr-3 text-right tabular-nums", l.comision < 0 && "text-bad-fg")}>
                      {money(l.comision)}
                    </td>
                    <td className="py-1">{etiquetaPeriodo(mesPago) ?? "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {v.otroAgente && (
        <p className="m-0 text-warn-fg">
          Some of these lines are credited to {v.otroAgente} in the statements. Her Excel says it is hers.
        </p>
      )}
      {v.cerradaNota && <p className="m-0 text-muted">Closed: {v.cerradaNota}</p>}
      {acciones && <div>{acciones}</div>}
    </div>
  );
}

function FilaVenta({
  v,
  periodo,
  abierta,
  onAlternar,
  acciones,
}: {
  v: VentaCruce;
  periodo: string;
  abierta: boolean;
  onAlternar: () => void;
  acciones: React.ReactNode;
}) {
  const cb = chargebacksDelMes(v, periodo);
  const e = ESTADOS[v.estado];
  return (
    <>
      <tr className="cursor-pointer border-b border-border hover:bg-background" onClick={onAlternar}>
        <td className="px-2 py-2 text-muted">{abierta ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</td>
        <td className="whitespace-nowrap px-3 py-2 text-muted">
          {fmtFecha(v.fechaVenta)}
          {v.deMesAnterior && v.mesVenta && (
            <span className="ml-1 text-[11px]">({etiquetaPeriodo(v.mesVenta)?.split(" ")[0].slice(0, 3)})</span>
          )}
        </td>
        <td className="px-3 py-2 font-medium">{v.cliente}</td>
        <td className="px-3 py-2 text-muted">{v.aseguradora ?? v.compania}</td>
        <td className="px-3 py-2 font-mono text-[12px]">{v.numeroPoliza}</td>
        <td className="px-3 py-2 text-right tabular-nums">{v.origen === "decision" ? "—" : money(v.primaReportada)}</td>
        <td className="px-3 py-2 text-right tabular-nums">{money(v.primaNueva + v.primaEndosos)}</td>
        <td className={clsx("px-3 py-2 text-right tabular-nums", v.primaBajas < 0 && "text-bad-fg")}>
          {v.primaBajas ? money(v.primaBajas) : "—"}
          {v.primaEstimada && <span className="ml-1 text-[11px] text-muted">est.</span>}
        </td>
        <td
          className={clsx(
            "px-3 py-2 text-right font-medium tabular-nums",
            v.recibidoEnElMes < 0 ? "text-bad-fg" : v.recibidoEnElMes > 0 ? "text-foreground" : "text-muted",
          )}
        >
          {v.recibidoEnElMes ? money(v.recibidoEnElMes) : "—"}
          {cb < 0 && v.recibidoEnElMes >= 0 && <div className="text-[11px] text-bad-fg">incl. {money(cb)}</div>}
        </td>
        <td className="px-3 py-2 text-right tabular-nums text-warn-fg">
          {v.pendiente > 0 && ["parcial", "no_llego", "sin_statement"].includes(v.estado) ? money(v.pendiente) : "—"}
        </td>
        <td className="px-3 py-2">
          <span title={e.ayuda}>
            <Badge tone={e.tone}>{e.label}</Badge>
          </span>
          {v.otroAgente && (
            <span className="ml-1" title={`Also credited to ${v.otroAgente}`}>
              <Badge tone="warn">2 agents</Badge>
            </span>
          )}
        </td>
      </tr>
      {abierta && (
        <tr className="border-b border-border bg-background/60">
          <td />
          <td colSpan={10} className="px-3 py-3">
            <Detalle v={v} periodo={periodo} acciones={acciones} />
          </td>
        </tr>
      )}
    </>
  );
}

function TarjetaVenta({
  v,
  periodo,
  abierta,
  onAlternar,
  acciones,
}: {
  v: VentaCruce;
  periodo: string;
  abierta: boolean;
  onAlternar: () => void;
  acciones: React.ReactNode;
}) {
  const e = ESTADOS[v.estado];
  const abiertaPlata = v.pendiente > 0 && ["parcial", "no_llego", "sin_statement"].includes(v.estado);
  return (
    <div className="px-4 py-3">
      <button type="button" onClick={onAlternar} className="flex w-full flex-col gap-1.5 text-left">
        <div className="flex items-start justify-between gap-2">
          <span className="text-[14px] font-medium leading-snug text-foreground">{v.cliente}</span>
          <Badge tone={e.tone}>{e.label}</Badge>
        </div>
        <div className="text-[12px] text-muted">
          {v.aseguradora ?? v.compania} · <span className="font-mono">{v.numeroPoliza}</span> · {fmtFecha(v.fechaVenta)}
        </div>
        <div className="grid grid-cols-3 gap-2 text-[12px]">
          <div>
            <div className="text-muted">Reported</div>
            <div className="tabular-nums">{v.origen === "decision" ? "—" : money(v.primaReportada)}</div>
          </div>
          <div>
            <div className="text-muted">Arrived</div>
            <div className="tabular-nums">{money(v.primaRecibida)}</div>
          </div>
          <div>
            <div className="text-muted">This month</div>
            <div className={clsx("font-medium tabular-nums", v.recibidoEnElMes < 0 && "text-bad-fg")}>
              {v.recibidoEnElMes ? money(v.recibidoEnElMes) : "—"}
            </div>
          </div>
        </div>
        {abiertaPlata && <div className="text-[12px] text-warn-fg">Still to arrive: {money(v.pendiente)}</div>}
        {v.otroAgente && <div className="text-[12px] text-warn-fg">Also credited to {v.otroAgente}</div>}
        <div className="flex items-center gap-1 text-[12px] text-brand">
          {abierta ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          {abierta ? "Hide detail" : `See the ${v.nLineas} statement line${v.nLineas === 1 ? "" : "s"}`}
        </div>
      </button>
      {abierta && (
        <div className="mt-2 rounded-lg bg-background p-3">
          <Detalle v={v} periodo={periodo} acciones={acciones} />
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Lo que el Book le acredita y no está en su Excel
// ---------------------------------------------------------------------------
//
// Arturo sobre Nadira: "las que ella vendió son todas las de este Excel" (lo demás es de cuando
// hacía renovaciones) y, en el mismo día, "el chargeback es de ella". Las dos cosas son ciertas:
// una cancelación de una póliza que vendió en agosto no está en el Excel de noviembre, y aun así
// se le descuenta. Por eso nada de acá cuenta solo — él decide con un clic, y la decisión queda.

function FueraDelExcel({
  agenteId,
  agente,
  periodo,
  lineas,
  decisiones,
  onCambio,
  onError,
}: {
  agenteId: string;
  agente: string;
  periodo: string;
  lineas: LineaFuera[];
  decisiones: DecisionPoliza[];
  onCambio: () => Promise<void>;
  onError: (e: string | null) => void;
}) {
  const [cat, setCat] = useState<CategoriaFuera | "todas">("todas");
  const [marcadas, setMarcadas] = useState<Set<string>>(new Set());
  const [guardando, setGuardando] = useState(false);
  const [verDecisiones, setVerDecisiones] = useState(false);

  const cuenta = useMemo(() => {
    const c: Record<string, number> = { todas: lineas.length };
    for (const l of lineas) c[l.categoria] = (c[l.categoria] ?? 0) + 1;
    return c;
  }, [lineas]);

  useEffect(() => {
    setMarcadas(new Set());
    setCat((c) => (c === "todas" && lineas.some((l) => l.categoria === "baja") ? "baja" : c));
  }, [lineas]);

  const visibles = cat === "todas" ? lineas : lineas.filter((l) => l.categoria === cat);
  // La regla de Arturo es sobre lo que SE LE PAGÓ: el botón de un clic toma sólo las bajas de
  // pólizas que ya le entraron como negocio nuevo. Las otras (nunca cobró nada por ellas) quedan
  // para decidir una por una — descontárselas sería quitarle algo que nunca le dieron.
  const bajas = lineas.filter((l) => l.categoria === "baja" && l.pagadaAntes);
  const totalBajas = bajas.reduce((t, l) => t + l.prima, 0);
  const bajasSinPago = lineas.filter((l) => l.categoria === "baja" && !l.pagadaAntes);

  async function decidir(ids: string[], decision: "suya" | "no_suya") {
    if (ids.length === 0) return;
    setGuardando(true);
    onError(null);
    try {
      await decidirPolizas(agenteId, ids, decision);
      setMarcadas(new Set());
      await onCambio();
    } catch (e) {
      onError(porQue(e, "Could not save the decision."));
    } finally {
      setGuardando(false);
    }
  }

  async function deshacer(numero: string) {
    setGuardando(true);
    try {
      await quitarDecision(agenteId, numero);
      await onCambio();
    } catch (e) {
      onError(porQue(e, "Could not undo it."));
    } finally {
      setGuardando(false);
    }
  }

  function alternar(id: string) {
    setMarcadas((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  }

  if (lineas.length === 0 && decisiones.length === 0) return null;

  return (
    <Card>
      <CardHead
        title={`Credited to ${agente} in ${etiquetaPeriodo(periodo) ?? periodo}, but not in her Excel`}
        subtitle={
          "These do not count until you decide. A chargeback on a policy she was already paid on is hers: one click deducts them all." +
          (bajasSinPago.length > 0
            ? ` ${bajasSinPago.length} chargeback${bajasSinPago.length === 1 ? " is" : "s are"} on policies she was never paid on — those you decide one by one.`
            : "")
        }
        actions={
          bajas.length > 0 ? (
            <Button variant="danger" onClick={() => void decidir(bajas.map((l) => l.lineaId), "suya")} disabled={guardando}>
              Deduct the {bajas.length} chargeback{bajas.length === 1 ? "" : "s"} on policies she was paid on ({money(totalBajas)})
            </Button>
          ) : undefined
        }
      />
      {lineas.length > 0 && (
        <>
          <div className="flex flex-wrap items-center gap-2 border-b border-border p-3">
            <Chip active={cat === "todas"} onClick={() => setCat("todas")}>
              All ({cuenta.todas})
            </Chip>
            {(Object.keys(CATEGORIAS) as CategoriaFuera[])
              .filter((c) => (cuenta[c] ?? 0) > 0)
              .map((c) => (
                <Chip key={c} active={cat === c} onClick={() => setCat(c)}>
                  {CATEGORIAS[c].label} ({cuenta[c]})
                </Chip>
              ))}
          </div>
          {marcadas.size > 0 && (
            <div className="flex flex-wrap items-center gap-2 border-b border-border bg-brand-tint/40 px-4 py-2.5">
              <span className="text-[13px] font-medium">{marcadas.size} ticked</span>
              <Button size="sm" variant="primary" onClick={() => void decidir([...marcadas], "suya")} disabled={guardando}>
                Hers — count it
              </Button>
              <Button size="sm" onClick={() => void decidir([...marcadas], "no_suya")} disabled={guardando}>
                Not hers
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setMarcadas(new Set())}>
                Untick
              </Button>
            </div>
          )}
          <div className="flex flex-col divide-y divide-border">
            <label className="flex items-center gap-3 bg-background px-4 py-2 text-[12px] text-muted">
              <input
                type="checkbox"
                checked={visibles.length > 0 && visibles.every((l) => marcadas.has(l.lineaId))}
                onChange={(e) =>
                  setMarcadas(e.target.checked ? new Set(visibles.map((l) => l.lineaId)) : new Set())
                }
              />
              Tick all {visibles.length}
            </label>
            {visibles.map((l) => (
              <label key={l.lineaId} className="flex cursor-pointer items-start gap-3 px-4 py-2.5 text-[13px] hover:bg-background">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={marcadas.has(l.lineaId)}
                  onChange={() => alternar(l.lineaId)}
                />
                <div className="flex min-w-0 flex-1 flex-col gap-0.5 sm:flex-row sm:items-center sm:gap-4">
                  <div className="min-w-0 sm:w-64">
                    <div className="truncate font-medium">{l.cliente ?? "(no name)"}</div>
                    <div className="text-[12px] text-muted">
                      {l.compania ?? "—"} · <span className="font-mono">{l.numeroPoliza ?? "—"}</span>
                    </div>
                  </div>
                  <div className="text-[12px] text-muted sm:w-40">
                    {TIPOS[l.tipo] ?? l.tipo}
                    {l.codigo && l.codigo !== l.tipo ? ` · ${l.codigo}` : ""}
                  </div>
                  <div className="flex items-center gap-3 sm:ml-auto">
                    <span className={clsx("tabular-nums", l.prima < 0 && "text-bad-fg")}>{money(l.prima)}</span>
                    <span className="text-[12px] text-muted tabular-nums">com. {money(l.comision)}</span>
                    <Badge tone={CATEGORIAS[l.categoria].tone}>{CATEGORIAS[l.categoria].label}</Badge>
                  </div>
                  {l.categoria === "baja" && (
                    <div className="text-[11px] sm:w-44 sm:text-right">
                      {l.pagadaAntes ? (
                        <span className="text-muted" title="New business premium credited to her on this policy before this month">
                          paid to her on {money(l.primaPagada)}
                        </span>
                      ) : (
                        <span className="text-warn-fg" title="She was never credited new business on this policy">
                          never paid to her
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </label>
            ))}
          </div>
        </>
      )}
      {decisiones.length > 0 && (
        <div className="border-t border-border px-4 py-2.5 text-[12px]">
          <button type="button" className="text-brand" onClick={() => setVerDecisiones((x) => !x)}>
            {verDecisiones ? "Hide" : "See"} your decisions ({decisiones.filter((d) => d.decision === "suya").length} hers,{" "}
            {decisiones.filter((d) => d.decision === "no_suya").length} not hers)
          </button>
          {verDecisiones && (
            <ul className="mt-2 flex flex-col divide-y divide-border">
              {decisiones.map((d) => (
                <li key={d.numeroNormalizado} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                  <span>
                    <Badge tone={d.decision === "suya" ? "info" : "neutral"}>{d.decision === "suya" ? "Hers" : "Not hers"}</Badge>{" "}
                    {d.cliente ?? "—"} · {d.compania ?? "—"} · <span className="font-mono">{d.numeroPoliza ?? d.numeroNormalizado}</span>
                  </span>
                  <Button size="sm" variant="ghost" onClick={() => void deshacer(d.numeroNormalizado)} disabled={guardando}>
                    <Undo2 size={13} />
                    Undo
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Card>
  );
}
