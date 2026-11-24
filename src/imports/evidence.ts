// Conservación, asociación transaccional y limpieza del archivo original de una
// importación. Reutiliza el almacenamiento y las validaciones de `attachments`;
// no implementa autenticación ni un almacén alternativo.
//
// Garantías:
// - El archivo se escribe antes de responder la inspección, con nombre aleatorio
//   y verificación de tamaño/hash. Si la revisión no llega a crearse o la
//   extracción falla, se elimina con limpieza compensatoria.
// - La asociación a ofertas se reclama dentro de la misma transacción que crea
//   las ofertas. Un fallo o aborto revierte el reclamo.
// - La limpieza nunca borra un archivo referenciado por una oferta ni una
//   evidencia con confirmación en curso. Solo toca archivos `import-*` creados
//   por este módulo.

import fs from 'node:fs';
import path from 'node:path';
import mongoose, { ClientSession } from 'mongoose';
import { ImportEvidence, ImportRevision, Quote } from '../models';
import { httpError } from '../http';
import {
  AttachmentLogger,
  FileOperations,
  defaultFileOperations,
  defaultLogger,
  defaultUploadDir,
  isEvidenceFileName,
  removeFileSafely,
  resolveStoredAttachmentPath,
} from '../attachments/storage';

export const EVIDENCE_TYPES = ['pdf', 'csv', 'xlsx', 'jpeg', 'png'] as const;
export type EvidenceType = (typeof EVIDENCE_TYPES)[number];
export type EvidenceStatus = 'stored' | 'linking' | 'linked' | 'purging' | 'purged';
export type EvidenceScope = 'unassociated' | 'single-supplier' | 'multi-supplier';
export type EvidenceAssociationMode = 'auto' | 'single-supplier' | 'shared' | 'none';

export type EvidenceRecord = {
  _id: mongoose.Types.ObjectId;
  revisionId: mongoose.Types.ObjectId;
  fileName: string;
  originalName: string;
  mime: string;
  type: EvidenceType;
  size: number;
  sha256: string;
  status: EvidenceStatus;
  scope: EvidenceScope;
  supplierIds: mongoose.Types.ObjectId[];
  quoteIds: mongoose.Types.ObjectId[];
  linkedAt?: Date | null;
  linkClaimedAt?: Date | null;
  confirmStartedAt?: Date | null;
  purgeClaimedAt?: Date | null;
  purgedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

export type EvidenceRequest = {
  mode: EvidenceAssociationMode;
  supplierId?: string;
  confirmSharedDocument?: boolean;
};

export type EvidenceAssociation = {
  mode: EvidenceAssociationMode;
  scope: EvidenceScope;
  /** IDs (hex) de los proveedores cuyas ofertas recibirán el archivo. */
  attachSupplierIds: string[];
  warnings: string[];
};

export type RegisterEvidenceInput = {
  revisionId: string;
  fileName: string;
  originalName: string;
  mime: string;
  type: EvidenceType;
  size: number;
  sha256: string;
};

const EVIDENCE_MODES = new Set<EvidenceAssociationMode>(['auto', 'single-supplier', 'shared', 'none']);
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

const asRecord = (value: unknown): EvidenceRecord => value as EvidenceRecord;
const objectIdString = (value: unknown) => String(value).toLowerCase();
const lower = (value: string) => value.trim().toLowerCase();

/**
 * Nombre original solo para auditoría: se descarta cualquier componente de ruta,
 * caracteres de control y se limita la longitud. Nunca se usa para construir una
 * ruta de archivo.
 */
export const sanitizeEvidenceOriginalName = (value: string): string => {
  const base = value.split(/[\\/]/).pop() ?? 'archivo';
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 255);
  return clean || 'archivo';
};

export const evidenceRetentionDescription =
  'Evidencia retenida mientras una oferta la referencie. Las revisiones pendientes expiran en 24 h; la evidencia no asociada se conserva 30 días desde su registro y los archivos huérfanos se eliminan tras 24 h.';

/** Política explícita de retención; todos los valores se pueden ajustar por entorno. */
export type EvidenceRetentionPolicy = {
  /** Gracia después de que una revisión pendiente expira antes de borrar su archivo. */
  pendingGraceMs: number;
  /** Gracia después de una revisión fallida. */
  failedGraceMs: number;
  /** Gracia para evidencia sin revisión (por ejemplo, proceso interrumpido). */
  unlinkedGraceMs: number;
  /** Retención de evidencia confirmada que ya ninguna oferta referencia. */
  linkedOrphanGraceMs: number;
  /** Vigencia del reclamo de limpieza y del aviso de confirmación en curso. */
  purgeLeaseMs: number;
  /** Antigüedad mínima de un archivo `import-*` sin registro para barrerlo. */
  orphanFileGraceMs: number;
};

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

export const DEFAULT_EVIDENCE_POLICY: EvidenceRetentionPolicy = {
  pendingGraceMs: HOUR,
  failedGraceMs: HOUR,
  unlinkedGraceMs: DAY,
  linkedOrphanGraceMs: 30 * DAY,
  purgeLeaseMs: 15 * 60 * 1000,
  orphanFileGraceMs: DAY,
};

const nonNegativeNumber = (raw: string | undefined, fallback: number) => {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};

export function evidenceRetentionPolicy(env: NodeJS.ProcessEnv = process.env): EvidenceRetentionPolicy {
  return {
    pendingGraceMs: nonNegativeNumber(env.PROVER_EVIDENCE_PENDING_GRACE_MS, DEFAULT_EVIDENCE_POLICY.pendingGraceMs),
    failedGraceMs: nonNegativeNumber(env.PROVER_EVIDENCE_FAILED_GRACE_MS, DEFAULT_EVIDENCE_POLICY.failedGraceMs),
    unlinkedGraceMs: nonNegativeNumber(env.PROVER_EVIDENCE_UNLINKED_GRACE_MS, DEFAULT_EVIDENCE_POLICY.unlinkedGraceMs),
    linkedOrphanGraceMs: nonNegativeNumber(env.PROVER_EVIDENCE_LINKED_ORPHAN_GRACE_MS, DEFAULT_EVIDENCE_POLICY.linkedOrphanGraceMs),
    purgeLeaseMs: nonNegativeNumber(env.PROVER_EVIDENCE_PURGE_LEASE_MS, DEFAULT_EVIDENCE_POLICY.purgeLeaseMs),
    orphanFileGraceMs: nonNegativeNumber(env.PROVER_EVIDENCE_ORPHAN_FILE_GRACE_MS, DEFAULT_EVIDENCE_POLICY.orphanFileGraceMs),
  };
}

/** Crea el registro que protege al archivo ya escrito. Solo acepta nombres propios. */
export const registerImportEvidence = async (input: RegisterEvidenceInput): Promise<EvidenceRecord> => {
  if (!mongoose.isObjectIdOrHexString(input.revisionId)) throw new Error('Revisión inválida para la evidencia');
  if (!isEvidenceFileName(input.fileName) || input.fileName !== path.basename(input.fileName)) {
    throw new Error('El nombre del archivo de evidencia no es seguro');
  }
  if (!Number.isInteger(input.size) || input.size <= 0) throw new Error('El tamaño de la evidencia es inválido');
  if (!SHA256_PATTERN.test(input.sha256)) throw new Error('El hash de la evidencia es inválido');
  if (!EVIDENCE_TYPES.includes(input.type)) throw new Error('El tipo de evidencia es inválido');

  const evidence = await ImportEvidence.create({
    revisionId: input.revisionId,
    fileName: input.fileName,
    originalName: sanitizeEvidenceOriginalName(input.originalName),
    mime: input.mime,
    type: input.type,
    size: input.size,
    sha256: input.sha256,
    status: 'stored',
  });
  return asRecord(evidence.toObject());
};

export const attachEvidenceToRevision = async (revisionId: string, evidenceId: unknown) => {
  const updated = await ImportRevision.findByIdAndUpdate(
    revisionId,
    { $set: { evidenceId } },
    { new: true },
  );
  if (!updated) throw new Error('No se pudo vincular la evidencia a la revisión de importación');
};

export const findRevisionEvidence = async (evidenceId: unknown): Promise<EvidenceRecord | null> => {
  if (!evidenceId || !mongoose.isObjectIdOrHexString(String(evidenceId))) return null;
  const evidence = await ImportEvidence.findById(evidenceId).lean();
  return evidence ? asRecord(evidence) : null;
};

export const discardEvidenceFile = (
  uploadDir: string,
  fileName: string,
  fileOperations: FileOperations = defaultFileOperations,
  logger: AttachmentLogger = defaultLogger,
): Promise<boolean> => {
  const filePath = resolveStoredAttachmentPath(uploadDir, fileName);
  if (!filePath) {
    logger.warn('Se omitió la limpieza de una evidencia con nombre no seguro.', { file: fileName });
    return Promise.resolve(false);
  }
  return removeFileSafely(filePath, fileOperations, logger, 'evidencia de importación');
};

/**
 * Limpieza compensatoria de una evidencia que nunca llegó a asociarse (fallo de
 * extracción, de guardado de la revisión o petición abandonada antes de
 * confirmar). Solo actúa sobre estado `stored`; si otra operación ya la reclamó,
 * no interfiere.
 */
export const purgeUnlinkedEvidence = async (
  evidenceId: unknown,
  options: {
    uploadDir: string;
    fileOperations?: FileOperations;
    logger?: AttachmentLogger;
    now?: Date;
  },
): Promise<'purged' | 'kept' | 'cleanup-failed'> => {
  if (!evidenceId || !mongoose.isObjectIdOrHexString(String(evidenceId))) return 'kept';
  const logger = options.logger ?? defaultLogger;
  const now = options.now ?? new Date();
  const claimed = await ImportEvidence.findOneAndUpdate(
    { _id: evidenceId, status: 'stored' },
    { $set: { status: 'purging', purgeClaimedAt: now } },
    { new: false },
  ).lean();
  if (!claimed) return 'kept';

  const evidence = asRecord(claimed);
  try {
    const referenced = await Quote.exists({ attachment: evidence.fileName });
    if (referenced) {
      await ImportEvidence.updateOne(
        { _id: evidence._id, status: 'purging', purgeClaimedAt: now },
        { $set: { status: 'linked' }, $unset: { purgeClaimedAt: 1 } },
      );
      logger.warn('La evidencia ya estaba referenciada por una oferta; se conserva.', { file: evidence.fileName });
      return 'kept';
    }
  } catch (error) {
    // Ante la duda no se borra: la evidencia queda reclamada para reintento.
    logger.warn('No se pudo verificar el uso de la evidencia; se conserva.', {
      file: evidence.fileName,
      error: error instanceof Error ? error.message : String(error),
    });
    return 'cleanup-failed';
  }

  const removed = await discardEvidenceFile(options.uploadDir, evidence.fileName, options.fileOperations, logger);
  if (!removed) return 'cleanup-failed';
  await ImportEvidence.updateOne(
    { _id: evidence._id, status: 'purging', purgeClaimedAt: now },
    { $set: { status: 'purged', purgedAt: now }, $unset: { purgeClaimedAt: 1 } },
  );
  return 'purged';
};

/**
 * Resuelve el contrato de asociación sin adivinar:
 * - `auto` (predeterminado): solo asocia si TODAS las ofertas incluidas son de
 *   un único proveedor. Con varios proveedores no asocia nada y advierte.
 * - `single-supplier`: exige `supplierId` incluido y solo asocia a ese proveedor.
 * - `shared`: exige `confirmSharedDocument: true`; el archivo ampara a todos.
 * - `none`: no asocia, aunque el archivo se conserva según retención.
 */
export function resolveEvidenceAssociation(
  request: EvidenceRequest | undefined,
  evidence: EvidenceRecord | null,
  suppliers: string[],
): EvidenceAssociation {
  const includedSuppliers = [...new Set(suppliers.map(objectIdString))];
  if (!includedSuppliers.length) throw httpError(400, 'No hay ofertas incluidas para asociar evidencia');
  const mode = request?.mode ?? 'auto';
  if (!EVIDENCE_MODES.has(mode)) throw httpError(400, 'Modo de evidencia inválido');
  const warnings: string[] = [];

  if (!evidence) {
    if (mode === 'auto' || mode === 'none') {
      warnings.push('La revisión no conserva un archivo original (fue creada antes de habilitar la evidencia); las ofertas se guardan sin adjunto.');
      return { mode, scope: 'unassociated', attachSupplierIds: [], warnings };
    }
    throw httpError(409, 'La revisión no tiene evidencia asociada; vuelva a cargar el archivo para conservarlo');
  }

  if (mode !== 'none' && evidence.status !== 'stored') {
    throw httpError(409, 'La evidencia del archivo ya no está disponible; vuelva a cargar el archivo');
  }

  if (mode === 'none') {
    warnings.push('Se solicitó no asociar el archivo; la evidencia queda retenida según la política y sin vínculo a ofertas.');
    return { mode, scope: 'unassociated', attachSupplierIds: [], warnings };
  }

  if (mode === 'shared') {
    if (request?.confirmSharedDocument !== true) {
      throw httpError(400, 'Para asociar un documento compartido a varios proveedores envíe confirmSharedDocument: true');
    }
    if (includedSuppliers.length === 1) {
      return { mode, scope: 'single-supplier', attachSupplierIds: includedSuppliers, warnings };
    }
    return { mode, scope: 'multi-supplier', attachSupplierIds: includedSuppliers, warnings };
  }

  if (mode === 'single-supplier') {
    const supplierId = typeof request?.supplierId === 'string' ? lower(request.supplierId) : '';
    if (!supplierId || !mongoose.isObjectIdOrHexString(supplierId)) {
      throw httpError(400, 'Indique supplierId del proveedor al que corresponde el archivo');
    }
    if (!includedSuppliers.includes(supplierId)) {
      throw httpError(400, 'El proveedor indicado no está entre las ofertas incluidas; no se asoció el archivo');
    }
    const others = includedSuppliers.filter(id => id !== supplierId);
    if (others.length) {
      warnings.push(`El archivo se asocia solo al proveedor ${supplierId}; las ofertas de ${others.join(', ')} se guardan sin evidencia.`);
    }
    return { mode, scope: 'single-supplier', attachSupplierIds: [supplierId], warnings };
  }

  // auto
  if (includedSuppliers.length === 1) {
    return { mode, scope: 'single-supplier', attachSupplierIds: includedSuppliers, warnings };
  }
  warnings.push(
    'La importación incluye ofertas de varios proveedores y no se asoció el archivo a ninguno para no atribuirlo a un proveedor equivocado. '
    + 'Repita la confirmación con evidence.mode "shared" y confirmSharedDocument: true si el documento ampara a todos, '
    + 'o con evidence.mode "single-supplier" y supplierId si corresponde a uno solo.',
  );
  return { mode, scope: 'unassociated', attachSupplierIds: [], warnings };
}

/** Marca el inicio de la confirmación para que la limpieza no borre el archivo en vuelo. */
export const markEvidenceConfirmationStarted = async (evidenceId: unknown, at: Date) => {
  const result = await ImportEvidence.updateOne(
    { _id: evidenceId, status: 'stored' },
    { $set: { confirmStartedAt: at } },
  );
  if (result.matchedCount !== 1) {
    throw httpError(409, 'La evidencia del archivo ya no está disponible; vuelva a cargar el archivo');
  }
};

/** Reclamo compare-and-set dentro de la transacción que escribirá las ofertas. */
export const claimEvidenceForLink = async (session: ClientSession, evidenceId: unknown, at: Date): Promise<EvidenceRecord> => {
  const claimed = await ImportEvidence.findOneAndUpdate(
    { _id: evidenceId, status: 'stored' },
    { $set: { status: 'linking', linkClaimedAt: at } },
    { new: true, session },
  ).lean();
  if (!claimed) {
    const stillExists = await ImportEvidence.findById(evidenceId, '_id').session(session).lean();
    throw httpError(
      409,
      stillExists
        ? 'La evidencia del archivo cambió durante la confirmación; vuelva a cargar el archivo'
        : 'La evidencia del archivo no existe; vuelva a cargar el archivo',
    );
  }
  return asRecord(claimed);
};

/** Confirma el enlace en la misma transacción; si la transacción aborta, vuelve a `stored`. */
export const finalizeEvidenceLink = async (
  session: ClientSession,
  evidenceId: unknown,
  input: { scope: EvidenceScope; supplierIds: string[]; quoteIds: string[]; at: Date },
): Promise<EvidenceRecord> => {
  const updated = await ImportEvidence.findOneAndUpdate(
    { _id: evidenceId, status: 'linking' },
    {
      $set: {
        status: 'linked',
        scope: input.scope,
        supplierIds: input.supplierIds,
        quoteIds: input.quoteIds,
        linkedAt: input.at,
      },
    },
    { new: true, session, runValidators: true },
  ).lean();
  if (!updated) throw httpError(409, 'La evidencia cambió durante la confirmación; vuelva a cargar el archivo');
  return asRecord(updated);
};

export type EvidenceCleanupOptions = {
  uploadDir?: string;
  fileOperations?: FileOperations;
  logger?: AttachmentLogger;
  now?: Date;
  policy?: Partial<EvidenceRetentionPolicy>;
  limit?: number;
  dryRun?: boolean;
};

export type EvidenceCleanupSummary = {
  checked: number;
  purged: number;
  keptReferenced: number;
  keptRetention: number;
  skipped: number;
  cleanupFailed: number;
  reasons: Record<string, number>;
  dryRun: boolean;
};

const timeOf = (value: Date | null | undefined) => (value ? value.getTime() : 0);

const olderThan = (value: Date | null | undefined, now: Date, ageMs: number) =>
  !value || timeOf(value) <= now.getTime() - ageMs;

/**
 * Referencias que protegen un archivo de evidencia:
 * - `attachment`: alguna oferta lo tiene como adjunto actual.
 * - `historical`: alguna oferta a la que la evidencia fue asociada sigue
 *   existiendo, aunque su adjunto ya se haya reemplazado. `quoteIds` es el
 *   registro histórico del vínculo y no se borra al reemplazar el adjunto.
 *
 * Solo se consultan ObjectId válidos de `quoteIds`; una referencia vencida,
 * eliminada o mal formada no protege. El estado `purged` nunca se reutiliza:
 * esta función no cambia registros, solo informa si el archivo sigue vivo para
 * una oferta existente.
 */
type QuoteReferenceKind = 'attachment' | 'historical';

const findQuoteReference = async (evidence: EvidenceRecord): Promise<QuoteReferenceKind | null> => {
  if (typeof evidence.fileName !== 'string' || !evidence.fileName) return null;
  if (await Quote.exists({ attachment: evidence.fileName })) return 'attachment';
  const quoteIds = [...new Set((evidence.quoteIds ?? [])
    .map(id => String(id))
    .filter(id => mongoose.isObjectIdOrHexString(id)))]
    .map(id => new mongoose.Types.ObjectId(id));
  if (quoteIds.length && await Quote.exists({ _id: { $in: quoteIds } })) return 'historical';
  return null;
};

const referenceReason = (kind: QuoteReferenceKind) =>
  kind === 'historical' ? 'referenciada-por-oferta-historica' : 'referenciada-por-oferta';

type PurgeDecision = { purge: boolean; reason: string };

const decidePurge = (
  evidence: EvidenceRecord,
  revision: { status: string; expiresAt?: Date | null; updatedAt?: Date | null; createdAt?: Date | null } | undefined,
  now: Date,
  policy: EvidenceRetentionPolicy,
): PurgeDecision => {
  if (evidence.status === 'purging') {
    return olderThan(evidence.purgeClaimedAt, now, policy.purgeLeaseMs)
      ? { purge: true, reason: 'reintento-limpieza' }
      : { purge: false, reason: 'limpieza-en-curso' };
  }
  if (evidence.status === 'linking') {
    return olderThan(evidence.linkClaimedAt, now, policy.purgeLeaseMs)
      ? { purge: true, reason: 'enlace-abandonado' }
      : { purge: false, reason: 'enlace-en-curso' };
  }
  if (evidence.status === 'linked') {
    return olderThan(evidence.linkedAt ?? evidence.updatedAt, now, policy.linkedOrphanGraceMs)
      ? { purge: true, reason: 'confirmada-sin-ofertas' }
      : { purge: false, reason: 'retencion-confirmada' };
  }

  // stored: depende del estado de su revisión.
  if (!revision) {
    // La revisión pudo borrarse por TTL justo mientras una confirmación está en
    // vuelo; el aviso de confirmación sigue protegiendo el archivo.
    if (!olderThan(evidence.confirmStartedAt, now, policy.purgeLeaseMs)) {
      return { purge: false, reason: 'confirmacion-en-curso' };
    }
    return olderThan(evidence.createdAt, now, policy.unlinkedGraceMs)
      ? { purge: true, reason: 'sin-revision' }
      : { purge: false, reason: 'retencion-sin-revision' };
  }
  if (revision.status === 'failed') {
    return olderThan(revision.updatedAt ?? revision.createdAt, now, policy.failedGraceMs)
      ? { purge: true, reason: 'revision-fallida' }
      : { purge: false, reason: 'retencion-fallida' };
  }
  if (revision.status === 'confirmed') {
    // Evidencia conservada pero no asociada (auto con varios proveedores o mode none).
    return olderThan(evidence.updatedAt, now, policy.linkedOrphanGraceMs)
      ? { purge: true, reason: 'confirmada-sin-ofertas' }
      : { purge: false, reason: 'retencion-confirmada' };
  }
  if (revision.status === 'pending') {
    const expiredAt = revision.expiresAt ? timeOf(revision.expiresAt) : 0;
    if (!expiredAt || expiredAt > now.getTime() - policy.pendingGraceMs) {
      return { purge: false, reason: 'revision-vigente' };
    }
    if (!olderThan(evidence.confirmStartedAt, now, policy.purgeLeaseMs)) {
      return { purge: false, reason: 'confirmacion-en-curso' };
    }
    return { purge: true, reason: 'revision-expirada' };
  }
  if (revision.status === 'confirming') {
    if (!olderThan(evidence.confirmStartedAt, now, policy.purgeLeaseMs)) {
      return { purge: false, reason: 'confirmacion-en-curso' };
    }
    return olderThan(revision.updatedAt, now, policy.purgeLeaseMs)
      ? { purge: true, reason: 'confirmacion-abandonada' }
      : { purge: false, reason: 'confirmacion-en-curso' };
  }
  // processing u otro estado transitorio sin avance.
  return olderThan(evidence.createdAt, now, policy.unlinkedGraceMs)
    ? { purge: true, reason: 'procesamiento-abandonado' }
    : { purge: false, reason: 'retencion-procesamiento' };
};

/**
 * Limpieza idempotente y reintentable:
 * 1. Decide con la política y el estado de la revisión.
 * 2. Reclama la evidencia con compare-and-set (`status` + `purgeClaimedAt`).
 * 3. Recién después verifica que ninguna oferta use el archivo, ya sea como
 *    adjunto actual o por el historial `quoteIds` de la evidencia.
 * 4. Elimina el archivo y marca `purged`; si no puede, deja `purging` para reintento.
 *
 * Nunca elimina un archivo que no esté registrado como evidencia; el barrido de
 * huérfanos es el único que mira archivos sueltos y solo acepta `import-*`.
 */
export async function cleanupImportEvidence(options: EvidenceCleanupOptions = {}): Promise<EvidenceCleanupSummary> {
  const uploadDir = defaultUploadDir(options.uploadDir);
  const fileOperations = options.fileOperations ?? defaultFileOperations;
  const logger = options.logger ?? defaultLogger;
  const now = options.now ?? new Date();
  const policy = { ...DEFAULT_EVIDENCE_POLICY, ...evidenceRetentionPolicy(), ...options.policy };
  const dryRun = options.dryRun === true;
  const limit = Math.max(1, Math.min(options.limit ?? 200, 1000));
  const summary: EvidenceCleanupSummary = {
    checked: 0,
    purged: 0,
    keptReferenced: 0,
    keptRetention: 0,
    skipped: 0,
    cleanupFailed: 0,
    reasons: {},
    dryRun,
  };
  const reason = (value: string) => {
    summary.reasons[value] = (summary.reasons[value] ?? 0) + 1;
  };

  const candidates = await ImportEvidence.find({ status: { $in: ['stored', 'linking', 'linked', 'purging'] } })
    .sort({ updatedAt: 1 })
    .limit(limit)
    .lean();
  if (!candidates.length) return summary;

  const revisionIds = [...new Set(candidates.map(candidate => String(candidate.revisionId)))];
  const revisions = await ImportRevision.find({ _id: { $in: revisionIds } })
    .select('status expiresAt updatedAt createdAt')
    .lean();
  const revisionsById = new Map(revisions.map(revision => [String(revision._id), revision]));

  for (const raw of candidates) {
    summary.checked += 1;
    const evidence = asRecord(raw);
    const revision = revisionsById.get(String(evidence.revisionId));
    const decision = decidePurge(evidence, revision, now, policy);
    if (!decision.purge) {
      summary.keptRetention += 1;
      reason(decision.reason);
      continue;
    }
    if (dryRun) {
      // En simulación se informa con precisión: un archivo referenciado por una
      // oferta actual o por el historial de una oferta no se cuenta como purgable.
      const reference = await findQuoteReference(evidence);
      if (reference) {
        summary.keptReferenced += 1;
        reason(referenceReason(reference));
      } else {
        summary.purged += 1;
        reason(`se-borraria:${decision.reason}`);
      }
      continue;
    }

    // Reclamo atómico. Para un reintento de `purging` se exige el mismo instante
    // leído, así dos limpiadores no procesan el mismo archivo.
    const filter: Record<string, unknown> = { _id: evidence._id, status: evidence.status };
    if (evidence.status === 'purging') filter.purgeClaimedAt = evidence.purgeClaimedAt ?? null;
    const claimed = await ImportEvidence.findOneAndUpdate(
      filter,
      { $set: { status: 'purging', purgeClaimedAt: now } },
      { new: false },
    ).lean();
    if (!claimed) {
      summary.skipped += 1;
      reason('reclamada-por-otra-limpieza');
      continue;
    }

    // Reverificación posterior al reclamo: el reclamo de enlace exige `stored`,
    // así que ninguna confirmación nueva puede aparecer después de este punto.
    // También se consulta el historial `quoteIds`: reemplazar el adjunto no borra
    // la asociación histórica y el archivo sigue protegido mientras esa oferta
    // exista. Este orden cubre ambas carreras del reemplazo:
    // - si la limpieza llega antes del compare-and-set del adjunto, ve la
    //   referencia actual y conserva;
    // - si llega después, ve el adjunto nuevo pero el historial sigue existiendo.
    let reference: QuoteReferenceKind | null = null;
    try {
      reference = await findQuoteReference(evidence);
    } catch (error) {
      await ImportEvidence.updateOne(
        { _id: evidence._id, status: 'purging', purgeClaimedAt: now },
        { $set: { status: evidence.status }, $unset: { purgeClaimedAt: 1 } },
      ).catch(() => undefined);
      summary.cleanupFailed += 1;
      reason('verificacion-fallida');
      logger.warn('No se pudo verificar si la evidencia está referenciada; se conserva.', {
        file: evidence.fileName,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    if (reference) {
      await ImportEvidence.updateOne(
        { _id: evidence._id, status: 'purging', purgeClaimedAt: now },
        { $set: { status: 'linked' }, $unset: { purgeClaimedAt: 1 } },
      );
      summary.keptReferenced += 1;
      reason(referenceReason(reference));
      logger.warn(
        reference === 'historical'
          ? 'La evidencia está asociada al historial de una oferta; no se elimina.'
          : 'La evidencia está referenciada por una oferta; no se elimina.',
        { file: evidence.fileName },
      );
      continue;
    }

    const removed = await discardEvidenceFile(uploadDir, evidence.fileName, fileOperations, logger);
    if (!removed) {
      summary.cleanupFailed += 1;
      reason('limpieza-fallida');
      continue;
    }
    await ImportEvidence.updateOne(
      { _id: evidence._id, status: 'purging', purgeClaimedAt: now },
      { $set: { status: 'purged', purgedAt: now }, $unset: { purgeClaimedAt: 1 } },
    );
    summary.purged += 1;
    reason(decision.reason);
  }

  return summary;
}

export type OrphanSweepOptions = {
  uploadDir?: string;
  fileOperations?: FileOperations;
  logger?: AttachmentLogger;
  now?: Date;
  policy?: Partial<EvidenceRetentionPolicy>;
  dryRun?: boolean;
};

export type OrphanSweepSummary = {
  scanned: number;
  removed: number;
  keptReferenced: number;
  keptRecent: number;
  cleanupFailed: number;
  dryRun: boolean;
};

/**
 * Barrido de archivos `import-*` que quedaron sin registro (caída entre la
 * escritura y el alta de la evidencia). Solo considera:
 * - nombres con el patrón exacto que genera `writeEvidenceFile`;
 * - archivos regulares (no directorios ni enlaces simbólicos);
 * - antigüedad mayor a `orphanFileGraceMs`;
 * - sin documento ImportEvidence y sin Quote que los referencie.
 *
 * Cualquier otro archivo del usuario se ignora, aunque esté en el mismo
 * directorio y sea antiguo.
 */
export async function sweepOrphanEvidenceFiles(options: OrphanSweepOptions = {}): Promise<OrphanSweepSummary> {
  const uploadDir = defaultUploadDir(options.uploadDir);
  const fileOperations = options.fileOperations ?? defaultFileOperations;
  const logger = options.logger ?? defaultLogger;
  const now = options.now ?? new Date();
  const policy = { ...DEFAULT_EVIDENCE_POLICY, ...evidenceRetentionPolicy(), ...options.policy };
  const dryRun = options.dryRun === true;
  const summary: OrphanSweepSummary = {
    scanned: 0,
    removed: 0,
    keptReferenced: 0,
    keptRecent: 0,
    cleanupFailed: 0,
    dryRun,
  };

  let entries: string[];
  try {
    entries = await fs.promises.readdir(uploadDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return summary;
    throw error;
  }

  for (const name of entries) {
    if (!isEvidenceFileName(name)) continue;
    const filePath = resolveStoredAttachmentPath(uploadDir, name);
    if (!filePath) continue;
    summary.scanned += 1;
    let stat: fs.Stats;
    try {
      stat = await fs.promises.lstat(filePath);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    if (timeOf(stat.mtime) > now.getTime() - policy.orphanFileGraceMs) {
      summary.keptRecent += 1;
      continue;
    }
    const evidence = await ImportEvidence.findOne({ fileName: name }, 'status quoteIds fileName').lean();
    // Un documento `purged` es solo auditoría: si su archivo sigue en disco, es
    // un residuo y puede barrerse. Cualquier otro estado lo protege.
    if (evidence && evidence.status !== 'purged') {
      summary.keptReferenced += 1;
      continue;
    }
    // Un archivo puede seguir siendo histórico aunque su registro esté `purged`
    // o ya no figure como adjunto actual: se consulta tanto el adjunto como
    // `quoteIds` de la evidencia. Los archivos del usuario sin registro se
    // protegen únicamente si alguna oferta los referencia como adjunto.
    if (evidence) {
      if (await findQuoteReference(asRecord(evidence))) {
        summary.keptReferenced += 1;
        continue;
      }
    } else if (await Quote.exists({ attachment: name })) {
      summary.keptReferenced += 1;
      continue;
    }
    if (dryRun) {
      summary.removed += 1;
      continue;
    }
    if (await removeFileSafely(filePath, fileOperations, logger, 'huérfano de importación')) {
      summary.removed += 1;
    } else {
      summary.cleanupFailed += 1;
    }
  }

  return summary;
}
