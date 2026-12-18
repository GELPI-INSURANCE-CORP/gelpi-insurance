-- =========================================================
-- Kemper y sus compañías suscriptoras: una póliza, no dos
-- =========================================================
-- Arturo, mirando la alerta de "37 números de póliza cargados dos veces": *"el carrier que pagó
-- es Kemper pero la póliza vino de Response, que es parte del parent carrier, y así como las
-- demás"*.
--
-- COMO SE LLAMA ESTO. Kemper Corporation es la casa matriz (parent company). Las pólizas no las
-- emite "Kemper": las emite una de sus compañías suscriptoras ("underwriting companies" o
-- "writing companies") — Response Insurance Company (NAIC 43044), Response Worldwide Insurance
-- Company (NAIC 26050), Warner Insurance Company, Merastar, y las de Infinity, que Kemper compró
-- en 2018. AM Best las califica juntas como "Kemper Property & Casualty Group". El Book de QQ
-- guarda la compañía que EMITIÓ la póliza (Response Worldwide, Warner...); el statement lo manda
-- la que PAGA, que es Kemper. Las dos tienen razón, y es la misma póliza. En la base eso es
-- aseguradoras.grupo = 'KEMPER'. Lo mismo pasa con National General (Direct General, Integon) y
-- con CORE, que es la sigla de Condo Owners Reciprocal Exchange.
--
-- QUE ENCONTRO EL DIAGNOSTICO (18-12-2026):
--   37 números repetidos. 35 son de la MISMA compañía madre, siempre con el mismo agente:
--     - 26 "el Book (Infinity/Response/Warner/Direct Gen, casi siempre sin agente) + una carga a
--       mano de Kemper/National General con agente, que es la que cobró".
--     - 6 que el Book trae dos veces con nombres distintos (Kemper y Infinity, Response y
--       Responsive, Response y Warner).
--     - 1 es CORE contra Condo Owners Recriprocal Exchange, que son la misma compañía.
--   2 son de compañías distintas de verdad. Uno es CORE (arriba). El otro, 877991800, es un
--   número de Progressive que el Book tiene también bajo Response — un número mal tecleado: ése
--   sí se sigue mostrando.
--
-- POR QUE SE CREABAN. asignar_linea_creando_poliza() buscaba la póliza por la compañía EXACTA del
-- statement. La línea de Kemper ya había encontrado la fila del Book (matchear_linea busca por
-- grupo desde la migración 20261012000004), pero como esa fila no tenía agente quedaba en
-- "sin identificar"; al asignarla a mano, la función buscaba "Kemper + número", no la encontraba
-- y creaba una copia al lado. Y la subida del Book (Edge Function extraer-reporte) hacía lo mismo
-- al revés. Las dos cosas se arreglan acá y en el Edge Function.
--
-- QUE NO CAMBIA. Ningún peso se mueve de agente. Las líneas de comisión conservan su agente, su
-- estado y su regla_match: sólo cambia a qué fila del Book apuntan. Se unen sólo los pares con el
-- mismo agente (o uno sin agente); si alguna vez aparecen dos agentes distintos, eso no se une
-- solo: se muestra y lo decide Arturo. Cada fila borrada queda entera en auditoria
-- (accion = 'unir_duplicada', valor_anterior = la fila en JSON), así que se puede reconstruir.

-- ---------------------------------------------------------
-- 1. CORE es Condo Owners Reciprocal Exchange
-- ---------------------------------------------------------
update aseguradoras set grupo = 'CORE'
 where (nombre ilike 'CORE' or nombre ilike 'Condo Owners Rec%')
   and grupo is distinct from 'CORE';

-- ---------------------------------------------------------
-- 2. Unir dos filas que son la misma póliza
-- ---------------------------------------------------------
create or replace function unir_polizas(p_queda uuid, p_sale uuid, p_motivo text default null)
returns void
language plpgsql security definer set search_path = public as $fn$
declare
  q polizas%rowtype;
  s polizas%rowtype;
begin
  select * into q from polizas where id = p_queda for update;
  select * into s from polizas where id = p_sale for update;
  if q.id is null or s.id is null then raise exception 'One of the two policies no longer exists'; end if;
  if q.id = s.id then return; end if;
  if q.numero_normalizado is distinct from s.numero_normalizado then
    raise exception 'They do not have the same policy number';
  end if;
  if not mismo_grupo(q.aseguradora_id, s.aseguradora_id) then
    raise exception 'The carriers are not in the same group, so these are not the same policy';
  end if;
  if q.agente_id is not null and s.agente_id is not null and q.agente_id <> s.agente_id then
    raise exception 'The two rows have different agents. Decide who the policy belongs to first.';
  end if;

  update lineas_comision set poliza_id = q.id where poliza_id = s.id;
  update lineas_venta    set poliza_id = q.id where poliza_id = s.id;
  update lineas_costo    set poliza_id = q.id where poliza_id = s.id;

  -- Lo que una tiene y la otra no. El Book manda en lo que trae (fecha, prima, cliente); lo que
  -- el Book no sabía —casi siempre el agente— se lo pone la carga a mano.
  update polizas
     set agente_id         = coalesce(q.agente_id, s.agente_id),
         oficina_id        = coalesce(q.oficina_id, s.oficina_id),
         cliente_id        = coalesce(q.cliente_id, s.cliente_id),
         fecha_vigencia    = coalesce(q.fecha_vigencia, s.fecha_vigencia),
         fecha_vencimiento = coalesce(q.fecha_vencimiento, s.fecha_vencimiento),
         prima             = coalesce(q.prima, s.prima),
         ramo              = coalesce(q.ramo, s.ramo)
   where id = q.id;

  insert into auditoria (entidad, entidad_id, accion, campo, valor_anterior, valor_nuevo, usuario, motivo)
  values ('polizas', q.id, 'unir_duplicada', 'id', to_jsonb(s)::text, q.id::text, auth.uid(),
          coalesce(p_motivo, 'Same policy under two companies of the same group'));

  delete from polizas where id = s.id;
end $fn$;

-- Todas las que se pueden unir solas: mismo número, misma compañía madre, un solo agente.
-- Se queda la del Book (es el registro oficial y la que la próxima subida va a encontrar); entre
-- dos del Book, la que tiene las líneas de comisión.
create or replace function unir_polizas_del_mismo_grupo(p_motivo text default null)
returns int
language plpgsql security definer set search_path = public as $fn$
declare
  c record;
  s record;
  v_queda uuid;
  v_n int := 0;
begin
  for c in
    select p.numero_normalizado, coalesce(a.grupo, a.id::text) as g
      from polizas p join aseguradoras a on a.id = p.aseguradora_id
     where p.numero_normalizado is not null
     group by 1, 2
    having count(*) > 1 and count(distinct p.agente_id) <= 1
  loop
    select p.id into v_queda
      from polizas p join aseguradoras a on a.id = p.aseguradora_id
     where p.numero_normalizado = c.numero_normalizado and coalesce(a.grupo, a.id::text) = c.g
     order by (p.origen = 'import') desc,
              (select count(*) from lineas_comision l where l.poliza_id = p.id) desc,
              (p.agente_id is not null) desc,
              p.created_at
     limit 1;
    for s in
      select p.id
        from polizas p join aseguradoras a on a.id = p.aseguradora_id
       where p.numero_normalizado = c.numero_normalizado and coalesce(a.grupo, a.id::text) = c.g
         and p.id <> v_queda
    loop
      perform unir_polizas(v_queda, s.id, p_motivo);
      v_n := v_n + 1;
    end loop;
  end loop;
  return v_n;
end $fn$;

-- ---------------------------------------------------------
-- 3. Asignar a mano ya no crea la copia
-- ---------------------------------------------------------
-- Igual que antes, salvo la búsqueda: por número dentro de la compañía madre, prefiriendo la
-- compañía exacta. Es la misma regla que usa matchear_linea, así que lo que la línea ya encontró
-- es lo que acá se completa.
create or replace function asignar_linea_creando_poliza(
  p_linea_id uuid,
  p_agente_id uuid,
  p_motivo text default null
) returns jsonb language plpgsql security definer as $$
declare
  l lineas_comision%rowtype;
  r reportes%rowtype;
  v_of uuid;
  v_cli uuid;
  v_pol polizas%rowtype;
  v_norm text;
  v_prima numeric;
  v_regla text;
  v_creo_poliza boolean := false;
  v_creo_cliente boolean := false;
  v_usr uuid := auth.uid();
begin
  select * into l from lineas_comision where id = p_linea_id for update;
  if not found then raise exception 'La línea no existe'; end if;
  if p_agente_id is null then raise exception 'Falta el agente'; end if;
  select * into r from reportes where id = l.reporte_id;
  select oficina_id into v_of from agentes where id = p_agente_id;

  select coalesce(a.regla_numero_poliza, 'completo') into v_regla
    from aseguradoras a where a.id = r.aseguradora_id;
  v_regla := coalesce(v_regla, 'completo');
  v_norm := normalizar_poliza_con_regla(l.numero_poliza_crudo, v_regla);

  v_prima := case when coalesce(l.prima, 0) > 0 then l.prima else null end;

  if v_norm is null or r.aseguradora_id is null then
    update lineas_comision
       set estado = 'conciliado_confirmado', agente_id = p_agente_id,
           oficina_id = coalesce(oficina_id, v_of), regla_match = 'manual'
     where id = l.id;
    return jsonb_build_object('ok', true, 'poliza_creada', false, 'cliente_creado', false,
      'motivo', 'La línea no trae número de póliza, así que no se pudo guardar en el Book.');
  end if;

  -- Antes: aseguradora_id = r.aseguradora_id. El statement de Kemper no encontraba la póliza que
  -- el Book tiene bajo Response o Infinity, y creaba otra.
  select * into v_pol from polizas
   where numero_normalizado = v_norm
     and mismo_grupo(aseguradora_id, r.aseguradora_id)
   order by (aseguradora_id = r.aseguradora_id) desc, (agente_id is not null) desc, created_at
   limit 1;

  if not found then
    if coalesce(l.nombre_asegurado_crudo, '') <> '' then
      select id into v_cli from clientes
       where nombre_normalizado = normalizar_nombre(l.nombre_asegurado_crudo)
       order by created_at limit 1;
      if v_cli is null then
        insert into clientes (nombre) values (l.nombre_asegurado_crudo) returning id into v_cli;
        v_creo_cliente := true;
      end if;
    end if;

    insert into polizas (cliente_id, numero_poliza, aseguradora_id, ramo, agente_id, oficina_id,
                         fecha_vigencia, prima, origen)
    values (v_cli,
            case when v_regla = 'antes_del_guion'
                 then split_part(l.numero_poliza_crudo, '-', 1)
                 else l.numero_poliza_crudo end,
            r.aseguradora_id, coalesce(l.ramo, 'auto'), p_agente_id,
            v_of, l.fecha_vigencia, v_prima, 'alta_manual')
    returning * into v_pol;
    v_creo_poliza := true;
  else
    update polizas
       set agente_id = p_agente_id,
           oficina_id = coalesce(oficina_id, v_of),
           prima = coalesce(prima, v_prima)
     where id = v_pol.id;
  end if;

  update lineas_comision
     set estado = 'conciliado_confirmado', agente_id = p_agente_id, oficina_id = v_of,
         poliza_id = v_pol.id, regla_match = 'manual'
   where id = l.id;

  update excepciones
     set estado = 'resuelta', accion = 'asignar_creando_poliza',
         nota = coalesce(p_motivo, 'Asignada a mano; la póliza quedó guardada en el Book.'),
         resuelta_por = v_usr, resuelta_en = now()
   where linea_comision_id = l.id and estado in ('pendiente', 'en_espera');

  insert into auditoria (entidad, entidad_id, accion, campo, valor_nuevo, usuario, motivo)
  values ('polizas', v_pol.id,
          case when v_creo_poliza then 'alta_desde_statement' else 'agente_desde_statement' end,
          'agente_id', p_agente_id::text, v_usr, p_motivo);

  return jsonb_build_object('ok', true, 'poliza_creada', v_creo_poliza,
    'cliente_creado', v_creo_cliente, 'numero_poliza', v_pol.numero_poliza);
end $$;

-- ---------------------------------------------------------
-- 4. Lo que Arturo ya miró y dijo "está bien"
-- ---------------------------------------------------------
create table if not exists alerta_descartada (
  tipo        text not null,
  clave       text not null,
  nota        text,
  decidido_por uuid,
  decidido_en timestamptz not null default now(),
  primary key (tipo, clave)
);
alter table alerta_descartada enable row level security;
drop policy if exists auth_all on alerta_descartada;
create policy auth_all on alerta_descartada for all to authenticated using (true) with check (true);

create or replace function descartar_alerta(p_tipo text, p_clave text, p_nota text default null)
returns void language sql as $fn$
  insert into alerta_descartada (tipo, clave, nota, decidido_por)
  values (p_tipo, p_clave, nullif(btrim(coalesce(p_nota, '')), ''), auth.uid())
  on conflict (tipo, clave) do update set nota = excluded.nota, decidido_por = excluded.decidido_por,
                                         decidido_en = now();
$fn$;

-- La comisión que quedó en un agente distinto del que dice el Book. Las dos salidas son
-- decisiones de Arturo: pagarla como dice el Book, o dejarla donde está porque el Book es el que
-- está mal. Cualquiera de las dos marca la línea como decidida a mano, así reprocesar no la pisa
-- y la alerta no vuelve.
create or replace function resolver_linea_vs_book(p_linea_id uuid, p_seguir_book boolean, p_nota text default null)
returns void language plpgsql security definer set search_path = public as $fn$
declare
  l lineas_comision%rowtype;
  p polizas%rowtype;
  v_of uuid;
begin
  select * into l from lineas_comision where id = p_linea_id for update;
  if not found then raise exception 'That line no longer exists'; end if;
  select * into p from polizas where id = l.poliza_id;
  if p.id is null or p.agente_id is null then raise exception 'The policy has no agent on the Book'; end if;

  if p_seguir_book then
    select oficina_id into v_of from agentes where id = p.agente_id;
    update lineas_comision
       set agente_id = p.agente_id, oficina_id = coalesce(v_of, p.oficina_id), regla_match = 'manual'
     where id = l.id;
    insert into auditoria (entidad, entidad_id, accion, campo, valor_anterior, valor_nuevo, usuario, motivo)
    values ('lineas_comision', l.id, 'seguir_al_book', 'agente_id', l.agente_id::text, p.agente_id::text,
            auth.uid(), coalesce(p_nota, 'Paid as the Book says'));
  else
    update lineas_comision set regla_match = 'override_manual' where id = l.id;
    insert into auditoria (entidad, entidad_id, accion, campo, valor_anterior, valor_nuevo, usuario, motivo)
    values ('lineas_comision', l.id, 'mantener_contra_book', 'regla_match', l.regla_match, 'override_manual',
            auth.uid(), coalesce(p_nota, 'The line is right, the Book is wrong'));
  end if;
end $fn$;

-- ---------------------------------------------------------
-- 5. Las alertas, sólo las que mueven plata
-- ---------------------------------------------------------
-- Antes salían 4 banners rojos con ~$103.000 "en juego" y casi nada era plata:
--   - "37 duplicadas": 35 eran la misma póliza de Kemper (ver arriba), ahora unidas.
--   - "38 sin dueño, $49.533": prima del Book de pólizas que NUNCA cobraron una línea. Una
--     póliza sin agente que no trae comisión no le quita nada a nadie. Ahora cuenta sólo las que
--     tienen comisión encima, y el monto es esa comisión.
--   - "4 líneas contra el Book": una era el Book diciendo ARTURO GELPI, que es el código de la
--     agencia (la casa), contra la agente que de verdad vendió. La casa no le gana a un nombre
--     (migración 20261012000009), así que eso no es contradicción.
-- nivel: 'pago' = puede cambiar lo que se le paga a alguien; 'libro' = orden del Book, no mueve
-- plata. La pantalla de pago pone en rojo sólo las de 'pago'.
drop function if exists alertas_del_libro();
create function alertas_del_libro()
returns table (tipo text, titulo text, detalle text, n int, monto numeric, nivel text)
language sql stable as $fn$
  with casa as (
    select id from agentes where es_casa or coalesce(produccion_compartida, false)
  ),
  dup as (
    select p.numero_normalizado
      from polizas p
     where p.numero_normalizado is not null
       and not exists (select 1 from alerta_descartada d
                        where d.tipo = 'poliza_duplicada' and d.clave = p.numero_normalizado)
     group by p.numero_normalizado
    having count(*) > 1
  )
  select
    'oficina_cruzada'::text,
    a.nombre || ' is in ' || coalesce(oa.nombre, 'no office')
      || ' but has policies marked under ' || coalesce(op.nombre, 'no office'),
    count(*) || ' polic' || case when count(*) = 1 then 'y' else 'ies' end
      || ', ' || coalesce(sum(lc.n), 0) || ' commission line'
      || case when coalesce(sum(lc.n), 0) = 1 then '' else 's' end,
    count(*)::int,
    round(coalesce(sum(lc.com), 0), 2),
    'pago'::text
  from polizas p
  join agentes a on a.id = p.agente_id
  left join oficinas oa on oa.id = a.oficina_id
  left join oficinas op on op.id = p.oficina_id
  left join lateral (
    select count(*) as n, coalesce(sum(l.monto), 0) as com
      from lineas_comision l
     where l.poliza_id = p.id and l.estado in ('conciliado_auto', 'conciliado_confirmado')
  ) lc on true
  where p.oficina_id is distinct from a.oficina_id
  group by a.nombre, oa.nombre, op.nombre

  union all

  select
    'linea_vs_book',
    'Commission paid to an agent the Book does not show',
    'The Book was updated after the statement was matched, or the statement says someone else. '
      || 'Decide who keeps it',
    count(*)::int,
    round(coalesce(sum(lc.monto), 0), 2),
    'pago'
  from lineas_comision lc
  join polizas p on p.id = lc.poliza_id
  where lc.estado in ('conciliado_auto', 'conciliado_confirmado')
    and p.agente_id is not null and lc.agente_id is not null
    and p.agente_id <> lc.agente_id
    and coalesce(lc.regla_match, '') not in ('override_manual', 'manual')
    and p.agente_id not in (select id from casa)
  having count(*) > 0

  union all

  select
    'poliza_sin_dueno',
    'Policies with commission but no agent or office on the Book',
    count(distinct p.id) || ' polic' || case when count(distinct p.id) = 1 then 'y' else 'ies' end
      || ' with commission lines and nobody to pay',
    count(distinct p.id)::int,
    round(coalesce(sum(l.monto), 0), 2),
    'pago'
  from polizas p
  join lineas_comision l on l.poliza_id = p.id and l.estado <> 'descartado'
  where p.agente_id is null or p.oficina_id is null
  having count(*) > 0

  union all

  select
    'poliza_duplicada',
    'Same policy number under two different carriers',
    'Usually a number typed wrong in the Book. It does not change anyone''s pay',
    count(*)::int,
    0::numeric,
    'libro'
  from dup
  having count(*) > 0;
$fn$;

drop function if exists detalle_alertas_del_libro(text);
create function detalle_alertas_del_libro(p_tipo text default null)
returns table (
  tipo text, clave text, poliza_id uuid, compania text, grupo text, origen text, cliente text,
  ramo text, fecha_vigencia date, prima numeric, lineas int, comision numeric, cobro text,
  agente text, oficina text, se_queda boolean, linea_id uuid, agente_book text
)
language sql stable as $fn$
  with casa as (
    select id from agentes where es_casa or coalesce(produccion_compartida, false)
  ),
  pagos as (
    select l.poliza_id, count(*) as n, coalesce(sum(l.monto), 0) as com,
           string_agg(distinct asg.nombre || ' ' || coalesce(r.periodo, '?'), ', ') as quien
      from lineas_comision l
      join reportes r on r.id = l.reporte_id
      left join aseguradoras asg on asg.id = r.aseguradora_id
     group by l.poliza_id
  ),
  dup as (
    select p.numero_normalizado
      from polizas p
     where p.numero_normalizado is not null
       and not exists (select 1 from alerta_descartada d
                        where d.tipo = 'poliza_duplicada' and d.clave = p.numero_normalizado)
     group by p.numero_normalizado
    having count(*) > 1
  ),
  deriva as (
    select lc.*
      from lineas_comision lc
      join polizas p on p.id = lc.poliza_id
     where lc.estado in ('conciliado_auto', 'conciliado_confirmado')
       and p.agente_id is not null and lc.agente_id is not null
       and p.agente_id <> lc.agente_id
       and coalesce(lc.regla_match, '') not in ('override_manual', 'manual')
       and p.agente_id not in (select id from casa)
  ),
  filas as (
    select 'poliza_duplicada'::text as tipo, p.numero_normalizado as clave, p.id as poliza_id,
           coalesce(a.nombre, 'sin compania') as compania, coalesce(a.grupo, a.nombre, 'sin grupo') as grupo,
           p.origen, coalesce(c.nombre, 'sin cliente') as cliente, coalesce(p.ramo, '-') as ramo,
           p.fecha_vigencia, p.prima, coalesce(pg.n, 0)::int as lineas,
           round(coalesce(pg.com, 0), 2) as comision,
           coalesce(pg.quien, 'no cobro en ningun statement') as cobro,
           coalesce(g.nombre, 'sin agente') as agente, coalesce(o.nombre, 'sin oficina') as oficina,
           coalesce(pg.n, 0) > 0 as se_queda, null::uuid as linea_id, null::text as agente_book
      from polizas p
      join dup d on d.numero_normalizado = p.numero_normalizado
      left join pagos pg on pg.poliza_id = p.id
      left join aseguradoras a on a.id = p.aseguradora_id
      left join clientes c on c.id = p.cliente_id
      left join agentes g on g.id = p.agente_id
      left join oficinas o on o.id = p.oficina_id

    union all

    -- Un renglón por línea: dónde está hoy la comisión, y en agente_book lo que dice el Book.
    select 'linea_vs_book', coalesce(lc.numero_poliza_crudo, p.numero_poliza), p.id,
           coalesce(asg.nombre, 'sin compania') || ' ' || coalesce(r.periodo, '?'),
           coalesce(asg.grupo, asg.nombre, '-'), coalesce(lc.regla_match, '-'),
           coalesce(c.nombre, lc.nombre_asegurado_crudo, 'sin cliente'), coalesce(p.ramo, '-'),
           p.fecha_vigencia, lc.prima, 1, round(lc.monto, 2),
           coalesce(asg.nombre, '?') || ' ' || coalesce(r.periodo, '?'),
           coalesce(gl.nombre, 'sin agente') || ' (' || coalesce(ol.nombre, 'sin oficina') || ')',
           coalesce(ol.nombre, 'sin oficina'), true, lc.id,
           coalesce(gp.nombre, 'sin agente') || ' (' || coalesce(op.nombre, 'sin oficina') || ')'
      from deriva lc
      join polizas p on p.id = lc.poliza_id
      join reportes r on r.id = lc.reporte_id
      left join aseguradoras asg on asg.id = r.aseguradora_id
      left join clientes c on c.id = p.cliente_id
      left join agentes gl on gl.id = lc.agente_id
      left join oficinas ol on ol.id = gl.oficina_id
      left join agentes gp on gp.id = p.agente_id
      left join oficinas op on op.id = gp.oficina_id

    union all

    select 'oficina_cruzada', coalesce(g.nombre, 'sin agente'), p.id, coalesce(a.nombre, 'sin compania'),
           coalesce(a.grupo, a.nombre, 'sin grupo'), p.origen, coalesce(c.nombre, 'sin cliente'),
           coalesce(p.ramo, '-'), p.fecha_vigencia, p.prima, coalesce(pg.n, 0)::int,
           round(coalesce(pg.com, 0), 2), coalesce(pg.quien, 'no cobro en ningun statement'),
           coalesce(g.nombre, 'sin agente'), coalesce(o.nombre, 'sin oficina'), null::boolean,
           null::uuid, null::text
      from polizas p
      join agentes g on g.id = p.agente_id
      left join pagos pg on pg.poliza_id = p.id
      left join aseguradoras a on a.id = p.aseguradora_id
      left join clientes c on c.id = p.cliente_id
      left join oficinas o on o.id = p.oficina_id
     where p.oficina_id is distinct from g.oficina_id

    union all

    select 'poliza_sin_dueno', coalesce(p.numero_poliza, '-'), p.id, coalesce(a.nombre, 'sin compania'),
           coalesce(a.grupo, a.nombre, 'sin grupo'), p.origen, coalesce(c.nombre, 'sin cliente'),
           coalesce(p.ramo, '-'), p.fecha_vigencia, p.prima, pg.n::int, round(pg.com, 2), pg.quien,
           coalesce(g.nombre, 'sin agente'), coalesce(o.nombre, 'sin oficina'), null::boolean,
           null::uuid, null::text
      from polizas p
      join pagos pg on pg.poliza_id = p.id
      left join aseguradoras a on a.id = p.aseguradora_id
      left join clientes c on c.id = p.cliente_id
      left join agentes g on g.id = p.agente_id
      left join oficinas o on o.id = p.oficina_id
     where p.agente_id is null or p.oficina_id is null
  )
  select * from filas
   where p_tipo is null or filas.tipo = p_tipo
   order by filas.tipo, filas.clave, filas.se_queda desc nulls last, filas.compania;
$fn$;

-- ---------------------------------------------------------
-- 6. El mes de las ventas es el mes del Excel
-- ---------------------------------------------------------
-- El cruce ya cuenta una venta del 26 de octubre que vino en el Excel de noviembre como venta de
-- noviembre (mes_rep). La lista de meses de la pantalla tiene que decir lo mismo, si no ofrece
-- "octubre · Excel ✓" con una sola venta adentro.
create or replace function agentes_con_ventas()
returns table (agente_id uuid, agente text, pct numeric, meses text[], sin_resolver text)
language sql stable as $fn$
  with v as (
    select lv.agente_id, lv.agente_nombre_crudo,
           to_char(coalesce(mes_del_periodo(r.periodo), date_trunc('month', lv.fecha_venta)::date), 'YYYY-MM') as mes
      from lineas_venta lv
      left join reportes r on r.id = lv.reporte_id
  )
  select a.id, a.nombre, a.pct_sobre_prima,
         array_agg(distinct v.mes order by v.mes desc) filter (where v.mes is not null),
         null::text
    from v join agentes a on a.id = v.agente_id
   group by a.id, a.nombre, a.pct_sobre_prima
  union all
  select null::uuid, null::text, null::numeric,
         array_agg(distinct v.mes) filter (where v.mes is not null),
         string_agg(distinct coalesce(v.agente_nombre_crudo, '(sin productor)'), ', ')
    from v
   where v.agente_id is null
  having count(*) > 0;
$fn$;

-- ---------------------------------------------------------
-- 7. Correrlo una vez
-- ---------------------------------------------------------
select unir_polizas_del_mismo_grupo('Migración 20261218000002: misma póliza bajo Kemper y su compañía suscriptora')
       as filas_unidas;

notify pgrst, 'reload schema';
