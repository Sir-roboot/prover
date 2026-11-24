# Entregable 2: decisiones y dudas para revisión

Este documento registra las decisiones tomadas para continuar sin detener la implementación. Están sujetas a revisión de Santiago.

## Enfoque y alcance

- **¿Interfaz web o backend?** La consigna permite ambos. Se elige backend con cliente HTTP, como en el entregable 1. La forma de búsqueda y los filtros de productos quedan pendientes hasta revisar el frontend, conforme a la decisión previa del estudiante.
- **¿Qué funcionalidades nuevas priorizar?** Se propone completar la decisión de compra mediante selección manual de una cotización y cierre de la solicitud, y mostrar el historial de costos unitarios registrados en cotizaciones para cada producto. Ambas amplían flujos existentes y usan las tecnologías actuales.
- **¿El sistema debe resolver un empate?** No. El comprador puede seleccionar cualquiera de las cotizaciones de su solicitud. El menor precio es información para la comparación, no una selección automática.
- **¿Qué ocurre al elegir una cotización?** La solicitud pasa a cerrada y conserva la cotización elegida. Por decisión del estudiante, se puede reabrir y elegir otra; se guardan selecciones y reaperturas con fecha. Esto es un registro interno: no envía ni cancela pedidos al proveedor. En el flujo nuevo, una selección anterior con oferta incompleta u obsoleta ya no cierra: se rechaza con 409 y se dirige al borrador, donde el precio debe actualizarse y confirmarse.
- **¿Qué significa historial de precios?** Los costos unitarios capturados y el precio de venta sugerido calculado al registrar cada cotización, con fecha y reglas vigentes, asociados con proveedor y solicitud. No se infieren impuestos de compra ni se distribuyen cargos adicionales entre partidas. Las cotizaciones previas sin sugerencia guardada se indican como tales. Un aviso de precio confirmado conserva `previousUnitPrice` y la oferta anterior; cambiar la cantidad no borra ese historial.
- **¿Cómo se compara el menor precio?** Por producto y cantidad solicitada, solo entre ofertas vigentes que cubren esa cantidad, incluyendo todos los empates. Un total solo se declara menor si todas las ofertas vigentes cubren el mismo conjunto y cantidades; las ofertas parciales se comparan por producto y los históricos se muestran aparte. Nunca se selecciona automáticamente.
- **¿Qué sucede si el cierre y la captura de una oferta ocurren simultáneamente?** Resuelto: el alta de ofertas es una transacción que actualiza la solicitud (`offersRevision`) y la cotización de forma atómica; el cierre y la reapertura escriben la misma solicitud de forma condicional. Gana la operación que escribe primero: si el cierre gana, el alta responde 409 y no inserta nada; si el alta gana, el cierre la conserva. Requiere MongoDB como replica set.
- **¿Y si `/selection` coincide con `saveDraft`?** Ambos escriben el mismo `QuoteRequest` con `purchaseMode` y `offersRevision` como condiciones de casado dentro de la misma regla equivalente a una transacción. Exactamente una vía gana; nunca queda una solicitud cerrada con un borrador abierto imposible de reabrir. Ver `docs/CORRECCIONES_BACKEND_OFERTAS.md`.
- **¿Se incorporan autenticación, separación de empresas o integraciones externas en esta entrega?** Permanecen pendientes. La consigna de esta etapa no exige implementarlas ahora y se evita agregar tecnologías distintas a las ya utilizadas. Mientras no exista identidad, la API escucha solo en `127.0.0.1` por defecto; `HOST` puede sobrescribirse explícitamente, pero no debe exponerse sin autenticación ni TLS.

## Preguntas para el estudiante

1. **Resuelta:** una solicitud cerrada se puede reabrir y cambiar de cotización, conservando un historial de cambios. Lo eligió el estudiante.
2. **Resuelta:** el estudiante quiere conservar el precio de venta sugerido en la fecha de la cotización. Se registra automáticamente al capturar nuevas cotizaciones junto con sus reglas; no se reconstruyen sugerencias pasadas sin datos.
3. ¿Cómo debería calcularse el porcentaje de avance total? Opciones: ponderar funcionalidades por esfuerzo o estimar por grupos de capacidades. Por defecto se usa la segunda opción, explicitando que los grupos no tienen el mismo esfuerzo y que el porcentaje es aproximado.
4. ¿Los productos deben poder buscarse por texto, departamento u otros filtros? Opciones: barra de texto, selección de departamento u otras combinaciones. Por indicación del estudiante, no se implementa ninguna hasta definir la interfaz.

## Publicación

Los commits de esta etapa son locales. El estudiante revisará y autorizará expresamente la subida al repositorio remoto.
