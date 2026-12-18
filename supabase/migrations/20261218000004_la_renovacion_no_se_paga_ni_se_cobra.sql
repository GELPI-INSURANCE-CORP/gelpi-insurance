-- =========================================================
-- La renovacion no se paga, y tampoco se cobra
-- =========================================================
-- Al marcar como suyas las bajas de Nadira de noviembre, la poliza entera entra al cruce. Bien
-- para los endosos (GEICO le saco $4,419 a Diana Prieto y le devolvio $6,199 en el mismo
-- statement: contar solo lo negativo habria sido injusto). Mal para el plazo de renovacion: la
-- poliza de Omar Bermudez renovo el 12-11 y sus endosos de +$164 se le contaban como venta
-- nueva, y los negativos del plazo renovado como chargeback. A la agente no se le paga la
-- renovacion, asi que tampoco se le descuenta: las lineas que v_lineas_negocio marca como
-- renovacion (negocio_nuevo = false) no cuentan, sean del signo que sean. Antes solo se excluia
-- tipo_transaccion = renovacion, que deja pasar los endosos del plazo renovado.

drop function if exists cruce_ventas_agente(uuid, text);
create function cruce_ventas_agente(p_agente_id uuid, p_periodo text)
returns table (
  venta_id uuid,
  reporte_id uuid,
  origen text,
  fecha_venta date,
  mes_venta text,
  cliente text,
  compania text,
  aseguradora text,
  ramo text,
  numero_poliza text,
  numero_normalizado text,
  prima_reportada numeric,
  prima_nueva numeric,
  prima_endosos numeric,
  prima_bajas numeric,
  prima_recibida numeric,
  comision numeric,
  recibido_en_el_mes numeric,
  comision_en_el_mes numeric,
  pendiente numeric,
  meses text,
  n_lineas int,
  otro_agente text,
  lineas_sin_agente int,
  hay_statement boolean,
  estado text,
  cerrada_nota text,
  de_mes_anterior boolean,
  prima_estimada boolean,
  detalle jsonb
)
language sql stable as $fn$
with rango as (
  select mes_del_periodo(p_periodo) as desde,
         (mes_del_periodo(p_periodo) + interval '1 month - 1 day')::date as hasta
),
tol as (select cfg_num('tolerancia_cruce_ventas', 50) as t),
del_excel as (
  -- Si el mismo mes se subió dos veces (un Excel corregido), manda el último.
  select distinct on (lv.numero_normalizado)
         lv.id, lv.reporte_id, 'excel'::text as origen, lv.fecha_venta,
         lv.cliente_nombre_crudo as cliente, lv.aseguradora_nombre_crudo as compania, lv.aseguradora_id,
         lv.ramo, lv.numero_poliza, lv.numero_normalizado, coalesce(lv.prima, 0) as prima,
         lv.cerrada_en, lv.cerrada_nota,
         -- El mes de la venta es el del Excel en que vino, no su fecha: el de noviembre de Nadira
         -- trae LIJING X MO vendida el 26 de octubre, y QQ la cuenta como producción de noviembre.
         -- Con la fecha, caía en octubre (un Excel que nunca se subió) y no se pagaba nunca.
         coalesce(mes_del_periodo(r.periodo), date_trunc('month', lv.fecha_venta)::date) as mes_rep
    from lineas_venta lv join reportes r on r.id = lv.reporte_id
   where lv.agente_id = p_agente_id
     and lv.numero_normalizado is not null
     and coalesce(mes_del_periodo(r.periodo), date_trunc('month', lv.fecha_venta)::date) <= (select desde from rango)
   order by lv.numero_normalizado, r.created_at desc, lv.fila
),
decididas as (
  select d.id, null::uuid, 'decision'::text, null::date,
         d.cliente, d.compania, d.aseguradora_id,
         null::text, d.numero_poliza, d.numero_normalizado, 0::numeric,
         null::timestamptz, d.nota, null::date
    from cruce_poliza_decision d
   where d.agente_id = p_agente_id and d.decision = 'suya'
     and d.numero_normalizado not in (select numero_normalizado from del_excel)
),
v as (
  select t.*, a.nombre as asg_nombre,
         case when a.id is null then null else coalesce(a.grupo, a.id::text) end as grupo,
         t.mes_rep as mes_v
    from (select * from del_excel union all select * from decididas) t
    left join aseguradoras a on a.id = t.aseguradora_id
),
lin as (
  select v.id as vid, l.id as linea_id, l.reporte_id as rid, r.periodo, l.tipo_transaccion as tipo,
         coalesce(l.campos_extra->>'_codigo_original', l.tipo_transaccion) as codigo,
         l.prima as prima_linea, l.monto, l.estado as estado_linea, l.agente_id, ag.nombre as agente, asg.nombre as cia,
         case when coalesce(asg.liquidar_por_fecha_transaccion, false) and l.fecha_statement is not null
              then l.fecha_statement
              else coalesce(mes_del_periodo(r.periodo), l.fecha_statement, l.created_at::date) end as mes,
         v.mes_v
    from v
    join lineas_comision l on l.numero_normalizado = v.numero_normalizado
    join reportes r on r.id = l.reporte_id and r.tipo in ('comision_aseguradora', 'chargebacks')
    left join aseguradoras asg on asg.id = r.aseguradora_id
    left join agentes ag on ag.id = l.agente_id
    left join v_lineas_negocio vn on vn.id = l.id
   where l.estado <> 'descartado'
     and l.tipo_transaccion <> 'renovacion'
     and vn.negocio_nuevo is not false
     and (v.grupo is null or coalesce(asg.grupo, asg.id::text) = v.grupo)
),
lin2 as (
  -- mes_pago: en qué mes se le paga esa línea. Lo que la compañía pagó ANTES del mes del Excel
  -- (una póliza vendida el 26 de octubre cuyo New vino en el statement de octubre) se le paga en
  -- el mes del Excel, que es cuando se supo que era suya. greatest() ignora el null de las
  -- pólizas agregadas a mano, que no tienen mes de venta.
  select lin.*, greatest(date_trunc('month', lin.mes)::date, lin.mes_v) as mes_pago
    from lin
   where (lin.mes_v is null
          or date_trunc('month', lin.mes) between lin.mes_v - interval '1 month' and lin.mes_v + interval '11 months')
     -- Un mes cerrado se ve siempre igual: el cruce de noviembre impreso en enero no puede sumar lo
     -- que llegó en diciembre. Lo de después aparece en el cruce de su propio mes.
     and date_trunc('month', lin.mes) <= (select desde from rango)
),
tasa as (
  select vid,
         sum(monto) filter (where prima_linea > 0 and monto > 0)
           / nullif(sum(prima_linea) filter (where prima_linea > 0 and monto > 0), 0) as t
    from lin2 group by vid
),
lin3 as (
  select lin2.*,
         (lin2.tipo = 'cancelacion' and lin2.prima_linea > 0 and lin2.monto < 0) as estimada,
         case when lin2.tipo = 'cancelacion' and lin2.prima_linea > 0 and lin2.monto < 0
              then coalesce(round(lin2.monto / nullif(tasa.t, 0), 2), -lin2.prima_linea)
              else coalesce(lin2.prima_linea, 0) end as prima_cruce
    from lin2 left join tasa on tasa.vid = lin2.vid
),
agg as (
  select vid,
         sum(prima_cruce) filter (where tipo = 'nueva') as p_nueva,
         sum(prima_cruce) filter (where tipo not in ('nueva', 'cancelacion')) as p_endosos,
         sum(prima_cruce) filter (where tipo = 'cancelacion') as p_bajas,
         sum(prima_cruce) as p_total,
         sum(monto) as com,
         sum(prima_cruce) filter (where mes_pago = (select desde from rango)) as p_mes,
         sum(monto) filter (where mes_pago = (select desde from rango)) as com_mes,
         string_agg(distinct periodo, ', ') as meses,
         count(*) as n,
         string_agg(distinct agente, ', ') filter (where agente_id is not null and agente_id <> p_agente_id) as otro,
         count(*) filter (where agente_id is null) as sin_ag,
         bool_or(estimada) as estimada,
         jsonb_agg(jsonb_build_object(
           'linea_id', linea_id, 'reporte_id', rid, 'periodo', periodo, 'mes', mes, 'mes_pago', mes_pago, 'compania', cia,
           'tipo', tipo, 'codigo', codigo, 'prima', prima_linea, 'prima_cruce', prima_cruce,
           'comision', monto, 'estado', estado_linea, 'agente', agente, 'estimada', estimada
         ) order by mes, linea_id) as detalle
    from lin3 group by vid
),
f as (
  select v.*, agg.*,
         exists (
           select 1 from reportes r2 join aseguradoras a2 on a2.id = r2.aseguradora_id
            where r2.tipo = 'comision_aseguradora'
              and v.grupo is not null and coalesce(a2.grupo, a2.id::text) = v.grupo
              and mes_del_periodo(r2.periodo) >= coalesce(v.mes_v, mes_del_periodo(r2.periodo))
         ) as hay_st
    from v left join agg on agg.vid = v.id
)
select
  f.id, f.reporte_id, f.origen, f.fecha_venta, to_char(f.mes_v, 'YYYY-MM'),
  f.cliente, f.compania, f.asg_nombre, f.ramo, f.numero_poliza, f.numero_normalizado,
  round(f.prima, 2),
  round(coalesce(f.p_nueva, 0), 2),
  round(coalesce(f.p_endosos, 0), 2),
  round(coalesce(f.p_bajas, 0), 2),
  round(coalesce(f.p_total, 0), 2),
  round(coalesce(f.com, 0), 2),
  round(coalesce(f.p_mes, 0), 2),
  round(coalesce(f.com_mes, 0), 2),
  case when f.origen = 'decision' then 0 else round(f.prima - coalesce(f.p_total, 0), 2) end,
  f.meses,
  coalesce(f.n, 0)::int,
  f.otro,
  coalesce(f.sin_ag, 0)::int,
  f.hay_st,
  case
    when f.origen = 'decision' then 'agregada'
    when f.cerrada_en is not null then 'cerrada'
    when coalesce(f.n, 0) = 0 then case when f.hay_st then 'no_llego' else 'sin_statement' end
    when coalesce(f.p_nueva, 0) > 0 and coalesce(f.p_total, 0) <= 0 then 'cancelada'
    when f.prima - coalesce(f.p_total, 0) > (select t from tol) then 'parcial'
    else 'completa'
  end,
  f.cerrada_nota,
  coalesce(f.mes_v < (select desde from rango), true),
  coalesce(f.estimada, false),
  coalesce(f.detalle, '[]'::jsonb)
from f
where f.mes_v = (select desde from rango)
   or coalesce(f.p_mes, 0) <> 0
   or coalesce(f.com_mes, 0) <> 0
   or (f.origen = 'excel' and f.cerrada_en is null
       and (coalesce(f.n, 0) = 0 or f.prima - coalesce(f.p_total, 0) > (select t from tol)))
order by f.fecha_venta nulls last, f.cliente;
$fn$;

notify pgrst, 'reload schema';
