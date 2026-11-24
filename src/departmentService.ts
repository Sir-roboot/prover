import { Department } from './models';
import { httpError } from './http';

export const departmentFields = ['name', 'pricing'];

export const createDepartment = (fields: Record<string, unknown>) => Department.create(fields);

export const listDepartments = () => Department.find().sort({ name: 1 });

export const updateDepartment = async (id: string, fields: Record<string, unknown>) => {
  const department = await Department.findByIdAndUpdate(id, fields, { new: true, runValidators: true });
  if (!department) throw httpError(404, 'Departamento no encontrado');
  return department;
};
