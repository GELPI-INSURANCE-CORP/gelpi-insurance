"use client";

import { useCallback, useEffect, useState } from "react";
import { SidePanel, Badge, Loading, Button } from "@/components/agentes/ui";
import { money, fecha as fmtFecha } from "@/lib/format";
import {
  getDetalleAlertaDelLibro,
  unirPolizas,
  descartarAlerta,
  resolverLineaVsBook,
  type FilaAlertaLibro,
} from "@/lib/queries/liquidacion";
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
    titulo: "Same policy number under two different carriers",
    ayuda:
      "La misma póliza bajo Kemper y una de sus compañías suscriptoras (Response, Response Worldwide, Warner, Infinity) o bajo National General y Direct General ya no aparece acá: el sistema sabe que es una sola póliza y las une solo. Lo que queda es el mismo número en dos compañías que no tienen nada que ver — casi siempre un número mal tecleado en el Book. No cambia el pago de nadie. Si son dos pólizas distintas de verdad, marcalo y no vuelve a salir.",
  },
  linea_vs_book: {
    titulo: "Commission paid to an agent the Book does not show",
    ayuda:
      "La comisión de estas líneas está a nombre de un agente y el Book dice otro. La comisión no se mueve sola, a propósito: una subida del Book no puede repagarle a nadie en silencio. Decidís vos: pagarla como dice el Book, o dejarla donde está porque el Book es el que está mal. Si los dos agentes están en oficinas distintas, también cambia el royalty. Cuando el Book dice el código de la agencia (ARTURO GELPI) no sale acá: la casa no le gana a la agente que vendió.",
  },
  oficina_cruzada: {
    titulo: "The policy's office is not the agent's office",
    ayuda:
      "Pasa cuando un agente cambia de oficina y sus pólizas viejas se quedan con la anterior. O la póliza ya no es suya, o la oficina quedó vieja — las dos cosas hay que decidirlas a mano, porque de acá sale el royalty.",
  },
  poliza_sin_dueno: {
    titulo: "Policies with commission but no agent or office",
    ayuda: "Sólo las que tienen comisión encima: una póliza del Book sin agente que nunca cobró nada no le quita plata a nadie. Éstas sí — sin agente no se le paga a nadie, y sin oficina no entran en el royalty de ninguna. Se asignan en Conciliación.",
  },
};

export default function AlertasLibroPanel({
  tipo,
  onClose,
  onCambio,
}: {
  tipo: string;
  onClose: () => void;
  // Resolver un caso puede mover comisión de un agente a otro: la pantalla de atrás recarga.
  onCambio?: () => void;
}) {
  const [filas, setFilas] = useState<FilaAlertaLibro[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [aviso, setAviso] = useState<string | null>(null);
  const [guardando, setGuardando] = useState(false);

  const cargar = useCallback(() => {
    setFilas(null);
    return getDetalleAlertaDelLibro(tipo)
      .then(setFilas)
      .catch((e) => setError(porQue(e, "Could not load the detail.")));
  }, [tipo]);

  useEffect(() => {
    void cargar();
  }, [cargar]);

  // Cada salida es una decisión de Arturo y queda en auditoria. Después se recarga la lista: el
  // caso resuelto desaparece, que es la prueba de que se guardó.
  async function decidir(fn: () => Promise<void>, hecho: string) {
    setGuardando(true);
    setError(null);
    setAviso(null);
    try {
      await fn();
      setAviso(hecho);
      await cargar();
      onCambio?.();
    } catch (e) {
      setError(porQue(e, "Could not save."));
    } finally {
      setGuardando(false);
    }
  }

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
      {aviso && <div className="mb-3 rounded-lg bg-ok-bg px-3 py-2 text-[13px] text-ok-fg">{aviso}</div>}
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
                  <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-border bg-background/60 px-4 py-2">
                    <span className="text-[13px] font-medium tabular-nums">{g.clave}</span>
                    {tipo === "linea_vs_book" ? (
                      <span className="text-[11px] text-muted">
                        Commission is with <strong className="text-foreground">{g.filas[0]?.agente}</strong> · the Book says{" "}
                        <strong className="text-foreground">{g.filas[0]?.agenteBook}</strong>
                      </span>
                    ) : (
                      <span className="text-[11px] text-muted">
                        {g.filas[0]?.agente} · {g.filas[0]?.oficina}
                      </span>
                    )}
                    <AccionesDelCaso
                      tipo={tipo}
                      filas={g.filas}
                      guardando={guardando}
                      decidir={decidir}
                    />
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

// Los botones de cada caso. Sólo se ofrece lo que se puede hacer de verdad con ese caso.
function AccionesDelCaso({
  tipo,
  filas,
  guardando,
  decidir,
}: {
  tipo: string;
  filas: FilaAlertaLibro[];
  guardando: boolean;
  decidir: (fn: () => Promise<void>, hecho: string) => Promise<void>;
}) {
  if (tipo === "linea_vs_book") {
    const ids = filas.map((f) => f.lineaId).filter((x): x is string => Boolean(x));
    if (ids.length === 0) return null;
    const ahora = (filas[0]?.agente ?? "").replace(/\s*\(.*\)$/, "");
    const book = (filas[0]?.agenteBook ?? "").replace(/\s*\(.*\)$/, "");
    const total = filas.reduce((t, f) => t + f.comision, 0);
    return (
      <div className="flex flex-wrap gap-1.5">
        <Button
          size="sm"
          variant="primary"
          disabled={guardando}
          title={`Move ${money(total)} of commission to ${book}, as the Book says`}
          onClick={() =>
            decidir(
              async () => { for (const id of ids) await resolverLineaVsBook(id, true); },
              `${money(total)} moved to ${book}.`,
            )
          }
        >
          Pay {book}
        </Button>
        <Button
          size="sm"
          variant="secondary"
          disabled={guardando}
          title={`Leave it with ${ahora}: the Book is the one that is wrong`}
          onClick={() =>
            decidir(
              async () => { for (const id of ids) await resolverLineaVsBook(id, false); },
              `Kept with ${ahora}. It will not be flagged again.`,
            )
          }
        >
          Keep {ahora}
        </Button>
      </div>
    );
  }
  if (tipo === "poliza_duplicada") {
    const clave = filas[0]?.clave ?? "";
    const grupos = new Set(filas.map((f) => f.grupo));
    const queda = filas.find((f) => f.seQueda) ?? filas[0];
    const otras = filas.filter((f) => f.polizaId !== queda?.polizaId);
    return (
      <div className="flex flex-wrap gap-1.5">
        {grupos.size === 1 && queda && (
          <Button
            size="sm"
            variant="primary"
            disabled={guardando}
            title="Same carrier group: keep one row and move everything to it"
            onClick={() =>
              decidir(
                async () => { for (const o of otras) await unirPolizas(queda.polizaId, o.polizaId); },
                `${clave}: merged into one policy.`,
              )
            }
          >
            Same policy — merge
          </Button>
        )}
        <Button
          size="sm"
          variant="secondary"
          disabled={guardando}
          title="They are two different policies. Stop flagging this number."
          onClick={() =>
            decidir(() => descartarAlerta("poliza_duplicada", clave), `${clave}: will not be flagged again.`)
          }
        >
          Different policies — OK
        </Button>
      </div>
    );
  }
  return null;
}
