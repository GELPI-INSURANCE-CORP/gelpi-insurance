-- =========================================================
-- Response tambien es Kemper
-- =========================================================
-- Arturo: "Response Ins Co es parte del grupo de Kemper, so pertenece a Kemper."
--
-- La migracion 20261012000004 armo el grupo KEMPER con tres patrones:
--
--     nombre ilike '%kemper%' or nombre ilike '%infinity%' or nombre ilike '%responsive%'
--
-- y "Response Ins Co" no contiene "responsive" -- es Response, no Responsive. Lo mismo
-- "Response Worldwide Ins Co". Las dos quedaron fuera de la familia por una letra.
--
-- COMO APARECIO. Chequeando el statement de Kemper, dos lineas quedaron sin asignar por $285.78:
-- la poliza 10276178301 de Juan Alberto Estopinan Miranda. El Book la tiene UNA sola vez y con
-- ese numero exacto, pero bajo "Response Ins Co". El cruce por numero de poliza solo mira dentro
-- del grupo, asi que no la alcanzo; se cayo al cruce por NOMBRE, encontro tres "Estopinan"
-- distintos en el Book y freno, que es lo que tiene que hacer cuando duda.
--
-- LA PRUEBA DE QUE SON LA MISMA FAMILIA no es el nombre, es la numeracion: de las 49 polizas que
-- el Book tiene bajo Response Ins Co y Response Worldwide Ins Co, 40 empiezan con el prefijo
-- 102, igual que 307 de las 413 del grupo Kemper. Mismo esquema. Y esa poliza en particular
-- aparece facturada dentro de un statement de Kemper.
--
-- QUE CAMBIA Y QUE NO. Solo el campo grupo, que significa "comparten los cargos de MVR y el
-- cruce de polizas". NO las fusiona: Response Ins Co y Response Worldwide Ins Co siguen siendo
-- companias separadas, con su propio statement de comisiones y su propio nombre en el Book. Es
-- exactamente lo mismo que se hizo con Infinity y Responsive.

update aseguradoras set grupo = 'KEMPER'
 where nombre ilike '%response%'
   and grupo is distinct from 'KEMPER';

-- El patron queda escrito para que la proxima compania de la familia no dependa de acordarse:
-- '%response%' cubre tanto Response como Responsive.
comment on column aseguradoras.grupo is
  'Companias que pertenecen al mismo grupo y comparten los cargos por MVR y el cruce de polizas '
  'por numero: Kemper, Infinity, Responsive, Response Ins Co y Response Worldwide Ins Co mandan '
  'un solo archivo de MVR entre todas y usan la misma numeracion de polizas (prefijo 102). NO '
  'las fusiona: cada una sigue teniendo su propio statement de comisiones.';

notify pgrst, 'reload schema';

-- ---------------------------------------------------------
-- Volver a cruzar lo que habia quedado afuera
-- ---------------------------------------------------------
-- Las lineas que no engancharon por esto siguen sin agente hasta que se vuelvan a mirar.
--
-- Se nombran UNA POR UNA las que se tocan, y no "todas menos las conciliadas": 'descartado' y
-- 'duplicado_sospechoso' tambien estan sin conciliar, pero son decisiones que alguien tomo a
-- proposito y volver a matchearlas las desharia en silencio. 'en_espera' SI entra: ahi caen las
-- cancelaciones que no encontraron su original, que es justo lo que este cambio arregla.
do $do$
declare r record; n integer := 0;
begin
  for r in
    select l.id
      from lineas_comision l
      join reportes rep on rep.id = l.reporte_id
      join aseguradoras a on a.id = rep.aseguradora_id
     where a.grupo = 'KEMPER'
       and l.estado in ('pendiente', 'sin_identificar', 'mismatch', 'en_espera')
  loop
    perform matchear_linea(r.id);
    n := n + 1;
  end loop;
  raise notice 'Vueltas a mirar: % lineas de la familia Kemper', n;
end $do$;

-- ---------------------------------------------------------
-- Comprobacion
-- ---------------------------------------------------------
select a.nombre                                   as compania,
       a.grupo,
       (select count(*) from polizas p where p.aseguradora_id = a.id) as polizas_en_el_book
  from aseguradoras a
 where a.grupo = 'KEMPER'
 order by 3 desc;
