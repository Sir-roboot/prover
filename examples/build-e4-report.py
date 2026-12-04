"""Construye el reporte incremental E4 sin modificar el reporte histórico E2."""
from argparse import ArgumentParser
from html import escape
from pathlib import Path
import re
from urllib.parse import urlparse

parser = ArgumentParser()
parser.add_argument('--codigo', required=True, help='Commit del código y las pruebas que se evaluaron')
parser.add_argument('--fecha', required=True, help='Fecha de la revisión, en formato AAAA-MM-DD')
video_options = parser.add_mutually_exclusive_group()
video_options.add_argument('--video', default='', help='URL pública o no listada de YouTube')
video_options.add_argument('--sin-video', action='store_true', help='Registrar que no se realizó el video')
parser.add_argument('--fecha-pruebas', default='2026-12-01', help='Fecha en que se ejecutaron las pruebas')
args = parser.parse_args()
if not re.fullmatch(r'[0-9a-f]{40}', args.codigo):
    parser.error('--codigo debe ser un hash Git completo')
if not re.fullmatch(r'\d{4}-\d{2}-\d{2}', args.fecha):
    parser.error('--fecha debe tener formato AAAA-MM-DD')
if not re.fullmatch(r'\d{4}-\d{2}-\d{2}', args.fecha_pruebas):
    parser.error('--fecha-pruebas debe tener formato AAAA-MM-DD')
if args.video and (urlparse(args.video).scheme != 'https' or urlparse(args.video).hostname not in
                   {'youtube.com', 'www.youtube.com', 'youtu.be', 'm.youtube.com'}):
    parser.error('--video debe ser un enlace HTTPS de YouTube')

root = Path(__file__).resolve().parents[1]
previous = (root / 'docs/entregable_2/PROVER_ENTREGABLE_2.html').read_text(encoding='utf-8')
style = re.search(r'<style>(.*?)</style>', previous, re.S).group(1)
body = previous.split('<body>', 1)[1].rsplit('</body>', 1)[0]
# Se conservan los intercambios HTTP y las capturas históricas completos. La
# portada y los estados de publicación de E2 son obsoletos en el cierre E4.
def evidence_block(text: str, name: str) -> str:
    start = f'<!-- {name}_INICIO -->'
    end = f'<!-- {name}_FIN -->'
    return text.split(start, 1)[1].split(end, 1)[0]

http_evidence = evidence_block(body, 'EVIDENCIA_HTTP')
image_evidence = evidence_block(body, 'EVIDENCIA_PAGINADA')

def remove_once(pattern: str, label: str) -> None:
    global body
    body, count = re.subn(pattern, '', body, count=1, flags=re.S)
    if count != 1:
        raise ValueError(f'No se encontró el bloque histórico esperado: {label}')

remove_once(r'^\s*<section class="cover">.*?</section>\s*', 'portada anterior')
remove_once(r'<div class="notice"><strong>Actualización del Entregable 2:</strong>.*?</div>', 'estado anterior')
remove_once(r'<h2>8\. Repositorio de GitHub</h2>.*?(?=<h2>9\. Conclusión del Entregable 1</h2>)', 'publicación anterior')
remove_once(r'<h3>10\.1 Estimación del avance</h3>.*?(?=<h3>10\.2 Feature nueva:)', 'estimación anterior')
remove_once(r'<p>Las dudas y decisiones se registran en .*?</p>', 'decisiones internas')
remove_once(r'<p><strong>Advertencia de trazabilidad\.</strong>.*?</p>', 'recordatorio interno')
remove_once(r'<tr><td>14</td><td>Revisar la evidencia y el reporte.*?</tr>', 'seguimiento documental')
remove_once(r'<tr><td>Registro</td><td><code>%TEMP%.*?</tr>', 'registro temporal')
remove_once(r'<tr><td>Commit documental</td>.*?</tr>', 'commit documental anterior')
remove_once(r'<tr><td>Publicación</td>.*?</tr>', 'publicación anterior en pruebas')
remove_once(r'<p>No están implementados: autenticación, identidad, sesiones, permisos por rol, Google Auth,.*?</p>', 'limitaciones históricas duplicadas')
remove_once(r'<p><strong>Publicación:</strong> el repositorio público es .*?</p>', 'publicación anterior al cierre')
remove_once(r'<p class="footer-note">Fin del reporte del Entregable 2\..*?</p>', 'pie anterior')
body = body.replace('<h2>17. Conclusión y estado de publicación</h2>', '<h2>17. Conclusión del Entregable 2</h2>')
body = body.replace('<strong>No existe</strong> una página HTML de revisión en la API actual: <code>GET /api/imports/review</code> no está montada y el alcance es backend JSON.', 'En la etapa E2 la revisión se realizaba mediante la API JSON; la interfaz de E4 se describe en el cierre de este reporte.')
if evidence_block(body, 'EVIDENCIA_HTTP') != http_evidence or evidence_block(body, 'EVIDENCIA_PAGINADA') != image_evidence:
    raise ValueError('La depuración modificó la evidencia histórica')
# El anexo mantiene las capturas históricas en su ubicación original.
body = body.replace('src="evidencia/', 'src="../entregable_2/evidencia/')
body = body.replace('src="evidencia_final_2026-11-24/', 'src="../entregable_2/evidencia_final_2026-11-24/')
video = (f'<a href="{escape(args.video, quote=True)}">{escape(args.video)}</a>' if args.video else
         '<strong>No se realizó el video.</strong>' if args.sin_video else
         '<strong>PENDIENTE: insertar el enlace público o no listado que proporcione el estudiante.</strong>')
state = ('Reporte final · sin video' if args.sin_video else
         'Con enlace de video proporcionado' if args.video else 'BORRADOR: falta el enlace del video')
video_notice = ('El video solicitado en la consigna no se realizó y ese requisito no está cubierto.'
                if args.sin_video else 'El video y su enlace son responsabilidad del estudiante.')
video_explanation = ('La consigna solicita una demostración accesible en YouTube; este requisito queda sin cubrir.'
                     if args.sin_video else
                     'La consigna indica que el video debe ser accesible y mostrar request, componentes de backend, regla de negocio, persistencia, response y una ejecución real. Su enlace debe comprobarse antes de entregar.')
code = escape(args.codigo)
date = escape(args.fecha)
test_date = escape(args.fecha_pruebas)

front = f'''<section class="cover">
  <div><p class="eyebrow">ITESO · Tecnologías de desarrollo en el servidor</p>
  <h1>PROVEr</h1><p class="subtitle">Sistema de apoyo a compras, proveedores y cotizaciones</p>
  <div class="cover-box"><p><strong>Proyecto integrador · Entregable 4 de 4</strong></p>
  <p>Reporte incremental de cierre técnico</p><p><strong>{state}</strong></p></div></div>
  <div><p><strong>Integrante:</strong> Santiago Ortiz Soto</p><p><strong>Grupo:</strong> O2026_ESI3944O</p>
  <p><strong>Fecha del reporte:</strong> {date}</p>
  <p><strong>Repositorio:</strong> <a href="https://github.com/Sir-roboot/prover">github.com/Sir-roboot/prover</a></p>
  <p><strong>Rama:</strong> main · <strong>Commit del código y pruebas:</strong> <code>{code}</code></p>
  <p><strong>Publicación:</strong> código y pruebas disponibles en la rama main del repositorio.</p></div>
</section>
<div class="notice"><strong>Alcance del reporte:</strong> este documento integra el cierre de E4 y conserva como anexo la evidencia histórica de E1 y E2. Las pruebas Jest se incorporaron para el cierre. {video_notice}</div>

<h2>1. Problema, usuarios y alcance final</h2>
<p>Las pequeñas empresas reciben precios y condiciones por mensajes, documentos o contacto directo. PROVEr reúne esos datos para que la persona encargada de compras o la dueña del negocio compare ofertas, calcule precios de venta sugeridos y prepare pedidos sin sustituir su decisión.</p>
<p>La versión revisada es una aplicación web local con catálogos de proveedores y productos, solicitudes de cotización, captura manual, importación asistida, comparación, historial y preparación de pedidos. La importación produce datos revisables: no confirma una compra ni selecciona automáticamente un proveedor. El sistema no envía pedidos a terceros.</p>
<p>La interfaz utiliza HTML, CSS, Bootstrap y TypeScript, sin frameworks de JavaScript, y consume la API desde el mismo servidor. No se implementaron identidad de usuario, permisos ni aislamiento entre empresas. La aplicación está pensada para demostración local: no debe exponerse públicamente como servicio de compras real sin esas protecciones. Los roles y una posible configuración guiada quedan como trabajo futuro.</p>

<h2>2. Arquitectura y repositorio</h2>
<div class="diagram">Interfaz HTML / CSS / Bootstrap / TypeScript → HTTP → Express / routers → controladores → servicios y reglas → modelos Mongoose → MongoDB
                              ← respuesta JSON y errores ←
Importaciones → validación de contenido / extracción / revisión humana → confirmación transaccional
Adjuntos y evidencia → almacenamiento local de archivos + referencias en MongoDB</div>
<p><code>public/</code> contiene el HTML y CSS; <code>frontend/</code>, el TypeScript compilado para el navegador. <code>src/app.ts</code> sirve la interfaz y monta las rutas. Los módulos <code>supplier*</code>, <code>product*</code> y <code>quoteRequest*</code> separan rutas, controladores y servicios; <code>purchaseFlow*</code> implementa el borrador y los pedidos. <code>models.ts</code> define la persistencia; <code>imports/</code> y <code>attachments/</code> procesan archivos. <code>tests/</code> conserva la regresión con Node y <code>tests-jest/</code> la feature evaluada con Jest. El README describe instalación, ejecución y límites.</p>
<p>MongoDB funciona como replica set de un miembro para permitir transacciones. Las ofertas y el cierre compiten mediante una escritura condicionada sobre la solicitud; si el cierre gana, la operación de alta aborta y no persiste una oferta posterior.</p>

<h2>3. Features y reglas de negocio</h2>
<table><tr><th>Feature</th><th>Comportamiento implementado</th></tr>
<tr><td>Interfaz web</td><td>Pantallas para catálogos, solicitudes, comparación, pedidos e importación revisada. Incluye un recorrido guiado opcional. El navegador usa la API del mismo servidor y Bootstrap local.</td></tr>
<tr><td>Catálogos y precios</td><td>Registra proveedores, departamentos y productos; calcula el precio sugerido con reglas configuradas y conserva el cálculo al registrar la cotización.</td></tr>
<tr><td>Ofertas y comparación</td><td>Permite ofertas parciales, muestra precios y empates y conserva las ofertas históricas; la persona elige.</td></tr>
<tr><td>Compra por proveedor</td><td>El borrador permite dividir un producto entre proveedores, respetar descuentos por lotes y cerrar con una selección parcial. Se genera un pedido por proveedor sin enviarlo automáticamente.</td></tr>
<tr><td>Vigencia e historial</td><td>La última carga por proveedor y producto determina la oferta vigente; los cambios requieren confirmación y las ofertas anteriores permanecen en el historial.</td></tr>
<tr><td>Archivos e importación</td><td>Admite CSV, XLSX, PDF y JPG/PNG; valida contenido, ofrece revisión humana y conserva evidencia según las reglas documentadas.</td></tr>
<tr><td>Cierre y reapertura</td><td>Una solicitud cerrada no recibe nuevas ofertas. Al reabrir se conserva el historial de la decisión.</td></tr></table>
<p>Los cargos adicionales de compra se muestran separados del costo unitario. No se inventan impuestos de compra. Las reglas de impuestos de venta son configuradas por el usuario.</p>

<h2>4. Flujo principal y API</h2>
<p>La persona registra proveedores, departamento y productos; crea una solicitud; carga ofertas; consulta la comparación; guarda una selección en el borrador y cierra para preparar pedidos. Si cambia una oferta vigente, revisa el aviso y confirma o modifica su selección. Puede reabrir y conservar las decisiones previas.</p>
<table><tr><th>Método y endpoint</th><th>Propósito</th></tr>
<tr><td><code>POST /api/suppliers</code>, <code>/api/departments</code>, <code>/api/products</code></td><td>Crear catálogos.</td></tr>
<tr><td><code>POST /api/quote-requests</code></td><td>Crear solicitud abierta.</td></tr>
<tr><td><code>POST /api/quote-requests/:id/offers</code></td><td>Registrar una oferta, incluidas ofertas parciales.</td></tr>
<tr><td><code>GET /api/quote-requests/:id/comparison</code></td><td>Consultar comparación y empates.</td></tr>
<tr><td><code>PUT /api/quote-requests/:id/draft</code></td><td>Guardar la selección manual, con cantidades y proveedores elegidos.</td></tr>
<tr><td><code>POST /api/quote-requests/:id/draft/close</code></td><td>Cerrar una selección válida y preparar pedidos por proveedor.</td></tr>
<tr><td><code>POST /api/quote-requests/:id/draft/reopen</code></td><td>Reabrir conservando el historial.</td></tr>
<tr><td><code>GET /api/products/:id/quote-history</code></td><td>Consultar costos y sugerencias históricas.</td></tr>
<tr><td><code>POST /api/imports/inspect</code> y <code>/api/imports/confirm</code></td><td>Inspeccionar y confirmar filas tras revisión humana.</td></tr></table>
<p>Se conserva además la ruta compatible <code>POST /api/quote-requests/:id/selection</code> para elegir una cotización completa; el flujo de borrador admite la compra dividida y parcial. El detalle de contratos y ejemplos se encuentra en el README y en el anexo histórico.</p>

<h2>5. Errores y seguridad</h2>
<table><tr><th>HTTP</th><th>Ejemplo</th></tr><tr><td>400</td><td>Identificador o cuerpo inválido.</td></tr><tr><td>404</td><td>Identificador válido de un recurso que no existe.</td></tr><tr><td>409</td><td>Solicitud cerrada, oferta ajena, selección obsoleta o conflicto de estado.</td></tr><tr><td>500</td><td>Error interno; la respuesta no expone detalles internos.</td></tr></table>
<p>Los adjuntos validan identificador y contenido, limitan el tamaño y usan limpieza compensatoria al fallar una operación. La API escucha en localhost por defecto. La validación de Host y Origin mitiga algunas solicitudes web, pero no sustituye autenticación, autorización ni TLS.</p>

<h2>6. Testing: selección, cierre y reapertura</h2>
<p>Se eligió el cierre de una solicitud por su relación con la integridad de ofertas y la elección humana. La ruta compatible de una cotización se prueba con Jest y MongoDB real; la regresión existente también cubre el flujo de pedidos divididos, sus transacciones y las carreras entre altas y cierre.</p>
<table><tr><th>Tipo</th><th>Caso</th><th>Resultado esperado</th></tr>
<tr><td>Happy path</td><td>Elegir manualmente una oferta empatada.</td><td>200; solicitud cerrada y elección persistida.</td></tr>
<tr><td>Error</td><td>ID inválido o solicitud inexistente.</td><td>400 o 404, respectivamente.</td></tr>
<tr><td>Error</td><td>Oferta de otra solicitud.</td><td>409; la solicitud sigue abierta.</td></tr>
<tr><td>Edge case</td><td>Dos selecciones simultáneas.</td><td>Una respuesta 200 y una 409; solo una elección persistida.</td></tr>
<tr><td>Edge case</td><td>Registrar una oferta después del cierre.</td><td>409; no aumenta el número de ofertas.</td></tr>
<tr><td>Happy path</td><td>Reabrir y elegir otra oferta.</td><td>La selección cambia y el historial conserva ambos eventos.</td></tr></table>
<p><strong>Resultado de la revisión del {test_date}:</strong> en una instalación limpia se ejecutaron <code>npm install</code>, <code>npm run build</code> y <code>npm test</code>. La regresión de Node registró <strong>185 pruebas aprobadas, 0 fallidas y 0 omitidas</strong>; Jest registró <strong>6 pruebas aprobadas, 0 fallidas</strong>. Además se probó en navegador el flujo de catálogos, ofertas, compra dividida, cierre, reapertura, importación y confirmación de cambios de precio, con datos ficticios. Las bases de prueba tienen nombres únicos y se eliminan al terminar. El resumen reproducible está en <code>docs/entregable_4/evidencia/RESULTADOS.md</code>.</p>

<h2>7. Evidencia funcional y reproducibilidad</h2>
<p>El anexo conserva requests y respuestas completas de las primeras entregas y las capturas HTTP paginadas del 24 de noviembre de 2026: comparación de ofertas, borrador dividido, cierre, pedidos persistidos, rechazo posterior al cierre, historial, importación, adjuntos y errores. Son evidencia histórica del commit identificado en ese anexo; los resultados de pruebas E4 corresponden al commit de código indicado en esta portada.</p>
<h3>7.1 Interfaz web local</h3>
<p>Las siguientes capturas corresponden a la comprobación del 3 de diciembre de 2026 con datos ficticios. La primera muestra el resumen sin datos; la segunda muestra una solicitud con ofertas de dos proveedores y una compra parcial repartida.</p>
<figure class="e2"><img src="evidencia/frontend-inicio.png" alt="Pantalla de resumen de PROVEr sin solicitudes registradas."><figcaption>Resumen y navegación de la interfaz.</figcaption></figure>
<figure class="e2"><img src="evidencia/frontend-solicitud.png" alt="Solicitud con ofertas de dos proveedores y borrador de compra parcial."><figcaption>Comparación y borrador con cantidades seleccionadas manualmente.</figcaption></figure>
<figure class="e2"><img src="evidencia/frontend-recorrido.png" alt="Recorrido guiado al consultar dos pedidos preparados."><figcaption>Recorrido guiado y consulta de pedidos con datos ficticios.</figcaption></figure>
<p>El botón <strong>Recorrido guiado</strong> explica cómo crear datos de ejemplo, registrar ofertas, guardar el borrador, cerrar y consultar pedidos; la importación se muestra como paso opcional. La guía no realiza escrituras automáticamente: la persona decide y confirma cada operación.</p>
<p>La pantalla de importación permite revisar y confirmar filas de productos que ya pertenecen a la solicitud; las demás pueden omitirse para capturarlas después. La aplicación también permite subir o reemplazar adjuntos de una oferta.</p>
<div class="e2-code">npm install\n# Copiar .env.example a .env y ajustar si es necesario\ndocker compose up -d\nnpm run build\nnpm test\nnpm run dev\n# Al terminar: docker compose stop mongodb</div>
<p>Requisitos: Node 20.16 o superior, npm, Docker Compose o MongoDB 7 con replica set. El servicio se publica en loopback por defecto y el volumen de MongoDB se conserva al detenerlo. No se debe subir un archivo <code>.env</code> con credenciales.</p>

<h2>8. Repositorio y video</h2>
<p>Repositorio: <a href="https://github.com/Sir-roboot/prover">https://github.com/Sir-roboot/prover</a>. Rama: <code>main</code>. Commit del código y pruebas revisado y publicado: <code>{code}</code>. El reporte se incorpora en un commit posterior de la misma rama.</p>
<p><strong>Video de demostración en YouTube:</strong> {video}</p>
<p>{video_explanation}</p>
<p><strong>Deploy:</strong> no se incluye una URL pública en esta versión; el despliegue es opcional y la implementación descrita se verifica localmente.</p>

<h2>9. Conclusiones y mejoras futuras</h2>
<p>PROVEr organiza ofertas dispersas y ayuda a preparar compras sin reemplazar la decisión de la persona. La separación entre rutas, servicios, modelos y reglas facilita estudiar cada flujo; la coordinación entre alta y cierre fue una decisión esencial para evitar guardar ofertas después de cerrar.</p>
<p>La mayor dificultad técnica fue combinar importaciones, revisión humana, versiones de ofertas y concurrencia sin perder evidencia. Un problema detectado durante el desarrollo permitía que una oferta se guardara después del cierre: se corrigió coordinando ambas escrituras y se incorporaron pruebas de carrera. Los casos automáticos y la regresión permiten volver a verificar errores, estados y persistencia al modificar el sistema.</p>
<p>En una iteración futura convendría definir desde el inicio los contratos y la estrategia de pruebas, incorporar autenticación y permisos configurables, ampliar la interfaz web y evaluar almacenamiento y procesamiento en la nube. El envío automático de pedidos y una eventual publicación requieren decisiones adicionales del usuario y medidas de seguridad.</p>
<div class="page-break"></div><h2>Anexo: reporte incremental de E1 y E2</h2>
<div class="notice">El contenido siguiente se conserva como registro histórico fechado de las entregas anteriores. Sus referencias a ramas, publicación, alcance y resultados describen ese momento y no sustituyen el estado de E4 indicado al principio.</div>
'''

out = root / 'docs/entregable_4/PROVER_ENTREGABLE_4.html'
out.parent.mkdir(parents=True, exist_ok=True)
document = ('<!doctype html><html lang="es"><head><meta charset="utf-8">'
            '<title>PROVEr · Entregable 4</title><style>' + style + '</style></head><body>'
            + front + body + '</body></html>')
out.write_text(re.sub(r'[ \t]+(?=\r?$)', '', document, flags=re.M), encoding='utf-8')
print(out)
