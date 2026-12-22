import Vendor, { IVendor } from '../models/Vendor.js';

const PLACEHOLDER_VENDORS = new Set([
  '',
  'tba',
  'tbd',
  'n/a',
  'na',
  '-',
  '--',
  'none',
  'pending',
  'unknown',
  'self',
  'direct',
]);

export function escapeRegex(s: string): string {
  return s.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
}

export function getVendorRegexes(name: string): RegExp[] {
  const trimmed = (name || '').trim();
  if (!trimmed) return [];
  const escaped = escapeRegex(trimmed);
  const exact = new RegExp('^' + escaped + '$', 'i');

  const cleaned = trimmed
    .replace(/\s*\([^)]*\)\s*/g, ' ')
    .replace(/\s*(pvt\s*ltd|ltd|india|co\.|travels|holidays|tourism|vacation|dmc\s*north\s*india)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (cleaned.length >= 3 && cleaned.toLowerCase() !== trimmed.toLowerCase()) {
    const flex = new RegExp(escapeRegex(cleaned), 'i');
    return [exact, flex];
  }
  return [exact];
}

export function isValidVendorName(name?: string): boolean {
  const trimmed = (name || '').trim();
  if (trimmed.length < 2) return false;
  return !PLACEHOLDER_VENDORS.has(trimmed.toLowerCase());
}

export function inferVendorTypeFromTransport(transportType?: string): IVendor['type'] {
  const t = (transportType || '').toLowerCase();
  if (t === 'flight') return 'flight';
  if (t === 'train') return 'train';
  return 'vehicle';
}

function vendorMatchesExisting(candidateName: string, existingEntries: { name: string; regexes: RegExp[] }[]): boolean {
  const trimmed = candidateName.trim();
  const candidateRegexes = getVendorRegexes(trimmed);
  return existingEntries.some((ex) =>
    ex.regexes.some((r) => r.test(trimmed)) || candidateRegexes.some((r) => r.test(ex.name.trim()))
  );
}

let vendorSyncChain: Promise<unknown> = Promise.resolve();

function withVendorSyncLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = vendorSyncChain.then(fn, fn);
  vendorSyncChain = next.catch(() => {});
  return next;
}

/**
 * Ensures a manually-entered vendor name on an Operation service card exists in the Vendor directory.
 * Checks against all Vendor docs (including soft-deleted ones) so deleted vendors are never resurrected.
 */
export async function ensureVendorInDirectory(params: {
  vendorName?: string;
  type: IVendor['type'];
  phone?: string;
  email?: string;
}): Promise<void> {
  const trimmed = (params.vendorName || '').trim();
  if (!isValidVendorName(trimmed)) return;

  return withVendorSyncLock(async () => {
    const allVendors = await Vendor.find({}, 'name isActive phone email').lean();
    const exactLower = trimmed.toLowerCase();

    // Exact match check first
    const exactMatch = allVendors.find((v) => (v.name || '').trim().toLowerCase() === exactLower);
    if (exactMatch) {
      if (exactMatch.isActive) {
        const updates: Record<string, string> = {};
        if (!exactMatch.phone && params.phone?.trim()) updates.phone = params.phone.trim();
        if (!exactMatch.email && params.email?.trim()) updates.email = params.email.trim();
        if (Object.keys(updates).length > 0) {
          await Vendor.findByIdAndUpdate(exactMatch._id, { $set: updates });
        }
      }
      return;
    }

    // Flexible regex match check against directory (avoids duplicates like "XYZ" vs "XYZ Travels")
    const compiled = allVendors.map((v) => ({ name: v.name || '', regexes: getVendorRegexes(v.name || '') }));
    if (vendorMatchesExisting(trimmed, compiled)) return;

    await Vendor.create({
      name: trimmed,
      type: params.type || 'mixed',
      phone: params.phone?.trim() || '',
      email: params.email?.trim() || '',
      isActive: true,
    });
  });
}

/**
 * Scans Operation service items and auto-registers any valid manually-entered vendors
 * that are not yet present in the Vendor directory. Returns true if new vendors were created.
 */
export async function syncUnregisteredOperationVendors(sources: {
  allAccs: { vendorName?: string }[];
  allTrs: { vendorName?: string; type?: string; vendorContact?: string; vendorEmail?: string }[];
  allActs: { vendorName?: string; vendorContact?: string; vendorEmail?: string; transfers?: { vendorName?: string; vendorContact?: string }[] }[];
}): Promise<boolean> {
  return withVendorSyncLock(async () => {
    const allVendors = await Vendor.find({}, 'name isActive').lean();
  const existingEntries = allVendors.map((v) => ({
    name: v.name || '',
    regexes: getVendorRegexes(v.name || ''),
  }));

  const pendingByKey = new Map<
    string,
    { name: string; types: Set<IVendor['type']>; phone: string; email: string }
  >();

  const collect = (rawName: string | undefined, vType: IVendor['type'], phone?: string, email?: string) => {
    const trimmed = (rawName || '').trim();
    if (!isValidVendorName(trimmed)) return;
    if (vendorMatchesExisting(trimmed, existingEntries)) return;

    const key = trimmed.toLowerCase();
    const existing = pendingByKey.get(key);
    if (existing) {
      existing.types.add(vType);
      if (!existing.phone && phone?.trim()) existing.phone = phone.trim();
      if (!existing.email && email?.trim()) existing.email = email.trim();
    } else {
      pendingByKey.set(key, {
        name: trimmed,
        types: new Set([vType]),
        phone: phone?.trim() || '',
        email: email?.trim() || '',
      });
    }
  };

  for (const acc of sources.allAccs) {
    collect(acc.vendorName, 'hotel');
  }
  for (const tr of sources.allTrs) {
    collect(tr.vendorName, inferVendorTypeFromTransport(tr.type), tr.vendorContact, tr.vendorEmail);
  }
  for (const act of sources.allActs) {
    collect(act.vendorName, 'activity', act.vendorContact, act.vendorEmail);
    if (Array.isArray(act.transfers)) {
      for (const tr of act.transfers) {
        collect(tr.vendorName, 'vehicle', tr.vendorContact);
      }
    }
  }

  if (pendingByKey.size === 0) return false;

  const docsToInsert = Array.from(pendingByKey.values()).map((entry) => ({
    name: entry.name,
    type: entry.types.size === 1 ? Array.from(entry.types)[0] : ('mixed' as const),
    phone: entry.phone,
    email: entry.email,
    isActive: true,
  }));

  await Vendor.insertMany(docsToInsert, { ordered: false }).catch((err) => {
    console.error('[VendorSync] Partial insert error:', err);
  });

  return true;
  });
}
