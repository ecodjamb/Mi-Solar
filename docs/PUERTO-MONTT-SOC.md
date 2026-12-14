# SOC Mi Solar en Puerto Montt

El motor se ejecuta tras respaldar la telemetría de Puerto Montt. Usa la instalación
`site:3` y verifica además el número de serie configurado al escribir. La batería
de El Arrayán sigue usando los datos originales de su inversor, al igual que los
controles de ambos sitios. El cálculo no consulta los proveedores ni envía órdenes.

## Cálculo y disponibilidad

- Banco inicial NIMAC LiFePO₄, 2S3P, 450 Ah, 25,6 V, 11,52 kWh. La curva ajustable es
  una referencia de reposo. Sus extremos no definen protecciones del inversor.
- Se integra la corriente DC con intervalos reales, sin repetir un minuto ya
  contabilizado. Se descartan muestras fuera de orden, sin fecha fiable o
  demasiado antiguas. Se omiten intervalos superiores al máximo configurado.
- Antes de la primera sincronización, el reposo confirmado permite una corrección
  gradual por voltaje. Después se conserva el balance del banco en vez de sustituirlo
  por la curva. Si falta corriente y potencia DC se conserva el último saldo calibrado.
- La primera muestra nueva y válida dentro de 27,4 ±0,05 V con corriente DC
  **de entrada de 0 a 0,5 A** sincroniza el SOC a 100 %. No se exige historial de
  absorción ni esperar 30 minutos. La sincronización no se repite mientras continúe
  la flotación; una descarga fuera de la banda o 2 Ah de descarga acumulada la rearma.
- Desde el 100 % se descuentan Ah de descarga y se suman Ah de carga con eficiencia
  del 99 %. El registro en kWh integra la potencia DC del banco. Ya incluye lo que
  la batería entrega para alimentar la casa y el inversor; restar además el consumo
  AC duplicaría energía y podría contar energía proveniente de la red o de los paneles.
- El voltaje se compensa con una resistencia experimental de 5 mΩ. El estimador
  aprende únicamente de escalones simultáneos de tensión y corriente de hasta
  10 segundos, con generación y carga AC estables. Con la frecuencia normal de
  varios minutos se conserva la resistencia configurada. La corrección por
  compensación está desactivada por defecto y, aun habilitada, exige medición
  de alta confianza y reposo.
- Los porcentajes se clasifican con intervalos sin superposición. `batterySocWarning`
  se activa debajo del 30 % del SOC estimado o de la equivalencia en la curva de
  voltaje. `batterySocColor` expresa el color. Las alertas baja y crítica configurables
  son indicadores informativos dentro de la API.
- El historial visible comienza con el despliegue. Las series anteriores pueden
  tener SOC vacío aunque conserven sus datos de energía. No hay reconstrucción
  retroactiva automática.

## API y pantallas

- El contrato de telemetría mantiene `batteryCapacity` y el SOC canónico como
  compatibilidad. En Puerto Montt ambos devuelven SOC Mi Solar o `null` si aún no hay
  estimación. Los detalles agregan `batterySocCalculated`, `batterySocVoltage`, el
  método, la confianza, el aviso, la calibración y la fecha del último dato.
- `GET /api/devices/site:3/battery-soc` devuelve parámetros y estado. La ruta
  `/history` agrega la serie reciente y promedios por día, mes y año, calculados
  con muestras registradas dentro de los últimos 366 días, y el historial de
  cambios. Ambas requieren permiso de lectura solar. `PATCH /settings` usa el
  permiso existente de gestión de credenciales para guardar/restaurar parámetros
  o calibrar. La ruta no escribe parámetros físicos.
- El monitor y ESP32 pueden usar `GET /api/public/monitor`: seleccionar la entrada
  con `key === "site:3"` y leer `realtime.batteryCapacity`,
  `realtime.batterySocColor`, `realtime.batteryDataStale` y
  `realtime.batterySocLastUpdate`. Para `null` o campo ausente, mostrar «—». No
  interpretar `null` como 0 %. El repositorio no contiene firmware ESP32; los
  equipos que lean directamente del inversor requieren ajustar su cliente.
- El SOC Voltronic y su diferencia quedan disponibles en el detalle y los
  gráficos técnicos bajo sesión autenticada, además de conservarse en la
  telemetría permanente. Inicio, Monitor y ESP32 usan SOC Mi Solar como valor principal.
- Se preserva la revisión anterior al actualizar. Si se usaba la curva estándar de
  v8.81.0, se reemplaza por la nueva. Las curvas personalizadas se conservan.

## Almacenamiento y publicación

Aplicar primero `supabase/migrations/20261213203436_puerto_montt_soc.sql` en el
proyecto de Mi Solar y verificar políticas y acceso del backend. La tabla
`puerto_montt_soc` es un registro de solo adición protegido con RLS y el control
existente de acceso del servidor; no modifica las tablas de telemetría. Cada
fila conserva versión, configuración y estado. Una clave primaria de revisión
impide que dos instancias calculen y guarden sobre el mismo estado previo.

Publicar siguiendo el flujo habitual de la rama principal.
Comprobar dos rondas de telemetría, comparar Inicio, API y Monitor con la misma
muestra y verificar que El Arrayán mantiene su SOC de origen. Si aún no hay
calibración, mostrar «pendiente de calibración». Con el dispositivo físico
disponible, verificar que el firmware del ESP32 respeta valor nulo y color.

`npm run release:check` incluye pruebas de motor, reinicio serializado, reintento
concurrente simulado, ausencia de falsas calibraciones y contrato del monitor.
