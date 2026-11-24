import { Department, Product, QuoteRequest } from './models';
import { calculatePrice, PricingRule } from './pricing';
import { httpError, validId } from './http';

export const productFields = ['name', 'unit', 'departmentId', 'pricing'];

const assertDepartment = async (departmentId: unknown) => {
  // Un ID mal formado es un error de la petición (400). Solo una referencia
  // válida que no existe es 404.
  if (!validId(departmentId)) throw httpError(400, 'ID de departamento inválido');
  if (!await Department.exists({ _id: departmentId })) {
    throw httpError(404, 'Departamento no encontrado');
  }
};

export const createProduct = async (fields: Record<string, unknown>) => {
  await assertDepartment(fields.departmentId);
  return Product.create(fields);
};

export const listProducts = () => Product.find().populate('departmentId', 'name').sort({ name: 1 });

export const findProduct = async (id: string) => {
  const product = await Product.findById(id);
  if (!product) throw httpError(404, 'Producto no encontrado');
  return product;
};

export const updateProduct = async (id: string, fields: Record<string, unknown>) => {
  if (fields.departmentId !== undefined) await assertDepartment(fields.departmentId);
  const product = await Product.findByIdAndUpdate(id, fields, { new: true, runValidators: true });
  if (!product) throw httpError(404, 'Producto no encontrado');
  return product;
};

export const deleteProduct = async (id: string) => {
  if (await QuoteRequest.exists({ 'items.productId': id })) throw httpError(409, 'El producto tiene historial de solicitudes');
  const product = await Product.findByIdAndDelete(id);
  if (!product) throw httpError(404, 'Producto no encontrado');
};

/** Calcula el precio de venta sugerido usando la regla del producto o su departamento. */
export const suggestedPriceFor = async (id: string, cost: number) => {
  const product = await Product.findById(id);
  if (!product) throw httpError(404, 'Producto no encontrado');
  const department = await Department.findById(product.departmentId);
  if (!department) throw httpError(409, 'El producto no tiene departamento válido');
  const selected = product.pricing ?? department.pricing;
  const rule: PricingRule = {
    method: selected.method,
    rate: selected.rate,
    taxes: selected.taxes.map(tax => ({ name: tax.name, rate: tax.rate })),
  };
  return { productId: product.id, source: product.pricing ? 'product' : 'department', ...calculatePrice(cost, rule) };
};
