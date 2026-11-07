-- =========================================================
-- La cotizacion tiene que ser de la fecha del cargo
-- =========================================================
-- Un cargo por MVR lo causa alguien corriendo un record de manejo MIENTRAS cotiza. La cotizacion
-- y el cargo pasan el mismo dia, o con pocos dias de diferencia. Pero la busqueda de candidatos
-- no filtraba por fecha: miraba las 6,091 cotizaciones de TODOS los meses cargados -- el
-- comentario del propio codigo dice "las cotizaciones del mes" y la consulta no lo hacia.
--
-- La penalidad por distancia existe pero topa en 15 puntos:
--
--     - case when q.fecha is null or c.fecha_orden is null then 5
--            else least(abs(q.fecha - c.fecha_orden) / 10.0, 15) end
--
-- O sea que un apellido que da 95 de parecido sigue dando 80 aunque la cotizacion sea de hace un
-- ano, y 80 esta muy por encima del minimo de 55. El tope convierte "hace mucho" en "da igual".
--
-- MEDIDO sobre los 336 cargos de octubre que se asignaron por cotizacion:
--
--     hasta 31 dias ....... 308 cargos   $1,906.54   (de 0 a 26 dias)
--     32 a 45 dias .........  6 cargos      $32.00
--     46 a 90 dias .........  5 cargos      $24.00
--     mas de 90 dias ....... 17 cargos      $72.00   (de 98 a 418 dias)
--
-- 418 dias. Un MVR corrido en septiembre de 2026 cobrado a la oficina que cotizo a esa persona en
-- julio de 2025. Son 22 cargos y $96.00 -- poca plata, pero cobrada a quien no es.
--
-- Los que ya no enganchen por aqui NO quedan sueltos: siguen de largo al Book, que es el registro
-- oficial de quien es cada cliente, y despues a lo ya decidido a mano. Los que no encuentren
-- nada en ningun lado salen "sin identificar", que es lo correcto: preguntar es mejor que
-- cobrarle a la oficina equivocada por una cotizacion de hace un ano.
--
-- 45 dias y no 31 porque un cargo de principios de mes puede venir de una cotizacion de fin del
-- mes anterior. Queda en configuracion por si hay que moverlo sin tocar codigo:
--
--     update configuracion set valor = '60' where clave = 'dias_cotizacion_mvr';
--
-- EL RESTO DE matchear_costo NO SE TOCA. Por eso el cambio se hace sobre la definicion que esta
-- corriendo en la base (pg_get_functiondef) en vez de volver a escribir la funcion entera: asi no
-- hay forma de que se me cuele una diferencia al transcribir 300 lineas de reglas. Las dos
-- sustituciones se cuentan antes de aplicarse y si alguna no aparece exactamente una vez, no se
-- cambia nada.

do $do$
declare
  src text; nueva text; viejo_decl text; nuevo_decl text; viejo_from text; nuevo_from text; n int;
begin
  src := pg_get_functiondef('matchear_costo(uuid)'::regprocedure);

  -- 1) La ventana, leida una sola vez por cargo y no una vez por cotizacion candidata.
  viejo_decl := '  v_umbral numeric := cfg_num(''umbral_costo'', 55);';
  nuevo_decl := '  v_umbral numeric := cfg_num(''umbral_costo'', 55);' || chr(10) ||
                '  v_dias numeric := cfg_num(''dias_cotizacion_mvr'', 45);';

  n := (length(src) - length(replace(src, viejo_decl, ''))) / length(viejo_decl);
  if n <> 1 then raise exception 'La declaracion aparece % veces, esperaba 1. No toco nada.', n; end if;

  -- 2) El filtro de fecha. Va ANTES del OR de apellidos a proposito: es una comparacion de dos
  --    fechas y descarta la mayoria de las filas antes de llegar al parecido por trigramas, que
  --    es lo caro.
  viejo_from := 'from lineas_cotizacion q' || chr(10) ||
                '     where q.agente_id is not null' || chr(10) ||
                '       and (';
  nuevo_from := 'from lineas_cotizacion q' || chr(10) ||
                '     where q.agente_id is not null' || chr(10) ||
                '       -- La cotizacion tiene que estar cerca del cargo en el tiempo. Los nulos' || chr(10) ||
                '       -- pasan igual que antes: hay 70 cargos sin fecha de orden y 3 cotizaciones' || chr(10) ||
                '       -- sin fecha, y excluirlos seria quitarles la unica salida que tienen.' || chr(10) ||
                '       and (c.fecha_orden is null or q.fecha is null' || chr(10) ||
                '            or abs(q.fecha - c.fecha_orden) <= v_dias)' || chr(10) ||
                '       and (';

  n := (length(src) - length(replace(src, viejo_from, ''))) / length(viejo_from);
  if n <> 1 then raise exception 'El bloque from aparece % veces, esperaba 1. No toco nada.', n; end if;

  nueva := replace(replace(src, viejo_decl, nuevo_decl), viejo_from, nuevo_from);
  execute nueva;
  raise notice 'matchear_costo: ventana de % dias aplicada', 45;
end $do$;

-- configuracion.valor es jsonb y la tabla no tiene columna de descripcion: los numeros se
-- guardan como numero JSON pelado, igual que umbral_memoria = 88 o ventana_dias_vigencia = 5.
-- Se inserta solo si no esta, sin depender de que clave tenga restriccion unica.
insert into configuracion (clave, valor)
select 'dias_cotizacion_mvr', '45'::jsonb
 where not exists (select 1 from configuracion where clave = 'dias_cotizacion_mvr');

notify pgrst, 'reload schema';
