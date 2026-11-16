# Entregable 2: decisiones y dudas para revisión

Este documento registra las decisiones tomadas para continuar sin detener la implementación. Están sujetas a revisión de Santiago.

## Enfoque y alcance

- **¿Interfaz web o backend?** La consigna permite ambos. Se elige backend con cliente HTTP, como en el entregable 1. La forma de búsqueda y los filtros de productos quedan pendientes hasta revisar el frontend, conforme a la decisión previa del estudiante.
- **¿Qué funcionalidades nuevas priorizar?** Se propone completar la decisión de compra mediante selección manual de una cotización y cierre de la solicitud, y mostrar el historial de costos unitarios registrados en cotizaciones para cada producto. Ambas amplían flujos existentes y usan las tecnologías actuales.
- **¿El sistema debe resolver un empate?** No. El comprador puede seleccionar cualquiera de las cotizaciones de su solicitud. El menor precio es información para la comparación, no una selección automática.
- **¿Qué ocurre al elegir una cotización?** Por defecto la solicitud pasa a cerrada y conserva la cotización elegida. Una solicitud cerrada ya no recibe ofertas. Pendiente de confirmar si se necesitará reabrirla o cambiar la elección; por ahora no se implementa.
- **¿Qué significa historial de precios?** Los costos unitarios capturados en cotizaciones anteriores, ordenados por fecha y asociados con proveedor y solicitud. No se infieren impuestos ni se distribuyen cargos adicionales entre partidas.
- **¿Qué sucede si el cierre y la captura de una oferta ocurren simultáneamente?** La elección entre dos cotizaciones usa una actualización atómica, pero el alta de ofertas y el cierre siguen siendo operaciones independientes. En una carrera puede registrarse una oferta mientras se cierra; queda pendiente definir y probar una solución antes de usar el sistema con concurrencia real.
- **¿Se incorporan autenticación, separación de empresas o integraciones externas en esta entrega?** Permanecen pendientes. La consigna de esta etapa no exige implementarlas ahora y se evita agregar tecnologías distintas a las ya utilizadas.

## Preguntas para el estudiante

1. ¿Una solicitud cerrada debe poder reabrirse o cambiar de cotización seleccionada? Opciones: permitir correcciones con historial de cambios, o mantener el cierre definitivo. Por defecto se mantiene el cierre definitivo.
2. ¿Deseas conservar también un historial de cálculos de precio de venta? Opciones: almacenar cada cálculo de venta, o consultar solo los costos ya capturados en cotizaciones. Por defecto se consulta el historial de costos, sin registrar cálculos de venta.
3. ¿Cómo debería calcularse el porcentaje de avance total? Opciones: ponderar funcionalidades por esfuerzo o estimar por grupos de capacidades. Por defecto se usa la segunda opción, explicitando que los grupos no tienen el mismo esfuerzo y que el porcentaje es aproximado.
4. ¿Los productos deben poder buscarse por texto, departamento u otros filtros? Opciones: barra de texto, selección de departamento u otras combinaciones. Por indicación del estudiante, no se implementa ninguna hasta definir la interfaz.

## Publicación

Los commits de esta etapa son locales. El estudiante revisará y autorizará expresamente la subida al repositorio remoto.
