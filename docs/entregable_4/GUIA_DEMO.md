# Guía breve para el video de PROVEr

El estudiante graba y publica el video. Esta guía propone un recorrido de 60 a 180 segundos; la demostración debe ejecutarse realmente y su enlace accesible debe incorporarse al PDF final.

1. **Problema:** PROVEr reúne ofertas de proveedores y ayuda a preparar compras sin elegir automáticamente por la persona.
2. **Request:** mostrar el método y la ruta `POST /api/quote-requests/:id/draft/close` para una solicitud que ya tenga un borrador válido. Mostrar también el identificador de solicitud utilizado.
3. **Backend:** la petición entra por `purchaseFlowRoutes.ts`; el controlador llama a `purchaseFlowService.ts`, donde se validan el estado, las cantidades y la vigencia de las ofertas.
4. **Regla y persistencia:** el cierre exige una selección válida y no admite una selección con precio histórico pendiente de actualización. La operación conserva el estado y prepara pedidos por proveedor en MongoDB.
5. **Response y demo:** mostrar la respuesta real y después consultar `GET /api/quote-requests/:id/orders` para enseñar los pedidos persistidos. Si sobra tiempo, mostrar el 409 al intentar cerrar sin una selección válida.

Preparación sugerida: iniciar la réplica con `docker compose up -d`, iniciar la API según el README y crear previamente proveedores, productos, solicitud, ofertas y un borrador. Utilizar datos ficticios. El ejemplo `examples/verify-purchase-flow.cjs` documenta el recorrido completo, pero crea datos en la base a la que esté conectado el servidor: usar una base de demostración separada. Al terminar, detener MongoDB con `docker compose stop mongodb`.

La interfaz web se abre en `http://localhost:3000/` con el servidor activo. El botón **Recorrido guiado** explica el flujo paso a paso con datos ficticios y no ejecuta operaciones automáticamente. También se puede usar un cliente HTTP para mostrar la petición y la respuesta JSON. El sistema no envía pedidos automáticamente a los proveedores.
