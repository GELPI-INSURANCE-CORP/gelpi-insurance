-- =========================================================
-- Dos indices que faltaban en las cotizaciones
-- =========================================================
-- Se crearon mientras se buscaba por que se moria el cruce de MVR. No arreglaron el timeout --
-- el OR de tres terminos obliga igual a recorrer la tabla entera, lo comprobe con explain
-- analyze: 43.6 ms por cargo antes y despues. Van igual porque el apellido se busca por prefijo
-- desde varios lados y la tabla solo crece.
--
-- Quedan escritos para que una base recreada desde cero sea identica a la que esta corriendo.

create index if not exists lineas_cotizacion_apellido_norm_pat
  on lineas_cotizacion (apellido_norm text_pattern_ops);

create index if not exists lineas_cotizacion_agente_notnull
  on lineas_cotizacion (apellido_pre13) where agente_id is not null;

analyze lineas_cotizacion;
