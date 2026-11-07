-- =========================================================
-- El cruce de MVR, por tandas
-- =========================================================
-- Arturo: "el programa colapso, los cargos por MVR de Progressive estan dando problemas".
--
-- QUE PASABA. El archivo de Progressive del 7 de noviembre entro entero y bien -- 434 cargos,
-- $2,507.04, identico al CSV. Lo que murio fue el paso siguiente:
--
--     procesar_costos: canceling statement due to statement timeout
--
-- Como el reparto se cancela ENTERO, los 434 cargos quedaron en 'pendiente' y la pantalla los
-- mostraba todos en "Falta decidir". Desde afuera se ve igual que si no hubiera leido el archivo.
--
-- LA MEDIDA, no la sospecha. Con explain analyze sobre los datos de verdad:
--
--     matchear_costo, 20 cargos reales ......... 1275 ms  ->  63.8 ms por cargo
--     de eso, buscar candidatos ................   43.6 ms  (68%)
--     434 cargos ............................... 27.7 segundos
--
-- Y el escaneo no es de las 1,678 cotizaciones de octubre: matchear_costo recorre lineas_cotizacion
-- ENTERA -- 6,091 filas, todos los meses que se han subido -- una vez por cada cargo. O sea que
-- esto no se rompio: se le fue acabando la pista a medida que el archivo crecio (389 -> 434) y el
-- padron de cotizaciones tambien. El mes que viene habria pasado igual aunque nadie tocara nada.
--
-- QUE CAMBIA AQUI. Nada del cruce: matchear_costo no se toca, ni un umbral, ni una regla, ni el
-- orden de las salidas. Un cargo que hoy cae en Nadira va a seguir cayendo en Nadira. Lo unico
-- que cambia es COMO se recorren los cargos:
--
--   1. La funcion tiene su propio statement_timeout. 28 segundos es mucho para una consulta
--      suelta y poco para este trabajo; el limite de 8s del rol no es el que corresponde aca.
--   2. Se puede pedir de a tandas. Asi ninguna llamada dura demasiado, y -- lo importante -- si
--      una se cae, lo ya repartido QUEDA repartido y el reintento sigue donde quedo en vez de
--      empezar de cero. Hoy una tanda que se cae bota las 434.
--
-- El cierre del reporte y heredar_por_cotizacion corren solo cuando ya no queda nada pendiente:
-- heredar reparte entre cargos que comparten cotizacion, asi que a medias daria mal.

drop function if exists procesar_costos(uuid);

create or replace function procesar_costos(p_reporte_id uuid, p_limite int default null)
returns table (estado text, n bigint)
language plpgsql
-- El trabajo es largo de verdad y tiene su propio techo. No hereda los 8s del rol.
set statement_timeout = '300s'
as $fn$
declare
  x uuid;
  v_ok bigint; v_exc bigint; v_total bigint; v_mes date; v_faltan bigint;
begin
  if p_limite is null then
    -- Todas. Es lo que hace un reproceso a mano: vuelve a mirar hasta lo ya resuelto.
    for x in select lc.id from lineas_costo lc where lc.reporte_id = p_reporte_id loop
      perform matchear_costo(x);
    end loop;
  else
    -- Por tandas: SOLO lo que nadie miro todavia. Es lo que permite reanudar.
    for x in select lc.id from lineas_costo lc
              where lc.reporte_id = p_reporte_id
                and lc.estado = 'pendiente'
              order by lc.fila
              limit p_limite
    loop
      perform matchear_costo(x);
    end loop;
  end if;

  select count(*) into v_faltan
    from lineas_costo lc
   where lc.reporte_id = p_reporte_id and lc.estado = 'pendiente';

  -- Cerrar a medias seria peor que no cerrar: heredar_por_cotizacion reparte entre cargos que
  -- comparten cotizacion, y con la mitad sin mirar repartiria sobre datos incompletos.
  if v_faltan = 0 then
    perform heredar_por_cotizacion(p_reporte_id);

    select count(*) filter (where lc.estado in ('conciliado_auto','conciliado_confirmado','cuenta_casa')),
           count(*) filter (where lc.estado in ('sin_identificar','pendiente')),
           count(*)
      into v_ok, v_exc, v_total
      from lineas_costo lc
     where lc.reporte_id = p_reporte_id;

    update reportes
       set estado = case when v_exc > 0 then 'matcheado' else 'cerrado' end,
           total_lineas = v_total,
           total_ok = v_ok,
           total_excepciones = v_exc
     where id = p_reporte_id;

    -- El QuoteReport del mismo mes que todavia este suelto se cuelga de este MVR.
    select mes_del_periodo(periodo) into v_mes from reportes where id = p_reporte_id;
    if v_mes is not null then
      update reportes cot
         set subido_con_id = p_reporte_id
       where cot.tipo = 'cotizaciones'
         and cot.subido_con_id is null
         and mes_del_periodo(cot.periodo) = v_mes;
    end if;
  end if;

  return query
    select lc.estado, count(*) from lineas_costo lc
     where lc.reporte_id = p_reporte_id group by lc.estado order by 2 desc;
end $fn$;

comment on function procesar_costos is
  'Le busca dueno a los cargos de un reporte de MVR. Con p_limite mira solo esa cantidad de '
  'cargos todavia pendientes y deja el resto para la proxima llamada: asi una tanda que se cae '
  'no bota lo ya repartido. El reporte se cierra unicamente cuando no queda ningun pendiente.';

notify pgrst, 'reload schema';
