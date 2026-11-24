import { Quote, Supplier } from './models';
import { httpError } from './http';

export const supplierFields = ['name', 'contact', 'channel'];

export const createSupplier = (fields: Record<string, unknown>) => Supplier.create(fields);

export const listSuppliers = () => Supplier.find().sort({ name: 1 });

export const findSupplier = async (id: string) => {
  const supplier = await Supplier.findById(id);
  if (!supplier) throw httpError(404, 'Proveedor no encontrado');
  return supplier;
};

export const updateSupplier = async (id: string, fields: Record<string, unknown>) => {
  const supplier = await Supplier.findByIdAndUpdate(id, fields, { new: true, runValidators: true });
  if (!supplier) throw httpError(404, 'Proveedor no encontrado');
  return supplier;
};

export const deleteSupplier = async (id: string) => {
  if (await Quote.exists({ supplierId: id })) throw httpError(409, 'El proveedor tiene cotizaciones históricas');
  const supplier = await Supplier.findByIdAndDelete(id);
  if (!supplier) throw httpError(404, 'Proveedor no encontrado');
};
