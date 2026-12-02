import { NextRequest } from 'next/server';
import { ClientSession } from 'mongodb';
import { getDb } from './mongodb';
import { DscAuditLog } from './dsc-types';

export async function getActiveDb() {
  return getDb();
}

export function formatIstDateTime(d: Date = new Date()): string {
  const formatted = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  }).format(d);
  return `${formatted.replace(/,/g, '')} +05:30`;
}

export interface AuthenticatedDscUser {
  username: string;
  name: string;
  isAdmin: boolean;
  assignedPlantIds: string[];
  tcodePermissions: string[];
}

export async function authenticateDscUser(
  request: NextRequest,
  requiredPlantId?: string
): Promise<{ ok: true; user: AuthenticatedDscUser } | { ok: false; status: number; error: string }> {
  const username = String(request.headers.get('x-sikka-user-id') || '').trim();
  if (!username) {
    return { ok: false, status: 401, error: 'Authentication required. Please log in to perform DSC operations.' };
  }

  const db = await getActiveDb();
  const user = await db.collection('users').findOne({ username });
  if (!user) {
    return { ok: false, status: 403, error: 'Authenticated user account was not found.' };
  }

  if (String(user.accountStatus || 'Active').toLowerCase() === 'inactive') {
    return { ok: false, status: 403, error: 'Inactive user accounts are not permitted to perform DSC operations.' };
  }

  const isAdmin = user.role === 'admin' || user.username === 'ajaysomra';
  const tcodePermissions = Array.isArray(user.tcodePermissions) ? user.tcodePermissions : [];
  const assignedPlantIds = Array.isArray(user.assignedPlantIds)
    ? user.assignedPlantIds
    : user.assignedPlantId
      ? [user.assignedPlantId]
      : [];

  const hasDscPermission =
    isAdmin || (tcodePermissions.includes('VF03') && user.dscSigningAllowed !== false);

  if (!hasDscPermission) {
    return { ok: false, status: 403, error: 'You do not have permission to configure DSC or digitally sign invoices.' };
  }

  if (requiredPlantId && !isAdmin && !assignedPlantIds.includes(requiredPlantId)) {
    return { ok: false, status: 403, error: `Access denied for Plant ${requiredPlantId}.` };
  }

  return {
    ok: true,
    user: {
      username: user.username,
      name: user.name || user.username,
      isAdmin,
      assignedPlantIds,
      tcodePermissions,
    },
  };
}

export function validateInvoiceDscEligibility(invoice: any): { eligible: boolean; reason?: string } {
  if (!invoice) {
    return { eligible: false, reason: 'Invoice record not found.' };
  }
  if (invoice.isDscSigned) {
    return { eligible: false, reason: 'Invoice is already digitally signed. Replacing a signed invoice is not allowed.' };
  }
  if (String(invoice.status || '').toLowerCase() === 'cancelled') {
    return { eligible: false, reason: 'Cancelled invoices cannot be digitally signed.' };
  }
  if (String(invoice.docType || '').trim().toUpperCase() === 'NON-TAX INVOICE') {
    return { eligible: false, reason: 'Non-Tax invoices do not have a complete IRN and are ineligible for DSC signing.' };
  }

  const rawIrnStatus = String(invoice.irnStatus || '').trim().toLowerCase();
  if (['pending', 'failed', 'incomplete', 'cancelled'].includes(rawIrnStatus)) {
    return { eligible: false, reason: `Invoice IRN Status is "${invoice.irnStatus}". IRN Status must be Complete before DSC signing.` };
  }

  const irn = String(invoice.irnNumber || '').trim();
  if (!irn || irn.length < 10) {
    return { eligible: false, reason: 'Invoice does not have a valid IRN. Complete IRN generation before DSC signing.' };
  }

  if (!invoice.invoiceNumber || !invoice.plantId || !Array.isArray(invoice.items) || invoice.items.length === 0) {
    return { eligible: false, reason: 'Invoice document data is incomplete and cannot generate a valid invoice PDF.' };
  }

  return { eligible: true };
}

export async function recordDscAuditEntry(
  entry: Omit<DscAuditLog, 'id'>,
  session?: ClientSession
): Promise<void> {
  const db = await getActiveDb();
  await db.collection('dsc_audit_logs').insertOne(entry, session ? { session } : {});
}
