-- =========================================================
-- Borrar y recruzar tampoco caben en ocho segundos
-- =========================================================
-- Arturo, 2 de diciembre: "no puedo borrar un statement que subi por error... el de 821 missing
-- no me deja reprocesarlo ni borrarlo, pense que habiamos arreglado el programa".
--
-- Tenia razon en quejarse. El 7 de noviembre encontre que el rol `authenticated` tiene
-- statement_timeout = 8s y que por eso moria el cruce de MVR. Le puse techo propio a
-- procesar_costos... y SOLO a procesar_costos. Las otras dos funciones pesadas que se llaman
-- desde el navegador quedaron sin techo:
--
--     procesar_costos    -> statement_timeout = 300s   (arreglado el 7 de noviembre)
--     procesar_matching  -> SIN AJUSTES                (volver a cruzar un statement)
--     borrar_reporte     -> SIN AJUSTES                (borrar un statement)
--
-- Y son justo las dos que le fallaron. El agujero lo deje yo.
--
-- COMO SE VE DESDE AFUERA. borrar_reporte sobre un statement de 936 lineas con 1,301 excepciones
-- tarda mas de 8 segundos, asi que PostgREST devuelve HTTP 500 y la pantalla cierra el modal sin
-- decir nada. Parece que borro. No borro. Comprobado en vivo: la misma llamada corrida como
-- postgres devuelve 2808 lineas borradas, y corrida como authenticated con el limite de 8s
-- devuelve timeout.
--
-- QUE NO SE HIZO, A PROPOSITO. La primera idea fue marcar borrar_reporte como security definer:
-- correria como dueno y el RLS dejaria de evaluarse fila por fila. Es mas rapido y esta mal --
-- le quita a la base su propio control de acceso para ganar segundos, y eso no se decide de
-- pasada en medio de un arreglo. Si algun dia hace falta, que sea su propia conversacion.
--
-- Esto no toca el control de acceso: el RLS se sigue aplicando igual. Solo deja que el trabajo
-- termine en vez de cancelarse a la mitad.

alter function borrar_reporte(uuid, text)  set statement_timeout = '120s';
alter function procesar_matching(uuid)     set statement_timeout = '300s';

comment on function borrar_reporte is
  'Borra un statement y sus lineas, guardando el motivo. Tiene statement_timeout propio porque '
  'un statement grande no cabe en los 8s del rol authenticated: sin eso la llamada vuelve con un '
  '500 y la pantalla no borra nada sin decirlo.';

-- ---------------------------------------------------------
-- Comprobacion
-- ---------------------------------------------------------
select proname as funcion,
       coalesce(array_to_string(proconfig, ' | '), 'SIN AJUSTES') as ajustes,
       prosecdef as security_definer
  from pg_proc
 where proname in ('borrar_reporte', 'procesar_costos', 'procesar_matching')
 order by 1;
