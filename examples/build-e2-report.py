"""Genera el HTML incremental a partir del entregable 1 y evidencia real local."""
import html
import json
import sys
from pathlib import Path

if len(sys.argv) != 4:
    raise SystemExit('Uso: python examples/build-e2-report.py <entregable1.html> <requests.json> <salida.html>')

source, evidence_path, output = map(Path, sys.argv[1:])
document = source.read_text(encoding='utf-8')
evidence = json.loads(evidence_path.read_text(encoding='utf-8'))
records = {record['label']: record for record in evidence['records']}

def replace_once(old, new):
    global document
    if old not in document:
        raise ValueError(f'No se encontró el texto esperado: {old[:80]}')
    document = document.replace(old, new, 1)

def show_exchange(label):
    record = records[label]
    request = record['request']
    response = record['response']
    body = '(sin cuerpo)' if request['body'] is None else json.dumps(request['body'], ensure_ascii=False, indent=2)
    response_body = '(sin cuerpo)' if response['body'] is None else json.dumps(response['body'], ensure_ascii=False, indent=2)
    text = f"{request['method']} {request['endpoint']}\n{body}\n\nHTTP {response['status']}\n{response_body}"
    return f'<div class="e2-code">{html.escape(text)}</div>'

replace_once('<title>PROVEr · Entregable 1</title>', '<title>PROVEr · Entregable 2</title>')
replace_once('Proyecto integrador · Entregable 1 de 4', 'Proyecto integrador · Entregable 2 de 4')
replace_once('Definición, arquitectura y base funcional', 'Avance funcional del producto')
replace_once('Documento incremental · Primera versión del backend', 'Documento incremental · Versión intermedia del backend')
replace_once('15 de octubre de 2026', '15 de noviembre de 2026')
replace_once('</style>', '''
    .e2-code { border: 1px solid #b6c9c8; background: #f5f9f8; padding: 3mm; margin: 2mm 0 5mm; font: 7.8pt/1.35 Consolas, monospace; white-space: pre-wrap; overflow-wrap: anywhere; }
    figure.e2 { margin: 4mm 0 7mm; break-inside: avoid; }
    figure.e2 img { display: block; width: auto; max-width: 100%; max-height: 210mm; margin: 0 auto; }
    figure.e2 figcaption { margin-top: 2mm; color: #5b6b70; font-size: 8pt; }
  </style>''')
replace_once('<h2>1. Descripción general</h2>', '''<div class="notice"><strong>Actualización del Entregable 2:</strong> se conserva la información previa y se añaden selección manual de cotización, cierre de solicitud e historial de costos. Al preparar este reporte, el código y los commits de la actualización estaban en la copia local, pendientes de revisión y publicación.</div>
  <h2>1. Descripción general</h2>''')
replace_once('La API aún no guarda esa elección.', 'En el Entregable 2 la API registra esa elección y cierra la solicitud.')
replace_once('El código está publicado en el repositorio público indicado en la sección 8.', 'El código del Entregable 1 está publicado en el repositorio público indicado en la sección 8; al preparar este reporte, el avance del Entregable 2 estaba en la copia local pendiente de revisión y publicación.')
replace_once('El commit inicial contiene el código ejecutable, las pruebas y el README.', 'El commit inicial contiene el código ejecutable, las pruebas y el README del Entregable 1. Al preparar este reporte, los commits del Entregable 2 estaban solo en la copia local, pendientes de revisión y publicación.')
replace_once('Los endpoints siguientes están implementados. La evidencia de la sección 7 muestra respuestas observadas de los flujos principales.', 'Los endpoints siguientes corresponden a la base del Entregable 1. Los endpoints nuevos y modificados de esta entrega se documentan en la sección 10.4. La evidencia de la sección 7 conserva respuestas de los flujos principales.')
replace_once('<td>Solicitud; 201, 400.</td>', '<td>Solicitud; 201, 400, 404.</td>')
replace_once('El precio sugerido se calcula al consultar, con desglose; aún no se guarda un historial de esos cálculos.', 'El precio sugerido se calcula al consultar, con desglose. Al registrar una nueva cotización se guarda además el precio sugerido con las reglas de ese momento; las consultas independientes no se guardan.')
replace_once('Dos pruebas automatizadas de las fórmulas de precio; pruebas de integración automatizadas y más reglas quedarán para después. Mínimo un módulo de cada tipo por integrante en el proyecto completo.', 'Pruebas automatizadas de cálculo, comparación, selección e historial, incluyendo integración con MongoDB; quedan pendientes más reglas y cobertura para el proyecto completo.')
replace_once('Precios ahora; integración después', 'Unitarias e integración local')
replace_once('La estructura actual es una base MVC simplificada: los controladores aún están agrupados con las rutas en <code>app.ts</code>.', 'La estructura actual es una base MVC simplificada: las rutas originales permanecen en <code>app.ts</code> y los flujos nuevos se agrupan en routers separados.')
replace_once('    pricing.ts      # Regla de negocio de precios\n    server.ts', '    pricing.ts      # Regla de negocio de precios\n    priceHistory.ts # Historial de costos cotizados\n    quoteLifecycle.ts # Selección de oferta y cierre\n    server.ts')
replace_once('tests/            # Pruebas de recargo y margen', 'tests/            # Pruebas unitarias e integración')
replace_once('<h2>9. Conclusión y próximos pasos</h2>', '<h2>9. Conclusión del Entregable 1</h2>')
replace_once('En las siguientes entregas se fortalecerán la arquitectura MVC,', 'Al cierre del Entregable 1 se planteó fortalecer en las siguientes entregas la arquitectura MVC,')

section = '''
  <h2>10. Entregable 2: avance funcional del producto</h2>
  <p>Se mantiene el enfoque <strong>100 % backend</strong> con Node.js, Express, TypeScript y MongoDB/Mongoose. El cliente que inicia las peticiones es el encargado de compras o un cliente HTTP que actúa en su nombre; esta versión aún no comprueba su identidad. Se conservan proveedores, productos, cálculo de precios y cotizaciones del primer entregable.</p>
  <p>Desde el Entregable 1 se incorporaron: la comparación que informa todas las ofertas empatadas con el precio mínimo; la selección manual persistida, cierre y reapertura de la solicitud con historial de decisiones; y la consulta del historial de costos unitarios y precios de venta sugeridos al registrar cotizaciones. También se agregaron pruebas de integración con MongoDB para los flujos nuevos.</p>

  <h3>10.1 Estimación del avance</h3>
  <p>Se estima un <strong>50 % aproximado</strong> como una referencia de alcance, no como una medición de esfuerzo ni una garantía de preparación para producción. Para hacer explícita la estimación se agruparon diez capacidades: cinco están cubiertas en el alcance local demostrado y cinco continúan pendientes o parciales. Los grupos tienen tamaños y esfuerzos distintos, por lo que el porcentaje debe revisarse conforme se definan las siguientes entregas.</p>
  <table><thead><tr><th>Capacidad</th><th>Estado</th></tr></thead><tbody>
    <tr><td>1. CRUD de proveedores</td><td>Implementado.</td></tr>
    <tr><td>2. Productos y reglas de precios</td><td>Implementado; el usuario configura impuestos y ganancias.</td></tr>
    <tr><td>3. Solicitudes, cotizaciones y comparación</td><td>Implementado para captura manual y ofertas comparables.</td></tr>
    <tr><td>4. Elección manual y cierre</td><td>Implementado en esta entrega.</td></tr>
    <tr><td>5. Historial de costos y precios sugeridos al cotizar</td><td>Implementado en esta entrega.</td></tr>
    <tr><td>6. Identidad, Google Auth y roles</td><td>Pendiente.</td></tr>
    <tr><td>7. Separación de datos por empresa</td><td>Pendiente.</td></tr>
    <tr><td>8. API externa e importación de datos</td><td>Pendiente; la integración concreta aún no está definida.</td></tr>
    <tr><td>9. Notificaciones en tiempo real y archivos en la nube</td><td>Pendiente; actualmente los adjuntos son locales.</td></tr>
    <tr><td>10. Calidad ampliada, CI/CD y despliegue</td><td>Parcial: hay pruebas unitarias e integración local; faltan cobertura ampliada, pipeline y despliegue.</td></tr>
  </tbody></table>

  <h3>10.2 Feature nueva: elección de cotización y cierre</h3>
  <p><strong>Problema y alcance.</strong> Después de comparar, el comprador necesita dejar constancia de su decisión. El usuario puede escoger cualquier oferta válida de la solicitud, incluso una empatada o una que no sea la más barata. El sistema guarda la referencia seleccionada y pasa la solicitud a <code>closed</code>; no decide por el usuario.</p>
  <p><strong>Reglas.</strong> La solicitud y la cotización deben existir; la oferta debe pertenecer a esa solicitud y esta debe estar abierta. Dos elecciones simultáneas no pueden cerrar la misma solicitud: la actualización exige que todavía esté abierta. Una solicitud cerrada puede reabrirse y el usuario puede elegir otra cotización; <code>decisionHistory</code> conserva las selecciones y reaperturas con fecha. Al reabrir se elimina la selección activa, no el historial. Estos cambios son internos: no envían ni cancelan pedidos a proveedores. Todavía no se registra quién hizo cada cambio porque no hay autenticación.</p>
  <div class="diagram">Comprador / cliente HTTP
→ POST /api/quote-requests/:id/selection { quoteId }
→ Express / router quoteLifecycle: valida IDs y cuerpo
→ QuoteRequest + Quote / MongoDB: comprueba existencia y pertenencia
→ findOneAndUpdate({ _id, status: open })
→ guarda selectedQuoteId y status: closed
→ 200 solicitud actualizada | 400 IDs inválidos | 404 recurso inexistente
  | 409 oferta ajena, solicitud cerrada o selección simultánea perdida
→ POST /api/quote-requests/:id/reopen: abre y registra el cambio
→ otra selección guarda la nueva oferta sin borrar el historial
→ GET /api/quote-requests/:id permite verificar la persistencia</div>

  <h3>10.3 Feature nueva: historial de costos y precios sugeridos</h3>
  <p><strong>Problema y alcance.</strong> El comprador necesita conocer tanto el costo cotizado como el precio de venta sugerido en ese momento. Al registrar una cotización, el backend calcula y guarda por partida el precio sugerido, la fecha de cálculo y las reglas vigentes, además del costo unitario.</p>
  <p><strong>Reglas.</strong> El historial devuelve el costo, precio sugerido, cantidad, fecha, cotización, proveedor y solicitud, ordenados por fecha descendente. Si cambian las reglas después, la sugerencia anterior permanece intacta. La fecha corresponde al registro en PROVEr; no necesariamente a la fecha en que el proveedor emitió su oferta. Las cotizaciones anteriores a esta función muestran <code>suggestedPrice: null</code> porque no se puede reconstruir con certeza el precio sugerido original. Las consultas independientes del cálculo actual no crean un registro histórico.</p>
  <p>Los impuestos guardados son los de venta configurados para el cálculo sugerido; no se infieren impuestos de compra. Los cargos adicionales y el total corresponden a toda la cotización y no se suman al costo unitario. Los nombres de proveedor y solicitud reflejan sus datos actuales, mientras que el costo y la sugerencia son históricos. Si no hay cotizaciones, el historial es una lista vacía.</p>
  <div class="diagram">Comprador / cliente HTTP → POST /api/quote-requests/:id/quotes
→ valida proveedor, partidas y costos → lee Product y Department
→ pricing.calculatePrice(cost, reglas vigentes) por partida
→ guarda Quote con costo, suggestedPrice, reglas, impuestos y fecha
→ 201 cotización completa | 400 datos inválidos | 404 referencia inexistente
  | 409 solicitud cerrada o producto sin regla válida</div>
  <div class="diagram">Comprador / cliente HTTP
→ GET /api/products/:id/quote-history
→ Express / router priceHistory: valida ID
→ Product / MongoDB: comprueba que el producto exista
→ Quote / MongoDB: busca partidas y consulta proveedor y solicitud
→ lógica: conserva partidas, costos y sugerencias guardadas; ordena por fecha
→ 200 { product, history, note } | 400 ID inválido | 404 producto inexistente
  | 500 error interno</div>

  <h3>10.4 Endpoints nuevos y comportamiento modificado</h3>
  <table><thead><tr><th>Método y ruta</th><th>Entrada y resultado</th><th>HTTP relevante</th></tr></thead><tbody>
    <tr><td><code>POST /api/quote-requests/:id/selection</code></td><td><code>{ quoteId }</code>; devuelve la solicitud cerrada y la oferta elegida.</td><td>200, 400, 404, 409, 500.</td></tr>
    <tr><td><code>POST /api/quote-requests/:id/reopen</code></td><td>Sin cuerpo; reabre y registra la acción en el historial.</td><td>200, 400, 404, 409, 500.</td></tr>
    <tr><td><code>POST /api/quote-requests/:id/quotes</code></td><td>Registra la oferta y guarda el precio sugerido y reglas vigentes por partida.</td><td>201, 400, 404, 409, 500.</td></tr>
    <tr><td><code>GET /api/products/:id/quote-history</code></td><td>Sin cuerpo; devuelve producto, costos y sugerencias históricas.</td><td>200, 400, 404, 500.</td></tr>
    <tr><td><code>GET /api/quote-requests/:id/comparison</code></td><td><code>lowestPriceQuoteIds</code> incluye todos los mínimos, sin seleccionar un ganador.</td><td>200, 400, 404, 500.</td></tr>
    <tr><td><code>GET /api/quote-requests/:id</code></td><td>Consulta el estado y <code>selectedQuoteId</code> guardados.</td><td>200, 400, 404, 500.</td></tr>
  </tbody></table>

  <h3>10.5 Evidencia funcional nueva</h3>
  <p>Se ejecutó el backend mediante Supertest, un cliente HTTP automatizado, conectado a MongoDB local en Docker, con datos ficticios y una base independiente. Se registraron 19 intercambios HTTP; el JSON completo acompaña este documento en <code>evidencia/requests.json</code>. Las capturas muestran un visor local generado a partir de ese registro real; no son capturas de Postman. El flujo puede reproducirse con <code>node examples/capture-e2.cjs docs/entregable_2/evidencia/requests.json</code>, después de compilar. Las fechas del JSON están en UTC.</p>
  <p>El escenario creó dos proveedores y una solicitud con dos ofertas de $1,000. La primera guardó $130 de precio sugerido para un costo unitario de $100; tras cambiar la regla, la segunda guardó $150, sin alterar la primera. La comparación devolvió ambos IDs; se eligió la oferta B, se reabrió la solicitud y después se eligió la oferta A. El historial conservó los tres eventos. Una selección con una cotización de otra solicitud produjo HTTP 409.</p>
'''

items = [
    ('Consultar historial de costos', '01_historial.png', 'Historial de las dos cotizaciones, precios sugeridos y cargos adicionales.'),
    ('Comparar ofertas empatadas', '08_comparacion.png', 'Las dos ofertas con el menor total se devuelven sin elegir automáticamente.'),
    ('Rechazar partida vacía', '07_error_400.png', 'Caso de error: una partida vacía se rechaza con HTTP 400.'),
    ('Rechazar cotización de otra solicitud', '02_error_409.png', 'Caso de error: la cotización pertenece a una solicitud distinta.'),
    ('Seleccionar manualmente la oferta B', '03_seleccion.png', 'La oferta B se seleccionó manualmente y la solicitud quedó cerrada.'),
    ('Reabrir solicitud', '05_reapertura.png', 'La solicitud se reabrió y se conservó la decisión anterior.'),
    ('Cambiar selección a la oferta A', '06_cambio.png', 'La nueva selección quedó registrada sin borrar el historial.'),
    ('Consultar decisión persistida', '04_persistencia.png', 'Consulta posterior de la solicitud y de la selección guardada.'),
]
for label, filename, caption in items:
    section += f'''  <h3>{html.escape(label)}</h3>
  {show_exchange(label)}
  <figure class="e2"><img src="evidencia/{filename}" alt="{html.escape(caption)}"><figcaption>{html.escape(caption)}</figcaption></figure>
'''

section += '''
  <h3>10.6 Pruebas, problemas y decisiones</h3>
  <p>La compilación TypeScript pasó y se ejecutaron 28 pruebas automatizadas sin fallos ni omisiones, con MongoDB disponible. Cubren precios, redondeo, empate, cuerpos y partidas inválidas, validación de IDs, solicitudes inexistentes, historial vacío, conservación de sugerencias después de cambiar reglas, selección, pertenencia, cierre, dos selecciones simultáneas y reapertura. El flujo registrado también comprobó una oferta rechazada después del cierre y verificó el documento persistido en MongoDB.</p>
  <p>En Windows el comando anterior de pruebas dependía de que el shell expandiera <code>tests/*.test.ts</code>; se sustituyó por un lanzador Node que enumera los archivos, sin añadir dependencias. Durante la revisión se identificó un límite de concurrencia: la selección es atómica frente a otra selección, pero el alta de una oferta y el cierre de la solicitud son operaciones separadas. Si ocurren simultáneamente podría registrarse una oferta durante el cierre. Se requiere resolver y probar ese caso antes de un uso concurrente real.</p>
  <p>Las dudas y decisiones se registran en <code>docs/DECISIONES_ENTREGABLE_2.md</code>: el estudiante eligió permitir reaperturas y guardar la sugerencia al cotizar; quedan para revisión la estimación y los filtros de productos. Estos últimos permanecen pendientes hasta definir el frontend, por decisión del estudiante.</p>

  <h2>11. Conclusión parcial y trabajo pendiente</h2>
  <p>El backend demuestra un avance funcional desde la base del Entregable 1: el comprador consulta el historial, compara ofertas y registra su elección manual para cerrar la solicitud. Las funcionalidades nuevas persisten información y cuentan con evidencia de éxito y de error.</p>
  <p>Faltan autenticación y permisos, separación entre empresas, integración externa, archivos en la nube, notificaciones, ampliación de pruebas, resolución de la carrera entre captura y cierre, CI/CD y despliegue. La versión actual es solo una demostración local; al preparar este reporte, la actualización del repositorio remoto estaba pendiente de revisión y autorización del estudiante.</p>
'''

replace_once('<h2>Anexo. Transparencia sobre el uso de IA</h2>', section + '\n  <h2>Anexo. Transparencia sobre el uso de IA</h2>')
replace_once('Se utilizó Codex (OpenAI) como apoyo', 'Se utilizaron Codex (OpenAI) y DeepSeek mediante Cline como apoyo')
replace_once('interpretar los criterios del curso, generar la estructura inicial del backend, redactar pruebas y documentar los flujos.', 'interpretar los criterios del curso, generar y revisar código, redactar pruebas y documentar los flujos.')
replace_once('consigna “Entregable 1 de 4 proyecto integrador TDS”; y TV Hub', 'consignas “Entregable 1 de 4 proyecto integrador TDS” y “Entregable 2 de 4 proyecto integrador TDS”; y TV Hub')
output.parent.mkdir(parents=True, exist_ok=True)
output.write_text(document, encoding='utf-8')
print(f'HTML incremental generado: {output}')
