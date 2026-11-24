// Lógica de la vista de revisión. Sin dependencias externas y sin persistencia.

const REVIEW_SCRIPT_PART_ONE = `
(function () {
  'use strict';
  var state = { extraction: null, draft: null };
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
  function renderSummary(data) {
    var box = byId('summaryBody');
    box.textContent = '';
    var info = data.extraction;
    var pills = document.createElement('div');
    ['Formato: ' + info.format, 'Filas: ' + info.rows.length].forEach(function (text) {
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
  function renderRows(data) {
    var body = byId('rowsTable').querySelector('tbody');
    body.textContent = '';
    data.draft.rows.forEach(function (row) {
      var tr = document.createElement('tr');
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

      [
        ['supplierId', 'ID proveedor'], ['productId', 'ID producto existente'], ['newName', 'Nombre producto nuevo'],
        ['newUnit', 'Unidad'], ['newDepartmentId', 'ID departamento'], ['quantity', 'Cantidad'],
        ['unitCost', 'Costo'], ['deliveryDays', 'Días'], ['paymentTerms', 'Pago'], ['sourceChannel', 'Canal'],
        ['extraCharges', 'Cargo'], ['note', 'Nota'],
      ].forEach(function (field) {
        var cell = document.createElement('td');
        var numeric = field[0] === 'quantity' || field[0] === 'unitCost' || field[0] === 'deliveryDays' || field[0] === 'extraCharges';
        var input = numeric ? numberInput() : textInput(field[1]);
        input.dataset.field = field[0];
        cell.appendChild(input);
        tr.appendChild(cell);
      });

      var createCell = document.createElement('td');
      var create = document.createElement('input');
      create.type = 'checkbox';
      create.dataset.field = 'createProduct';
      createCell.appendChild(create);
      tr.insertBefore(createCell, tr.children[7]);
      body.appendChild(tr);
    });
    var now = new Date();
    var local = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    byId('uploadedAt').value = local;
    byId('rowsSection').hidden = false;
    byId('confirmSection').hidden = false;
  }
`;

const REVIEW_SCRIPT_PART_TWO = `
  function valueOf(row, field) {
    var input = row.querySelector('[data-field="' + field + '"]');
    return input ? input.value.trim() : '';
  }
  function numberValue(raw) {
    if (raw === '') return undefined;
    var value = Number(raw);
    return Number.isFinite(value) ? value : undefined;
  }
  function buildRows() {
    return Array.prototype.map.call(byId('rowsTable').querySelectorAll('tbody tr'), function (tr, index) {
      var productId = valueOf(tr, 'productId');
      var name = valueOf(tr, 'newName');
      var unit = valueOf(tr, 'newUnit');
      var departmentId = valueOf(tr, 'newDepartmentId');
      var create = tr.querySelector('[data-field="createProduct"]').checked;
      var product = null;
      if (productId) product = { kind: 'existing', productId: productId };
      else if (name || unit || departmentId) product = { kind: 'new', name: name, unit: unit, departmentId: departmentId, create: create };
      var row = {
        rowNumber: index + 1,
        include: tr.querySelector('[data-field="include"]').checked,
        supplierId: valueOf(tr, 'supplierId'),
        quantity: numberValue(valueOf(tr, 'quantity')),
        unitCost: numberValue(valueOf(tr, 'unitCost')),
        deliveryDays: numberValue(valueOf(tr, 'deliveryDays')),
        paymentTerms: valueOf(tr, 'paymentTerms'),
        sourceChannel: valueOf(tr, 'sourceChannel'),
        extraCharges: numberValue(valueOf(tr, 'extraCharges')),
        note: valueOf(tr, 'note'),
      };
      if (product) row.product = product;
      return row;
    });
  }
  async function inspectFile() {
    var file = byId('file').files[0];
    if (!file) { setStatus('status', 'Seleccione un archivo.', true); return; }
    var button = byId('inspectBtn');
    button.disabled = true;
    setStatus('status', 'Procesando localmente…');
    try {
      var form = new FormData();
      form.append('file', file);
      var url = '/api/imports/inspect' + (byId('noOcr').checked ? '?ocr=off' : '');
      var response = await fetch(url, { method: 'POST', body: form });
      var data = await response.json();
      if (!response.ok) throw new Error(data.error || 'No se pudo procesar el archivo');
      state.extraction = data.extraction;
      state.draft = data.draft;
      renderSummary(data);
      renderRows(data);
      setStatus('status', 'Archivo analizado. Revise las filas antes de confirmar.');
    } catch (error) {
      setStatus('status', error.message, true);
    } finally {
      button.disabled = false;
    }
  }
  async function confirmReview() {
    var requestId = byId('requestId').value.trim();
    var uploadedAt = byId('uploadedAt').value;
    if (!requestId || !uploadedAt) {
      setStatus('confirmStatus', 'Capture el ID de solicitud y la fecha de carga confirmada.', true);
      return;
    }
    var button = byId('confirmBtn');
    button.disabled = true;
    setStatus('confirmStatus', 'Calculando plan…');
    try {
      var payload = {
        confirmedByHuman: true,
        confirmedUploadedAt: new Date(uploadedAt).toISOString(),
        requestId: requestId,
        rows: buildRows(),
      };
      var response = await fetch('/api/imports/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      var data = await response.json();
      if (!response.ok) throw new Error(data.error || 'No se pudo confirmar la revisión');
      var result = byId('result');
      result.textContent = JSON.stringify(data, null, 2);
      result.hidden = false;
      setStatus('confirmStatus', 'Plan calculado. No se guardó nada: la integración debe persistirlo.');
    } catch (error) {
      setStatus('confirmStatus', error.message, true);
    } finally {
      button.disabled = false;
    }
  }
  byId('inspectBtn').addEventListener('click', inspectFile);
  byId('confirmBtn').addEventListener('click', confirmReview);
})();
`;

export const REVIEW_SCRIPT = REVIEW_SCRIPT_PART_ONE + REVIEW_SCRIPT_PART_TWO;
