# SOC útil Puerto Montt — motor 4.0.0

Desde v8.81.27, el SOC visible de Puerto Montt se calcula por energía útil:
`max(0,min(100,(saldo físico Wh - 2304)/9216*100))`. Capacidad física de
referencia 11520 Wh; reserva 2304 Wh; recarga acreditada 95%. Se preserva el
saldo físico incluso por debajo de la reserva. El porcentaje visible es entero,
sin redondear internamente el saldo ni los intervalos. No afecta El Arrayán.

ESP1 archiva puntos PI30 independientes (tiempo de captura, tensión, amperajes
directos, PV y carga). Dos puntos válidos separados hasta 15 s delimitan un
intervalo; se integra V×I con tiempo real y se separan carga/descarga al cruzar
cero. iSolar delimita intervalos de respaldo de hasta 10 min, únicamente en
tramos no cubiertos por ESP1 y con corriente medida. Sin ambos, se estima una
descarga a partir del perfil diurno/nocturno y última descarga (+30%, mínimo
200 W antes del margen); no se acredita carga no medida. El perfil se conserva
desde la versión previa y se actualiza con mediciones.

La base se migra desde el último saldo Wh calibrado, nunca se reinicia
arbitrariamente. Se conservan historial, configuración y motor Ah anterior como
diagnóstico. Diez minutos continuos de flotación (27.4 V ±0.05, 0 A, alimentación
comprobable) después de una recarga medida de al menos 10 Wh permiten volver a
calibrar; un corte invalida la evidencia pendiente. El 0% visible no equivale a
batería físicamente vacía. Una lectura ausente no se convierte en cero.

Supabase conserva los puntos de cada minuto junto al archivo existente y
checkpoints compactos. El motor recomputa desde el checkpoint anterior a una
muestra tardía, por bloques de hasta seis horas; un contador de cambios y CAS
evitan carreras y duplicados. El histórico corregido no sobrescribe el histórico
anterior a la activación. Una estimación abierta se calcula sin persistir y se
reemplaza por el cálculo confirmado al recuperar datos. No es posible
reconstruir mediciones que el dispositivo no guardó o transmitió, y el perfil
no prueba el consumo real. Un respaldo local de 5 minutos permite
reconciliación parcial; no se cambia el firmware de ESP1.

La API privada conserva precisión; el monitor público y pantallas muestran
enteros. Se publica solamente el saldo y calidad, no los puntos privados.
Las vistas muestran una estimación marcada si ambas fuentes se caen mientras
el servidor sigue accesible; sin internet en el cliente se conserva el último
saldo recibido, marcado desactualizado.

## Descripción del motor anterior (diagnóstico y migración)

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
- Sin una flotación válida no se inventa un saldo: el SOC actual queda pendiente.
  Se preservan las referencias históricas que sí califican. La curva, el voltaje
  compensado y la lectura Voltronic se conservan como diagnóstico, sin ajustar el SOC.
- La primera muestra nueva y válida dentro de 27,4 ±0,05 V con corriente DC
  **medida de exactamente 0 A** sincroniza el SOC a 100 %. Una lectura de 1 A no califica. No se exige historial de
  absorción ni esperar 30 minutos. La sincronización no se repite mientras continúe
  la flotación. Después de descargar, se exige evidencia de una nueva recarga:
  dos muestras cercanas con corriente y potencia de entrada, o una transición
  confirmada por el inversor desde carga/absorción a flotación. Un 0 A de reposo
  no borra el saldo. El primer anclaje válido no requiere historial de recarga.
  Los anclajes previos de corriente distinta de cero se conservan en el historial,
  pero el cálculo actual espera una nueva referencia a 0 A.
- Desde el motor 3.5.0, si ya existe una base y se pierde telemetría por más del
  intervalo máximo (16 minutos por defecto), las dos primeras muestras válidas
  de la misma fuente pueden volver a fijar 100 % si ambas están en la banda de
  flotación, con 0 A medidos, sin descarga y separadas por un intervalo normal.
  La primera no cambia la base; una muestra incompatible cancela la confirmación
  y un segundo corte exige una nueva pareja. El nuevo ciclo empieza en la segunda
  muestra, sin acreditar recarga retroactiva ni borrar el débito del ciclo cerrado.
- Desde el 100 % se descuentan Ah de descarga y se suman Ah de carga con eficiencia
  del 99 %. No se redondea la corriente antes de integrar. Si falta el amperaje pero
  existe potencia DC de la batería, los Ah se estiman con el voltaje **nominal fijo** del
  banco, no con el voltaje instantáneo. Sin ambos, el último saldo calibrado se conserva.
  La corriente estimada de esta forma no inicia una calibración.
- El registro permanente suma la potencia DC del banco y el consumo AC de la casa
  por separado. Cuando solo la batería alimenta al sistema y ambas mediciones son
  compatibles, se registra el aporte AC a la casa y se estima el consumo y pérdidas
  del inversor por diferencia. Con fuentes mezcladas, la descarga se conserva
  íntegra y queda sin desglose. Ninguna de estas partidas se vuelve a restar del SOC.
- El voltaje se compensa con una resistencia experimental de 5 mΩ. El estimador
  aprende únicamente de escalones simultáneos de tensión y corriente de hasta
  10 segundos, con generación y carga AC estables. Con la frecuencia normal de
  varios minutos se conserva la resistencia configurada. El voltaje compensado es
  exclusivamente diagnóstico.
- Los porcentajes se clasifican con intervalos sin superposición. `batterySocWarning`
  se activa solo debajo del 30 % del SOC calculado. `batterySocColor` expresa el
  color. Las alertas baja y crítica configurables
  son indicadores informativos dentro de la API.
- El historial visible comienza con el despliegue. Las series anteriores pueden
  tener SOC vacío aunque conserven sus datos de energía. No hay reconstrucción
  retroactiva automática.

## API y pantallas

Desde v8.81.7 se guarda un saldo por Wh; a partir de v8.81.11 se usa como porcentaje
visible de Puerto Montt en Inicio y Monitor, cuando existe un ciclo válido.
El balance por Ah se conserva como referencia y sigue en los campos anteriores de
la API, respetando el contrato de las integraciones, notificaciones y automatizaciones.
La presentación usa `batteryDisplaySoc` y `batteryDisplayEnergyAvailableWh`.
Comienza en una muestra nueva de flotación válida con exactamente 0 A medidos. La base inicial
es la capacidad nominal de 11.520 Wh, no una capacidad medida. La energía disponible
se calcula por separado restando la reserva configurada (20 % inicialmente).

Entre muestras se integra la potencia DC en cada dirección con el tiempo real.
Se descuenta la descarga y se acredita la recarga con un factor inicial provisional
de 0,95, independiente del 0,99 que se aplica a los Ah. No se contabiliza el consumo
AC de la casa una segunda vez. Los tramos con potencia derivada se identifican.
A partir de v8.81.12 los cortes descuentan descarga estimada, separada del registro
medido y sin acreditar recarga. Para un corte cerrado de hasta 30 minutos con
descarga en ambos extremos se usa la media de ambos, multiplicada por 1,30.
Para un corte abierto, más largo o con cambio de signo, se usa el mayor entre
la descarga reciente, la del extremo conocido y el percentil 90 de las medias
horarias observadas en un horario comparable de Chile (día: 08:00–20:00; noche:
20:00–08:00). Con menos de cuatro horas comparables se usa como referencia
200 W ajustables, también antes del +30 %. La estimación provisional se reemplaza
al reanudarse la señal y no se suma dos veces. No reconstruye huecos ya
cerrados por versiones anteriores. El margen no garantiza un mínimo real.
El campo `batteryFloatBaseAt` muestra la última sincronización válida a 0 A,
en hora de Chile en Inicio y Monitor, sin avanzar por muestras repetidas de flotación.
Si cambia la capacidad de referencia
o el factor de Wh, la comparación espera una nueva flotación para iniciar la serie
con esos parámetros. El histórico conserva hasta ocho cierres recientes de flotación
a flotación para comparar ambos métodos antes de considerar un cambio del principal.

- El contrato de telemetría mantiene `batteryCapacity` y el SOC canónico como
  compatibilidad. En Puerto Montt ambos devuelven SOC Mi Solar o `null` si aún no hay
  estimación. Los detalles agregan `batterySocCalculated`, `batterySocVoltage`, el
  método, la confianza, el aviso, la calibración y la fecha del último dato.
- `GET /api/devices/site:3/battery-soc` devuelve parámetros y estado. La ruta
  `/history` agrega la serie reciente y promedios por día, mes y año, calculados
  con muestras registradas dentro de los últimos 366 días, y el historial de
  cambios. Ambas requieren permiso de lectura solar. `PATCH /settings` usa el
  permiso existente de gestión de credenciales para guardar/restaurar parámetros.
  El SOC no se recalibra manualmente ni por reposo. La ruta no escribe parámetros físicos.
- `batteryAccountingSince` y los campos `batteryTotal*Wh` / `batteryTotal*Ah`
  incluyen el registro acumulado en el detalle autenticado y no amplían la API pública.
  No se reinician al sincronizar ni rellenan huecos de medición.
- Monitor 1 (ESP32) usa `GET /api/public/monitor`. Desde v8.81.13, para
  `key === "site:3"`, los campos compatibles `realtime.batteryCapacity`,
  `realtime.batterySocCalculated` y `realtime.batterySoc` sirven el valor Wh
  de `batteryDisplaySoc` o `null` si aún no existe un ciclo Wh válido. No
  recurren al valor por Ah ni al del inversor. La antigüedad se indica por
  separado en `realtime.batteryDataStale` y `realtime.batterySocLastUpdate`.
  Para `null` o campo ausente, mostrar «—», no 0 %. No requiere actualizar
  el firmware que ya consulte esta API. Las API privadas no cambian.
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
