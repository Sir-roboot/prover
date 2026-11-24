// Lógica de la vista de revisión. Sin dependencias externas.
// La fecha de carga la muestra el servidor; el navegador nunca la envía.

const REVIEW_SCRIPT_PART_ONE = `
(function () {
  'use strict';
  var state = {
    extraction: null,
    draft: null,
    revisionId: '',
    uploadedAt: '',
    suppliers: [],
    products: [],
    departments: [],
    catalogsLoaded: false
  };
  function byId(id) { return document.getElementById(id); }
  function setStatus(id, text, isError) {
    var node = byId(id);
    node.textContent = text;
    node.className = 'status' + (isError ? ' error' : '');
  }
  function addParagraph(parent, text, className) {
    var p = document.createElement('p');
    if (className) p.className = className;
    p.textContent = text;
    parent.appendChild(p);
    return p;
  }
  function addList(parent, items) {
    if (!items || items.length === 0) return;
    var ul = document.createElement('ul');
    items.forEach(function (item) {
      var li = document.createElement('li');
      li.textContent = item;
      ul.appendChild(li);
    });
    parent.appendChild(ul);
  }
  function makeOption(value, label) {
    var option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    return option;
  }
  function fillSelect(select, items, placeholder, labelOf) {
    select.appendChild(makeOption('', placeholder));
    items.forEach(function (item) {
      select.appendChild(makeOption(String(item._id), labelOf(item)));
    });
  }
  function renderSummary(data) {
    var box = byId('summaryBody');
    box.textContent = '';
    var info = data.extraction;
    var pills = document.createElement('div');
    [
      'Formato: ' + info.format,
      'Filas: ' + info.rows.length,
      'Fecha real de carga: ' + data.uploadedAt
    ].forEach(function (text) {
      var span = document.createElement('span');
      span.className = 'pill';
      span.textContent = text;
      pills.appendChild(span);
    });
    if (info.ocr && info.ocr.required) {
      var ocr = document.createElement('span');
      ocr.className = 'pill';
      ocr.textContent = 'OCR ' + (info.ocr.applied ? 'aplicado' : 'no aplicado') +
        (info.ocr.confidence !== null ? ' · confianza ' + info.ocr.confidence : '');
      pills.appendChild(ocr);
    }
    box.appendChild(pills);
    addParagraph(box, 'La revisión ' + data.revisionId + ' quedó registrada. La confirmación usará la fecha que capturó el servidor (' + data.uploadedAt + ').', 'limit');
    if (info.ocr && info.ocr.applied) {
      addParagraph(box, 'El texto proviene de OCR local. Verifique números y columnas contra el documento original.', 'warn');
    }
    if (info.warnings && info.warnings.length) addList(box, info.warnings);
    if (info.limitations && info.limitations.length) addList(box, info.limitations);
    byId('summary').hidden = false;
  }
  function textInput(placeholder) {
    var input = document.createElement('input');
    input.type = 'text';
    input.placeholder = placeholder;
    return input;
  }
  function numberInput() {
    var input = document.createElement('input');
    input.type = 'number';
    input.step = '0.01';
    input.min = '0';
    return input;
  }
  function fieldCell(field, input) {
    var cell = document.createElement('td');
    input.dataset.field = field;
    cell.appendChild(input);
    return cell;
  }
  function syncProductMode(tr) {
    var select = tr.querySelector('[data-field="productId"]');
    var isNew = select.value === '__new__';
    ['newName', 'newUnit', 'newDepartmentId', 'createProduct'].forEach(function (field) {
      var node = tr.querySelector('[data-field="' + field + '"]');
      node.disabled = !isNew;
      node.style.opacity = isNew ? '1' : '0.55';
    });
  }
  function renderRows(data) {
    var body = byId('rowsTable').querySelector('tbody');
    body.textContent = '';
    data.draft.rows.forEach(function (row, index) {
      var tr = document.createElement('tr');
      tr.dataset.rowNumber = String(row.rowNumber || index + 1);

      var includeCell = document.createElement('td');
      var include = document.createElement('input');
      include.type = 'checkbox';
      include.dataset.field = 'include';
      includeCell.appendChild(include);
      tr.appendChild(includeCell);

      var rawCell = document.createElement('td');
      rawCell.className = 'raw';
      rawCell.textContent = row.cells.join(' | ');
      tr.appendChild(rawCell);

      var supplierSelect = document.createElement('select');
      supplierSelect.dataset.field = 'supplierId';
      fillSelect(supplierSelect, state.suppliers, '— Elegir proveedor —', function (supplier) { return supplier.name; });
      tr.appendChild(fieldCell('supplierId', supplierSelect));

      var productSelect = document.createElement('select');
      productSelect.dataset.field = 'productId';
      fillSelect(productSelect, state.products, '— Producto existente —', function (product) {
        return product.name + ' · ' + product.unit + ' (' + String(product._id).slice(-6) + ')';
      });
      productSelect.appendChild(makeOption('__new__', 'Producto nuevo…'));
      productSelect.addEventListener('change', function () { syncProductMode(tr); });
      tr.appendChild(fieldCell('productId', productSelect));

      tr.appendChild(fieldCell('newName', textInput('Nombre del producto nuevo')));
      tr.appendChild(fieldCell('newUnit', textInput('Unidad (pieza, kg…)')));
      var departmentSelect = document.createElement('select');
      departmentSelect.dataset.field = 'newDepartmentId';
      fillSelect(departmentSelect, state.departments, '— Departamento existente —', function (department) { return department.name; });
      tr.appendChild(fieldCell('newDepartmentId', departmentSelect));

      var createCell = document.createElement('td');
      var create = document.createElement('input');
      create.type = 'checkbox';
      create.dataset.field = 'createProduct';
      createCell.appendChild(create);
      tr.appendChild(createCell);

      tr.appendChild(fieldCell('quantity', numberInput()));
      tr.appendChild(fieldCell('unitCost', numberInput()));
      tr.appendChild(fieldCell('deliveryDays', numberInput()));
      tr.appendChild(fieldCell('paymentTerms', textInput('Contado, 30 días…')));
      tr.appendChild(fieldCell('sourceChannel', textInput('correo, whatsapp…')));
      var charges = numberInput();
      charges.value = '0';
      tr.appendChild(fieldCell('extraCharges', charges));
      tr.appendChild(fieldCell('note', textInput('Nota de revisión')));

      body.appendChild(tr);
      syncProductMode(tr);
    });
    byId('uploadedAtLabel').textContent = new Date(data.uploadedAt).toLocaleString() + ' (' + data.uploadedAt + ')';
    byId('revisionLabel').textContent = data.revisionId;
    byId('rowsSection').hidden = false;
    byId('confirmSection').hidden = false;
  }
`;

const REVIEW_SCRIPT_PART_TWO = `
  function valueOf(row, field) {
    var input = row.querySelector('[data-field="' + field + '"]');
    return input ? String(input.value).trim() : '';
  }
  function numberValue(raw) {
    if (raw === '') return undefined;
    var value = Number(raw);
    return Number.isFinite(value) ? value : undefined;
  }
  function buildRows() {
    return Array.prototype.map.call(byId('rowsTable').querySelectorAll('tbody tr'), function (tr, index) {
      var productValue = valueOf(tr, 'productId');
      var product = null;
      if (productValue === '__new__') {
        product = {
          kind: 'new',
          name: valueOf(tr, 'newName'),
          unit: valueOf(tr, 'newUnit'),
          departmentId: valueOf(tr, 'newDepartmentId'),
          create: tr.querySelector('[data-field="createProduct"]').checked
        };
      } else if (productValue) {
        product = { kind: 'existing', productId: productValue };
      }
      var row = {
        rowNumber: Number(tr.dataset.rowNumber) || index + 1,
        include: tr.querySelector('[data-field="include"]').checked,
        supplierId: valueOf(tr, 'supplierId'),
        quantity: numberValue(valueOf(tr, 'quantity')),
        unitCost: numberValue(valueOf(tr, 'unitCost')),
        deliveryDays: numberValue(valueOf(tr, 'deliveryDays')),
        paymentTerms: valueOf(tr, 'paymentTerms'),
        sourceChannel: valueOf(tr, 'sourceChannel'),
        extraCharges: numberValue(valueOf(tr, 'extraCharges')),
        note: valueOf(tr, 'note')
      };
      if (product) row.product = product;
      return row;
    });
  }
  async function fetchJson(url) {
    var response = await fetch(url);
    var data = await response.json();
    if (!response.ok) throw new Error(data.error || ('Error ' + response.status));
    return data;
  }
  async function loadCatalogs() {
    try {
      var results = await Promise.all([
        fetchJson('/api/suppliers'),
        fetchJson('/api/products'),
        fetchJson('/api/departments'),
        fetchJson('/api/quote-requests')
      ]);
      state.suppliers = Array.isArray(results[0]) ? results[0] : [];
      state.products = Array.isArray(results[1]) ? results[1] : [];
      state.departments = Array.isArray(results[2]) ? results[2] : [];
      var requests = Array.isArray(results[3]) ? results[3] : [];
      var datalist = byId('requestOptions');
      datalist.textContent = '';
      requests.forEach(function (request) {
        datalist.appendChild(makeOption(String(request._id), request.title + ' · ' + request.status));
      });
      state.catalogsLoaded = true;
    } catch (error) {
      state.catalogsLoaded = false;
      setStatus('status', 'No se pudo cargar el catálogo: ' + error.message + '. Puede analizar el archivo y capturar manualmente.', true);
    }
  }
  async function inspectFile() {
    var file = byId('file').files[0];
    if (!file) { setStatus('status', 'Seleccione un archivo.', true); return; }
    if (!state.catalogsLoaded) await loadCatalogs();
    var button = byId('inspectBtn');
    button.disabled = true;
    setStatus('status', 'Procesando localmente; el servidor ya registró la fecha de carga…');
    try {
      var form = new FormData();
      form.append('file', file);
      var url = '/api/imports/inspect' + (byId('noOcr').checked ? '?ocr=off' : '');
      var response = await fetch(url, { method: 'POST', body: form });
      var data = await response.json();
      if (!response.ok) throw new Error(data.error || 'No se pudo procesar el archivo');
      state.extraction = data.extraction;
      state.draft = data.draft;
      state.revisionId = data.revisionId;
      state.uploadedAt = data.uploadedAt;
      renderSummary(data);
      renderRows(data);
      setStatus('status', 'Archivo analizado. Revise y edite las filas; la fecha registrada por el servidor es ' + data.uploadedAt + '.');
    } catch (error) {
      setStatus('status', error.message, true);
    } finally {
      button.disabled = false;
    }
  }
  async function confirmReview() {
    var requestId = byId('requestId').value.trim();
    if (!state.revisionId) {
      setStatus('confirmStatus', 'Primero analice un archivo para obtener una revisión.', true);
      return;
    }
    if (!requestId) {
      setStatus('confirmStatus', 'Seleccione o capture el ID de la solicitud de compra.', true);
      return;
    }
    var button = byId('confirmBtn');
    button.disabled = true;
    setStatus('confirmStatus', 'Validando y guardando todas las ofertas en una transacción…');
    try {
      var payload = {
        revisionId: state.revisionId,
        confirmedByHuman: true,
        requestId: requestId,
        rows: buildRows()
      };
      var response = await fetch('/api/imports/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      var data = await response.json();
      if (!response.ok) throw new Error(data.error || 'No se pudo confirmar la revisión');
      var result = byId('result');
      result.textContent = JSON.stringify(data, null, 2);
      result.hidden = false;
      setStatus('confirmStatus', 'Ofertas guardadas con la fecha real de carga ' + data.uploadedAt + '. No se cerró la solicitud.');
      button.disabled = true;
    } catch (error) {
      setStatus('confirmStatus', error.message, true);
      button.disabled = false;
    }
  }
  byId('inspectBtn').addEventListener('click', inspectFile);
  byId('confirmBtn').addEventListener('click', confirmReview);
  loadCatalogs();
})();
`;

export const REVIEW_SCRIPT = REVIEW_SCRIPT_PART_ONE + REVIEW_SCRIPT_PART_TWO;
