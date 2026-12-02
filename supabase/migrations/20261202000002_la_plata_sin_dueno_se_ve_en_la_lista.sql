-- =========================================================
-- La plata sin dueño se ve en la lista
-- =========================================================
-- Arturo, 2 de diciembre, despues de una mañana peleando con el statement de GEICO:
--
--   "poner los dolares sin asignar ahi afuera" -- en la lista de statements, no adentro.
--
-- Hoy la columna "Missing" muestra un CONTEO: 341. Para enterarse de que esos 341 eran
-- $9,740.34 hay que entrar al statement, mirar la cola de conciliacion y sumarlos. El numero que
-- decide si vale la pena abrirlo es justo el que no se ve.
--
-- La idea es de Apizeal, que en su lista de conciliacion pone esto por cada statement:
--
--     Approved: $22,350.00 / Not Assigned: $4,386.00 / Received: $22,350.00
--
-- 341 no te dice nada. $9,740.34 te dice que hay que entrar ya.
--
-- Se agrega monto_pendiente, con el MISMO criterio de estados que pendientes_reales, para que el
-- conteo y la plata no puedan contradecirse: si uno dice 341 y el otro $9,740.34, son las mismas
-- 341 lineas. Y con el MISMO signo que monto en cada rama -- los MVR salen en negativo porque es
-- plata que sale, asi que su parte sin dueño tambien.

drop view if exists v_reportes;

create view v_reportes as
select r.*,
       -- El mes al que pertenece el statement. Los reportes de Book y de ventas internas no
       -- tienen periodo de statement y quedan en null, que es lo correcto: no son de ningun mes.
       case when r.tipo = 'comision_aseguradora'
            then coalesce(mes_del_periodo(r.periodo), date_trunc('month', r.created_at)::date)
            else mes_del_periodo(r.periodo)
       end as mes_statement,
       case when coalesce(t.lineas, 0) > 0 then t.lineas else r.total_lineas end as lineas_reales,
       case when coalesce(t.lineas, 0) > 0 then t.ok else r.total_ok end as ok_reales,
       case when coalesce(t.lineas, 0) > 0 then t.pendientes else r.total_excepciones end as pendientes_reales,
       coalesce(t.fuera, 0) as fuera_reales,
       coalesce(t.monto, 0) as monto_total,
       -- LO NUEVO. Misma definicion de "pendiente" que la linea de arriba, a proposito.
       coalesce(t.monto_pendiente, 0) as monto_pendiente
from reportes r
left join lateral (
  -- Cada tipo de reporte guarda sus lineas en su tabla. Se elige una sola rama por reporte, asi
  -- que esto no suma dos veces aunque un reporte llegara a tener filas en mas de una.
  select * from (
    select count(*) as lineas,
           count(*) filter (where l.estado in ('conciliado_auto','conciliado_confirmado','cuenta_casa')) as ok,
           count(*) filter (where l.estado not in ('conciliado_auto','conciliado_confirmado','cuenta_casa','descartado')) as pendientes,
           count(*) filter (where l.estado = 'descartado') as fuera,
           coalesce(sum(l.monto) filter (where l.estado <> 'descartado'), 0) as monto,
           coalesce(sum(l.monto) filter (
             where l.estado not in ('conciliado_auto','conciliado_confirmado','cuenta_casa','descartado')
           ), 0) as monto_pendiente
      from lineas_comision l
     where r.tipo not in ('mvr','cotizaciones') and l.reporte_id = r.id

    union all

    select count(*),
           count(*) filter (where c.estado in ('conciliado_auto','conciliado_confirmado','cuenta_casa')),
           count(*) filter (where c.estado not in ('conciliado_auto','conciliado_confirmado','cuenta_casa','descartado')),
           count(*) filter (where c.estado = 'descartado'),
           -- En negativo: es plata que sale. Ver arriba.
           -coalesce(sum(c.monto) filter (where c.estado <> 'descartado'), 0),
           -coalesce(sum(c.monto) filter (
             where c.estado not in ('conciliado_auto','conciliado_confirmado','cuenta_casa','descartado')
           ), 0)
      from lineas_costo c
     where r.tipo = 'mvr' and c.reporte_id = r.id

    union all

    -- El QuoteReport no tiene plata: es el padron contra el que se cruzan los MVR. Lo que si
    -- tiene sentido contar es cuantas cotizaciones trae y cuantas traen agente, que es lo que
    -- decide si el cruce va a servir para algo.
    select count(*),
           count(*) filter (where q.agente_id is not null),
           count(*) filter (where q.agente_id is null),
           0,
           0,
           0
      from lineas_cotizacion q
     where r.tipo = 'cotizaciones' and q.reporte_id = r.id
  ) u
  where u.lineas > 0
  limit 1
) t on true;

-- Igual que siempre: el DROP se lleva security_invoker, y sin el la vista devuelve filas
-- saltandose la RLS con la pantalla viendose identica. Esta linea NO es opcional.
alter view v_reportes set (security_invoker = on);

notify pgrst, 'reload schema';

-- ---------------------------------------------------------
-- Comprobacion
-- ---------------------------------------------------------
-- El conteo y la plata tienen que hablar de las mismas lineas: si pendientes_reales es 0,
-- monto_pendiente tiene que ser 0, y al reves. Cualquier fila aqui es un error.
select 'FILAS DONDE EL CONTEO Y LA PLATA SE CONTRADICEN' as problema, count(*) as cuantas
  from v_reportes
 where (pendientes_reales = 0) <> (monto_pendiente = 0)
   and tipo <> 'cotizaciones';

select coalesce(a.nombre,'-') as compania, v.periodo, v.estado,
       v.monto_total, v.pendientes_reales as lineas_pendientes, v.monto_pendiente,
       (select c.reloptions::text from pg_class c where c.relname = 'v_reportes') as rls
  from v_reportes v
  left join aseguradoras a on a.id = v.aseguradora_id
 where v.monto_pendiente <> 0
 order by abs(v.monto_pendiente) desc
 limit 10;
