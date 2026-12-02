export const money = (n: number | null | undefined) =>
  (n ?? 0).toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });

export const fecha = (d: string | null | undefined) =>
  d ? new Date(d.length === 10 ? d + "T00:00:00" : d).toLocaleDateString("es-US", { year: "numeric", month: "short", day: "numeric" }) : "—";

export const fechaHora = (d: string | null | undefined) =>
  d ? new Date(d).toLocaleString("es-US", { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";

export const pct = (n: number | null | undefined) => `${Math.round(n ?? 0)}%`;

export const RAMOS: Record<string, string> = {
  auto: "Auto", hogar: "Home", comercial: "Commercial", motocicleta: "Motorcycle", bote: "Boat",
  inquilinos: "Renters", inundacion: "Flood", umbrella: "Umbrella", vida: "Life", otro: "Other",
};

// El tipo de transacción se muestra en inglés porque así viene en los statements de las
// aseguradoras y así lo lee el usuario todos los meses. Los valores guardados siguen en español
// (los fija un check de la tabla): esto es solo la etiqueta.
export const TIPOS_TRANSACCION: Record<string, string> = {
  nueva: "New Business",
  renovacion: "Renewal",
  cancelacion: "Canceled",
  endoso: "Endorsement",
  ajuste: "Adjustment",
  otro: "Other",
};

export const TIPOS_REPORTE: Record<string, string> = {
  comision_aseguradora: "Commission statement", venta_interna: "Sales report (internal)", bono_contingencia: "Bonus / contingency",
  actualizacion_abb: "Active Business Book", produccion: "Production / new business", cancelaciones: "Cancellations and pending",
  renovaciones: "Renewals", chargebacks: "Chargebacks and adjustments", resumen_anual: "Year-end summary (1099)",
  mvr: "MVR charges", cotizaciones: "Quotes (QuoteReport)", otro: "Other",
};

export const ESTADOS_LINEA: Record<string, { label: string; tone: "ok" | "warn" | "bad" | "info" | "neutral" | "brand" }> = {
  pendiente: { label: "Pending", tone: "neutral" },
  conciliado_auto: { label: "Matched automatically", tone: "ok" },
  conciliado_confirmado: { label: "Matched (confirmed)", tone: "ok" },
  mismatch: { label: "Check the agent", tone: "warn" },
  sin_identificar: { label: "Unidentified", tone: "bad" },
  // "En espera" no decía de qué. Son cancelaciones o chargebacks cuya línea original el sistema no
  // encontró en ningún statement anterior: no hay nada que esperar, hay que decidir de quién es.
  en_espera: { label: "Cancellation with no original", tone: "warn" },
  duplicado_sospechoso: { label: "Suspected duplicate", tone: "neutral" },
  descartado: { label: "Off the statement", tone: "neutral" },
  cuenta_casa: { label: "House account", tone: "brand" },
};

// El período de un statement se guarda como YYYY-MM (ver 20260927000005), que es lo correcto
// para ordenar y comparar pero se lee mal en pantalla. Esto lo pasa a "Agosto 2026".
//
// Cualquier cosa que no tenga esa forma se devuelve tal cual: quedan los pocos reportes viejos
// con un período que el parser no supo reconocer, y mostrarlos como vinieron es lo único honesto
// — inventarles un mes sería peor que dejarlos raros a la vista.
const MESES_LARGOS = [
  "Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio",
  "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre",
];

export function etiquetaPeriodo(periodo: string | null | undefined): string | null {
  if (!periodo) return null;
  const m = /^(\d{4})-(\d{2})$/.exec(periodo.trim());
  if (!m) return periodo;
  const mes = Number(m[2]);
  if (mes < 1 || mes > 12) return periodo;
  return `${MESES_LARGOS[mes - 1]} ${m[1]}`;
}
