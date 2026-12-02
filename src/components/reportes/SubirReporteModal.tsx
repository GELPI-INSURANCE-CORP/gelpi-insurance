"use client";

import { useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react";
import { UploadCloud, Search, X, FileText, Loader2, Plus } from "lucide-react";
import clsx from "clsx";
import { Modal, Select } from "@/components/agentes/ui";
import { TIPOS_REPORTE } from "@/lib/format";
import {
  DuplicadoError,
  listAseguradoras,
  uploadReporte,
  enlazarSubida,
  type Aseguradora,
  type TipoReporte,
} from "@/lib/queries/subir";
import { crearAseguradora } from "@/lib/queries/configuracion";
import { porQue } from "@/lib/errores";

// Los tipos que se suben desde acá, en el orden en que hacen falta. El statement de comisiones es
// el de todos los meses y va primero; el resto son casos sueltos. 'actualizacion_abb' no está a
// propósito: el Book se sube desde Book of Business, que es donde se lo mira.
const TIPOS: TipoReporte[] = [
  "comision_aseguradora",
  "produccion",
  "cancelaciones",
  "renovaciones",
  "chargebacks",
  "resumen_anual",
  "bono_contingencia",
  "venta_interna",
  "mvr",
  "cotizaciones",
  "otro",
];

// Para qué sirve cada tipo, en una línea. Los nombres solos no se lo dicen a nadie que no haya
// armado el sistema — "Reporte de ventas (interno)" es el caso claro: nadie sabe qué es sin esto.
const AYUDA: Partial<Record<TipoReporte, string>> = {
  comision_aseguradora: "The statement the carrier sends with what it paid you this month.",
  produccion: "The new policies the carrier recorded for the period.",
  cancelaciones: "Policies canceled or about to cancel, so you can see the chargebacks coming.",
  renovaciones: "Las que vencen o ya renovaron.",
  chargebacks: "Commission the carrier takes back from you for cancellations.",
  resumen_anual: "The year-end summary (1099).",
  bono_contingencia: "El bono anual o de contingencia, para repartirlo entre los agentes.",
  venta_interna:
    "The Excel from your own system with what each agent sold. Used to cross it against the statement and see whether the carrier paid you for everything that was sold. If you do not keep that record separately, you do not need this.",
  mvr:
    "What the carrier charges you for running driving records. Pick which carrier it is: Progressive, United, Kemper and Responsive each send theirs in a different format. It gets crossed against the quotes to find which agent ordered it and charge it to their office.",
  cotizaciones:
    "The QuoteReport from your system, with every quote for the period. It is what identifies who each MVR belongs to, so upload it first. It has no carrier: it carries all of them.",
  otro: "Any other file from the carrier; the AI tries to recognize it on its own.",
};

// El QuoteReport es de la agencia y trae cotizaciones de todas las compañías, así que no se le
// pide una. El MVR sí: cada compañía cobra el suyo y con su tarifa.
const SIN_ASEGURADORA: TipoReporte[] = ["venta_interna", "cotizaciones"];

const MESES = [
  "Enero",
  "Febrero",
  "Marzo",
  "Abril",
  "Mayo",
  "Junio",
  "Julio",
  "Agosto",
  "Septiembre",
  "Octubre",
  "Noviembre",
  "Diciembre",
];

// Un statement siempre llega el mes siguiente al período que cubre (el de agosto se sube en
// septiembre), así que lo que conviene tener preseleccionado es el mes anterior al actual, no el
// actual. En enero el mes anterior es diciembre del año pasado — por eso se arma con Date en vez
// de restar 1 al mes a mano.
function mesAnteriorPorDefecto(): { mes: number; anio: number } {
  const hoy = new Date();
  const d = new Date(hoy.getFullYear(), hoy.getMonth() - 1, 1);
  return { mes: d.getMonth() + 1, anio: d.getFullYear() };
}

// Desde dos años atrás hasta el año que viene, calculado siempre contra la fecha de hoy para no
// tener que volver a esta lista cada enero.
function aniosDisponibles(): number[] {
  const actual = new Date().getFullYear();
  const out: number[] = [];
  for (let a = actual - 2; a <= actual + 1; a++) out.push(a);
  return out;
}

export default function SubirReporteModal({
  open,
  onClose,
  aseguradoras,
  onAseguradorasChange,
  onSubido,
}: {
  open: boolean;
  onClose: () => void;
  aseguradoras: Aseguradora[];
  onAseguradorasChange: (lista: Aseguradora[]) => void;
  onSubido: () => void;
}) {
  const [tipo, setTipo] = useState<TipoReporte>("comision_aseguradora");
  const [aseguradoraId, setAseguradoraId] = useState("");
  const [busqueda, setBusqueda] = useState("");
  const [periodoMes, setPeriodoMes] = useState(() => String(mesAnteriorPorDefecto().mes).padStart(2, "0"));
  const [periodoAnio, setPeriodoAnio] = useState(() => String(mesAnteriorPorDefecto().anio));
  const [archivos, setArchivos] = useState<File[]>([]);
  // Arturo: "no me puedes ponerlo por diferentes lugares, tiene que ser una parte, que sea un
  // clic". Un MVR no se puede identificar sin el QuoteReport -- es el único papel que dice qué
  // agente ordenó cada reporte de manejo -- así que la segunda caja vive acá, en la misma
  // pantalla, y no en otra subida aparte. Por debajo salen dos reportes (para que borrar el MVR
  // no borre las cotizaciones, y para que el mismo QuoteReport sirva también para los MVR de
  // United, Kemper y Responsive sin volver a subirlo), pero eso no se le pide al usuario.
  const [archivoCotiz, setArchivoCotiz] = useState<File | null>(null);
  const [arrastrando, setArrastrando] = useState(false);
  const [arrastrandoCotiz, setArrastrandoCotiz] = useState(false);
  const [subiendo, setSubiendo] = useState(false);
  const [creando, setCreando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputFile = useRef<HTMLInputElement>(null);
  const inputCotiz = useRef<HTMLInputElement>(null);

  // Cada vez que se abre, el formulario arranca limpio. Dejar la compañía del mes pasado elegida es
  // la forma más fácil de subir un statement de United como si fuera de Progressive.
  useEffect(() => {
    if (!open) return;
    setTipo("comision_aseguradora");
    setAseguradoraId("");
    setBusqueda("");
    const def = mesAnteriorPorDefecto();
    setPeriodoMes(String(def.mes).padStart(2, "0"));
    setPeriodoAnio(String(def.anio));
    setArchivos([]);
    setArchivoCotiz(null);
    setError(null);
  }, [open]);

  const pideAseguradora = !SIN_ASEGURADORA.includes(tipo);

  const filtradas = useMemo(() => {
    const t = busqueda.trim().toLowerCase();
    const lista = t ? aseguradoras.filter((a) => a.nombre.toLowerCase().includes(t)) : aseguradoras;
    return lista.slice().sort((a, b) => a.nombre.localeCompare(b.nombre));
  }, [aseguradoras, busqueda]);

  // Solo se ofrece crear cuando lo buscado no existe: si escribe "Progre" y Progressive está en la
  // lista, ofrecerle crear "Progre" es la mejor manera de terminar con la compañía duplicada.
  const nombreNuevo = busqueda.trim();
  const puedeCrear =
    nombreNuevo.length >= 3 && !aseguradoras.some((a) => a.nombre.toLowerCase() === nombreNuevo.toLowerCase());

  async function crear() {
    if (!puedeCrear) return;
    setCreando(true);
    setError(null);
    try {
      await crearAseguradora(nombreNuevo, "");
      const lista = await listAseguradoras();
      onAseguradorasChange(lista);
      const creada = lista.find((a) => a.nombre.toLowerCase() === nombreNuevo.toLowerCase());
      if (creada) {
        setAseguradoraId(creada.id);
        setBusqueda("");
      }
    } catch (err) {
      setError(porQue(err, "Could not create the carrier."));
    } finally {
      setCreando(false);
    }
  }

  function agregar(lista: FileList | null) {
    if (!lista || lista.length === 0) return;
    setArchivos((prev) => [...prev, ...Array.from(lista)]);
    setError(null);
  }

  async function subir() {
    if (archivos.length === 0) {
      setError("Falta el archivo.");
      return;
    }
    if (pideAseguradora && !aseguradoraId) {
      setError("Pick the carrier.");
      return;
    }
    if (!periodoMes || !periodoAnio) {
      setError("The period is missing.");
      return;
    }
    const periodo = `${periodoAnio}-${periodoMes}`;
    setSubiendo(true);
    setError(null);
    const fallados: string[] = [];

    // Las cotizaciones van PRIMERO. El cruce del MVR las necesita ya cargadas para identificar
    // a quién pertenece cada cargo; si entraran después, los MVR se conciliarían sin dueño y
    // habría que reprocesarlos. (El reproceso existe igual, por si el QuoteReport se sube otro
    // día, pero cuando vienen juntos conviene el orden correcto.)
    let cotizId: string | null = null;
    if (archivoCotiz) {
      try {
        const res = await uploadReporte({
          file: archivoCotiz,
          tipo: "cotizaciones",
          aseguradoraId: null,
          periodo,
        });
        cotizId = res.reporteId;
      } catch (err) {
        // Un QuoteReport repetido no es un error: es el mismo archivo del mes, que ya sirve.
        // Cortar acá dejaría el MVR sin subir por algo que no hace falta volver a hacer.
        if (!(err instanceof DuplicadoError)) {
          fallados.push(
            `${archivoCotiz.name}: ${porQue(err, "no se pudo subir")}`
          );
        }
      }
    }

    let primerId: string | null = null;
    for (const file of archivos) {
      try {
        const res = await uploadReporte({
          file,
          tipo,
          aseguradoraId: pideAseguradora ? aseguradoraId : null,
          periodo,
        });
        primerId ??= res.reporteId;
      } catch (err) {
        fallados.push(
          err instanceof DuplicadoError
            ? `${file.name}: you already uploaded this, it is the same file.`
            : `${file.name}: ${porQue(err, "no se pudo subir")}`
        );
      }
    }
    // Arturo subió UNA cosa, así que la lista tiene que mostrarle UNA cosa. El QuoteReport queda
    // colgado del MVR y se dibuja adentro, en vez de aparecer al lado como "No carrier", que
    // no le dice nada a nadie.
    if (cotizId && primerId) await enlazarSubida(cotizId, primerId);

    setSubiendo(false);
    onSubido();
    // Si alguno falló se queda abierto con el detalle: cerrar y mostrar el error atrás deja al
    // usuario sin saber cuál de los archivos no entró.
    if (fallados.length > 0) {
      setError(fallados.join(" · "));
      setArchivos([]);
      setArchivoCotiz(null);
      return;
    }
    onClose();
  }

  const nombreAseguradora = aseguradoras.find((a) => a.id === aseguradoraId)?.nombre ?? "";

  return (
    <Modal open={open} onClose={subiendo ? () => {} : onClose} title="Subir un reporte" width="580px">
      <div className="flex flex-col gap-5">
        <Campo label="Report type">
          <select
            value={tipo}
            onChange={(e) => {
              setTipo(e.target.value as TipoReporte);
              setError(null);
            }}
            className="h-10 w-full rounded-lg border border-border bg-surface px-3 text-[13px] text-foreground outline-none focus:border-brand"
          >
            {TIPOS.map((t) => (
              <option key={t} value={t}>
                {TIPOS_REPORTE[t]}
              </option>
            ))}
          </select>
          {AYUDA[tipo] && <p className="mt-1.5 text-xs leading-relaxed text-muted">{AYUDA[tipo]}</p>}
        </Campo>

        {pideAseguradora && (
          <Campo label="Carrier">
            {aseguradoraId ? (
              <div className="flex h-10 items-center justify-between rounded-lg border border-brand bg-brand-tint/40 px-3">
                <span className="text-[13px] font-medium text-foreground">{nombreAseguradora}</span>
                <button
                  type="button"
                  onClick={() => setAseguradoraId("")}
                  className="text-muted hover:text-foreground"
                  aria-label="Change carrier"
                >
                  <X size={14} />
                </button>
              </div>
            ) : (
              <>
                <div className="relative">
                  <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
                  <input
                    value={busqueda}
                    onChange={(e) => setBusqueda(e.target.value)}
                    placeholder="Search carrier…"
                    autoFocus
                    className="h-10 w-full rounded-lg border border-border bg-surface pl-9 pr-3 text-[13px] text-foreground outline-none placeholder:text-muted focus:border-brand"
                  />
                </div>
                <div className="mt-1.5 max-h-44 overflow-y-auto rounded-lg border border-border">
                  {filtradas.map((a) => (
                    <button
                      key={a.id}
                      type="button"
                      onClick={() => {
                        setAseguradoraId(a.id);
                        setError(null);
                      }}
                      className="flex w-full items-center px-3 py-2 text-left text-[13px] text-foreground hover:bg-brand-tint/50"
                    >
                      {a.nombre}
                    </button>
                  ))}
                  {filtradas.length === 0 && (
                    <p className="px-3 py-2.5 text-xs text-muted">There is no carrier with that name.</p>
                  )}
                </div>
                {puedeCrear && (
                  <button
                    type="button"
                    onClick={crear}
                    disabled={creando}
                    className="mt-1.5 flex items-center gap-1.5 self-start text-xs text-brand hover:underline disabled:opacity-50"
                  >
                    {creando ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />}
                    Add “{nombreNuevo}” as a new carrier
                  </button>
                )}
              </>
            )}
          </Campo>
        )}

        <Campo label="Period">
          <div className="flex gap-2">
            <Select
              value={periodoMes}
              onChange={setPeriodoMes}
              options={MESES.map((nombre, i) => ({ value: String(i + 1).padStart(2, "0"), label: nombre }))}
              className="flex-1"
            />
            <Select
              value={periodoAnio}
              onChange={setPeriodoAnio}
              options={aniosDisponibles().map((a) => ({ value: String(a), label: String(a) }))}
              className="w-28"
            />
          </div>
        </Campo>

        <Campo label={tipo === "mvr" ? "Archivo de MVR" : "Archivo"}>
          <div
            onDragOver={(e: DragEvent<HTMLDivElement>) => {
              e.preventDefault();
              setArrastrando(true);
            }}
            onDragLeave={() => setArrastrando(false)}
            onDrop={(e: DragEvent<HTMLDivElement>) => {
              e.preventDefault();
              setArrastrando(false);
              agregar(e.dataTransfer.files);
            }}
            onClick={() => inputFile.current?.click()}
            className={clsx(
              "flex cursor-pointer flex-col items-center justify-center gap-1.5 rounded-xl border-2 border-dashed px-4 py-7 text-center transition-colors",
              arrastrando ? "border-brand bg-brand-tint/50" : "border-border hover:border-brand/60 hover:bg-background"
            )}
          >
            <UploadCloud size={22} className="text-muted" />
            <span className="text-[13px] text-foreground">Drag the file here or click to pick it</span>
            <span className="text-xs text-muted">PDF · Excel · CSV — the AI reads any of them</span>
          </div>
          <input
            ref={inputFile}
            type="file"
            multiple
            accept=".pdf,.csv,.xlsx,.xls,.png,.jpg,.jpeg"
            className="hidden"
            onChange={(e) => {
              agregar(e.target.files);
              e.target.value = "";
            }}
          />
          {archivos.length > 0 && (
            <ul className="mt-2 flex flex-col gap-1">
              {archivos.map((f, i) => (
                <li
                  key={`${f.name}-${i}`}
                  className="flex items-center gap-2 rounded-lg border border-border bg-background px-3 py-2 text-xs"
                >
                  <FileText size={13} className="flex-shrink-0 text-muted" />
                  <span className="flex-1 truncate text-foreground">{f.name}</span>
                  <span className="flex-shrink-0 text-muted">{(f.size / 1024).toFixed(0)} KB</span>
                  <button
                    type="button"
                    onClick={() => setArchivos((prev) => prev.filter((_, j) => j !== i))}
                    className="flex-shrink-0 text-muted hover:text-foreground"
                    aria-label={`Remove ${f.name}`}
                  >
                    <X size={13} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Campo>

        {/* La segunda caja sale sólo en MVR, porque es el único tipo que no se puede repartir
            solo: el archivo de la compañía trae el nombre del asegurado pero no dice qué agente
            ordenó el reporte. Eso únicamente lo sabe el QuoteReport. Va acá y no en otra subida
            aparte -- un clic, los dos archivos. */}
        {tipo === "mvr" && (
          <Campo label="QuoteReport — only if it changed">
            <div
              onDragOver={(e: DragEvent<HTMLDivElement>) => {
                e.preventDefault();
                setArrastrandoCotiz(true);
              }}
              onDragLeave={() => setArrastrandoCotiz(false)}
              onDrop={(e: DragEvent<HTMLDivElement>) => {
                e.preventDefault();
                setArrastrandoCotiz(false);
                const f = e.dataTransfer.files?.[0];
                if (f) {
                  setArchivoCotiz(f);
                  setError(null);
                }
              }}
              onClick={() => inputCotiz.current?.click()}
              className={clsx(
                "flex cursor-pointer flex-col items-center justify-center gap-1.5 rounded-xl border-2 border-dashed px-4 py-6 text-center transition-colors",
                arrastrandoCotiz
                  ? "border-brand bg-brand-tint/50"
                  : "border-border hover:border-brand/60 hover:bg-background"
              )}
            >
              <UploadCloud size={20} className="text-muted" />
              <span className="text-[13px] text-foreground">Leave it empty if you already uploaded it this month</span>
              <span className="text-xs text-muted">
                The QuoteReport is not a statement: it is the roster the MVR charges get matched
                against. You upload it once a month and it serves every carrier, so there is no need
                to load it again with each MVR. That is also why it does not show in the file list.
              </span>
            </div>
            <input
              ref={inputCotiz}
              type="file"
              accept=".pdf,.csv,.xlsx,.xls"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) {
                  setArchivoCotiz(f);
                  setError(null);
                }
                e.target.value = "";
              }}
            />
            {archivoCotiz && (
              <ul className="mt-2 flex flex-col gap-1">
                <li className="flex items-center gap-2 rounded-lg border border-border bg-background px-3 py-2 text-xs">
                  <FileText size={13} className="flex-shrink-0 text-muted" />
                  <span className="flex-1 truncate text-foreground">{archivoCotiz.name}</span>
                  <span className="flex-shrink-0 text-muted">
                    {(archivoCotiz.size / 1024).toFixed(0)} KB
                  </span>
                  <button
                    type="button"
                    onClick={() => setArchivoCotiz(null)}
                    className="flex-shrink-0 text-muted hover:text-foreground"
                    aria-label={`Quitar ${archivoCotiz.name}`}
                  >
                    <X size={13} />
                  </button>
                </li>
              </ul>
            )}
          </Campo>
        )}

        {error && (
          <p className="rounded-lg border border-bad-fg/30 bg-bad-bg px-3 py-2.5 text-xs leading-relaxed text-bad-fg">
            {error}
          </p>
        )}

        <div className="flex justify-end gap-2 border-t border-border pt-4">
          <button
            type="button"
            onClick={onClose}
            disabled={subiendo}
            className="h-9 rounded-lg border border-border px-4 text-[13px] text-foreground hover:bg-background disabled:opacity-50"
          >
            Cancelar
          </button>
          <button
            type="button"
            onClick={subir}
            disabled={subiendo}
            className="flex h-9 items-center gap-2 rounded-lg bg-brand px-4 text-[13px] font-medium text-white hover:bg-brand-dark disabled:opacity-50"
          >
            {subiendo && <Loader2 size={14} className="animate-spin" />}
            {subiendo ? "Subiendo…" : "Subir reporte"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

function Campo({ label, opcional, children }: { label: string; opcional?: boolean; children: ReactNode }) {
  return (
    <label className="flex flex-col">
      <span className="mb-1.5 text-xs font-medium text-foreground">
        {label}
        {opcional && <span className="ml-1.5 font-normal text-muted">(opcional)</span>}
      </span>
      {children}
    </label>
  );
}
