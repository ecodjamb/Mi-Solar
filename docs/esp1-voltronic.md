# Fuente paralela ESP32-1 / Voltronic

`POST /api/esp1/telemetry` recibe muestras sin mezclar estadísticas con i.Solar. Solo acepta el dispositivo registrado y su token individual. La clave `(device_id, sample_id)` evita duplicar datos cuando se reintenta un envío. No reutiliza permisos de Alexa, Domótica ni del actualizador remoto. Hasta v8.81.21, las tramas completas se guardaban en `esp1_voltronic_samples`.

Para habilitarlo: aplicar las migraciones ESP1, incluida `20261229225000_esp1_minute_archive.sql`, configurar el ID y SHA‑256 del token del dispositivo en el servidor, desplegar Mi Solar y provisionar la otra copia del token únicamente en el ESP32-1. Desde v0.3.5 la instalación forma parte de la muestra: `arrayan` o `puerto-montt`; los registros anteriores permanecen sin etiqueta en vez de asignarse por el ID del lector. Comprobar con una muestra real que responde HTTP 200, `archived: true`, y que repetirla devuelve `duplicate: true`. Si faltan variables o la base no responde, el firmware conserva su envío pendiente.

Esta fuente de telemetría no determina el SOC de Puerto Montt ni ordena acciones al inversor. Pruebas locales: `node --test tests/esp1-telemetry.test.js tests/esp1-live.test.js`.

## Actualización v8.81.22

La ruta de ingesta de ESP1 conserva la cadencia de cinco segundos y acepta cada
captura una vez. Guarda un resumen por minuto e instalación (promedio, mínimo,
máximo y recuento por métrica numérica) y actualiza una única fila de estado en
vivo por instalación. Una muestra atrasada puede completar su minuto, pero no
desplaza al dato en vivo. Si no tiene hora, no se inventa un minuto. El archivo
detallado previo se conserva sin modificaciones.

Los clientes web consultan ese estado directamente en Supabase cada cinco
segundos mientras están visibles, con una clave exclusivamente publicable y
sin acceso al archivo privado. Solo usan la ruta Vercel de respaldo si falla
la consulta directa. El POST autenticado del lector aún pasa por Vercel.
Con microSD, el ESP1 mantiene localmente las tramas de cinco segundos; hasta
instalarla, la RAM solo cubre una interrupción breve.
