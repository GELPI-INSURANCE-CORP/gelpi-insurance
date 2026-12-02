-- =========================================================
-- El alta manual necesita mas campos
-- =========================================================
-- Arturo, 2 de diciembre: "necesito poder entrar una poliza manual y poder ponerle mas
-- informacion al sistema".
--
-- El formulario de alta manual se ha usado 199 veces, asi que no es un rincon: es una via
-- principal de entrada de datos. Y le faltan campos que la tabla YA TIENE:
--
--     fecha_vencimiento   la columna existe desde el init, el formulario no la pregunta
--     estado              idem -- y por eso HOY NO SE PUEDE dar de alta una poliza cancelada
--     direccion           en clientes, tampoco se pregunta
--
-- Lo de estado no es cosmetico. Hoy mismo, con el chargeback de Anthony Gibson, el problema fue
-- justo ese: la poliza estaba cancelada, QQ no la exporta al Book porque el Book es de polizas
-- ACTIVAS, y el sistema no tenia de donde sacar el dueño. Poder meterla a mano marcada como
-- cancelada es la salida para ese caso, y hoy el formulario no deja.
--
-- Lo unico que falta de verdad en la tabla son las notas: por que se dio de alta a mano. Esa
-- explicacion hoy no se guarda en ningun lado y es justo lo que alguien va a querer leer dentro
-- de seis meses cuando se pregunte de donde salio esta poliza.

alter table polizas add column if not exists notas text;

comment on column polizas.notas is
  'Por que esta poliza esta en el sistema y que hay que saber de ella. Se usa sobre todo en las '
  'dadas de alta a mano: "cancelada, QQ no la exporta al Book", "el cliente la movio de oficina", '
  '"endoso pendiente de confirmar". No lo lee ningun proceso -- es para la persona que la mire '
  'despues.';

notify pgrst, 'reload schema';

-- ---------------------------------------------------------
-- Comprobacion
-- ---------------------------------------------------------
select column_name, data_type
  from information_schema.columns
 where table_name = 'polizas'
   and column_name in ('notas', 'fecha_vencimiento', 'estado')
 order by column_name;
