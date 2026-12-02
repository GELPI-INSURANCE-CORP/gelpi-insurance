"use client";

import { useEffect, useState } from "react";
import { Modal, Field, TextInput, TextArea, Select, Button } from "@/components/agentes/ui";
import { altaManualClientePoliza, buscarClientes } from "@/lib/queries/clientes";
import { RAMOS } from "@/lib/format";
import { porQue } from "@/lib/errores";

// Los estados que acepta la base (polizas.estado tiene un check con estos cuatro).
//
// "Cancelada" es el que faltaba y el que más falta hacía. El Book es un export de pólizas
// ACTIVAS, así que una cancelada no entra nunca por esa vía — y sin ella, los chargebacks de esa
// póliza llegan en el statement y no tienen de dónde sacar el dueño. Fue exactamente el caso de
// Anthony Gibson el 2 de diciembre: 19 líneas de chargeback sin agente porque la póliza estaba
// cancelada y nunca se importó.
const ESTADOS_POLIZA: Record<string, string> = {
  activa: "Active",
  cancelada: "Canceled",
  vencida: "Expired",
  pendiente: "Pending",
};

type ClienteEncontrado = {
  id: string;
  nombre: string;
  telefono: string | null;
  email: string | null;
  direccion: string | null;
};

export default function AltaManualModal({
  open,
  onClose,
  onCreated,
  agentes,
  oficinas,
  aseguradoras,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: () => void;
  agentes: { id: string; nombre: string }[];
  oficinas: { id: string; nombre: string }[];
  aseguradoras: { id: string; nombre: string }[];
}) {
  const [clienteNombre, setClienteNombre] = useState("");
  const [clienteId, setClienteId] = useState("");
  const [candidatos, setCandidatos] = useState<ClienteEncontrado[]>([]);
  const [telefono, setTelefono] = useState("");
  const [email, setEmail] = useState("");
  const [direccion, setDireccion] = useState("");
  const [numeroPoliza, setNumeroPoliza] = useState("");
  const [aseguradoraId, setAseguradoraId] = useState("");
  const [ramo, setRamo] = useState("auto");
  const [agenteId, setAgenteId] = useState("");
  const [oficinaId, setOficinaId] = useState("");
  const [fechaVigencia, setFechaVigencia] = useState("");
  const [fechaVencimiento, setFechaVencimiento] = useState("");
  const [prima, setPrima] = useState("");
  const [estado, setEstado] = useState("activa");
  const [notas, setNotas] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Mientras escribe el nombre se buscan los que YA ESTÁN, y se le muestran para que elija. No se
  // elige solo: dos personas pueden llamarse igual de verdad, y juntarlas en una ficha es peor
  // que tener dos fichas. Pero tampoco se calla: antes el formulario creaba una ficha nueva sin
  // decir que ya había otra con ese nombre, y el cruce de este sistema va por nombre de cliente.
  useEffect(() => {
    if (clienteId || clienteNombre.trim().length < 2) {
      setCandidatos([]);
      return;
    }
    let vivo = true;
    const t = setTimeout(() => {
      buscarClientes(clienteNombre)
        .then((r) => { if (vivo) setCandidatos(r as ClienteEncontrado[]); })
        .catch(() => { if (vivo) setCandidatos([]); });
    }, 300);
    return () => { vivo = false; clearTimeout(t); };
  }, [clienteNombre, clienteId]);

  function elegirCliente(c: ClienteEncontrado) {
    setClienteId(c.id);
    setClienteNombre(c.nombre);
    setTelefono(c.telefono ?? "");
    setEmail(c.email ?? "");
    setDireccion(c.direccion ?? "");
    setCandidatos([]);
  }

  function soltarCliente() {
    setClienteId("");
    setCandidatos([]);
  }

  async function submit() {
    if (!clienteNombre.trim() || !numeroPoliza.trim() || !aseguradoraId || !agenteId || !oficinaId) {
      setError("Client, policy, carrier, agent and office are required.");
      return;
    }
    // Si las dos fechas están, la de vencimiento no puede ser anterior a la de vigencia. Se
    // comprueba acá y no en la base porque un mensaje que dice qué arreglar sirve más que un
    // error de constraint.
    if (fechaVigencia && fechaVencimiento && fechaVencimiento < fechaVigencia) {
      setError("The expiration date cannot be before the effective date.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await altaManualClientePoliza({
        cliente_id: clienteId || undefined,
        cliente_nombre: clienteNombre.trim(),
        telefono,
        email,
        direccion,
        numero_poliza: numeroPoliza.trim(),
        aseguradora_id: aseguradoraId,
        ramo,
        agente_id: agenteId,
        oficina_id: oficinaId,
        fecha_vigencia: fechaVigencia,
        fecha_vencimiento: fechaVencimiento,
        prima: Number(prima) || 0,
        estado,
        notas,
      });
      onCreated();
      onClose();
    } catch (e) {
      setError(porQue(e, "Could not save it."));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal open={open} onClose={onClose} title="Add client / policy" width="680px">
      <div className="flex flex-col gap-5">
        <section className="flex flex-col gap-3">
          <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted">Client</h3>

          <Field label="Client name">
            <TextInput
              value={clienteNombre}
              onChange={(e) => { setClienteNombre(e.target.value); if (clienteId) soltarCliente(); }}
              placeholder="Type the name…"
            />
          </Field>

          {clienteId ? (
            <div className="flex items-center justify-between rounded-lg border border-ok-fg/30 bg-ok-bg px-3 py-2 text-[12px] text-ok-fg">
              <span>
                This will be added to the record that <strong>already exists</strong>, without creating another.
              </span>
              <button
                type="button"
                onClick={soltarCliente}
                className="underline underline-offset-2 hover:no-underline"
              >
                Create a new one anyway
              </button>
            </div>
          ) : candidatos.length > 0 ? (
            <div className="rounded-lg border border-warn-fg/30 bg-warn-bg px-3 py-2">
              <p className="mb-1.5 text-[12px] font-medium text-warn-fg">
                There {candidatos.length === 1 ? "is already 1 client" : `are already ${candidatos.length} clients`} with
                that name. If it is the same person, pick them — that way the record does not get split in two.
              </p>
              <ul className="flex flex-col gap-0.5">
                {candidatos.map((c) => (
                  <li key={c.id}>
                    <button
                      type="button"
                      onClick={() => elegirCliente(c)}
                      className="w-full rounded px-2 py-1 text-left text-[12px] hover:bg-background/60"
                    >
                      {c.nombre}
                      {(c.telefono || c.email) && (
                        <span className="text-muted"> · {[c.telefono, c.email].filter(Boolean).join(" · ")}</span>
                      )}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          <div className="grid grid-cols-2 gap-4">
            <Field label="Phone">
              <TextInput value={telefono} onChange={(e) => setTelefono(e.target.value)} />
            </Field>
            <Field label="Email">
              <TextInput value={email} onChange={(e) => setEmail(e.target.value)} type="email" />
            </Field>
          </div>
          <Field label="Address">
            <TextInput value={direccion} onChange={(e) => setDireccion(e.target.value)} />
          </Field>
        </section>

        <section className="flex flex-col gap-3 border-t border-border pt-4">
          <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted">Policy</h3>
          <div className="grid grid-cols-2 gap-4">
            <Field label="Policy #">
              <TextInput value={numeroPoliza} onChange={(e) => setNumeroPoliza(e.target.value)} />
            </Field>
            <Field label="Carrier">
              <Select
                value={aseguradoraId}
                onChange={setAseguradoraId}
                options={[{ value: "", label: "Select…" }, ...aseguradoras.map((a) => ({ value: a.id, label: a.nombre }))]}
              />
            </Field>
            <Field label="Line of business">
              <Select value={ramo} onChange={setRamo} options={Object.entries(RAMOS).map(([value, label]) => ({ value, label }))} />
            </Field>
            <Field label="Status">
              <Select
                value={estado}
                onChange={setEstado}
                options={Object.entries(ESTADOS_POLIZA).map(([value, label]) => ({ value, label }))}
              />
            </Field>
            <Field label="Agent">
              <Select
                value={agenteId}
                onChange={setAgenteId}
                options={[{ value: "", label: "Select…" }, ...agentes.map((a) => ({ value: a.id, label: a.nombre }))]}
              />
            </Field>
            <Field label="Office">
              <Select
                value={oficinaId}
                onChange={setOficinaId}
                options={[{ value: "", label: "Select…" }, ...oficinas.map((o) => ({ value: o.id, label: o.nombre }))]}
              />
            </Field>
            <Field label="Effective date">
              <TextInput type="date" value={fechaVigencia} onChange={(e) => setFechaVigencia(e.target.value)} />
            </Field>
            <Field label="Expiration date">
              <TextInput type="date" value={fechaVencimiento} onChange={(e) => setFechaVencimiento(e.target.value)} />
            </Field>
            <Field label="Premium">
              <TextInput type="number" value={prima} onChange={(e) => setPrima(e.target.value)} />
            </Field>
          </div>
        </section>

        <section className="flex flex-col gap-2 border-t border-border pt-4">
          <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted">
            Why you are entering it by hand
          </h3>
          <TextArea
            rows={2}
            value={notas}
            onChange={(e) => setNotas(e.target.value)}
            placeholder="E.g.: canceled, QQ does not export it to the Book · the client moved offices · endorsement pending confirmation"
          />
          <p className="text-[11px] leading-relaxed text-muted">
            Saved with the policy. No process reads it — it is for whoever looks at this in six months
            and wonders where it came from.
          </p>
        </section>
      </div>

      {error && <p className="mt-3 text-xs text-bad-fg">{error}</p>}

      <div className="mt-5 flex justify-end gap-2">
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
        <Button variant="primary" onClick={submit} disabled={saving}>
          {saving ? "Saving…" : "Add"}
        </Button>
      </div>
    </Modal>
  );
}
