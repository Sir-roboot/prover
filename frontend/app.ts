export {};

type Supplier = { _id: string; name: string; contact: string; channel: string };
type Department = { _id: string; name: string };
type Product = { _id: string; name: string; unit: string; departmentId: string | { _id: string; name: string } };
type QuoteRequest = { _id: string; title: string; status: 'open' | 'closed'; createdAt?: string; items: { productId: string; quantity: number }[] };
type Offer = {
  quoteId: string; supplier: { id: string; name: string | null }; quantityOffered: number; unitCost: number;
  discount: null | { lotQuantity: number; normalPrice: number; promotionalPrice: number; maxRepetitions: number | null };
  quoteExtraCharges: number; deliveryDays: number | null; paymentTerms: string | null; priceLoadDate: string | null;
};
type OfferProduct = { product: { id: string; name: string | null; unit: string | null }; requestedQuantity: number; offers: Offer[]; historicalOffers: Offer[] };
type OfferView = { request: { id: string; title: string; status: string }; products: OfferProduct[] };
type Selection = { product: { id: string }; quote: { id: string }; quantity: number };
type Notification = { id?: string; productId: string; newSupplierId?: string; kind?: string; previousUnitPrice: number; newUnitPrice: number };
type Group = { supplier: { id: string; name: string | null }; lines: { productId: string; quantity: number; subtotal: number }[]; subtotal: number; extraCharges: number; total: number };
type DraftView = { request: { status: string }; draft: { selections: Selection[] }; groupedOrders: Group[]; pendingNotifications: Notification[]; blockingReasons: string[]; warnings: string[]; canClose: boolean };
type Order = { _id: string; status: string; supplier: { id: string; name: string | null }; items: { productId: string; quantity: number; subtotal: number }[]; subtotal: number; extraCharges: number; total: number; preparedAt?: string };
type ImportedRow = { rowNumber: number; cells: string[] };
type Inspection = { revisionId: string; fileName: string; uploadedAt: string; draft: { rows: ImportedRow[]; textLines: string[] } };
type Review = { inspection: Inspection; requestId: string; rows: ImportedRow[] };

class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

const $ = <T extends HTMLElement>(selector: string): T => {
  const node = document.querySelector<T>(selector);
  if (!node) throw new Error(`No se encontró el elemento ${selector}`);
  return node;
};
const escapeHtml = (value: unknown): string => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character] ?? character);
const money = (value: number | null | undefined): string => value === null || value === undefined || !Number.isFinite(value) ? '—' : new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN', maximumFractionDigits: 2 }).format(value);
const date = (value?: string | null): string => value && !Number.isNaN(Date.parse(value)) ? new Intl.DateTimeFormat('es-MX', { dateStyle: 'medium' }).format(new Date(value)) : '—';
const option = (value: string, label: string): string => `<option value="${escapeHtml(value)}">${escapeHtml(label)}</option>`;
const placeholder = (title: string, description: string): string => `<div class="empty-state"><span class="empty-icon">◇</span><strong>${escapeHtml(title)}</strong><p>${escapeHtml(description)}</p></div>`;
const idOf = (value: string | { _id: string }): string => typeof value === 'string' ? value : value._id;
const state: {
  suppliers: Supplier[]; departments: Department[]; products: Product[]; requests: QuoteRequest[];
  selected: string; offers: OfferView | null; draft: DraftView | null; orders: Order[];
  quantities: Map<string, number>; dirty: boolean; requestVersion: number; review: Review | null; attachmentQuote: string;
} = { suppliers: [], departments: [], products: [], requests: [], selected: '', offers: null, draft: null, orders: [], quantities: new Map(), dirty: false, requestVersion: 0, review: null, attachmentQuote: '' };

async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const options: RequestInit = { method, headers: {} };
  if (body instanceof FormData) options.body = body;
  else if (body !== undefined) { options.body = JSON.stringify(body); options.headers = { 'Content-Type': 'application/json' }; }
  const response = await fetch(path, options);
  const contentType = response.headers.get('content-type') ?? '';
  const data: unknown = contentType.includes('application/json') ? await response.json() : await response.text();
  if (!response.ok) {
    const message = typeof data === 'object' && data !== null && 'error' in data ? String(data.error) : `Error ${response.status}`;
    throw new ApiError(message, response.status);
  }
  return data as T;
}

let messageTimer: number | undefined;
function message(text: string, error = false): void {
  const node = $('#app-message');
  node.textContent = text;
  node.className = `app-message${error ? ' error' : ''}`;
  node.hidden = false;
  if (messageTimer) window.clearTimeout(messageTimer);
  if (!error) messageTimer = window.setTimeout(() => { node.hidden = true; }, 5500);
}
const productName = (id: string): string => state.products.find(product => product._id === id)?.name ?? 'Producto no disponible';
const supplierName = (id: string): string => state.suppliers.find(supplier => supplier._id === id)?.name ?? 'Proveedor no disponible';
const departmentName = (id: string | { _id: string; name: string }): string => typeof id === 'string' ? state.departments.find(department => department._id === id)?.name ?? '—' : id.name;
const activeRequest = (): QuoteRequest | undefined => state.requests.find(request => request._id === state.selected);
const key = (productId: string, quoteId: string): string => `${productId}|${quoteId}`;
const isDirtyAllowed = (): boolean => !state.dirty || window.confirm('Hay cantidades sin guardar en el borrador. ¿Quieres descartarlas?');

const pageTitles: Record<string, string> = { inicio: 'Resumen', solicitudes: 'Solicitudes', proveedores: 'Proveedores', productos: 'Productos', importar: 'Importar precios', pedidos: 'Pedidos' };
function navigate(name: string): void {
  const selected = name in pageTitles ? name : 'inicio';
  document.querySelectorAll<HTMLElement>('[data-page]').forEach(page => { page.hidden = page.dataset.page !== selected; });
  document.querySelectorAll<HTMLElement>('[data-nav]').forEach(link => link.classList.toggle('active', link.dataset.nav === selected));
  $('#breadcrumb').textContent = pageTitles[selected];
  if (location.hash !== `#${selected}`) history.replaceState(null, '', `#${selected}`);
  window.scrollTo({ top: 0, behavior: 'auto' });
}

type TourStep = { title: string; page: string; instructions: string[] };
const tourSteps: TourStep[] = [
  { title: '1. Crear un departamento y un producto', page: 'productos', instructions: [
    'En Productos, pulsa «Departamento». Como ejemplo, registra Bebidas con recargo de 30 % y sin impuesto.',
    'Pulsa «Producto» y registra Agua de 1 L, unidad pieza, en el departamento Bebidas.',
  ] },
  { title: '2. Registrar proveedores', page: 'proveedores', instructions: [
    'Agrega dos proveedores de ejemplo: Proveedor A y Proveedor B.',
    'Para cada uno, escribe un contacto ficticio y un canal, por ejemplo correo.',
  ] },
  { title: '3. Crear una solicitud', page: 'solicitudes', instructions: [
    'Pulsa «Nueva solicitud», escribe Compra de prueba y agrega el producto Agua de 1 L con cantidad 10.',
    'Al crearla, la solicitud se selecciona para que puedas registrar sus ofertas.',
  ] },
  { title: '4. Registrar ofertas', page: 'solicitudes', instructions: [
    'Pulsa «Registrar oferta» y captura para Proveedor A: 10 piezas a $100 cada una.',
    'Registra otra oferta para Proveedor B: 10 piezas a $90 cada una. En ambas indica entrega, pago y canal; por ejemplo, 1 día, contado y correo.',
    'También puedes capturar condiciones de descuento por lote si el proveedor las indicó.',
  ] },
  { title: '5. Comparar y guardar un borrador', page: 'solicitudes', instructions: [
    'Revisa las ofertas vigentes, sus condiciones y cargos. El sistema informa precios, pero tú eliges.',
    'Como ejemplo, escribe 4 piezas para Proveedor A y 6 para Proveedor B; luego pulsa «Guardar borrador».',
    'El resumen agrupa la compra por proveedor y muestra por separado los cargos adicionales.',
  ] },
  { title: '6. Cerrar la solicitud', page: 'solicitudes', instructions: [
    'Si aparecen avisos de cambios de precio, revísalos y confírmalos antes de continuar.',
    'Pulsa «Preparar pedidos y cerrar» y confirma. Se pueden comprar cantidades parciales.',
    'El cierre prepara los pedidos, pero no los envía automáticamente a los proveedores.',
  ] },
  { title: '7. Consultar pedidos e historial', page: 'pedidos', instructions: [
    'Consulta los pedidos preparados para cada proveedor y sus cantidades.',
    'En Solicitudes puedes reabrir una compra cerrada; en Productos puedes consultar el historial de precios.',
  ] },
  { title: '8. Importar una lista (opcional)', page: 'importar', instructions: [
    'Selecciona una solicitud abierta y un archivo CSV, Excel, PDF, JPG o PNG.',
    'Inspecciona el archivo, revisa las filas y confirma solo las ofertas que quieras guardar. Puedes omitir productos que no estén en la solicitud.',
  ] },
];
let tourIndex = 0;
function renderTour(goToSection: boolean): void {
  const step = tourSteps[tourIndex];
  if (goToSection) navigate(step.page);
  $('#tour-title').textContent = step.title;
  $('#tour-progress').textContent = `Paso ${tourIndex + 1} de ${tourSteps.length}`;
  const list = document.createElement('ol');
  step.instructions.forEach(instruction => { const item = document.createElement('li'); item.textContent = instruction; list.append(item); });
  $('#tour-description').replaceChildren(list);
  $<HTMLButtonElement>('#tour-previous').disabled = tourIndex === 0;
  $('#tour-next').textContent = tourIndex === tourSteps.length - 1 ? 'Finalizar' : 'Siguiente';
  $('#tour-go').textContent = `Ir a ${pageTitles[step.page]}`;
}
function closeTour(): void {
  $('#tour-panel').hidden = true;
  $('#tour-open').setAttribute('aria-expanded', 'false');
  $<HTMLButtonElement>('#tour-open').focus();
}
$<HTMLButtonElement>('#tour-open').addEventListener('click', () => {
  tourIndex = 0; $('#tour-panel').hidden = false; $('#tour-open').setAttribute('aria-expanded', 'true'); renderTour(true);
});
$<HTMLButtonElement>('#tour-close').addEventListener('click', closeTour);
$<HTMLButtonElement>('#tour-previous').addEventListener('click', () => { if (tourIndex > 0) { tourIndex--; renderTour(true); } });
$<HTMLButtonElement>('#tour-next').addEventListener('click', () => {
  if (tourIndex === tourSteps.length - 1) closeTour();
  else { tourIndex++; renderTour(true); }
});
$<HTMLButtonElement>('#tour-go').addEventListener('click', () => navigate(tourSteps[tourIndex].page));

function renderDashboard(): void {
  $('#metric-open').textContent = String(state.requests.filter(request => request.status === 'open').length);
  $('#metric-closed').textContent = String(state.requests.filter(request => request.status === 'closed').length);
  $('#metric-suppliers').textContent = String(state.suppliers.length);
  $('#metric-products').textContent = String(state.products.length);
  const requests = [...state.requests].sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? '')).slice(0, 4);
  $('#recent-requests').innerHTML = requests.length ? `<div class="table-scroll"><table class="data-table"><thead><tr><th>Solicitud</th><th>Productos</th><th>Estado</th><th></th></tr></thead><tbody>${requests.map(request => `<tr><td><strong>${escapeHtml(request.title)}</strong><div class="row-meta">${escapeHtml(date(request.createdAt))}</div></td><td>${request.items.length}</td><td><span class="pill ${request.status === 'closed' ? 'closed' : ''}">${request.status === 'open' ? 'Abierta' : 'Cerrada'}</span></td><td><button class="clickable" type="button" data-select-request="${escapeHtml(request._id)}">Ver ↗</button></td></tr>`).join('')}</tbody></table></div>` : placeholder('Aún no hay solicitudes', 'Crea una solicitud para empezar a comparar precios.');
}

function fillSelect(selector: string, items: { value: string; label: string }[], prompt: string, desired?: string): void {
  const select = $<HTMLSelectElement>(selector);
  const current = desired ?? select.value;
  select.innerHTML = option('', prompt) + items.map(item => option(item.value, item.label)).join('');
  select.value = items.some(item => item.value === current) ? current : '';
}

function renderSelects(): void {
  const requests = state.requests.map(request => ({ value: request._id, label: `${request.title} · ${request.status === 'open' ? 'Abierta' : 'Cerrada'}` }));
  fillSelect('#active-request', requests, 'Selecciona una solicitud', state.selected);
  fillSelect('#orders-request', requests, 'Selecciona una solicitud', state.selected);
  fillSelect('#import-request', requests.filter(item => state.requests.find(request => request._id === item.value)?.status === 'open'), 'Selecciona una solicitud abierta');
  fillSelect('#product-department', state.departments.map(department => ({ value: department._id, label: department.name })), 'Selecciona un departamento');
  fillSelect('#offer-supplier', state.suppliers.map(supplier => ({ value: supplier._id, label: supplier.name })), 'Selecciona un proveedor');
  const request = activeRequest();
  const products = request?.items.map(item => ({ value: item.productId, label: productName(item.productId) })) ?? [];
  fillSelect('#offer-product', products, 'Selecciona un producto');
  $('#offer-request-label').textContent = request?.title ?? 'Selecciona una solicitud abierta';
}

function renderSuppliers(): void {
  const query = $<HTMLInputElement>('#supplier-search').value.trim().toLocaleLowerCase('es-MX');
  const list = state.suppliers.filter(supplier => `${supplier.name} ${supplier.contact} ${supplier.channel}`.toLocaleLowerCase('es-MX').includes(query));
  $('#supplier-list').innerHTML = list.length ? `<div class="table-scroll"><table class="data-table"><thead><tr><th>Proveedor</th><th>Contacto</th><th>Canal</th></tr></thead><tbody>${list.map(supplier => `<tr><td><strong>${escapeHtml(supplier.name)}</strong></td><td>${escapeHtml(supplier.contact)}</td><td>${escapeHtml(supplier.channel)}</td></tr>`).join('')}</tbody></table></div>` : placeholder('No hay proveedores para mostrar', query ? 'Prueba con otra búsqueda.' : 'Agrega tu primer proveedor para registrar sus ofertas.');
}

function renderProducts(): void {
  const query = $<HTMLInputElement>('#product-search').value.trim();
  const regexMode = $<HTMLInputElement>('#product-regex').checked;
  const error = $('#search-error');
  let regex: RegExp | undefined;
  if (query && regexMode) {
    try { regex = new RegExp(query, 'i'); error.hidden = true; }
    catch { error.textContent = 'La expresión regular no es válida. Revísala e inténtalo de nuevo.'; error.hidden = false; $('#product-list').innerHTML = ''; return; }
  } else error.hidden = true;
  const list = state.products.filter(product => {
    const text = `${product.name} ${product.unit} ${departmentName(product.departmentId)}`;
    return regex ? regex.test(text) : text.toLocaleLowerCase('es-MX').includes(query.toLocaleLowerCase('es-MX'));
  });
  $('#product-list').innerHTML = list.length ? `<div class="table-scroll"><table class="data-table"><thead><tr><th>Producto</th><th>Unidad</th><th>Departamento</th><th></th></tr></thead><tbody>${list.map(product => `<tr><td><strong>${escapeHtml(product.name)}</strong></td><td>${escapeHtml(product.unit)}</td><td>${escapeHtml(departmentName(product.departmentId))}</td><td><button class="clickable" type="button" data-history="${escapeHtml(product._id)}">Ver historial ↗</button></td></tr>`).join('')}</tbody></table></div>` : placeholder('No hay productos para mostrar', query ? 'Prueba con otra búsqueda.' : 'Crea un departamento y agrega tu primer producto.');
}

function selectionRows(): { productId: string; quoteId: string; quantity: number }[] {
  return [...state.quantities.entries()].filter(([, quantity]) => quantity > 0).map(([entry, quantity]) => {
    const [productId, quoteId] = entry.split('|');
    return { productId, quoteId, quantity };
  });
}

function renderRequest(): void {
  const container = $('#request-content');
  const current = activeRequest();
  if (!current || !state.offers) { container.innerHTML = placeholder('Selecciona una solicitud', 'Aquí podrás revisar ofertas, elegir cantidades y preparar tus pedidos.'); return; }
  const closed = current.status === 'closed';
  const sections = state.offers.products.map(product => {
    const chosenHistorical = product.historicalOffers.filter(offer => state.quantities.has(key(product.product.id, offer.quoteId)));
    const offers = [...product.offers.map(offer => ({ offer, historical: false })), ...chosenHistorical.map(offer => ({ offer, historical: true }))];
    const lowest = product.offers.length ? Math.min(...product.offers.map(offer => offer.unitCost)) : null;
    const rows = offers.map(({ offer, historical }) => {
      const quantity = state.quantities.get(key(product.product.id, offer.quoteId));
      const best = !historical && offer.unitCost === lowest;
      const promotion = offer.discount ? `Lote de ${offer.discount.lotQuantity}: ${money(offer.discount.promotionalPrice)} por unidad · ${offer.discount.maxRepetitions === null ? 'sin límite' : `máximo ${offer.discount.maxRepetitions} lote(s)`}` : 'Sin promoción por lote';
      return `<tr><td><strong>${escapeHtml(offer.supplier.name ?? supplierName(offer.supplier.id))}</strong><div class="offer-detail">${escapeHtml(offer.paymentTerms ?? 'Pago no indicado')} · ${escapeHtml(offer.deliveryDays ?? '—')} día(s)</div></td><td><strong>${money(offer.unitCost)}</strong><div class="offer-detail">${escapeHtml(promotion)}</div></td><td>${offer.quantityOffered} ${escapeHtml(product.product.unit ?? '')}<div class="offer-detail">Cargo adicional: ${money(offer.quoteExtraCharges)}</div></td><td>${historical ? '<span class="pill closed">Histórica</span>' : best ? '<span class="pill">Menor precio normal</span>' : '<span class="pill closed">Vigente</span>'}<div class="offer-detail">${escapeHtml(date(offer.priceLoadDate))}</div><button class="text-action" type="button" data-attachment="${escapeHtml(offer.quoteId)}">Adjuntar archivo</button> · <a class="text-action" href="/api/quotes/${encodeURIComponent(offer.quoteId)}/attachment" target="_blank" rel="noopener">Descargar</a></td><td><input class="form-control allocation" type="number" min="0" max="${offer.quantityOffered}" step="any" aria-label="Cantidad para ${escapeHtml(offer.supplier.name ?? 'proveedor')}" data-product="${escapeHtml(product.product.id)}" data-quote="${escapeHtml(offer.quoteId)}" value="${quantity ?? ''}" placeholder="0" ${closed ? 'disabled' : ''}></td></tr>`;
    }).join('');
    return `<article class="surface request-section"><div class="request-section-header"><div><h2>${escapeHtml(product.product.name ?? productName(product.product.id))}</h2><p>Necesitas ${product.requestedQuantity} ${escapeHtml(product.product.unit ?? 'unidades')} · ${product.offers.length} oferta(s) vigente(s)</p></div></div>${rows ? `<div class="table-scroll"><table class="data-table offer-table"><thead><tr><th>Proveedor</th><th>Precio por unidad</th><th>Disponibilidad</th><th>Detalle</th><th>Elegir cantidad</th></tr></thead><tbody>${rows}</tbody></table></div>` : placeholder('Sin ofertas para este producto', 'Registra una oferta manual o importa una lista de precios.')}</article>`;
  }).join('');
  const notices = state.draft?.pendingNotifications ?? [];
  const noticesHtml = notices.length ? `<article class="surface request-section"><div class="request-section-header"><div><h2>Cambios de precio por revisar</h2><p>Lee cada cambio antes de confirmarlo. No se cambia de proveedor automáticamente.</p></div><button class="btn btn-outline-prover" type="button" data-action="confirm-prices">Confirmar avisos</button></div><div class="notice-list">${notices.map(notice => `<div class="notice-item"><strong>${escapeHtml(productName(notice.productId))}</strong> · ${escapeHtml(notice.newSupplierId ? supplierName(notice.newSupplierId) : 'Proveedor')}<p>Precio anterior: ${money(notice.previousUnitPrice)} → precio nuevo: ${money(notice.newUnitPrice)}. ${notice.kind === 'same-supplier' ? 'Al confirmar se actualizará la oferta del mismo proveedor si sigue vigente.' : 'La oferta es de otro proveedor; tu elección no cambiará automáticamente.'}</p></div>`).join('')}</div></article>` : '';
  const groups = state.draft?.groupedOrders ?? [];
  const groupsHtml = groups.length ? `<div class="summary-cards">${groups.map(group => `<div class="summary-card"><strong>${escapeHtml(group.supplier.name ?? supplierName(group.supplier.id))}</strong><ul class="line-list">${group.lines.map(line => `<li>${escapeHtml(productName(line.productId))}: ${line.quantity} · ${money(line.subtotal)}</li>`).join('')}</ul><p>Subtotal: ${money(group.subtotal)}<br>Cargos adicionales: ${money(group.extraCharges)}</p><span class="total">${money(group.total)}</span></div>`).join('')}</div>` : placeholder('Aún no hay un borrador guardado', 'Elige cantidades y guarda tu selección para ver el resumen por proveedor.');
  const blockers = (state.draft?.blockingReasons ?? []).map(reason => `<li>${escapeHtml(reason)}</li>`).join('');
  const warnings = (state.draft?.warnings ?? []).map(reason => `<li>${escapeHtml(reason)}</li>`).join('');
  container.innerHTML = `<div class="request-note mb-3">La comparación señala el menor <strong>precio normal por unidad</strong>; revisa condiciones, lotes y cargos. Tú eliges las cantidades, incluso entre varios proveedores.</div>${sections}${noticesHtml}<article class="surface request-section"><div class="request-section-header"><div><h2>Tu borrador por proveedor</h2><p>Guardar no cierra la solicitud. Se puede comprar una cantidad parcial.</p></div><div class="actions"><button class="btn btn-outline-prover" type="button" data-action="save-draft" ${closed ? 'disabled' : ''}>Guardar borrador</button><button class="btn btn-primary-prover" type="button" data-action="close-draft" ${!state.draft?.canClose || state.dirty || closed ? 'disabled' : ''}>Preparar pedidos y cerrar</button>${closed ? '<button class="btn btn-outline-prover" type="button" data-action="reopen-draft">Reabrir solicitud</button>' : ''}</div></div>${state.dirty ? '<p class="request-note">Hay cambios sin guardar. Guarda el borrador antes de cerrar.</p>' : ''}${blockers ? `<ul class="blocker mx-4 mt-3">${blockers}</ul>` : ''}${warnings ? `<ul class="helper mx-4 mt-3">${warnings}</ul>` : ''}${groupsHtml}<div class="request-note">Preparar pedidos no envía mensajes ni hace compras automáticamente. Los cargos adicionales se muestran por separado.</div></article>`;
}

function renderOrders(): void {
  if (!state.selected) { $('#orders-content').innerHTML = placeholder('Selecciona una solicitud', 'Consulta aquí los pedidos preparados para sus proveedores.'); return; }
  $('#orders-content').innerHTML = state.orders.length ? `<div class="summary-cards surface">${state.orders.map(order => `<article class="summary-card"><span class="pill ${order.status === 'prepared' ? '' : 'closed'}">${order.status === 'prepared' ? 'Preparado' : 'Reemplazado'}</span><h2 class="mt-2">${escapeHtml(order.supplier.name ?? supplierName(order.supplier.id))}</h2><p>${escapeHtml(date(order.preparedAt))}</p><ul class="line-list">${order.items.map(item => `<li>${escapeHtml(productName(item.productId))}: ${item.quantity} · ${money(item.subtotal)}</li>`).join('')}</ul><p>Subtotal: ${money(order.subtotal)}<br>Cargos adicionales: ${money(order.extraCharges)}</p><span class="total">${money(order.total)}</span></article>`).join('')}</div>` : placeholder('No hay pedidos preparados', 'Cuando cierres un borrador, aparecerán aquí agrupados por proveedor.');
}

async function loadCatalogs(): Promise<void> {
  const [suppliers, departments, products, requests] = await Promise.all([
    api<Supplier[]>('/api/suppliers'), api<Department[]>('/api/departments'), api<Product[]>('/api/products'), api<QuoteRequest[]>('/api/quote-requests'),
  ]);
  state.suppliers = suppliers; state.departments = departments; state.products = products; state.requests = requests;
  renderDashboard(); renderSelects(); renderSuppliers(); renderProducts();
  $('#connection-status').classList.remove('offline'); $('#connection-status').innerHTML = '<span></span> Conectado';
}

async function loadRequest(id: string): Promise<void> {
  const version = ++state.requestVersion;
  state.selected = id; state.offers = null; state.draft = null; state.orders = []; state.quantities.clear(); state.dirty = false;
  renderSelects(); renderRequest(); renderOrders();
  if (!id) return;
  const [offers, draft, orders] = await Promise.all([
    api<OfferView>(`/api/quote-requests/${encodeURIComponent(id)}/offers`),
    api<DraftView>(`/api/quote-requests/${encodeURIComponent(id)}/draft`).catch(error => { if (error instanceof ApiError && error.status === 404) return null; throw error; }),
    api<{ orders: Order[] }>(`/api/quote-requests/${encodeURIComponent(id)}/orders`),
  ]);
  if (version !== state.requestVersion) return;
  state.offers = offers; state.draft = draft; state.orders = orders.orders;
  draft?.draft.selections.forEach(selection => state.quantities.set(key(selection.product.id, selection.quote.id), selection.quantity));
  renderRequest(); renderOrders();
}

function requestItemRow(): HTMLElement {
  const row = document.createElement('div'); row.className = 'request-item';
  row.innerHTML = `<select class="form-select item-product" aria-label="Producto" required>${option('', 'Selecciona un producto')}${state.products.map(product => option(product._id, product.name)).join('')}</select><input class="form-control item-quantity" type="number" min="0.001" step="any" placeholder="Cantidad" aria-label="Cantidad solicitada" required><button class="remove-item" data-action="remove-request-item" type="button" aria-label="Quitar producto">×</button>`;
  return row;
}

function openDialog(id: string): void {
  if (id === 'offer-dialog' && (!activeRequest() || activeRequest()?.status !== 'open')) { message('Selecciona primero una solicitud abierta.', true); return; }
  if (id === 'request-dialog') {
    if (!state.products.length) { message('Agrega primero un departamento y al menos un producto.', true); return; }
    const list = $('#request-items'); list.innerHTML = ''; list.append(requestItemRow());
  }
  if (id === 'product-dialog' && !state.departments.length) { message('Crea primero un departamento para asignar su regla de precio.', true); return; }
  renderSelects();
  const dialog = $<HTMLDialogElement>(`#${id}`);
  if (!dialog.open) dialog.showModal();
}

function formText(form: HTMLFormElement, name: string): string {
  return String(new FormData(form).get(name) ?? '').trim();
}
function formNumber(form: HTMLFormElement, name: string): number {
  const raw = formText(form, name);
  if (!raw || !Number.isFinite(Number(raw))) throw new Error(`Completa el campo ${name}.`);
  return Number(raw);
}
async function handleSubmit(form: HTMLFormElement): Promise<void> {
  if (form.id === 'supplier-form') {
    await api('/api/suppliers', 'POST', { name: formText(form, 'name'), contact: formText(form, 'contact'), channel: formText(form, 'channel') });
    form.reset(); $<HTMLDialogElement>('#supplier-dialog').close(); await loadCatalogs(); message('Proveedor registrado.');
  } else if (form.id === 'department-form') {
    const taxName = formText(form, 'taxName'), taxRate = formText(form, 'taxRate');
    if (Boolean(taxName) !== Boolean(taxRate)) throw new Error('Completa el nombre y el porcentaje del impuesto, o deja ambos vacíos.');
    await api('/api/departments', 'POST', { name: formText(form, 'name'), pricing: { method: formText(form, 'method'), rate: formNumber(form, 'rate') / 100, taxes: taxName ? [{ name: taxName, rate: Number(taxRate) / 100 }] : [] } });
    form.reset(); $<HTMLDialogElement>('#department-dialog').close(); await loadCatalogs(); message('Departamento registrado.');
  } else if (form.id === 'product-form') {
    await api('/api/products', 'POST', { name: formText(form, 'name'), unit: formText(form, 'unit'), departmentId: formText(form, 'departmentId') });
    form.reset(); $<HTMLDialogElement>('#product-dialog').close(); await loadCatalogs(); message('Producto registrado.');
  } else if (form.id === 'request-form') {
    if (state.dirty && !isDirtyAllowed()) return;
    const rows = [...form.querySelectorAll<HTMLElement>('.request-item')];
    if (!rows.length) throw new Error('Agrega al menos un producto.');
    const items = rows.map(row => ({ productId: row.querySelector<HTMLSelectElement>('.item-product')!.value, quantity: Number(row.querySelector<HTMLInputElement>('.item-quantity')!.value) }));
    if (new Set(items.map(item => item.productId)).size !== items.length) throw new Error('No repitas el mismo producto en la solicitud.');
    const created = await api<QuoteRequest>('/api/quote-requests', 'POST', { title: formText(form, 'title'), items });
    form.reset(); $<HTMLDialogElement>('#request-dialog').close(); await loadCatalogs(); await loadRequest(created._id); navigate('solicitudes'); message('Solicitud creada. Ya puedes registrar sus ofertas.');
  } else if (form.id === 'offer-form') {
    if (!state.selected) throw new Error('Selecciona una solicitud.');
    const item: { productId: string; quantity: number; unitCost: number; discount?: { lotQuantity: number; normalPrice: number; promotionalPrice: number; maxRepetitions: number | null } } = { productId: formText(form, 'productId'), quantity: formNumber(form, 'quantity'), unitCost: formNumber(form, 'unitCost') };
    if ($<HTMLInputElement>('#offer-discount').checked) {
      const unlimited = form.querySelector<HTMLInputElement>('[name="unlimited"]')!.checked;
      item.discount = { lotQuantity: formNumber(form, 'lotQuantity'), normalPrice: item.unitCost, promotionalPrice: formNumber(form, 'promotionalPrice'), maxRepetitions: unlimited ? null : formNumber(form, 'maxRepetitions') };
    }
    if (state.dirty && !isDirtyAllowed()) return;
    await api(`/api/quote-requests/${encodeURIComponent(state.selected)}/offers`, 'POST', { supplierId: formText(form, 'supplierId'), items: [item], extraCharges: formNumber(form, 'extraCharges'), deliveryDays: formNumber(form, 'deliveryDays'), paymentTerms: formText(form, 'paymentTerms'), sourceChannel: formText(form, 'sourceChannel') });
    form.reset(); $('#discount-fields').hidden = true; $<HTMLDialogElement>('#offer-dialog').close(); await loadRequest(state.selected); message('Oferta registrada. Revisa las condiciones antes de elegir.');
  } else if (form.id === 'import-form') {
    const selected = $<HTMLSelectElement>('#import-request').value;
    const file = $<HTMLInputElement>('#import-file').files?.[0];
    if (!selected || !file) throw new Error('Selecciona una solicitud y un archivo.');
    if (state.review && !window.confirm('Hay una revisión en curso. ¿Quieres iniciar otra?')) return;
    const data = new FormData(); data.append('file', file);
    message('Inspeccionando el archivo; esto puede tardar unos momentos.');
    const inspection = await api<Inspection>('/api/imports/inspect', 'POST', data);
    state.review = { inspection, requestId: selected, rows: [...inspection.draft.rows] };
    renderReview(); message('Archivo inspeccionado. Revisa cada fila antes de confirmar.');
  } else if (form.id === 'review-form') {
    await confirmReview(form);
  }
}

function reviewRow(row: ImportedRow, index: number, request: QuoteRequest): string {
  const suppliers = state.suppliers.map(supplier => option(supplier._id, supplier.name)).join('');
  const products = request.items.map(item => option(item.productId, productName(item.productId))).join('');
  return `<div class="import-row" data-review-index="${index}"><label class="check-line"><input class="review-include" type="checkbox"> <strong>Incluir fila ${row.rowNumber}</strong></label><p class="import-cells mt-2">${escapeHtml(row.cells.length ? row.cells.join(' | ') : 'Fila manual: captura los datos de la oferta.')}</p><div class="row g-2"><label class="form-label col-md-4">Proveedor<select class="form-select review-supplier">${option('', 'Selecciona proveedor')}${suppliers}</select></label><label class="form-label col-md-4">Producto de la solicitud<select class="form-select review-product">${option('', 'Selecciona producto')}${products}</select></label><label class="form-label col-md-4">Cantidad ofrecida<input class="form-control review-quantity" type="number" min="0.001" step="any"></label><label class="form-label col-md-4">Cantidad solicitada<input class="form-control review-requested" type="number" min="0.001" step="any"></label><label class="form-label col-md-4">Precio por unidad<input class="form-control review-cost" type="number" min="0" step="any"></label><label class="form-label col-md-4">Días de entrega<input class="form-control review-days" type="number" min="0" step="any"></label><label class="form-label col-md-4">Condiciones de pago<input class="form-control review-payment" placeholder="Ej. contado"></label><label class="form-label col-md-4">Canal de origen<input class="form-control review-channel" placeholder="Ej. correo"></label><label class="form-label col-md-4">Cargo adicional<input class="form-control review-charges" type="number" min="0" step="any" value="0"></label><label class="form-label col-12">Nota opcional<input class="form-control review-note"></label></div></div>`;
}

function renderReview(): void {
  const review = state.review;
  if (!review) { $('#import-review').innerHTML = ''; return; }
  const request = state.requests.find(item => item._id === review.requestId);
  if (!request) { $('#import-review').innerHTML = placeholder('Solicitud no disponible', 'Actualiza los datos y vuelve a inspeccionar el archivo.'); return; }
  const textLines = review.inspection.draft.textLines;
  $('#import-review').innerHTML = `<form id="review-form" class="surface"><div class="request-section-header"><div><h2>Revisa las filas de ${escapeHtml(review.inspection.fileName)}</h2><p>Solicitud: ${escapeHtml(request.title)} · Carga: ${escapeHtml(date(review.inspection.uploadedAt))}</p></div><button class="btn btn-outline-prover" type="button" data-action="add-review-row">＋ Fila manual</button></div><div class="request-note">No se adivinan las columnas ni los precios. Marca solo las filas verificadas. Si un producto no está en la solicitud, omítelo y captúralo después.</div>${textLines.length ? `<details class="p-3"><summary class="text-action">Ver texto extraído</summary><div class="import-cells mt-2">${textLines.map(line => escapeHtml(line)).join('<br>')}</div></details>` : ''}<div id="review-rows">${review.rows.map((row, index) => reviewRow(row, index, request)).join('')}</div><div class="form-surface"><label class="form-label">Asociación del archivo<select id="review-evidence" class="form-select"><option value="auto">Asociar automáticamente si hay un solo proveedor</option><option value="none">No asociar el archivo a las ofertas</option><option value="shared">El archivo corresponde a todos los proveedores</option></select></label><label id="shared-label" class="check-line" hidden><input id="review-shared" type="checkbox"> Confirmo que el mismo archivo corresponde a todos los proveedores incluidos.</label><label class="check-line mt-3"><input id="review-human" type="checkbox"> Revisé las filas y confirmo que quiero registrar las ofertas seleccionadas.</label><p class="helper mt-2">La cantidad solicitada debe ser la misma para un producto aunque aparezca en ofertas de distintos proveedores. Si un proveedor aparece en varias filas, sus condiciones y cargo adicional deben coincidir.</p><button class="btn btn-primary-prover mt-2" type="submit">Confirmar y guardar ofertas</button></div></form>`;
}

async function confirmReview(form: HTMLFormElement): Promise<void> {
  const review = state.review;
  if (!review) throw new Error('Primero inspecciona un archivo.');
  if (!$<HTMLInputElement>('#review-human').checked) throw new Error('Confirma que revisaste las filas antes de guardar.');
  const rows = [...form.querySelectorAll<HTMLElement>('[data-review-index]')].map(node => {
    const row = review.rows[Number(node.dataset.reviewIndex)];
    const include = node.querySelector<HTMLInputElement>('.review-include')!.checked;
    if (!include) return { rowNumber: row.rowNumber, include: false };
    const value = (selector: string): string => node.querySelector<HTMLInputElement | HTMLSelectElement>(selector)!.value.trim();
    const numeric = (selector: string, label: string, minimum: number): number => {
      const raw = value(selector), amount = Number(raw);
      if (!raw || !Number.isFinite(amount) || amount < minimum) throw new Error(`Fila ${row.rowNumber}: revisa ${label}.`);
      return amount;
    };
    const supplierId = value('.review-supplier'), productId = value('.review-product');
    const paymentTerms = value('.review-payment'), sourceChannel = value('.review-channel');
    if (!supplierId || !productId || !paymentTerms || !sourceChannel) throw new Error(`Fila ${row.rowNumber}: completa proveedor, producto, pago y canal.`);
    return { rowNumber: row.rowNumber, include: true, supplierId, product: { kind: 'existing', productId }, quantity: numeric('.review-quantity', 'la cantidad ofrecida', 0.001), requestedQuantity: numeric('.review-requested', 'la cantidad solicitada', 0.001), unitCost: numeric('.review-cost', 'el precio', 0), deliveryDays: numeric('.review-days', 'los días de entrega', 0), paymentTerms, sourceChannel, extraCharges: numeric('.review-charges', 'el cargo adicional', 0), note: value('.review-note') };
  });
  if (!rows.some(row => row.include)) throw new Error('Selecciona al menos una fila para guardar.');
  const mode = $<HTMLSelectElement>('#review-evidence').value;
  const shared = $<HTMLInputElement>('#review-shared').checked;
  if (mode === 'shared' && !shared) throw new Error('Confirma que el archivo es compartido por todos los proveedores.');
  const evidence = mode === 'shared' ? { mode, confirmSharedDocument: true } : { mode };
  await api('/api/imports/confirm', 'POST', { revisionId: review.inspection.revisionId, requestId: review.requestId, confirmedByHuman: true, rows, evidence });
  const selected = review.requestId;
  state.review = null; renderReview();
  await loadCatalogs();
  if (state.dirty) { message('Ofertas importadas. Guarda tu selección actual antes de cambiar de solicitud o actualizar.'); return; }
  await loadRequest(selected); navigate('solicitudes'); message('Ofertas importadas. Revisa las condiciones y decide qué comprar.');
}

async function showHistory(productId: string): Promise<void> {
  type History = { history: { date: string | null; supplier: { name: string } | null; quantity: number; unitCost: number; quoteExtraCharges: number; suggestedPrice?: { finalPrice?: number } | null }[] };
  const result = await api<History>(`/api/products/${encodeURIComponent(productId)}/quote-history`);
  const rows = result.history.map(entry => `<tr><td>${escapeHtml(date(entry.date))}</td><td>${escapeHtml(entry.supplier?.name ?? '—')}</td><td>${entry.quantity}</td><td>${money(entry.unitCost)}</td><td>${money(entry.quoteExtraCharges)}</td><td>${money(entry.suggestedPrice?.finalPrice)}</td></tr>`).join('');
  $('#product-history').innerHTML = `<div class="surface"><div class="request-section-header"><div><h2>Historial · ${escapeHtml(productName(productId))}</h2><p>El precio sugerido se conserva como se calculó al registrar la oferta.</p></div><button class="text-action" type="button" data-action="close-history">Cerrar ×</button></div>${rows ? `<div class="table-scroll"><table class="data-table"><thead><tr><th>Fecha</th><th>Proveedor</th><th>Cantidad</th><th>Costo unitario</th><th>Cargo de oferta</th><th>Precio sugerido</th></tr></thead><tbody>${rows}</tbody></table></div>` : placeholder('Sin historial de precios', 'Las ofertas registradas para este producto aparecerán aquí.')}</div>`;
  $('#product-history').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function action(name: string): Promise<void> {
  if (name === 'add-request-item') $('#request-items').append(requestItemRow());
  if (name === 'close-history') $('#product-history').innerHTML = '';
  if (name === 'add-review-row') {
    const review = state.review, request = review && state.requests.find(item => item._id === review.requestId);
    if (!review || !request) throw new Error('No hay una revisión disponible.');
    const row = { rowNumber: Math.max(0, ...review.rows.map(item => item.rowNumber)) + 1, cells: [] };
    review.rows.push(row); $('#review-rows').insertAdjacentHTML('beforeend', reviewRow(row, review.rows.length - 1, request));
  }
  if (name === 'refresh-request') { if (isDirtyAllowed()) { await loadCatalogs(); await loadRequest(state.selected); message('Solicitud actualizada.'); } }
  if (name === 'load-orders') {
    const id = $<HTMLSelectElement>('#orders-request').value;
    if (!id) throw new Error('Selecciona una solicitud.');
    if (id !== state.selected && !isDirtyAllowed()) { renderSelects(); return; }
    if (id !== state.selected) await loadRequest(id);
    else { state.orders = (await api<{ orders: Order[] }>(`/api/quote-requests/${encodeURIComponent(id)}/orders`)).orders; renderOrders(); }
  }
  if (name === 'save-draft') {
    if (!state.selected) throw new Error('Selecciona una solicitud.');
    const invalid = document.querySelector<HTMLInputElement>('.allocation:invalid');
    if (invalid) { invalid.reportValidity(); throw new Error('Revisa las cantidades elegidas.'); }
    await api(`/api/quote-requests/${encodeURIComponent(state.selected)}/draft`, 'PUT', { selections: selectionRows() });
    await loadRequest(state.selected); message('Borrador guardado. La solicitud sigue abierta.');
  }
  if (name === 'confirm-prices') {
    if (!state.selected) throw new Error('Selecciona una solicitud.');
    if (state.dirty) throw new Error('Guarda primero las cantidades antes de confirmar los cambios de precio.');
    if (!window.confirm('¿Confirmas los cambios de precio mostrados? Las ofertas de otro proveedor no cambian tu selección.')) return;
    const result = await api<{ conflicts?: unknown[] }>(`/api/quote-requests/${encodeURIComponent(state.selected)}/draft/confirm`, 'POST', {});
    await loadRequest(state.selected);
    if (result.conflicts?.length) message('Algunos cambios no se pudieron aplicar. Revisa los avisos y las selecciones vigentes antes de cerrar.', true);
    else message('Avisos revisados. Comprueba el borrador actualizado.');
  }
  if (name === 'close-draft') {
    if (!state.selected || !state.draft?.canClose || state.dirty) throw new Error('Guarda y revisa el borrador antes de cerrar.');
    if (!window.confirm('¿Quieres cerrar esta solicitud y preparar los pedidos mostrados? No se enviarán automáticamente.')) return;
    await api(`/api/quote-requests/${encodeURIComponent(state.selected)}/draft/close`, 'POST', {});
    await loadCatalogs(); await loadRequest(state.selected); navigate('pedidos'); message('Solicitud cerrada y pedidos preparados.');
  }
  if (name === 'reopen-draft') {
    if (!state.selected || !window.confirm('¿Quieres reabrir la solicitud para modificar la compra? Se conservará el historial.')) return;
    const endpoint = state.draft ? 'draft/reopen' : 'reopen';
    await api(`/api/quote-requests/${encodeURIComponent(state.selected)}/${endpoint}`, 'POST', {});
    await loadCatalogs(); await loadRequest(state.selected); message('Solicitud reabierta. Los pedidos anteriores se conservan en el historial.');
  }
}

async function run(task: () => Promise<void>, control?: HTMLButtonElement): Promise<void> {
  if (control) control.disabled = true;
  try { await task(); }
  catch (error) { message(error instanceof Error ? error.message : 'Ocurrió un error inesperado.', true); }
  finally { if (control && control.isConnected) control.disabled = false; }
}

document.addEventListener('click', event => {
  const target = (event.target as Element).closest<HTMLElement>('button, a[data-nav]');
  if (!target) return;
  if (target.dataset.nav) { event.preventDefault(); navigate(target.dataset.nav); }
  if (target.dataset.go) navigate(target.dataset.go);
  if (target.dataset.open) openDialog(target.dataset.open);
  if (target.hasAttribute('data-close')) target.closest<HTMLDialogElement>('dialog')?.close();
  if (target.dataset.action === 'remove-request-item') target.closest('.request-item')?.remove();
  else if (target.dataset.action) void run(() => action(target.dataset.action!), target instanceof HTMLButtonElement ? target : undefined);
  if (target.dataset.selectRequest) void run(async () => { if (target.dataset.selectRequest !== state.selected && !isDirtyAllowed()) return; await loadRequest(target.dataset.selectRequest!); navigate('solicitudes'); });
  if (target.dataset.history) void run(() => showHistory(target.dataset.history!));
  if (target.dataset.attachment) {
    state.attachmentQuote = target.dataset.attachment;
    let input = document.querySelector<HTMLInputElement>('#attachment-file');
    if (!input) { input = document.createElement('input'); input.id = 'attachment-file'; input.type = 'file'; input.accept = '.pdf,.csv,.xlsx,.jpg,.jpeg,.png'; input.hidden = true; document.body.append(input); }
    input.value = ''; input.click();
  }
});

document.addEventListener('submit', event => {
  if (!(event.target instanceof HTMLFormElement)) return;
  event.preventDefault();
  const form = event.target;
  const submitter = (event as SubmitEvent).submitter;
  void run(() => handleSubmit(form), submitter instanceof HTMLButtonElement ? submitter : undefined);
});

document.addEventListener('input', event => {
  const input = event.target;
  if (!(input instanceof HTMLInputElement)) return;
  if (input.id === 'supplier-search') renderSuppliers();
  if (input.id === 'product-search' || input.id === 'product-regex') renderProducts();
  if (input.classList.contains('allocation')) {
    const entry = key(input.dataset.product ?? '', input.dataset.quote ?? '');
    if (input.value === '' || Number(input.value) === 0) state.quantities.delete(entry);
    else state.quantities.set(entry, Number(input.value));
    state.dirty = true;
    const close = document.querySelector<HTMLButtonElement>('[data-action="close-draft"]');
    if (close) close.disabled = true;
  }
});

document.addEventListener('change', event => {
  const target = event.target;
  if (!(target instanceof HTMLInputElement || target instanceof HTMLSelectElement)) return;
  if (target.id === 'active-request') {
    const id = target.value;
    if (id !== state.selected && !isDirtyAllowed()) { renderSelects(); return; }
    void run(() => loadRequest(id));
  }
  if (target.id === 'offer-discount') $('#discount-fields').hidden = !$<HTMLInputElement>('#offer-discount').checked;
  if (target.id === 'review-evidence') $('#shared-label').hidden = target.value !== 'shared';
  if (target.classList.contains('review-product')) {
    const row = target.closest<HTMLElement>('[data-review-index]');
    const review = state.review, request = review && state.requests.find(item => item._id === review.requestId);
    const requested = row?.querySelector<HTMLInputElement>('.review-requested');
    const item = request?.items.find(candidate => candidate.productId === target.value);
    if (requested && item && !requested.value) requested.value = String(item.quantity);
  }
  if (target.id === 'attachment-file' && target instanceof HTMLInputElement && target.files?.[0] && state.attachmentQuote) {
    const file = target.files[0], quoteId = state.attachmentQuote;
    if (!window.confirm('¿Quieres guardar este archivo como adjunto? Si ya hay uno, será reemplazado.')) return;
    void run(async () => { const data = new FormData(); data.append('file', file); await api(`/api/quotes/${encodeURIComponent(quoteId)}/attachment`, 'POST', data); message('Adjunto guardado.'); });
  }
});

$<HTMLButtonElement>('#refresh').addEventListener('click', () => {
  if (!isDirtyAllowed()) return;
  void run(async () => { await loadCatalogs(); await loadRequest(state.selected); message('Datos actualizados.'); });
});
window.addEventListener('beforeunload', event => { if (state.dirty) event.preventDefault(); });
window.addEventListener('hashchange', () => navigate(location.hash.slice(1)));
navigate(location.hash.slice(1));
void run(async () => {
  try { await loadCatalogs(); renderRequest(); renderOrders(); }
  catch (error) { $('#connection-status').classList.add('offline'); $('#connection-status').innerHTML = '<span></span> Sin conexión'; throw error; }
});
