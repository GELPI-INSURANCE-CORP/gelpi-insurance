"use client";

import { Suspense, useEffect, useMemo, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { ArrowLeft, Printer } from "lucide-react";
import { Banner, Button, Loading } from "@/components/agentes/ui";
import { money } from "@/lib/format";
import { porQue } from "@/lib/errores";
import {
  getCruceAgente,
  listAgentesCruce,
  resumirCruce,
  type AgenteCruce,
  type EstadoVenta,
  type VentaCruce,
} from "@/lib/queries/cruce";

// El papel que se le manda a la agente cada mes: cuántas pólizas vendió, cuánto pagaron de
// verdad las compañías, cuánto le cancelaron y cuánto cobra.
//
// Arturo, 18 de diciembre de 2026, con el "Compensation Statement" de QQ en la mano: "créame un
// PDF que pueda enviarle diciéndole la cantidad de pólizas pagadas y cuánto se vendió de premium,
// algo así como este PDF, me gusta eso". La diferencia con el de QQ es la que importa: QQ le paga
// el 1% de lo que ELLA reportó (Nadira, noviembre: $90,448.48 → $904.48). Este le paga el 1% de lo
// que la compañía PAGÓ, menos lo que le cancelaron. Por eso trae además lo que todavía no llegó:
// para que sepa que no se perdió, que se le paga el mes en que la compañía lo pague.
//
// Va siempre en inglés, igual que el de las oficinas (ver estado-cuenta): es un documento que sale
// de la agencia, no una pantalla del sistema. Se imprime con el navegador por la misma razón que
// aquel — en el teléfono, Imprimir → Guardar como PDF → compartir por WhatsApp.

const MESES_EN = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

const ESTADO_PAPEL: Record<EstadoVenta, string> = {
  completa: "Paid",
  parcial: "Partly paid",
  no_llego: "Not paid yet",
  sin_statement: "Not paid yet",
  cancelada: "Cancelled",
  cerrada: "Closed",
  agregada: "Adjustment",
};

const TIPO_PAPEL: Record<string, string> = {
  nueva: "New business",
  endoso: "Endorsement",
  cancelacion: "Cancellation",
  ajuste: "Adjustment",
  otro: "Other",
};

function etiquetaMes(periodo: string): string {
  const [a, m] = periodo.split("-").map(Number);
  return `${MESES_EN[m - 1] ?? periodo} ${a}`;
}

function fechaCorta(d: string | null): string {
  if (!d) return "—";
  const [a, m, dia] = d.slice(0, 10).split("-");
  return `${m}/${dia}/${a}`;
}

export default function EstadoAgentePage() {
  return (
    <Suspense fallback={<Loading />}>
      <Contenido />
    </Suspense>
  );
}

function Contenido() {
  const params = useSearchParams();
  const agenteId = params.get("agente") ?? "";
  const periodo = /^\d{4}-\d{2}$/.test(params.get("mes") ?? "") ? (params.get("mes") as string) : "";

  const [agente, setAgente] = useState<AgenteCruce | null>(null);
  const [ventas, setVentas] = useState<VentaCruce[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!agenteId || !periodo) {
      setError("Open this statement from Agent sales: it needs the agent and the month.");
      return;
    }
    let vivo = true;
    Promise.all([listAgentesCruce(), getCruceAgente(agenteId, periodo)])
      .then(([{ agentes }, v]) => {
        if (!vivo) return;
        setAgente(agentes.find((a) => a.id === agenteId) ?? null);
        setVentas(v);
      })
      .catch((e) => vivo && setError(porQue(e, "Could not build the statement.")));
    return () => {
      vivo = false;
    };
  }, [agenteId, periodo]);

  const r = useMemo(
    () => (ventas && agente ? resumirCruce(ventas, periodo, agente.pct) : null),
    [ventas, agente, periodo],
  );

  // Las ventas del mes, agrupadas por compañía como el de QQ.
  const grupos = useMemo(() => {
    const delMes = (ventas ?? []).filter((v) => v.origen === "excel" && v.mesVenta === periodo);
    const m = new Map<string, VentaCruce[]>();
    for (const v of delMes) {
      const k = (v.aseguradora ?? v.compania).toUpperCase();
      m.set(k, [...(m.get(k) ?? []), v]);
    }
    return [...m.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([cia, vs]) => ({
        cia,
        ventas: vs.sort((a, b) => (a.fechaVenta ?? "").localeCompare(b.fechaVenta ?? "")),
      }));
  }, [ventas, periodo]);

  // Lo que se movió este mes sobre pólizas de meses anteriores: cancelaciones (las de ella, se le
  // descuentan) y pagos que llegaron tarde. Una línea por movimiento, no por póliza, para que se
  // vea qué fue cada cosa.
  const ajustes = useMemo(() => {
    const out: { v: VentaCruce; tipo: string; codigo: string | null; prima: number; estimada: boolean }[] = [];
    for (const v of ventas ?? []) {
      if (v.origen === "excel" && v.mesVenta === periodo) continue;
      for (const l of v.detalle) {
        if ((l.mesPago ?? "").slice(0, 7) !== periodo || l.primaCruce === 0) continue;
        out.push({ v, tipo: l.tipo, codigo: l.codigo, prima: l.primaCruce, estimada: l.estimada });
      }
    }
    return out.sort((a, b) => a.prima - b.prima);
  }, [ventas, periodo]);

  const pendientes = useMemo(
    () =>
      (ventas ?? [])
        .filter((v) => v.origen === "excel" && ["parcial", "no_llego", "sin_statement"].includes(v.estado) && v.pendiente > 0)
        .sort((a, b) => (a.fechaVenta ?? "").localeCompare(b.fechaVenta ?? "")),
    [ventas],
  );

  const totalVentasMes = grupos.reduce((t, g) => t + g.ventas.reduce((s, v) => s + v.recibidoEnElMes, 0), 0);
  const totalAjustes = ajustes.reduce((t, a) => t + a.prima, 0);

  const th = "pb-2 text-[10px] font-semibold uppercase tracking-[0.12em] text-muted";

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Link
          href={agenteId && periodo ? `/comisiones/cruce/?agente=${agenteId}&mes=${periodo}` : "/comisiones/cruce/"}
          className="inline-flex items-center gap-1.5 text-[13px] text-muted hover:text-foreground"
        >
          <ArrowLeft size={15} />
          Back to Agent sales
        </Link>
        <Button variant="primary" onClick={() => window.print()} disabled={!r}>
          <Printer className="h-3.5 w-3.5" />
          Print or save PDF
        </Button>
      </div>

      {error && <Banner tone="bad">{error}</Banner>}
      {!error && !r && <Loading />}

      {r && agente && (
        <div
          data-imprimible
          className="mx-auto w-full max-w-[880px] rounded-2xl border border-border bg-surface px-5 py-8 shadow-sm sm:px-12 sm:py-10 print:max-w-none print:rounded-none print:border-0 print:px-0 print:py-0 print:shadow-none"
        >
          <header className="flex flex-wrap items-center justify-between gap-4 border-b border-border pb-5 print:pb-3">
            <Image
              src={`${process.env.NEXT_PUBLIC_BASE_PATH ?? ""}/logo-gelpi-oficial.webp`}
              alt="Gelpi Insurance"
              width={2000}
              height={699}
              className="h-10 w-auto print:h-8"
            />
            <div className="text-right">
              <p className="text-[11px] font-semibold uppercase tracking-[0.24em] text-brand-dark">Compensation Statement</p>
              <p className="mt-1 text-[10px] text-muted">GELPI INSURANCE CORP · 10745 SW 104th St · Miami, FL 33176</p>
            </div>
          </header>

          <div className="mt-6 flex flex-wrap items-start justify-between gap-6 print:mt-3">
            <div>
              <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-muted">Agent</p>
              <h1 className="mt-1 text-[24px] font-semibold leading-tight tracking-tight text-foreground">{agente.nombre}</h1>
            </div>
            <div className="text-right">
              <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-muted">Production month</p>
              <p className="mt-1 text-[24px] font-medium leading-tight tracking-tight text-foreground">{etiquetaMes(periodo)}</p>
            </div>
          </div>

          <section className="my-7 flex flex-wrap items-center justify-between gap-x-10 gap-y-5 rounded-2xl bg-brand-tint px-6 py-6 print:my-3 print:break-inside-avoid print:bg-transparent print:px-5 print:py-3 print:ring-1 print:ring-brand-dark/25">
            <div>
              <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-muted">Commission this month</p>
              <p className="mt-2 text-[46px] font-semibold leading-none tracking-tight tabular-nums text-brand-dark print:text-[38px]">
                {money(r.aPagar)}
              </p>
            </div>
            <dl className="w-full min-w-[220px] text-[12px] sm:w-auto">
              <div className="flex items-baseline justify-between gap-8 border-b border-brand-dark/10 pb-2">
                <dt className="text-muted">Policies sold</dt>
                <dd className="font-medium tabular-nums text-foreground">{r.vendidas}</dd>
              </div>
              <div className="flex items-baseline justify-between gap-8 border-b border-brand-dark/10 py-2">
                <dt className="text-muted">Policies paid by the carriers</dt>
                <dd className="font-medium tabular-nums text-foreground">{r.pagadas}</dd>
              </div>
              <div className="flex items-baseline justify-between gap-8 pt-2">
                <dt className="text-muted">Premium sold</dt>
                <dd className="whitespace-nowrap font-medium tabular-nums text-foreground">{money(r.primaVendida)}</dd>
              </div>
            </dl>
          </section>

          <div className="grid grid-cols-1 gap-6 sm:grid-cols-2 print:grid-cols-2 print:gap-5">
            <div className="text-[13px] print:break-inside-avoid">
              <p className="border-b border-foreground/70 pb-1.5 text-[11px] font-semibold uppercase tracking-[0.14em] text-foreground">
                Sales summary
              </p>
              <Renglon label="Policies sold (your report)" valor={String(r.vendidas)} />
              <Renglon label="Premium sold (your report)" valor={money(r.primaVendida)} />
              <Renglon label="Policies paid by the carriers" valor={String(r.pagadas)} />
              <Renglon label="Premium still to be paid" valor={money(r.remanente)} />
            </div>
            <div className="text-[13px] print:break-inside-avoid">
              <p className="border-b border-foreground/70 pb-1.5 text-[11px] font-semibold uppercase tracking-[0.14em] text-foreground">
                Compensation summary
              </p>
              <Renglon label="Premium paid by the carriers" valor={money(r.llegoEnElMes)} />
              <Renglon label="Chargebacks (cancellations)" valor={r.chargebacksEnElMes ? `−${money(Math.abs(r.chargebacksEnElMes))}` : money(0)} />
              <Renglon label="Net premium" valor={money(r.netoDelMes)} fuerte />
              <Renglon label="Commission rate" valor={`${r.pct}%`} />
              <div className="flex items-baseline justify-between border-t-2 border-foreground pt-2.5">
                <span className="font-semibold text-foreground">Total commission</span>
                <span className="whitespace-nowrap text-[15px] font-semibold tabular-nums text-foreground">{money(r.aPagar)}</span>
              </div>
            </div>
          </div>

          {/* Pólizas del mes, por compañía. */}
          <h2 className="mb-2 mt-8 text-[11px] font-semibold uppercase tracking-[0.14em] text-foreground print:mt-5">
            Policies sold in {etiquetaMes(periodo)}
          </h2>
          {grupos.map((g) => {
            const reportada = g.ventas.reduce((t, v) => t + v.primaReportada, 0);
            const pagada = g.ventas.reduce((t, v) => t + v.recibidoEnElMes, 0);
            return (
              <div key={g.cia} className="mb-4 overflow-x-auto print:mb-2.5">
                <table className="w-full min-w-[560px] text-[12px]">
                  <thead>
                    <tr className="border-b border-foreground/60 text-left">
                      <th className={th}>Insured</th>
                      <th className={th}>Sold</th>
                      <th className={th}>Policy #</th>
                      <th className={`${th} text-right`}>Premium sold</th>
                      <th className={`${th} text-right`}>Paid by carrier</th>
                      <th className={`${th} pl-3`}>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {g.ventas.map((v) => (
                      <tr key={v.ventaId} className="border-b border-border">
                        <td className="py-1.5 pr-2 text-foreground">{v.cliente}</td>
                        <td className="py-1.5 pr-2 tabular-nums text-muted">{fechaCorta(v.fechaVenta)}</td>
                        <td className="py-1.5 pr-2 font-mono text-[11px] text-muted">{v.numeroPoliza}</td>
                        <td className="py-1.5 text-right tabular-nums text-foreground">{money(v.primaReportada)}</td>
                        <td className={`py-1.5 text-right tabular-nums ${v.recibidoEnElMes < 0 ? "text-bad-fg" : "text-foreground"}`}>
                          {money(v.recibidoEnElMes)}
                        </td>
                        <td className="py-1.5 pl-3 text-muted">{ESTADO_PAPEL[v.estado]}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="border-t border-foreground/70">
                      <td className="pt-2 text-[12px] font-semibold text-foreground" colSpan={3}>
                        {g.cia} <span className="ml-2 font-normal text-muted">· {g.ventas.length} {g.ventas.length === 1 ? "policy" : "policies"}</span>
                      </td>
                      <td className="pt-2 text-right font-semibold tabular-nums text-foreground">{money(reportada)}</td>
                      <td className="pt-2 text-right font-semibold tabular-nums text-foreground">{money(pagada)}</td>
                      <td />
                    </tr>
                  </tfoot>
                </table>
              </div>
            );
          })}

          {ajustes.length > 0 && (
            <>
              <h2 className="mb-1 mt-7 text-[11px] font-semibold uppercase tracking-[0.14em] text-foreground print:mt-4">
                Adjustments on policies from earlier months
              </h2>
              <p className="mb-2 text-[11px] text-muted">
                Cancellations of policies you were already paid on are deducted in the month the carrier takes the money back. Late payments are added.
              </p>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[560px] text-[12px]">
                  <thead>
                    <tr className="border-b border-foreground/60 text-left">
                      <th className={th}>Insured</th>
                      <th className={th}>Carrier</th>
                      <th className={th}>Policy #</th>
                      <th className={th}>Transaction</th>
                      <th className={`${th} text-right`}>Premium</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ajustes.map((a, i) => (
                      <tr key={`${a.v.ventaId}-${i}`} className="border-b border-border">
                        <td className="py-1.5 pr-2 text-foreground">{a.v.cliente}</td>
                        <td className="py-1.5 pr-2 text-muted">{a.v.aseguradora ?? a.v.compania}</td>
                        <td className="py-1.5 pr-2 font-mono text-[11px] text-muted">{a.v.numeroPoliza}</td>
                        <td className="py-1.5 pr-2 text-muted">
                          {TIPO_PAPEL[a.tipo] ?? a.tipo}
                          {a.estimada && " (est.)"}
                        </td>
                        <td className={`py-1.5 text-right tabular-nums ${a.prima < 0 ? "text-bad-fg" : "text-foreground"}`}>
                          {a.prima < 0 ? `−${money(Math.abs(a.prima))}` : money(a.prima)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="border-t border-foreground/70">
                      <td colSpan={4} className="pt-2 font-semibold text-foreground">
                        Total adjustments
                      </td>
                      <td className="pt-2 text-right font-semibold tabular-nums text-foreground">
                        {totalAjustes < 0 ? `−${money(Math.abs(totalAjustes))}` : money(totalAjustes)}
                      </td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            </>
          )}

          {pendientes.length > 0 && (
            <>
              <h2 className="mb-1 mt-7 text-[11px] font-semibold uppercase tracking-[0.14em] text-foreground print:mt-4">
                Still to be paid by the carriers
              </h2>
              <p className="mb-2 text-[11px] text-muted">
                Not lost: you are paid on it in the month the carrier pays it.
              </p>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[560px] text-[12px]">
                  <thead>
                    <tr className="border-b border-foreground/60 text-left">
                      <th className={th}>Insured</th>
                      <th className={th}>Carrier</th>
                      <th className={th}>Sold</th>
                      <th className={`${th} text-right`}>Premium sold</th>
                      <th className={`${th} text-right`}>Paid so far</th>
                      <th className={`${th} text-right`}>Still to come</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pendientes.map((v) => (
                      <tr key={v.ventaId} className="border-b border-border">
                        <td className="py-1.5 pr-2 text-foreground">{v.cliente}</td>
                        <td className="py-1.5 pr-2 text-muted">{v.aseguradora ?? v.compania}</td>
                        <td className="py-1.5 pr-2 tabular-nums text-muted">{fechaCorta(v.fechaVenta)}</td>
                        <td className="py-1.5 text-right tabular-nums text-foreground">{money(v.primaReportada)}</td>
                        <td className="py-1.5 text-right tabular-nums text-foreground">{money(v.primaRecibida)}</td>
                        <td className="py-1.5 text-right tabular-nums text-foreground">{money(v.pendiente)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}

          <div className="mt-7 grid grid-cols-1 gap-4 sm:grid-cols-2 print:mt-4 print:grid-cols-2 print:break-inside-avoid">
            <div className="rounded-lg border border-border px-4 py-3 text-[12px]">
              <p className="border-b border-foreground/60 pb-1.5 font-medium text-foreground">Sales commission worksheet</p>
              <div className="flex justify-between pt-2 text-muted">
                <span>Paid on policies sold this month</span>
                <span className="tabular-nums text-foreground">{money(totalVentasMes)}</span>
              </div>
              <div className="flex justify-between pt-1 text-muted">
                <span>Adjustments from earlier months</span>
                <span className="tabular-nums text-foreground">{money(totalAjustes)}</span>
              </div>
              <div className="mt-1.5 flex justify-between border-t border-border pt-1.5">
                <span className="text-foreground">
                  Net premium {money(r.netoDelMes)} @ {r.pct}%
                </span>
                <span className="font-semibold tabular-nums text-foreground">{money(r.aPagar)}</span>
              </div>
            </div>
            <p className="m-0 self-end text-[10px] leading-relaxed text-muted">
              Paid on the premium the carriers actually paid, not on the premium reported, less the cancellations of policies you sold.
              Questions about a policy: tell us the policy number.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}

function Renglon({ label, valor, fuerte }: { label: string; valor: string; fuerte?: boolean }) {
  return (
    <div className="flex items-baseline justify-between border-b border-border py-2 print:py-[5px]">
      <span className={fuerte ? "font-medium text-foreground" : "text-muted"}>{label}</span>
      <span className={`whitespace-nowrap tabular-nums ${fuerte ? "font-medium" : ""} text-foreground`}>{valor}</span>
    </div>
  );
}
