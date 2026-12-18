-- =========================================================
-- El Excel de la agente manda
-- =========================================================
-- Arturo, 17 y 18 de diciembre de 2026, con los Excel de noviembre de Anabel y Nadira (el export
-- de ventas de QQ):
--
--   "Quiero que cuando le suba el Excel no se fije en el revenue, pero que revise contra el nombre
--    del cliente, el carrier y el número de póliza con el premium, y que entonces busque contra
--    los statements cuál fue el premium recibido."
--
--   "Las que ella vendió son todas las de este Excel." (Nadira tiene en el Book una cartera vieja
--    de cuando hacía renovaciones; que una póliza esté a su nombre no quiere decir que la vendió.)
--
--   "No puedo pagar dinero un mes, que al otro me lo quiten, y dejar que el agente lo siga
--    ganando."
--
-- Lo que había no servía para eso por tres razones, medidas con esos dos archivos:
--
--   1. cruce_ventas_statements() emparejaba por NOMBRE del cliente y sólo dentro del mismo mes.
--      El Excel trae el número de póliza: es la llave buena. Y una venta de noviembre puede
--      cobrarse en diciembre o cancelarse en febrero; el cruce tiene que seguirla.
--   2. procesar_ventas() elegía la compañía por parecido de nombre SIN umbral ("Cotirie
--      Insurance" caía en la que más se pareciera) y buscaba la póliza por número Y compañía
--      exacta. Kemper/Infinity y GEICO Marine/GEICO TX son la misma: con la compañía equivocada
--      no encontraba la póliza y creaba otra en el Book, duplicada.
--   3. El agente se buscaba por nombre completo: "Anabel Alvarez" no es "Anabel Alvarez Piedra".
--
-- Qué hace esta migración:
--   - aseguradora_por_texto() y agente_de_la_venta(): resolver los nombres del Excel sin adivinar.
--   - procesar_ventas(): busca la póliza por número dentro del GRUPO de la compañía, no crea
--     pólizas sin compañía conocida, y no le hereda a la venta el agente que diga el Book.
--   - cruce_ventas_agente(): una fila por póliza vendida, con todo lo que la compañía pagó por
--     ella en cualquier statement desde el mes de la venta, lo que falta, y lo que llegó en el mes
--     que se está mirando (que es lo que se le paga ese mes).
--   - cruce_fuera_del_excel(): lo que le acreditan a la agente en el mes y NO está en ningún Excel
--     suyo. Ahí se ven su cartera vieja y los chargebacks de pólizas de antes del primer Excel.
--   - cruce_poliza_decision: para esos casos Arturo decide, póliza por póliza, si es suya o no.
--     "Suya" la suma al cruce (y sus chargebacks se le descuentan); "no es suya" la saca de la
--     lista. Nada se decide solo.
--   - Cerrar el remanente de una venta ("ya sé que no va a llegar"), también a mano.

-- ---------------------------------------------------------
-- 1. Cerrar el remanente de una venta
-- ---------------------------------------------------------
alter table lineas_venta
  add column if not exists cerrada_en   timestamptz,
  add column if not exists cerrada_nota text,
  add column if not exists cerrada_por  uuid references auth.users(id);

comment on column lineas_venta.cerrada_en is
  'Cuándo Arturo dio por cerrada esta venta aunque no haya llegado todo lo reportado (ej: la prima '
  'del Excel estaba mal, o la compañía no la va a pagar). Mientras esté en null, lo que falta '
  'sigue apareciendo como remanente en los meses siguientes.';

-- ---------------------------------------------------------
-- 2. Decisiones sobre pólizas que no están en el Excel
-- ---------------------------------------------------------
create table if not exists cruce_poliza_decision (
  id uuid primary key default gen_random_uuid(),
  agente_id uuid not null references agentes(id) on delete cascade,
  numero_normalizado text not null,
  numero_poliza text,
  cliente text,
  compania text,
  aseguradora_id uuid references aseguradoras(id),
  decision text not null check (decision in ('suya', 'no_suya')),
  nota text,
  creado_por uuid references auth.users(id),
  created_at timestamptz not null default now(),
  unique (agente_id, numero_normalizado)
);
alter table cruce_poliza_decision enable row level security;
do $$
begin
  if not exists (select 1 from pg_policies where tablename = 'cruce_poliza_decision' and policyname = 'auth_all') then
    create policy auth_all on cruce_poliza_decision for all to authenticated using (true) with check (true);
  end if;
end $$;

comment on table cruce_poliza_decision is
  'Pólizas que le acreditan a una agente y no están en ningún Excel de ventas suyo. Arturo decide '
  'si son suyas (cuentan para su pago y sus chargebacks se le descuentan) o no (se sacan de la '
  'lista). Caso real: Nadira tiene en el Book pólizas de cuando hacía renovaciones.';

-- ---------------------------------------------------------
-- 3. Resolver la compañía y la agente del Excel
-- ---------------------------------------------------------
-- La compañía: primero el alias exacto, después el nombre exacto, después la PRIMERA PALABRA si
-- todas las compañías que empiezan así son del mismo grupo ("Geico Marine Company" y "Geico TX
-- Cnty Mut Ins Co" son GEICO; "National General Insurance" cae en el grupo National General), y
-- recién al final el parecido, con umbral. Lo que no se reconoce queda en null: es mejor una
-- venta sin compañía, que se ve, que una compañía inventada, que no se ve.
create or replace function aseguradora_por_texto(p text) returns uuid
language plpgsql stable as $fn$
declare
  v uuid;
  v_norm text := upper(regexp_replace(coalesce(p, ''), '[^A-Za-z0-9]', '', 'g'));
  v_nombre text := normalizar_nombre(p);
  v_primera text := split_part(coalesce(normalizar_nombre(p), ''), ' ', 1);
  v_grupos int;
begin
  if v_norm = '' then return null; end if;

  select al.aseguradora_id into v from aseguradora_alias al where al.texto_normalizado = v_norm limit 1;
  if v is not null then return v; end if;

  select a.id into v from aseguradoras a where normalizar_nombre(a.nombre) = v_nombre limit 1;
  if v is not null then return v; end if;

  if length(v_primera) >= 3 then
    select count(distinct coalesce(a.grupo, a.id::text)) into v_grupos
      from aseguradoras a where split_part(normalizar_nombre(a.nombre), ' ', 1) = v_primera;
    if v_grupos = 1 then
      select a.id into v from aseguradoras a
       where split_part(normalizar_nombre(a.nombre), ' ', 1) = v_primera
       order by similarity(normalizar_nombre(a.nombre), v_nombre) desc limit 1;
      return v;
    end if;
  end if;

  select a.id into v from aseguradoras a
   where similarity(normalizar_nombre(a.nombre), v_nombre) >= 0.5
   order by similarity(normalizar_nombre(a.nombre), v_nombre) desc limit 1;
  return v;
end $fn$;

-- La agente: el nombre exacto o un alias (agente_por_texto), y si no, que TODAS las palabras del
-- Excel estén en el nombre de UNA sola agente activa. QQ escribe "Anabel Alvarez" y la agente se
-- llama "Anabel Alvarez Piedra". Nunca por parecido suelto: "Lead source" trae nombres de otras
-- personas y una coincidencia floja mandaría la venta a quien no la hizo.
create or replace function agente_de_la_venta(p text) returns uuid
language plpgsql stable as $fn$
declare
  v uuid;
  v_n int;
  v_pal text[];
begin
  v := agente_por_texto(p);
  if v is not null then return v; end if;
  v_pal := array(select w from unnest(string_to_array(coalesce(normalizar_nombre(p), ''), ' ')) w where length(w) > 1);
  if coalesce(array_length(v_pal, 1), 0) < 2 then return null; end if;
  select count(*), min(a.id::text)::uuid into v_n, v
    from agentes a
   where a.activo and string_to_array(normalizar_nombre(a.nombre), ' ') @> v_pal;
  return case when v_n = 1 then v else null end;
end $fn$;

-- ---------------------------------------------------------
-- 4. procesar_ventas(): la póliza por número dentro del grupo
-- ---------------------------------------------------------
create or replace function procesar_ventas(p_reporte_id uuid) returns jsonb
language plpgsql as $fn$
declare
  v lineas_venta%rowtype;
  v_pol polizas%rowtype;
  v_cli uuid; v_ag uuid; v_of uuid; v_as uuid; v_grupo text; v_n int;
  n_nuevo int := 0; n_coincide int := 0; n_conf int := 0; n_sin int := 0;
begin
  for v in select * from lineas_venta where reporte_id = p_reporte_id and estado_en_abb = 'pendiente' order by fila loop
    v_ag := coalesce(v.agente_id, agente_de_la_venta(v.agente_nombre_crudo));
    v_of := coalesce(v.oficina_id, (select oficina_id from agentes where id = v_ag));
    if v_of is null and v.oficina_nombre_crudo is not null then
      select id into v_of from oficinas
       where similarity(normalizar_nombre(nombre), normalizar_nombre(v.oficina_nombre_crudo)) >= 0.4
       order by similarity(normalizar_nombre(nombre), normalizar_nombre(v.oficina_nombre_crudo)) desc limit 1;
    end if;
    v_as := coalesce(v.aseguradora_id, aseguradora_por_texto(v.aseguradora_nombre_crudo));
    v_grupo := (select coalesce(a.grupo, a.id::text) from aseguradoras a where a.id = v_as);

    -- La póliza: por número dentro del grupo de la compañía. Si la compañía no se reconoció, por
    -- número solo, pero únicamente si hay UNA póliza con ese número en todo el Book.
    v_pol := null;
    if v.numero_normalizado is not null then
      if v_grupo is not null then
        select p.* into v_pol
          from polizas p left join aseguradoras a on a.id = p.aseguradora_id
         where p.numero_normalizado = v.numero_normalizado
           and coalesce(a.grupo, a.id::text) = v_grupo
         order by (p.aseguradora_id = v_as) desc, (p.agente_id is not null) desc, p.created_at
         limit 1;
      end if;
      if v_pol.id is null then
        select count(*) into v_n from polizas where numero_normalizado = v.numero_normalizado;
        if v_n = 1 then
          select * into v_pol from polizas where numero_normalizado = v.numero_normalizado;
        end if;
      end if;
    end if;

    if v_pol.id is not null then
      if v_pol.agente_id is not null and v_ag is not null and v_pol.agente_id <> v_ag then
        -- El Book dice otro agente. No se pisa: lo decide Arturo en Conciliación.
        update lineas_venta set estado_en_abb = 'conflicto', poliza_id = v_pol.id, agente_id = v_ag,
               oficina_id = v_of, aseguradora_id = coalesce(v_as, v_pol.aseguradora_id)
         where id = v.id;
        insert into excepciones (tipo, linea_venta_id, candidatos, explicacion)
          values ('conflicto_venta', v.id,
                  jsonb_build_object('poliza_id', v_pol.id, 'agente_actual', v_pol.agente_id, 'agente_reclamado', v_ag),
                  'El Excel de ventas dice que esta póliza la vendió otra agente distinta a la que figura en el Book.');
        n_conf := n_conf + 1;
      else
        -- La agente de la venta es la del Excel, nunca la del Book: el Book puede tener a alguien
        -- por una cartera vieja, y eso no la convierte en quien vendió.
        update lineas_venta set estado_en_abb = 'coincide', poliza_id = v_pol.id, agente_id = v_ag,
               oficina_id = coalesce(v_of, v_pol.oficina_id), aseguradora_id = coalesce(v_as, v_pol.aseguradora_id)
         where id = v.id;
        if v_pol.agente_id is null and v_ag is not null then
          update polizas set agente_id = v_ag, oficina_id = coalesce(v_of, oficina_id) where id = v_pol.id;
        end if;
        n_coincide := n_coincide + 1;
      end if;
    elsif v_as is not null and v.numero_normalizado is not null then
      -- No está en el Book: se da de alta, así cuando llegue el statement la encuentra por número.
      insert into clientes (nombre, telefono, email)
        values (coalesce(v.cliente_nombre_crudo, 'Sin nombre'), v.telefono, v.email)
        returning id into v_cli;
      insert into polizas (cliente_id, numero_poliza, aseguradora_id, ramo, agente_id, oficina_id, fecha_vigencia, prima, origen)
        values (v_cli, v.numero_poliza, v_as,
                case when v.ramo in ('auto','hogar','comercial','motocicleta','bote','inquilinos','inundacion','umbrella','vida') then v.ramo else 'otro' end,
                v_ag, v_of, coalesce(v.fecha_vigencia, v.fecha_venta), v.prima, 'venta_interna')
        returning * into v_pol;
      update lineas_venta set estado_en_abb = 'nuevo', poliza_id = v_pol.id, agente_id = v_ag, oficina_id = v_of, aseguradora_id = v_as
       where id = v.id;
      n_nuevo := n_nuevo + 1;
    else
      -- Compañía desconocida (ej: "Cotirie Insurance") o sin número: no se inventa nada en el
      -- Book. La venta queda igual en el cruce, como "la compañía no tiene statement".
      update lineas_venta set agente_id = v_ag, oficina_id = v_of, aseguradora_id = v_as where id = v.id;
      n_sin := n_sin + 1;
    end if;
  end loop;

  update reportes set
    estado = case when n_conf > 0 then 'matcheado' else 'cerrado' end,
    total_lineas = (select count(*) from lineas_venta where reporte_id = p_reporte_id),
    total_ok = n_nuevo + n_coincide,
    total_excepciones = n_conf,
    periodo = coalesce(periodo, (
      select to_char(fecha_venta, 'YYYY-MM') from lineas_venta
       where reporte_id = p_reporte_id and fecha_venta is not null
       group by 1 order by count(*) desc limit 1))
  where id = p_reporte_id;

  -- Las líneas de statement que esperaban a estas pólizas se vuelven a cruzar: ahora la póliza
  -- tiene dueña.
  perform matchear_linea(l.id) from lineas_comision l
    where l.estado in ('sin_identificar', 'en_espera')
      and l.numero_normalizado in (select numero_normalizado from lineas_venta where reporte_id = p_reporte_id);

  return jsonb_build_object('nuevo', n_nuevo, 'coincide', n_coincide, 'conflicto', n_conf, 'sin_compania', n_sin);
end $fn$;

-- ---------------------------------------------------------
-- 5. El cruce: una fila por póliza vendida
-- ---------------------------------------------------------
-- Qué entra de los statements, por póliza:
--   - todas las líneas con ese número dentro del grupo de la compañía (o por número solo, si la
--     compañía del Excel no se reconoció), de statements de comisión y de chargebacks;
--   - desde un mes ANTES de la venta (Progressive fecha por transacción y a veces la línea cae en
--     el statement del mes anterior) hasta once meses después;
--   - menos las renovaciones y lo descartado. Una venta de noviembre no renueva antes de mayo, y
--     si renueva no se paga.
-- Las cancelaciones de Ascendant traen la prima GANADA y en positivo ($927 en la de Amarilys de
-- la Rosa) con la comisión en negativo. Sumarla como venta es pagarle a la agente por una baja.
-- Se estima la prima devuelta con la tasa de la propia póliza (comisión devuelta / tasa), y la
-- fila queda marcada como estimada.
--
-- Qué se le paga en el mes: lo que llegó EN ese mes de todas sus ventas, sean de ese mes o de
-- antes. Por eso el cruce también trae las ventas de meses anteriores que tuvieron movimiento en
-- el mes (un chargeback, una cuota que llegó tarde) o que siguen abiertas.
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
   where l.estado <> 'descartado'
     and l.tipo_transaccion <> 'renovacion'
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

comment on function cruce_ventas_agente(uuid, text) is
  'Ventas del Excel de una agente contra lo que pagaron las compañías, póliza por póliza y por '
  'número. Trae las del mes, más las de meses anteriores que tuvieron movimiento en el mes o '
  'siguen abiertas. recibido_en_el_mes es la base de lo que se le paga ese mes.';

-- ---------------------------------------------------------
-- 6. Lo que le acreditan y no está en ningún Excel suyo
-- ---------------------------------------------------------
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
  categoria text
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
)
select l.id, l.reporte_id, l.per, l.cia, l.numero_poliza_crudo, l.numero_normalizado, l.nombre_asegurado_crudo,
       l.tipo_transaccion, coalesce(l.campos_extra->>'_codigo_original', l.tipo_transaccion),
       vn.negocio_nuevo, l.prima, l.monto,
       case
         when l.tipo_transaccion = 'renovacion' or vn.negocio_nuevo is false then 'renovacion'
         when l.tipo_transaccion = 'cancelacion' or coalesce(l.prima, 0) < 0 then 'baja'
         when l.tipo_transaccion = 'nueva' then 'nueva'
         else 'otro'
       end
  from l
  left join v_lineas_negocio vn on vn.id = l.id
 where l.mes between (select desde from rango) and (select hasta from rango)
 order by 13, l.cia, l.numero_poliza_crudo;
$fn$;

-- ---------------------------------------------------------
-- 7. Las agentes que tienen Excel cargado
-- ---------------------------------------------------------
drop function if exists agentes_con_ventas();
create function agentes_con_ventas()
returns table (agente_id uuid, agente text, pct numeric, meses text[], sin_resolver text)
language sql stable as $fn$
  select a.id, a.nombre, a.pct_sobre_prima,
         array_agg(distinct to_char(lv.fecha_venta, 'YYYY-MM') order by to_char(lv.fecha_venta, 'YYYY-MM') desc)
           filter (where lv.fecha_venta is not null),
         null::text
    from lineas_venta lv join agentes a on a.id = lv.agente_id
   group by a.id, a.nombre, a.pct_sobre_prima
  union all
  -- Productores del Excel que no se pudieron reconocer. Sin esto, sus ventas no aparecen en
  -- ningún cruce y nadie se entera.
  select null::uuid, null::text, null::numeric,
         array_agg(distinct to_char(lv.fecha_venta, 'YYYY-MM')),
         string_agg(distinct coalesce(lv.agente_nombre_crudo, '(sin productor)'), ', ')
    from lineas_venta lv
   where lv.agente_id is null
  having count(*) > 0;
$fn$;

-- ---------------------------------------------------------
-- 8. Las decisiones de Arturo
-- ---------------------------------------------------------
create or replace function cerrar_venta(p_venta_id uuid, p_nota text) returns void
language plpgsql as $fn$
declare v lineas_venta%rowtype;
begin
  select * into v from lineas_venta where id = p_venta_id;
  if not found then raise exception 'No existe esa venta'; end if;
  if coalesce(btrim(p_nota), '') = '' then raise exception 'Escribí por qué se cierra'; end if;
  update lineas_venta set cerrada_en = now(), cerrada_nota = btrim(p_nota), cerrada_por = auth.uid()
   where agente_id is not distinct from v.agente_id and numero_normalizado = v.numero_normalizado;
  insert into auditoria (entidad, entidad_id, accion, valor_nuevo, usuario, motivo)
    values ('linea_venta', v.id, 'cerrar_remanente', v.numero_poliza, auth.uid(), btrim(p_nota));
end $fn$;

create or replace function reabrir_venta(p_venta_id uuid) returns void
language plpgsql as $fn$
declare v lineas_venta%rowtype;
begin
  select * into v from lineas_venta where id = p_venta_id;
  if not found then raise exception 'No existe esa venta'; end if;
  update lineas_venta set cerrada_en = null, cerrada_nota = null, cerrada_por = null
   where agente_id is not distinct from v.agente_id and numero_normalizado = v.numero_normalizado;
  insert into auditoria (entidad, entidad_id, accion, valor_nuevo, usuario, motivo)
    values ('linea_venta', v.id, 'reabrir_remanente', v.numero_poliza, auth.uid(), null);
end $fn$;

create or replace function decidir_poliza_agente(p_agente_id uuid, p_linea_id uuid, p_decision text, p_nota text default null)
returns void
language plpgsql as $fn$
declare
  l lineas_comision%rowtype;
  v_asg uuid;
begin
  if p_decision not in ('suya', 'no_suya') then raise exception 'Decisión desconocida: %', p_decision; end if;
  select * into l from lineas_comision where id = p_linea_id;
  if not found or l.numero_normalizado is null then raise exception 'Esa línea no tiene número de póliza'; end if;
  select aseguradora_id into v_asg from reportes where id = l.reporte_id;
  insert into cruce_poliza_decision (agente_id, numero_normalizado, numero_poliza, cliente, compania, aseguradora_id, decision, nota, creado_por)
    values (p_agente_id, l.numero_normalizado, l.numero_poliza_crudo, l.nombre_asegurado_crudo,
            (select nombre from aseguradoras where id = v_asg), v_asg, p_decision, nullif(btrim(coalesce(p_nota, '')), ''), auth.uid())
  on conflict (agente_id, numero_normalizado) do update
    set decision = excluded.decision, nota = excluded.nota, creado_por = excluded.creado_por, created_at = now();
  insert into auditoria (entidad, entidad_id, accion, valor_nuevo, usuario, motivo)
    values ('cruce_poliza', p_linea_id, 'decidir_' || p_decision, l.numero_poliza_crudo, auth.uid(), p_nota);
end $fn$;

create or replace function quitar_decision_poliza(p_agente_id uuid, p_numero_normalizado text) returns void
language plpgsql as $fn$
begin
  delete from cruce_poliza_decision where agente_id = p_agente_id and numero_normalizado = p_numero_normalizado;
  insert into auditoria (entidad, entidad_id, accion, valor_nuevo, usuario, motivo)
    values ('cruce_poliza', null, 'quitar_decision', p_numero_normalizado, auth.uid(), null);
end $fn$;
