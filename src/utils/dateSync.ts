import mongoose from 'mongoose';
import Booking from '../models/Booking.js';
import Operation from '../models/Operation.js';
import Package from '../models/Package.js';
import Enquiry from '../models/Enquiry.js';
import OperationTransport from '../models/OperationTransport.js';
import OperationAccommodation from '../models/OperationAccommodation.js';
import OperationActivity from '../models/OperationActivity.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

function toValidDate(val?: Date | string | null): Date | undefined {
  if (!val) return undefined;
  const d = val instanceof Date ? val : new Date(val);
  return isNaN(d.getTime()) ? undefined : d;
}

/**
 * Compute whole-day millisecond delta between two dates aligned to IST calendar days
 * so both midnight-UTC ISO strings and IST-midnight dates align cleanly.
 */
export function computeCalendarDeltaMs(oldDate?: Date | string | null, newDate?: Date | string | null): number {
  const oldD = toValidDate(oldDate);
  const newD = toValidDate(newDate);
  if (!oldD || !newD) return 0;

  const oldShifted = new Date(oldD.getTime() + IST_OFFSET_MS);
  const newShifted = new Date(newD.getTime() + IST_OFFSET_MS);
  const oldDay = Date.UTC(oldShifted.getUTCFullYear(), oldShifted.getUTCMonth(), oldShifted.getUTCDate());
  const newDay = Date.UTC(newShifted.getUTCFullYear(), newShifted.getUTCMonth(), newShifted.getUTCDate());
  return Math.round((newDay - oldDay) / DAY_MS) * DAY_MS;
}

export function resolveShiftedEndDate(
  explicitEnd: Date | string | undefined | null,
  oldEnd: Date | string | undefined | null,
  deltaMs: number
): Date | undefined {
  const parsedExplicit = toValidDate(explicitEnd);
  if (parsedExplicit) return parsedExplicit;

  const parsedOld = toValidDate(oldEnd);
  if (!parsedOld) return undefined;
  return deltaMs !== 0 ? new Date(parsedOld.getTime() + deltaMs) : parsedOld;
}

function shiftDateString(dateStr: string | undefined, deltaMs: number): string | undefined {
  if (!dateStr || !deltaMs) return dateStr;
  const parsed = toValidDate(dateStr);
  if (!parsed) return dateStr;
  return new Date(parsed.getTime() + deltaMs).toISOString().split('T')[0];
}

/** Shift existing transport legs, hotel check-in/out, and activity dates for an Operation. */
export async function shiftOperationServices(operationId: mongoose.Types.ObjectId | string, deltaMs: number): Promise<void> {
  if (!deltaMs) return;

  const [transports, accommodations, activities] = await Promise.all([
    OperationTransport.find({ operation: operationId }),
    OperationAccommodation.find({ operation: operationId }),
    OperationActivity.find({ operation: operationId }),
  ]);

  const saves: Promise<any>[] = [];

  for (const t of transports) {
    let changed = false;
    for (const leg of t.legs || []) {
      if (leg.date) {
        leg.date = new Date(new Date(leg.date).getTime() + deltaMs);
        changed = true;
      }
    }
    if (changed) {
      t.markModified('legs');
      saves.push(t.save());
    }
  }

  for (const acc of accommodations) {
    let changed = false;
    if (acc.checkIn) {
      acc.checkIn = new Date(new Date(acc.checkIn).getTime() + deltaMs);
      changed = true;
    }
    if (acc.checkOut) {
      acc.checkOut = new Date(new Date(acc.checkOut).getTime() + deltaMs);
      changed = true;
    }
    if (changed) saves.push(acc.save());
  }

  for (const act of activities) {
    if (act.date) {
      act.date = new Date(new Date(act.date).getTime() + deltaMs);
      saves.push(act.save());
    }
  }

  if (saves.length > 0) await Promise.all(saves);
}

/** Update custom itinerary travelDates and stay check-in/out dates if linked package is custom. */
async function syncLinkedCustomPackage(
  packageId: any,
  newStart: Date,
  newEnd: Date | undefined,
  deltaMs: number
): Promise<void> {
  if (!packageId) return;
  const pkg = await Package.findById(packageId);
  if (!pkg || !(pkg.isCustom || pkg.enquiryId)) return;

  const effectiveEnd = newEnd || resolveShiftedEndDate(undefined, pkg.travelDates?.endDate, deltaMs);
  pkg.travelDates = {
    startDate: newStart,
    endDate: effectiveEnd,
  };

  if (deltaMs !== 0 && Array.isArray(pkg.stays)) {
    let staysChanged = false;
    for (const stay of pkg.stays as any[]) {
      if (stay.checkIn) {
        stay.checkIn = shiftDateString(stay.checkIn, deltaMs);
        staysChanged = true;
      }
      if (stay.checkOut) {
        stay.checkOut = shiftDateString(stay.checkOut, deltaMs);
        staysChanged = true;
      }
    }
    if (staysChanged) pkg.markModified('stays');
  }

  await pkg.save();
}

/** Cascade Booking date updates -> Operations, child services, Enquiries & Custom Packages. */
export async function cascadeBookingDateUpdate(params: {
  booking: any;
  oldTravelDate?: Date | null;
  oldReturnDate?: Date | null;
  hasExplicitReturn: boolean;
}): Promise<number> {
  const { booking, oldTravelDate, oldReturnDate, hasExplicitReturn } = params;
  const deltaMs = computeCalendarDeltaMs(oldTravelDate, booking.travelDate);

  if (!hasExplicitReturn && oldReturnDate) {
    booking.returnDate = resolveShiftedEndDate(undefined, oldReturnDate, deltaMs);
    await booking.save();
  }

  const operations = await Operation.find({
    $or: [{ bookings: booking._id }, { booking: booking._id }],
  } as any);

  for (const op of operations) {
    const endDate =
      booking.returnDate ||
      resolveShiftedEndDate(undefined, op.travelDates?.end, deltaMs) ||
      booking.travelDate;
    op.travelDates = {
      start: booking.travelDate,
      end: endDate,
    };
    await op.save();
    await shiftOperationServices(op._id, deltaMs);
  }

  if (booking.enquiry) {
    await Enquiry.findByIdAndUpdate(booking.enquiry, { travelDate: booking.travelDate });
  }

  await syncLinkedCustomPackage(booking.package, booking.travelDate, booking.returnDate, deltaMs);
  return deltaMs;
}

/** Update Operation travelDates and cascade to linked Bookings, Services, Enquiries & Custom Package. */
export async function updateOperationDatesAndSync(params: {
  operation: any;
  newStart: Date;
  explicitEnd?: Date;
  reason: string;
  userId?: mongoose.Types.ObjectId;
}): Promise<{ deltaMs: number; start: Date; end: Date }> {
  const { operation, newStart, explicitEnd, reason, userId } = params;
  const oldStart = operation.travelDates?.start;
  const oldEnd = operation.travelDates?.end;
  const deltaMs = computeCalendarDeltaMs(oldStart, newStart);
  const resolvedEnd = resolveShiftedEndDate(explicitEnd, oldEnd, deltaMs) || newStart;

  operation.travelDates = { start: newStart, end: resolvedEnd };
  await operation.save();
  await shiftOperationServices(operation._id, deltaMs);

  const bookingIds: any[] = [...(operation.bookings || [])];
  if (operation.booking && !bookingIds.some((id) => String(id) === String(operation.booking))) {
    bookingIds.push(operation.booking);
  }

  let pkgId = operation.package;
  if (bookingIds.length > 0) {
    const bookings = await Booking.find({ _id: { $in: bookingIds } });
    for (const b of bookings) {
      const bOldStart = b.travelDate;
      const bDelta = computeCalendarDeltaMs(bOldStart, newStart);
      b.travelDate = newStart;
      b.returnDate = resolveShiftedEndDate(explicitEnd, b.returnDate, bDelta) || resolvedEnd;
      b.dateChangeHistory = b.dateChangeHistory || [];
      if (userId) {
        b.dateChangeHistory.push({
          oldDate: bOldStart || newStart,
          newDate: newStart,
          reason,
          changedBy: userId,
          changedAt: new Date(),
        });
      }
      await b.save();
      if (b.enquiry) {
        await Enquiry.findByIdAndUpdate(b.enquiry, { travelDate: newStart });
      }
      if (!pkgId && b.package) pkgId = b.package;
    }
  }

  if (operation.enquiry) {
    await Enquiry.findByIdAndUpdate(operation.enquiry, { travelDate: newStart });
  }

  await syncLinkedCustomPackage(pkgId, newStart, resolvedEnd, deltaMs);
  return { deltaMs, start: newStart, end: resolvedEnd };
}

/** Cascade custom itinerary (Package) travelDates changes -> Bookings, Operations, Services & Enquiries. */
export async function cascadePackageDateUpdate(params: {
  pkg: any;
  oldStartDate?: Date | null;
  oldEndDate?: Date | null;
  userId?: mongoose.Types.ObjectId;
}): Promise<void> {
  const { pkg, oldStartDate, oldEndDate, userId } = params;
  if (!pkg || !(pkg.isCustom || pkg.enquiryId)) return;

  const newStart = toValidDate(pkg.travelDates?.startDate);
  const newEnd = toValidDate(pkg.travelDates?.endDate);
  if (!newStart) return;

  const startDelta = computeCalendarDeltaMs(oldStartDate, newStart);
  const endDelta = computeCalendarDeltaMs(oldEndDate, newEnd);
  if (startDelta === 0 && endDelta === 0) return;

  const bookings = await Booking.find({ package: pkg._id });
  for (const b of bookings) {
    const bOldStart = b.travelDate;
    b.travelDate = newStart;
    b.returnDate = newEnd || resolveShiftedEndDate(undefined, b.returnDate, startDelta);
    if (startDelta !== 0 && userId) {
      b.dateChangeHistory = b.dateChangeHistory || [];
      b.dateChangeHistory.push({
        oldDate: bOldStart || oldStartDate || newStart,
        newDate: newStart,
        reason: 'Itinerary travel dates updated',
        changedBy: userId,
        changedAt: new Date(),
      });
    }
    await b.save();
    if (b.enquiry) {
      await Enquiry.findByIdAndUpdate(b.enquiry, { travelDate: newStart });
    }
  }

  const bookingIds = bookings.map((b) => b._id);
  const opQuery: any = bookingIds.length > 0
    ? { $or: [{ package: pkg._id }, { booking: { $in: bookingIds } }, { bookings: { $in: bookingIds } }] }
    : { package: pkg._id };
  const ops = await Operation.find(opQuery);

  for (const op of ops) {
    const opDelta = computeCalendarDeltaMs(op.travelDates?.start, newStart) || startDelta;
    op.travelDates = {
      start: newStart,
      end: newEnd || resolveShiftedEndDate(undefined, op.travelDates?.end, opDelta) || newStart,
    };
    await op.save();
    await shiftOperationServices(op._id, opDelta);
  }
}
