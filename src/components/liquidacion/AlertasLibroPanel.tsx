"use client";

import { useEffect, useState } from "react";
import { SidePanel, Badge, Loading } from "@/components/agentes/ui";
import { money, fecha as fmtFecha } from "@/lib/format";
import { getDetalleAlertaDelLibro, type FilaAlertaLibro } from "@/lib/queries/liquidacion";
import { BOM_CSV } from "@/lib/csv";
import { porQue } from "@/lib/errores";

// Las pólizas detrás de la alerta roja del pago.
//
// Arturo: *"me estás dando la alerta pero no me estás diciendo dónde tengo que tocar para
// verlas"*. Tenía razón. Una alerta que dice "hay 9 pólizas mal" y no deja ver cuáles no es una
// alerta, es una preocupación.
//
// Para los duplicados las dos mitades del par van juntas, una debajo de la otra, con la que
// tiene la comisión marcada. Así se lee de corrido: ésta es la que vale, ésta es la copia, y
// esto es lo que cada una tiene que la otra no.

const TITULOS: Record<string, { titulo: string; ayuda: string }> = {
  poliza_duplicada: {
    titulo: "Policy numbers loaded twice",
    ayuda:
      "En cada caso una cobró en un statement y la otra no. Puede ser la misma póliza escrita de dos maneras —Kemper compró Infinity, así que la misma póliza llega como Infinity desde el Book y como Kemper desde el statement— o pueden ser dos pólizas distintas del mismo cliente, porque un cliente puede tener una póliza con una compañía y después otra con otra. Mirá la columna Cobró: el statement dice cuál puso la plata. La decisión es tuya; el sistema no borra nada.",
  },
  linea_vs_book: {
    titulo: "Commission paid to an agent who is no longer the one on the Book",
    ayuda:
      "Se subió una versión nueva del Book después de conciliar el statement y esas pólizas cambiaron de dueño. La comisión no se movió sola, a propósito: una subida del Book no puede repagarle a nadie en silencio. Cada caso va en dos renglones — arriba dónde está hoy la comisión, abajo lo que dice el Book ahora. Y no es sólo quién cobra: si las dos personas están en oficinas distintas, también cambia el royalty.",
  },
  oficina_cruzada: {
    titulo: "The policy's office is not the agent's office",
    ayuda:
      "Pasa cuando un agente cambia de oficina y sus pólizas viejas se quedan con la anterior. O la póliza ya no es suya, o la oficina quedó vieja — las dos cosas hay que decidirlas a mano, porque de acá sale el royalty.",
  },
  poliza_sin_dueno: {
    titulo: "Policies with no agent or no office",
    ayuda: "Una póliza sin agente no se le paga a nadie, y una sin oficina no entra en el royalty de ninguna.",
  },
};

export default function AlertasLibroPanel({ tipo, onClose }: { tipo: string; onClose: () => void }) {
  const [filas, setFilas] = useState<FilaAlertaLibro[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let vivo = true;
    setFilas(null);
    getDetalleAlertaDelLibro(tipo)
      .then((f) => { if (vivo) setFilas(f); })
      .catch((e) => { if (vivo) setError(porQue(e, "Could not load the detail.")); });
    return () => { vivo = false; };
  }, [tipo]);

  const meta = TITULOS[tipo] ?? { titulo: "Review the Book", ayuda: "" };

  // Agrupadas por número de póliza (o por agente, en el caso de la oficina cruzada), para que
  // las dos mitades del par queden pegadas.
  const grupos: { clave: string; filas: FilaAlertaLibro[] }[] = [];
  for (const f of filas ?? []) {
    const ultimo = grupos[grupos.length - 1];
    if (ultimo && ultimo.clave === f.clave) ultimo.filas.push(f);
    else grupos.push({ clave: f.clave, filas: [f] });
  }

  function exportar() {
    const header = ["Key", "Carrier", "Group", "Source", "Client", "Line of business", "Effective date", "Premium", "Lines", "Commission", "Collected", "Agent", "Office", "Paid on any statement"];
    const cuerpo = (filas ?? []).map((f) =>
      [f.clave, f.compania, f.grupo, f.origen, f.cliente, f.ramo, f.fechaVigencia ?? "", f.prima ?? "",
       f.lineas, f.comision.toFixed(2), f.cobro, f.agente, f.oficina, f.seQueda === true ? "Yes" : f.seQueda === false ? "No" : ""]
        .map((c) => `"${String(c).replace(/"/g, '""')}"`).join(",")
    );
    const csv = [header.join(","), ...cuerpo].join("\n");
    const url = URL.createObjectURL(new Blob([BOM_CSV + csv], { type: "text/csv;charset=utf-8;" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `revisar-book-${tipo}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <SidePanel open onClose={onClose} title={meta.titulo} subtitle="What needs reviewing in the Book" width="1100px">
      {error && <div className="mb-3 rounded-lg bg-bad-bg px-3 py-2 text-[13px] text-bad-fg">{error}</div>}
      {!error && filas === null && <Loading />}
      {filas !== null && (
        <div className="flex min-w-0 flex-col gap-4">
          {meta.ayuda && (
            <p className="rounded-xl border border-border bg-background/50 px-4 py-3 text-[12px] leading-relaxed text-muted">
              {meta.ayuda}
            </p>
          )}

          <div className="flex items-center justify-between flex-wrap gap-3">
            <div className="text-[13px] text-muted">
              {grupos.length} caso{grupos.length === 1 ? "" : "s"} · {filas.length} fila
              {filas.length === 1 ? "" : "s"} en el Book
            </div>
            <button
              type="button"
              onClick={exportar}
              disabled={filas.length === 0}
              className="h-8 rounded-lg border border-border bg-surface px-2.5 text-xs font-medium hover:bg-background disabled:opacity-40"
            >
              Exportar a CSV
            </button>
          </div>

          {grupos.length === 0 ? (
            <div className="py-8 text-center text-[13px] text-muted">Nothing to review here.</div>
          ) : (
            <div className="flex min-w-0 flex-col gap-3">
              {grupos.map((g) => (
                <div key={g.clave} className="min-w-0 overflow-hidden rounded-xl border border-border">
                  {/* Agente y oficina van en el encabezado y no en cada fila: son los mismos
                      en las dos mitades del par, asi que repetirlos era ruido -- y dos columnas
                      de ancho que hacian que la tabla no entrara en el panel. */}
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-b border-border bg-background/60 px-4 py-2">
                    <span className="text-[13px] font-medium tabular-nums">{g.clave}</span>
                    <span className="text-[11px] text-muted">
                      {g.filas[0]?.agente} · {g.filas[0]?.oficina}
                    </span>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full table-auto text-[12.5px]">
                      <thead>
                        <tr className="text-left text-muted">
                          <th className="px-3 py-1.5 font-medium">Carrier</th>
                          <th className="px-3 py-1.5 font-medium">Came from</th>
                          <th className="px-3 py-1.5 font-medium">Client</th>
                          <th className="px-3 py-1.5 font-medium">Line of business</th>
                          <th className="px-3 py-1.5 font-medium">Effective date</th>
                          <th className="px-3 py-1.5 font-medium text-right">Premium</th>
                          <th className="px-3 py-1.5 font-medium text-right">Commission</th>
                          <th className="px-3 py-1.5 font-medium">Collected</th>
                        </tr>
                      </thead>
                      <tbody>
                        {g.filas.map((f) => (
                          <tr
                            key={f.polizaId}
                            className={f.seQueda === false ? "border-t border-border text-muted" : "border-t border-border"}
                          >
                            <td className="px-3 py-2">
                              <span className="inline-flex items-center gap-1.5">
                                {f.compania}
                                {/* Marcar cuál se queda es lo que convierte la lista en algo
                                    accionable: sin eso hay que contar líneas de comisión a ojo
                                    para saber cuál de las dos es la buena. */}
                                {/* El sello dice lo que el sistema sabe, y eso cambia según la
                                    alerta: en los duplicados lo que decide es cuál cobró, y en
                                    la deriva del Book lo que decide es dónde está la plata hoy
                                    contra lo que dice el padrón ahora. */}
                                {tipo === "linea_vs_book" ? (
                                  <>
                                    {f.seQueda === true && <Badge tone="ok">the commission is here</Badge>}
                                    {f.seQueda === false && <Badge tone="warn">the Book says this</Badge>}
                                  </>
                                ) : (
                                  <>
                                    {f.seQueda === true && <Badge tone="ok">paid</Badge>}
                                    {f.seQueda === false && <Badge tone="neutral">never paid</Badge>}
                                  </>
                                )}
                              </span>
                            </td>
                            <td className="px-3 py-2 text-muted">
                              {f.origen === "import" ? "the Book" : f.origen === "alta_manual" ? "carga a mano" : f.origen}
                            </td>
                            <td className="px-3 py-2 break-words">{f.cliente}</td>
                            <td className="px-3 py-2 text-muted">{f.ramo}</td>
                            <td className="px-3 py-2 tabular-nums whitespace-nowrap">
                              {f.fechaVigencia ? (
                                fmtFecha(f.fechaVigencia)
                              ) : (
                                <span className="text-warn-fg">no date</span>
                              )}
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums">
                              {f.prima == null ? "—" : money(f.prima)}
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums">
                              {f.lineas === 0 ? (
                                <span className="text-muted">—</span>
                              ) : (
                                <>
                                  {money(f.comision)}{" "}
                                  <span className="text-[11px] text-muted">
                                    ({f.lineas} lín.)
                                  </span>
                                </>
                              )}
                            </td>
                            {/* El dato que decide. Lo demás ayuda a entender, pero quién puso la
                                plata lo dice el statement y nada más. */}
                            <td className="px-3 py-2 text-[11px]">
                              {f.lineas === 0 ? (
                                <span className="text-muted">did not pay</span>
                              ) : (
                                <span className="text-ok-fg">{f.cobro}</span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </SidePanel>
  );
}
