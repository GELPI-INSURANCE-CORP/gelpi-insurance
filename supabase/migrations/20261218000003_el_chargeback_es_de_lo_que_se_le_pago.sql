-- =========================================================
-- El chargeback es de ella si antes se le pagó
-- =========================================================
-- Arturo: *"no puedo pagar dinero un mes, que al otro me lo quiten, y dejar que el agente lo siga
-- ganando"* y *"el charge back es de ella"*. La regla es sobre lo que SE LE PAGÓ. Probado con
-- Nadira, noviembre 2026: 30 líneas negativas en pólizas que no están en su Excel. 25 son de
-- pólizas que ya le entraron como negocio nuevo en agosto-octubre — ésas son suyas sin discusión.
-- 5 nunca le entraron (Jose Gamez -$4,314, Dialina Perez -$428 y tres chicas): descontárselas
-- sería quitarle algo que nunca cobró, así que ésas las decide Arturo una por una.
--
-- Además, dos cancelaciones de Ascendant venían con la prima POSITIVA y la comisión negativa
-- (+$927 / -$555). El cálculo del pago ya las daba vuelta (lin3.estimada en cruce_ventas_agente),
-- pero la lista las mostraba en positivo y el total del botón quedaba mal. Ahora se muestran como
-- lo que son.
--
-- Columnas nuevas: pagada_antes (le entró como negocio nuevo antes de este mes) y prima_pagada
-- (cuánta prima, para ver cuando un chargeback le quita más de lo que cobró).

drop function if exists cruce_fuera_del_excel(uuid, text);
create function cruce_fuera_del_excel(p_agente_id uuid, p_periodo text)
returns table (
  linea_id uuid,
  reporte_id uuid,
  periodo text,
  compania text,
  numero_poliza text,
  numero_normalizado text,
  cliente text,
  tipo text,
  codigo text,
  negocio_nuevo boolean,
  prima numeric,
  comision numeric,
  categoria text,
  pagada_antes boolean,
  prima_pagada numeric
)
language sql stable as $fn$
with rango as (
  select mes_del_periodo(p_periodo) as desde,
         (mes_del_periodo(p_periodo) + interval '1 month - 1 day')::date as hasta
),
conocidas as (
  select numero_normalizado from lineas_venta
   where agente_id = p_agente_id and numero_normalizado is not null
  union
  select numero_normalizado from cruce_poliza_decision where agente_id = p_agente_id
),
l as (
  select l.*, asg.nombre as cia, r.periodo as per,
         case when coalesce(asg.liquidar_por_fecha_transaccion, false) and l.fecha_statement is not null
              then l.fecha_statement
              else coalesce(mes_del_periodo(r.periodo), l.fecha_statement, l.created_at::date) end as mes
    from lineas_comision l
    join reportes r on r.id = l.reporte_id and r.tipo in ('comision_aseguradora', 'chargebacks')
    left join aseguradoras asg on asg.id = r.aseguradora_id
   where l.agente_id = p_agente_id
     and l.estado in ('conciliado_auto', 'conciliado_confirmado')
     and coalesce(l.numero_normalizado, '') not in (select numero_normalizado from conocidas)
),
-- Lo que le entró como negocio nuevo en esa póliza ANTES del mes que se mira.
pagado as (
  select l2.numero_normalizado, sum(l2.prima) as prima
    from lineas_comision l2
    join reportes r2 on r2.id = l2.reporte_id and r2.tipo in ('comision_aseguradora', 'chargebacks')
    join v_lineas_negocio vn2 on vn2.id = l2.id
   where l2.agente_id = p_agente_id
     and l2.estado in ('conciliado_auto', 'conciliado_confirmado')
     and l2.prima > 0
     and vn2.negocio_nuevo is true
     and coalesce(mes_del_periodo(r2.periodo), l2.fecha_statement, l2.created_at::date) < (select desde from rango)
   group by l2.numero_normalizado
)
select l.id, l.reporte_id, l.per, l.cia, l.numero_poliza_crudo, l.numero_normalizado, l.nombre_asegurado_crudo,
       l.tipo_transaccion, coalesce(l.campos_extra->>'_codigo_original', l.tipo_transaccion),
       vn.negocio_nuevo,
       -- Una baja con la prima en positivo y la comisión en negativo es una devolución escrita al
       -- revés (Ascendant). Se muestra en negativo, que es como la cuenta el pago.
       case when l.tipo_transaccion = 'cancelacion' and coalesce(l.prima, 0) > 0 and l.monto < 0
            then -l.prima else l.prima end,
       l.monto,
       case
         when l.tipo_transaccion = 'renovacion' or vn.negocio_nuevo is false then 'renovacion'
         when l.tipo_transaccion = 'cancelacion' or coalesce(l.prima, 0) < 0 then 'baja'
         when l.tipo_transaccion = 'nueva' then 'nueva'
         else 'otro'
       end,
       pg.numero_normalizado is not null,
       coalesce(pg.prima, 0)
  from l
  left join v_lineas_negocio vn on vn.id = l.id
  left join pagado pg on pg.numero_normalizado = l.numero_normalizado
 where l.mes between (select desde from rango) and (select hasta from rango)
 order by 13, l.cia, l.numero_poliza_crudo;
$fn$;

notify pgrst, 'reload schema';
