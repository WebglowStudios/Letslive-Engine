import { Request, Response } from 'express';
import crypto from 'crypto';
import Operation from '../models/Operation.js';
import Booking from '../models/Booking.js';
import Package from '../models/Package.js';
import User from '../models/User.js';
import Enquiry from '../models/Enquiry.js';
import OperationTransport from '../models/OperationTransport.js';
import OperationAccommodation from '../models/OperationAccommodation.js';
import OperationActivity from '../models/OperationActivity.js';
import VendorPayment from '../models/VendorPayment.js';
import CustomerPayment from '../models/CustomerPayment.js';
import CustomAirport from '../models/CustomAirport.js';
import CustomAirline from '../models/CustomAirline.js';
import mongoose from 'mongoose';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { AppError } from '../middleware/errorHandler.js';
import { sendPaymentReminder } from '../services/emailService.js';
import { logActivity } from '../utils/logActivity.js';
import { updateOperationDatesAndSync } from '../utils/dateSync.js';
import { ensureVendorInDirectory, inferVendorTypeFromTransport } from '../utils/vendorSync.js';

const SALES_ONLY_ROLES = new Set(['sales-staff', 'sales-manager']);
const OPS_ONLY_ROLES = new Set(['ops-staff']);

async function resolveMissingTransportLogos(transports: any[]): Promise<void> {
  if (!Array.isArray(transports) || transports.length === 0) return;
  const needsHydration = transports.some(
    (t) => (t?.type === 'flight' || !t?.type) && !String(t?.logoUrl || t?.details?.logoUrl || '').trim()
  );
  if (!needsHydration) return;

  const customAirlines = await CustomAirline.find({ localImage: { $exists: true, $ne: '' } })
    .sort({ updatedAt: -1 })
    .lean();
  if (customAirlines.length === 0) return;

  for (const t of transports) {
    if (!t || (t.type && t.type !== 'flight')) continue;
    const directLogo = String(t.logoUrl || t.details?.logoUrl || '').trim();
    if (directLogo) {
      t.logoUrl = directLogo;
      continue;
    }
    const rawName = String(t.airline || t.legs?.[0]?.airline || t.title || '').trim().toLowerCase();
    const rawNum = String(t.flightNumber || t.legs?.[0]?.flightNumber || '').trim().toUpperCase();
    const prefixMatch = rawNum.match(/^([A-Z0-9]{2,3})[\s-]?\d+/);
    const iataPrefix = prefixMatch ? prefixMatch[1].toLowerCase() : '';

    const matched = customAirlines.find((ca) => {
      const caName = String(ca.name || '').trim().toLowerCase();
      const caCode = String(ca.code || '').trim().toLowerCase();
      const aliases = Array.isArray(ca.aliases) ? ca.aliases.map((a) => String(a || '').trim().toLowerCase()) : [];
      if (rawName && caName && (rawName.includes(caName) || caName.includes(rawName) || aliases.some((al) => al.length > 1 && rawName.includes(al)))) {
        return true;
      }
      if (iataPrefix && (caCode === iataPrefix || aliases.includes(iataPrefix))) {
        return true;
      }
      return false;
    });
    if (matched?.localImage) {
      t.logoUrl = matched.localImage;
    }
  }
}

async function validateOperationAssignees(assignedTo?: unknown, salesperson?: unknown) {
  if (assignedTo) {
    const opsUser = await User.findById(assignedTo).select('firstName lastName role').lean();
    if (!opsUser) throw new AppError('Ops assignee not found', 404);
    if (SALES_ONLY_ROLES.has(opsUser.role)) {
      throw new AppError(
        `${opsUser.firstName} ${opsUser.lastName} is Sales staff (${opsUser.role}) and cannot be assigned as Ops. Assign them as Salesperson instead.`,
        400
      );
    }
  }
  if (salesperson) {
    const salesUser = await User.findById(salesperson).select('firstName lastName role').lean();
    if (!salesUser) throw new AppError('Salesperson not found', 404);
    if (OPS_ONLY_ROLES.has(salesUser.role)) {
      throw new AppError(
        `${salesUser.firstName} ${salesUser.lastName} is Ops staff (${salesUser.role}) and cannot be assigned as Salesperson.`,
        400
      );
    }
  }
}

// ─── OPERATIONS CRUD ───

export const getOperations = asyncHandler(async (req: Request, res: Response) => {
  const page = parseInt(req.query.page as string) || 1;
  const limit = parseInt(req.query.limit as string) || 20;
  const skip = (page - 1) * limit;
  const filter: Record<string, unknown> = {};
  const extraAnd: Record<string, unknown>[] = [];
  if (req.query.status) filter.status = req.query.status;
  if (req.query.assignedTo) filter.assignedTo = req.query.assignedTo;
  if (req.query.salesperson) filter.salesperson = req.query.salesperson;
  if (req.query.destination) filter.destination = new RegExp(req.query.destination as string, 'i');
  if (req.query.incentiveStatus === 'pending') {
    filter.status = 'completed';
    extraAnd.push({ $or: [{ incentiveAmount: { $exists: false } }, { incentiveAmount: null }] });
  }
  if (req.query.category === 'micro') {
    filter.operationCategory = 'micro';
  } else if (req.query.category === 'package') {
    extraAnd.push({ $or: [{ operationCategory: 'package' }, { operationCategory: { $exists: false } }, { operationCategory: null }] });
  }
  if (req.query.serviceType && req.query.serviceType !== 'all') {
    const svc = String(req.query.serviceType).toLowerCase();
    if (svc === 'combo') {
      filter.operationCategory = 'micro';
      filter['microServiceTypes.1'] = { $exists: true };
    } else {
      filter.microServiceTypes = svc;
    }
  }
  // IST-aware day boundaries so both UTC-midnight and IST-midnight stored travel dates match accurately
  const IST_OFFSET_MS = 330 * 60 * 1000;
  const DAY_MS = 24 * 60 * 60 * 1000;
  const nowIst = new Date(Date.now() + IST_OFFSET_MS);
  const todayIso = nowIst.toISOString().slice(0, 10);
  const todayIstMidnightUtc = new Date(new Date(`${todayIso}T00:00:00.000Z`).getTime() - IST_OFFSET_MS);
  const endOfTodayIstUtc = new Date(todayIstMidnightUtc.getTime() + DAY_MS - 1);

  const pnrNonEmptyCriteria = {
    $or: [
      { pnr: { $exists: true, $nin: ['', null] } },
      { referenceCode: { $exists: true, $nin: ['', null] } },
      { 'legs.pnr': { $exists: true, $nin: ['', null] } },
      { 'details.pnr': { $exists: true, $nin: ['', null] } },
    ],
  };

  if (req.query.search) {
    const s = String(req.query.search).trim();
    if (s) {
      const rx = new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const pnrMatchedOps = await OperationTransport.find({
        $or: [
          { pnr: rx },
          { referenceCode: rx },
          { 'legs.pnr': rx },
          { 'details.pnr': rx },
        ],
      }).distinct('operation');
      extraAnd.push({
        $or: [
          { operationId: rx },
          { destination: rx },
          { 'customer.name': rx },
          { 'customer.email': rx },
          { 'customer.phone': rx },
          { 'microMeta.title': rx },
          ...(pnrMatchedOps.length > 0 ? [{ _id: { $in: pnrMatchedOps } }] : []),
        ],
      });
    }
  }
  if (req.user!.role === 'staff' || req.user!.role === 'ops-staff') {
    filter.assignedTo = req.user!._id;
  } else if (req.user!.role === 'sales-staff') {
    filter.salesperson = req.user!._id;
  }

  const windowParam = (req.query.window as string) || '';
  const upcomingFlag = req.query.upcoming === 'true';
  const startFromParam = (req.query.startFrom as string) || '';
  const startToParam = (req.query.startTo as string) || '';
  const sortByParam = (req.query.sortBy as string) || 'created-desc';

  const travelStartRange: Record<string, Date> = {};
  if (windowParam === 'ongoing') {
    extraAnd.push({
      $or: [
        { status: 'in-progress' },
        {
          'travelDates.start': { $lte: endOfTodayIstUtc },
          'travelDates.end': { $gte: todayIstMidnightUtc },
        },
        {
          'travelDates.start': { $gte: todayIstMidnightUtc, $lte: endOfTodayIstUtc },
        },
      ],
    });
    if (!req.query.status && req.query.incentiveStatus !== 'pending') {
      filter.status = { $nin: ['cancelled', 'completed'] };
    }
  } else if (windowParam === '7' || windowParam === '15' || windowParam === '30') {
    const windowDays = parseInt(windowParam, 10);
    travelStartRange.$gte = todayIstMidnightUtc;
    travelStartRange.$lte = new Date(todayIstMidnightUtc.getTime() + (windowDays + 1) * DAY_MS - 1);
    if (!req.query.status && req.query.incentiveStatus !== 'pending') {
      filter.status = { $nin: ['cancelled', 'completed'] };
    }
  } else if (windowParam === 'upcoming' || upcomingFlag) {
    travelStartRange.$gte = todayIstMidnightUtc;
    if (!req.query.status && req.query.incentiveStatus !== 'pending') {
      filter.status = { $nin: ['cancelled', 'completed'] };
    }
  }

  if (req.query.hasActivePnr === 'true') {
    const pnrOpIds = await OperationTransport.find(pnrNonEmptyCriteria).distinct('operation');
    extraAnd.push({ _id: { $in: pnrOpIds } });
    extraAnd.push({
      $or: [
        { 'travelDates.end': { $gte: todayIstMidnightUtc } },
        { 'travelDates.start': { $gte: todayIstMidnightUtc } },
        { status: 'in-progress' },
      ],
    });
    if (!req.query.status && req.query.incentiveStatus !== 'pending') {
      filter.status = { $nin: ['cancelled', 'completed'] };
    }
  }

  if (startFromParam) {
    const parsedFrom = new Date(`${startFromParam}T00:00:00.000Z`);
    if (!isNaN(parsedFrom.getTime())) {
      travelStartRange.$gte = new Date(parsedFrom.getTime() - IST_OFFSET_MS);
    }
  }
  if (startToParam) {
    const parsedTo = new Date(`${startToParam}T00:00:00.000Z`);
    if (!isNaN(parsedTo.getTime())) {
      travelStartRange.$lte = new Date(parsedTo.getTime() - IST_OFFSET_MS + DAY_MS - 1);
    }
  }

  if (Object.keys(travelStartRange).length > 0) {
    filter['travelDates.start'] = travelStartRange;
  } else if (sortByParam === 'travel-asc' && windowParam !== 'ongoing') {
    filter['travelDates.start'] = { $ne: null };
  }

  if (req.query.hasPendingPayment === 'true') {
    const pendingCPs = await CustomerPayment.find({ status: { $in: ['partial', 'upcoming', 'overdue'] } }).select('operation');
    const opIds = pendingCPs.map(cp => cp.operation);
    extraAnd.push({ _id: { $in: opIds } });
  }

  const microQuoteExclusion = {
    $nor: [
      { operationCategory: 'micro', status: 'planning', 'microMeta.bookingMode': 'quote' },
      { operationCategory: 'micro', status: 'planning', 'microMeta.isQuote': true },
    ],
  };

  if (req.query.includeQuotes !== 'true') {
    extraAnd.push(microQuoteExclusion);
  }

  if (extraAnd.length > 0) {
    filter.$and = extraAnd;
  }

  const sortOrder: Record<string, 1 | -1> =
    sortByParam === 'travel-asc'
      ? { 'travelDates.start': 1, createdAt: -1 }
      : sortByParam === 'travel-desc'
      ? { 'travelDates.start': -1, createdAt: -1 }
      : { createdAt: -1 };

  const alertScope: Record<string, unknown> = {
    status: { $nin: ['completed', 'cancelled'] },
    ...(req.query.includeQuotes !== 'true' ? microQuoteExclusion : {}),
  };
  if (filter.assignedTo) alertScope.assignedTo = filter.assignedTo;
  if (filter.salesperson) alertScope.salesperson = filter.salesperson;

  const endOf48Hours = new Date(todayIstMidnightUtc.getTime() + 3 * DAY_MS - 1);
  const endOf7Days = new Date(todayIstMidnightUtc.getTime() + 8 * DAY_MS - 1);
  const endOf15Days = new Date(todayIstMidnightUtc.getTime() + 16 * DAY_MS - 1);
  const endOf30Days = new Date(todayIstMidnightUtc.getTime() + 31 * DAY_MS - 1);

  const allPnrOpIds = await OperationTransport.find(pnrNonEmptyCriteria).distinct('operation');

  const [operations, total, ongoingCount, activePnrCount, next2DaysCount, next7DaysCount, next15DaysCount, next30DaysCount, allUpcomingCount] = await Promise.all([
    Operation.find(filter)
      .populate({
        path: 'bookings',
        select: 'bookingId totalAmount primaryTraveller user travellersDetails',
        populate: { path: 'user', select: 'firstName lastName email phone' }
      })
      .populate({
        path: 'booking',
        select: 'bookingId totalAmount primaryTraveller user travellersDetails',
        populate: { path: 'user', select: 'firstName lastName email phone' }
      })
      .populate('assignedTo', 'firstName lastName')
      .populate('salesperson', 'firstName lastName')
      .sort(sortOrder)
      .skip(skip)
      .limit(limit),
    Operation.countDocuments(filter),
    Operation.countDocuments({
      ...alertScope,
      $or: [
        { status: 'in-progress' },
        { 'travelDates.start': { $lte: endOfTodayIstUtc }, 'travelDates.end': { $gte: todayIstMidnightUtc } },
        { 'travelDates.start': { $gte: todayIstMidnightUtc, $lte: endOfTodayIstUtc } },
      ],
    }),
    allPnrOpIds.length > 0
      ? Operation.countDocuments({
          ...alertScope,
          _id: { $in: allPnrOpIds },
          $or: [
            { 'travelDates.end': { $gte: todayIstMidnightUtc } },
            { 'travelDates.start': { $gte: todayIstMidnightUtc } },
            { status: 'in-progress' },
          ],
        })
      : Promise.resolve(0),
    Operation.countDocuments({ ...alertScope, 'travelDates.start': { $gte: todayIstMidnightUtc, $lte: endOf48Hours } }),
    Operation.countDocuments({ ...alertScope, 'travelDates.start': { $gte: todayIstMidnightUtc, $lte: endOf7Days } }),
    Operation.countDocuments({ ...alertScope, 'travelDates.start': { $gte: todayIstMidnightUtc, $lte: endOf15Days } }),
    Operation.countDocuments({ ...alertScope, 'travelDates.start': { $gte: todayIstMidnightUtc, $lte: endOf30Days } }),
    Operation.countDocuments({ ...alertScope, 'travelDates.start': { $gte: todayIstMidnightUtc } }),
  ]);

  // Batch-fetch transport PNRs for all returned operations
  const pageOpIds = operations.map((op) => op._id);
  const pageTransports = pageOpIds.length > 0
    ? await OperationTransport.find({ operation: { $in: pageOpIds } })
        .select('operation type airline flightNumber pnr referenceCode serviceDate details legs')
        .lean()
    : [];
  const transportsByOp = new Map<string, any[]>();
  for (const tr of pageTransports) {
    const k = String(tr.operation);
    const arr = transportsByOp.get(k) || [];
    arr.push(tr);
    transportsByOp.set(k, arr);
  }

  // Attach live payment totals from actual CustomerPayments (not stale stored fields)
  const opsWithLiveData = await Promise.all(operations.map(async (op) => {
    const cps = (await CustomerPayment.find({ operation: op._id })).filter((cp) => cp.status !== 'cancelled');
    const totalBilled = cps.reduce((sum, cp) => sum + (cp.amount || 0), 0);
    const totalReceived = cps.reduce((sum, cp) => sum + (cp.paidAmount || 0), 0);
    const pendingAmount = Math.max(0, totalBilled - totalReceived);

    // Multi-source lead customer derivation (ensures customer snapshot is never blank)
    const leadCust = (op.customer && op.customer.name && op.customer.name.trim())
      ? op.customer
      : (op.customers && op.customers.length > 0 && op.customers[0]?.name && op.customers[0].name.trim() ? op.customers[0] : null);

    const linkedBooking = (op.booking as any) || (op.bookings && (op.bookings as any)[0]) || null;
    const primaryTraveller = linkedBooking?.primaryTraveller;
    const usr = linkedBooking?.user;
    const bkgDetails = linkedBooking?.travellersDetails || [];

    const derivedName = (leadCust?.name && leadCust.name.trim())
      || (primaryTraveller?.firstName ? `${primaryTraveller.firstName} ${primaryTraveller.lastName || ''}`.trim() : '')
      || (usr?.firstName ? `${usr.firstName} ${usr.lastName || ''}`.trim() : '')
      || (bkgDetails[0]?.name ? bkgDetails[0].name.trim() : '')
      || '';

    const derivedEmail = leadCust?.email || primaryTraveller?.email || usr?.email || '';
    const derivedPhone = leadCust?.phone || primaryTraveller?.phone || usr?.phone || '';

    const normalizedCustomer = {
      ...(op.customer || {}),
      name: derivedName || (op.customer?.name || ''),
      email: derivedEmail,
      phone: derivedPhone,
    };

    // If op.customers is empty or first entry lacks name, backfill it
    const normalizedCustomers = (op.customers && op.customers.length > 0)
      ? op.customers.map((c, i) => i === 0 && (!c.name || !c.name.trim()) && derivedName ? { ...c, name: derivedName, email: derivedEmail, phone: derivedPhone } : c)
      : (derivedName ? [normalizedCustomer] : []);

    // Use stored sellingPrice if no CPs exist (new ops), otherwise use live CP total as billing
    const effectiveSelling = totalBilled > 0 ? totalBilled : (op.sellingPrice || 0);
    const vendorCost = op.totalVendorCost || 0;
    const extraCosts = (op.visaCost || 0) + (op.insuranceCost || 0) + (op.miscTotal || 0);
    const totalCost = vendorCost + extraCosts;
    const grossProfit = effectiveSelling - totalCost;
    const profitPercentage = effectiveSelling > 0 ? Math.round((grossProfit / effectiveSelling) * 100) : 0;

    // Extract transport PNRs & active travel flags
    const opEndedOrCancelled = op.status === 'completed' || op.status === 'cancelled';
    const opTravelActive =
      !opEndedOrCancelled &&
      (op.status === 'in-progress' ||
        Boolean(op.travelDates?.end && new Date(op.travelDates.end).getTime() >= todayIstMidnightUtc.getTime()) ||
        Boolean(op.travelDates?.start && new Date(op.travelDates.start).getTime() >= todayIstMidnightUtc.getTime()));

    const opTransports = transportsByOp.get(String(op._id)) || [];
    const pnrMap = new Map<string, any>();
    for (const tr of opTransports) {
      const leg0 = Array.isArray(tr.legs) && tr.legs[0] ? tr.legs[0] : {};
      const baseAirline = tr.airline || leg0.airline || '';
      const baseFlightNo = tr.flightNumber || leg0.flightNumber || '';
      const baseDate = leg0.date || tr.serviceDate || op.travelDates?.start;
      const candidates: { code: string; date?: any; airline?: string; flightNumber?: string; from?: string; to?: string }[] = [];

      const pushCode = (raw: unknown, meta: { date?: any; airline?: string; flightNumber?: string; from?: string; to?: string }) => {
        const code = String(raw || '').trim();
        if (!code || code === '—' || code === '-' || code === op.operationId) return;
        candidates.push({ code, ...meta });
      };

      pushCode(tr.pnr, { date: baseDate, airline: baseAirline, flightNumber: baseFlightNo, from: leg0.from, to: leg0.to });
      pushCode((tr.details as any)?.pnr, { date: baseDate, airline: baseAirline, flightNumber: baseFlightNo, from: leg0.from, to: leg0.to });
      if (Array.isArray(tr.legs)) {
        for (const lg of tr.legs) {
          pushCode(lg?.pnr, {
            date: lg?.date || baseDate,
            airline: lg?.airline || baseAirline,
            flightNumber: lg?.flightNumber || baseFlightNo,
            from: lg?.from,
            to: lg?.to,
          });
        }
      }
      if (candidates.length === 0 && ['flight', 'train', 'bus', 'ferry', 'cruise'].includes(String(tr.type || '').toLowerCase())) {
        pushCode(tr.referenceCode, { date: baseDate, airline: baseAirline, flightNumber: baseFlightNo, from: leg0.from, to: leg0.to });
      }

      for (const c of candidates) {
        const key = c.code.toUpperCase();
        const itemDateMs = c.date ? new Date(c.date).getTime() : NaN;
        const itemDateActive = !isNaN(itemDateMs) ? itemDateMs >= todayIstMidnightUtc.getTime() : opTravelActive;
        const isActiveTravel = !opEndedOrCancelled && (itemDateActive || opTravelActive);
        if (!pnrMap.has(key)) {
          pnrMap.set(key, {
            pnr: c.code,
            type: tr.type || 'flight',
            airline: c.airline || '',
            flightNumber: c.flightNumber || '',
            from: c.from || '',
            to: c.to || '',
            date: c.date || null,
            isActiveTravel,
          });
        }
      }
    }
    const pnrs = Array.from(pnrMap.values());

    return {
      ...op.toObject(),
      customer: normalizedCustomer,
      customers: normalizedCustomers,
      pendingPayment: pendingAmount,
      totalReceived,
      effectiveSelling,   // live total billed to customer
      grossProfit,
      profitPercentage,
      pnrs,
      hasActivePnr: pnrs.some((p) => p.isActiveTravel),
    };
  }));

  res.status(200).json({
    status: 'success',
    results: opsWithLiveData.length,
    total,
    page,
    pages: Math.ceil(total / limit),
    alertCounts: {
      ongoing: ongoingCount,
      activePnr: activePnrCount,
      next2Days: next2DaysCount,
      next7Days: next7DaysCount,
      next15Days: next15DaysCount,
      next30Days: next30DaysCount,
      allUpcoming: allUpcomingCount,
    },
    data: opsWithLiveData,
  });
});

export const getOperationById = asyncHandler(async (req: Request, res: Response) => {
  const operation = await Operation.findById(req.params.id).populate({
    path: 'bookings',
    select: 'bookingId user brand totalAmount paidAmount paymentStatus paymentHistory travellersDetails primaryTraveller travellers dateChangeHistory package selectedHotelOptions hotelUpgradeTotal taxInvoice cancellationRequest',
    populate: [
      { path: 'package', select: 'name slug isCustom description itinerary inclusions exclusions priceUnit adultCount childCount isInternational visaIncluded flightsIncluded trainsIncluded hideTrainInfo mergeHotelAndActivity flightPrice landCost hotelPrice activityPrice transferPrice activityAndTransportPrice extraMealsIncluded extraMealsCount extraMealsPrice visaPrice trainPrice cruiseIncluded cruisePrice flights stays cancellationConfig' }
    ]
  }).populate({
    path: 'booking',
    select: 'bookingId user brand totalAmount paidAmount paymentStatus paymentHistory travellersDetails primaryTraveller travellers dateChangeHistory package selectedHotelOptions hotelUpgradeTotal taxInvoice cancellationRequest',
    populate: [
      { path: 'package', select: 'name slug isCustom description itinerary inclusions exclusions priceUnit adultCount childCount isInternational visaIncluded flightsIncluded trainsIncluded hideTrainInfo mergeHotelAndActivity flightPrice landCost hotelPrice activityPrice transferPrice activityAndTransportPrice extraMealsIncluded extraMealsCount extraMealsPrice visaPrice trainPrice cruiseIncluded cruisePrice flights stays cancellationConfig' }
    ]
  }).populate('package', 'name slug isCustom description itinerary inclusions exclusions priceUnit isInternational visaIncluded flightsIncluded trainsIncluded hideTrainInfo mergeHotelAndActivity flightPrice landCost hotelPrice activityPrice transferPrice activityAndTransportPrice extraMealsIncluded extraMealsCount extraMealsPrice visaPrice trainPrice cruiseIncluded cruisePrice flights stays').populate('assignedTo', 'firstName lastName email').populate('salesperson', 'firstName lastName email');
  if (!operation) throw new AppError('Operation not found', 404);
  const opsAssigneeId = (operation.assignedTo as any)?._id?.toString() || operation.assignedTo?.toString();
  const opSalespersonId = (operation.salesperson as any)?._id?.toString() || operation.salesperson?.toString();
  if ((req.user!.role === 'staff' || req.user!.role === 'ops-staff') && opsAssigneeId !== req.user!._id.toString()) {
    throw new AppError('Access denied', 403);
  }
  if (req.user!.role === 'sales-staff' && opSalespersonId !== req.user!._id.toString()) {
    throw new AppError('Access denied', 403);
  }

  const [transports, accommodations, activities, vendorPayments, customerPayments] = await Promise.all([
    OperationTransport.find({ operation: operation._id }).sort({ 'legs.0.date': 1, createdAt: 1 }),
    OperationAccommodation.find({ operation: operation._id }).sort({ checkIn: 1, createdAt: 1 }),
    OperationActivity.find({ operation: operation._id }).sort({ date: 1, createdAt: 1 }),
    VendorPayment.find({ operation: operation._id }).sort({ dueDate: 1 }),
    CustomerPayment.find({ operation: operation._id }).sort({ dueDate: 1 }).populate('booking', 'bookingId primaryTraveller'),
  ]);

  // Calculate live financial totals from actual active CustomerPayments (same as getOperations list does)
  const activeCustomerPayments = customerPayments.filter((cp) => cp.status !== 'cancelled');
  const totalBilled = activeCustomerPayments.reduce((sum, cp) => sum + (cp.amount || 0), 0);
  const totalReceived = activeCustomerPayments.reduce((sum, cp) => sum + (cp.paidAmount || 0), 0);
  const pendingPayment = Math.max(0, totalBilled - totalReceived);
  const effectiveSelling = totalBilled > 0 ? totalBilled : (operation.sellingPrice || 0);
  const vendorCost = operation.totalVendorCost || 0;
  const extraCosts = (operation.visaCost || 0) + (operation.insuranceCost || 0) + (operation.miscTotal || 0);
  const totalCost = vendorCost + extraCosts;
  const grossProfit = effectiveSelling - totalCost;
  const profitPercentage = effectiveSelling > 0 ? Math.round((grossProfit / effectiveSelling) * 100) : 0;

  // Multi-source lead customer derivation (ensures customer snapshot is never blank)
  const leadCust = (operation.customer && operation.customer.name && operation.customer.name.trim())
    ? operation.customer
    : (operation.customers && operation.customers.length > 0 && operation.customers[0]?.name ? operation.customers[0] : null);

  const linkedBooking = (operation.booking as any) || (operation.bookings && (operation.bookings as any)[0]) || null;
  const primaryTraveller = linkedBooking?.primaryTraveller;
  const bookingTravellers = linkedBooking?.travellers;
  const bkgDetails = linkedBooking?.travellersDetails || [];

  const derivedName = leadCust?.name
    || (primaryTraveller?.firstName ? `${primaryTraveller.firstName} ${primaryTraveller.lastName || ''}`.trim() : '')
    || (bkgDetails[0]?.name)
    || '';

  const derivedAdults = leadCust?.adults
    ?? bookingTravellers?.adults
    ?? (bkgDetails.filter((t: any) => t.type === 'adult').length || undefined)
    ?? (operation.package as any)?.adultCount
    ?? (linkedBooking?.package as any)?.adultCount;

  const derivedChildren = leadCust?.children
    ?? bookingTravellers?.children
    ?? (bkgDetails.filter((t: any) => t.type === 'child').length || undefined)
    ?? (operation.package as any)?.childCount
    ?? (linkedBooking?.package as any)?.childCount;

  const derivedPax = leadCust?.pax
    ?? ((derivedAdults !== undefined || derivedChildren !== undefined) ? ((derivedAdults || 0) + (derivedChildren || 0)) : undefined)
    ?? (bookingTravellers ? (bookingTravellers.adults || 0) + (bookingTravellers.children || 0) : undefined)
    ?? (bkgDetails.length > 0 ? bkgDetails.length : undefined)
    ?? 1;

  const normalizedCustomer = {
    ...(operation.customer || {}),
    name: (operation.customer && operation.customer.name) ? operation.customer.name : derivedName,
    email: (operation.customer && operation.customer.email) ? operation.customer.email : (leadCust?.email || primaryTraveller?.email || ''),
    phone: (operation.customer && operation.customer.phone) ? operation.customer.phone : (leadCust?.phone || primaryTraveller?.phone || ''),
    pax: (operation.customer && operation.customer.pax && operation.customer.name) ? operation.customer.pax : derivedPax,
    adults: (operation.customer && operation.customer.adults !== undefined) ? operation.customer.adults : derivedAdults,
    children: (operation.customer && operation.customer.children !== undefined) ? operation.customer.children : derivedChildren,
  };

  const operationWithLiveData = {
    ...operation.toObject(),
    customer: normalizedCustomer,
    effectiveSelling,
    totalReceived,
    pendingPayment,
    grossProfit,
    profitPercentage,
  };

  const hydratedTransports = transports.map((tr: any) => {
    const obj = tr.toObject ? tr.toObject() : { ...tr };
    const det = obj.details || {};
    const [schedDep, schedArr] = String(det.schedule || '')
      .split(/\s*(?:→|->)\s*/)
      .map((x: string) => x.trim());
    const fallbackDep = String(det.departureTime || det.departure || det.pickupTime || schedDep || '').trim();
    const fallbackArr = String(det.arrivalTime || det.arrival || schedArr || '').trim();
    if (Array.isArray(obj.legs) && obj.legs.length > 0 && (fallbackDep || fallbackArr)) {
      obj.legs = obj.legs.map((leg: any, lIdx: number) =>
        lIdx === 0
          ? {
              ...leg,
              departureTime: leg.departureTime || fallbackDep,
              arrivalTime: leg.arrivalTime || fallbackArr,
            }
          : leg
      );
    }
    return obj;
  });

  await resolveMissingTransportLogos(hydratedTransports);

  res.status(200).json({ status: 'success', data: { operation: operationWithLiveData, transports: hydratedTransports, accommodations, activities, vendorPayments, customerPayments } });

});

export const createOperation = asyncHandler(async (req: Request, res: Response) => {
  if (req.body.assignedTo === '') req.body.assignedTo = undefined;
  if (req.body.salesperson === '') req.body.salesperson = undefined;
  await validateOperationAssignees(req.body.assignedTo, req.body.salesperson);
  const operation = await Operation.create(req.body);
  res.status(201).json({ status: 'success', data: operation });
});

export const updateOperation = asyncHandler(async (req: Request, res: Response) => {
  const operation = await Operation.findById(req.params.id);
  if (!operation) throw new AppError('Operation not found', 404);

  if (req.body.assignedTo === '' || req.body.assignedTo === null) req.body.assignedTo = undefined;
  if (req.body.salesperson === '' || req.body.salesperson === null) req.body.salesperson = undefined;
  await validateOperationAssignees(
    'assignedTo' in req.body ? req.body.assignedTo : undefined,
    'salesperson' in req.body ? req.body.salesperson : undefined
  );

  Object.assign(operation, req.body);

  if (req.body.miscCharges) {
    operation.miscTotal = (operation.miscCharges || []).reduce((s: number, c: any) => s + (c.amount || 0), 0);
  }
  if (req.body.microMeta) {
    operation.markModified('microMeta');
  }

  const extraCosts = (operation.visaCost || 0) + (operation.insuranceCost || 0) + (operation.miscTotal || 0);
  const totalCost = (operation.totalVendorCost || 0) + extraCosts;
  operation.grossProfit = (operation.sellingPrice || 0) - totalCost;
  operation.profitPercentage = operation.sellingPrice > 0
    ? Math.round((operation.grossProfit / operation.sellingPrice) * 100)
    : 0;

  await operation.save();

  const bookingIds = [...(operation.bookings || [])];
  if ((operation as any).booking && !bookingIds.includes((operation as any).booking)) {
    bookingIds.push((operation as any).booking);
  }

  // Sync status to booking if it changed
  if (req.body.status && bookingIds.length > 0) {
    let bookingStatus = 'in-progress';
    if (req.body.status === 'completed') bookingStatus = 'completed';
    else if (req.body.status === 'cancelled') bookingStatus = 'cancelled';
    else if (req.body.status === 'planning') bookingStatus = 'confirmed';
    else if (req.body.status === 'vendor-confirmed') bookingStatus = 'vendor-confirmed';
    else if (req.body.status === 'ready-to-go') bookingStatus = 'ready-to-go';
    else if (req.body.status === 'booked') bookingStatus = 'confirmed';
    
    await Booking.updateMany(
      { _id: { $in: bookingIds } },
      { bookingStatus }
    );
  }

  if (req.body.taxInvoice && bookingIds.length === 1) {
    await Booking.findByIdAndUpdate(bookingIds[0], { taxInvoice: req.body.taxInvoice });
  }

  res.status(200).json({ status: 'success', data: operation });
});

export const updateOperationDates = asyncHandler(async (req: Request, res: Response) => {
  const { start, end, reason } = req.body;
  if (!start) throw new AppError('Start travel date is required', 400);

  const parsedStart = new Date(start);
  if (isNaN(parsedStart.getTime())) throw new AppError('Invalid start travel date', 400);

  const parsedEnd = end ? new Date(end) : undefined;
  if (parsedEnd && isNaN(parsedEnd.getTime())) throw new AppError('Invalid end travel date', 400);
  if (parsedEnd && parsedEnd < parsedStart) throw new AppError('Return date cannot be earlier than start date', 400);

  const operation = await Operation.findById(req.params.id);
  if (!operation) throw new AppError('Operation not found', 404);

  const changeReason = (reason && String(reason).trim()) || 'Travel dates updated via Operations';
  const result = await updateOperationDatesAndSync({
    operation,
    newStart: parsedStart,
    explicitEnd: parsedEnd,
    reason: changeReason,
    userId: req.user?._id as any,
  });

  await logActivity({
    req,
    action: 'status_change',
    entity: 'operation',
    entityId: String(operation._id),
    entityName: operation.operationId,
    description: `Updated travel dates for ${operation.operationId} to ${parsedStart.toISOString().split('T')[0]}. Reason: ${changeReason}`,
  });

  res.status(200).json({ status: 'success', data: { travelDates: { start: result.start, end: result.end }, deltaDays: Math.round(result.deltaMs / 86400000) } });
});

export const recalculateOperation = asyncHandler(async (req: Request, res: Response) => {
  const opId = req.params.id;
  const [transports, accommodations, activities, customerPayments] = await Promise.all([
    OperationTransport.find({ operation: opId }),
    OperationAccommodation.find({ operation: opId }),
    OperationActivity.find({ operation: opId }),
    CustomerPayment.find({ operation: opId }),
  ]);

  // 1. Calculate Total Vendor Cost across all services
  const totalVendorCost =
    transports.reduce((s, t) => s + (t.vendorCost || 0), 0) +
    accommodations.reduce((s, a) => s + (a.vendorCost || 0), 0) +
    activities.reduce((s, a) => {
      const actBase = a.vendorCost || 0;
      const transferCost = (a.transfers || []).reduce((ts: number, tr: any) => ts + (tr.hasPricing ? (tr.vendorCost || 0) : 0), 0);
      return s + actBase + transferCost;
    }, 0);

  // 2. Calculate Line-Item Selling Price (if configured in service tabs)
  const totalLineItemSelling =
    transports.reduce((s, t) => s + (t.sellingPrice || 0), 0) +
    accommodations.reduce((s, a) => s + (a.sellingPrice || 0), 0) +
    activities.reduce((s, a) => {
      const actBase = a.sellingPrice || 0;
      const transferSelling = (a.transfers || []).reduce((ts: number, tr: any) => ts + (tr.hasPricing ? (tr.sellingPrice || 0) : 0), 0);
      return s + actBase + transferSelling;
    }, 0);

  // 3. Recalculate and normalize CustomerPayment statuses and totals
  let totalCustomerBilled = 0;
  let totalCustomerReceived = 0;

  for (const cp of customerPayments) {
    if (cp.status === 'cancelled') continue;
    totalCustomerBilled += (cp.amount || 0);
    totalCustomerReceived += (cp.paidAmount || 0);

    // Ensure status is strictly consistent with paidAmount vs amount
    let expectedStatus = cp.status;
    if (cp.amount > 0 && cp.paidAmount >= cp.amount) {
      expectedStatus = 'paid';
    } else if (cp.paidAmount > 0 && cp.paidAmount < cp.amount) {
      expectedStatus = 'partial';
    } else if (cp.dueDate && new Date(cp.dueDate).getTime() < Date.now() && (cp.paidAmount || 0) < cp.amount) {
      expectedStatus = 'overdue';
    } else {
      expectedStatus = 'upcoming';
    }

    if (cp.status !== expectedStatus) {
      cp.status = expectedStatus;
      await cp.save();
    }
  }

  const operation = await Operation.findById(opId);
  if (!operation) throw new AppError('Operation not found', 404);

  // 4. Resolve Target Selling Price
  // Fetch linked booking and package to inspect pricing configuration and person quantity
  const linkedBooking = operation.booking 
    ? await Booking.findById(operation.booking).populate('package') 
    : (operation.bookings?.length ? await Booking.findById(operation.bookings[0]).populate('package') : null);
  const pkg: any = (linkedBooking?.package as any) || (operation.package ? await Package.findById(operation.package) : null);

  const totalAdults = operation.customers?.reduce((s: number, c: any) => s + (c.adults || c.pax || 1), 0) 
    || (operation as any).customer?.adults || (operation as any).customer?.pax || 1;
  const totalChildren = operation.customers?.reduce((s: number, c: any) => s + (c.children || 0), 0) 
    || (operation as any).customer?.children || 0;
  const paxCount = Math.max(1, totalAdults + totalChildren);

  const priceUnit = ((operation as any).priceUnit || pkg?.priceUnit || 'person').toLowerCase();
  const matchedDeparture = (operation.departureId && pkg?.isGroupTour && Array.isArray(pkg?.departures))
    ? pkg.departures.find((d: any) => String(d._id) === String(operation.departureId))
    : null;
  const effectivePkgPrice = (matchedDeparture && matchedDeparture.price > 0)
    ? matchedDeparture.price
    : (pkg?.price || 0);

  let unitMultiplier = 1;
  if (priceUnit === 'couple') {
    unitMultiplier = Math.max(1, Math.ceil(paxCount / 2));
  } else if (priceUnit === 'group' || priceUnit === 'family') {
    unitMultiplier = 1;
  } else {
    unitMultiplier = Math.max(1, paxCount);
  }

  // Detect payment milestone installments by category
  const isFlightPayment = (p: any) => p.category === 'flight' || ((!p.category || p.category === 'all') && ((p.milestone || '').toLowerCase().includes('flight') || (p.milestone || '').toLowerCase().includes('train') || (p.milestone || '').toLowerCase().includes('bus') || (p.milestone || '').toLowerCase().includes('ferry') || (p.milestone || '').toLowerCase().includes('cruise')));
  const isHotelPayment = (p: any) => p.category === 'hotel' || ((!p.category || p.category === 'all') && (p.milestone || '').toLowerCase().includes('hotel'));
  const isLandPayment = (p: any) => p.category === 'land' || ((!p.category || p.category === 'all') && (p.milestone || '').toLowerCase().includes('land'));
  const isVisaPayment = (p: any) => p.category === 'visa' || ((!p.category || p.category === 'all') && (p.milestone || '').toLowerCase().includes('visa'));
  const isInsurancePayment = (p: any) => p.category === 'insurance' || ((!p.category || p.category === 'all') && (p.milestone || '').toLowerCase().includes('insurance'));
  const isMiscPayment = (p: any) => p.category === 'misc' || ((!p.category || p.category === 'all') && (p.milestone || '').toLowerCase().includes('misc'));

  const flightMilestonesTotal = customerPayments.filter(isFlightPayment).reduce((s, p) => s + (p.amount || 0), 0);
  const hotelMilestonesTotal = customerPayments.filter(isHotelPayment).reduce((s, p) => s + (p.amount || 0), 0);
  const landMilestonesTotal = customerPayments.filter(isLandPayment).reduce((s, p) => s + (p.amount || 0), 0);
  const visaMilestonesTotal = customerPayments.filter(isVisaPayment).reduce((s, p) => s + (p.amount || 0), 0);
  const generalMilestonesTotal = customerPayments
    .filter(p => !isFlightPayment(p) && !isHotelPayment(p) && !isLandPayment(p) && !isVisaPayment(p) && !isInsurancePayment(p) && !isMiscPayment(p))
    .reduce((s, p) => s + (p.amount || 0), 0);

  // Calculate component selling prices based on line items, customPricing overrides, package rates, or payment installments
  const isBundleUnit = priceUnit === 'group' || priceUnit === 'family';
  const compMultiplier = isBundleUnit ? 1 : unitMultiplier;

  const transportSelling = transports.reduce((s, t) => s + (t.sellingPrice || 0), 0);
  const pkgTransportUnit =
    (pkg?.flightPrice || 0) +
    (pkg?.trainsIncluded ? (pkg?.trainPrice || 0) : 0) +
    (pkg?.cruiseIncluded ? (pkg?.cruisePrice || 0) : 0);
  const customFlightRaw = (operation as any).customPricing?.flightPrice;
  const isFlightManualOverride = Boolean((operation as any).customPricing?.flightManualOverride);
  const customOrPkgFlight = customFlightRaw !== undefined
    ? Math.round((customFlightRaw || 0) * compMultiplier)
    : (pkgTransportUnit * unitMultiplier);
  // Customer Flight/Train Charge comes from customer quotes/payments/itemized transports — never let transport vendor entries undercut billed flight charges
  const baseFlight = Math.max(customOrPkgFlight, transportSelling);
  let computedFlight = isFlightManualOverride
    ? customOrPkgFlight
    : Math.max(baseFlight, flightMilestonesTotal);

  const hotelSelling = accommodations.reduce((s, a) => s + (a.sellingPrice || 0), 0);
  const baseHotel = hotelSelling > 0
    ? hotelSelling
    : ((operation as any).customPricing?.hotelPrice !== undefined
        ? Math.round(((operation as any).customPricing.hotelPrice || 0) * compMultiplier)
        : ((pkg?.hotelPrice || 0) * unitMultiplier));
  let computedHotel = Math.max(baseHotel, hotelMilestonesTotal);

  const actSelling = activities.reduce((s, a) => s + (a.sellingPrice || 0) + (a.transfers || []).reduce((ts: number, tr: any) => ts + (tr.hasPricing ? (tr.sellingPrice || 0) : 0), 0), 0);
  const rawLand = (pkg?.landCost || 0) + (pkg?.activityAndTransportPrice || 0);
  let baseLand = actSelling > 0
    ? actSelling
    : ((operation as any).customPricing?.landPrice !== undefined
        ? Math.round(((operation as any).customPricing.landPrice || 0) * compMultiplier)
        : (rawLand > 0 ? rawLand * unitMultiplier : 0));
  let computedLand = Math.max(baseLand, landMilestonesTotal);

  const baseVisa = (operation as any).customPricing?.visaPrice !== undefined
    ? Math.round(((operation as any).customPricing.visaPrice || 0) * compMultiplier)
    : ((pkg?.visaPrice || 0) * unitMultiplier);
  const computedVisa = Math.max(baseVisa, visaMilestonesTotal);

  // Check if Hotel and Land are merged in the package or handled by a combined "Land & Stay" / "Stay & Activities" milestone
  const hasMergedHotelLandMilestone = customerPayments.some((p: any) => {
    const m = (p.milestone || '').toLowerCase();
    return (m.includes('land') && (m.includes('stay') || m.includes('hotel'))) ||
           (m.includes('stay') && m.includes('activit'));
  });
  const isHotelLandMerged = Boolean((pkg?.mergeHotelAndActivity && (hotelSelling === 0 || actSelling === 0)) || hasMergedHotelLandMilestone);

  const pkgTotalAvailable = effectivePkgPrice ? effectivePkgPrice * unitMultiplier : 0;
  const availableForHotelAndLand = effectivePkgPrice
    ? Math.max(0, pkgTotalAvailable - computedFlight - computedVisa)
    : 0;

  if (isHotelLandMerged) {
    // Hotel and Land are bundled together into a single component (e.g. "Land & Stay")
    const mergedMilestones = hotelMilestonesTotal + landMilestonesTotal;
    let mergedBase = Math.max(baseHotel, baseLand);
    // Avoid double-counting visaPrice if customPricing.landPrice/pkg.landCost bundled visa inside land
    if (hotelSelling === 0 && actSelling === 0 && effectivePkgPrice && mergedBase > availableForHotelAndLand && mergedMilestones <= availableForHotelAndLand) {
      mergedBase = availableForHotelAndLand;
    }
    const finalMerged = Math.max(mergedMilestones, mergedBase);
    computedHotel = 0;
    computedLand = finalMerged;
  } else if (hotelSelling === 0 && actSelling === 0 && effectivePkgPrice) {
    // If Hotel and Land are not explicitly itemized in ops and exceed the remaining package price, reconcile to avoid duplicate counting
    if (computedHotel + computedLand > availableForHotelAndLand) {
      if (landMilestonesTotal > 0 && hotelMilestonesTotal === 0) {
        computedHotel = Math.max(0, availableForHotelAndLand - computedLand);
      } else if (hotelMilestonesTotal > 0 && landMilestonesTotal === 0) {
        computedLand = Math.max(0, availableForHotelAndLand - computedHotel);
      } else {
        computedLand = Math.max(0, availableForHotelAndLand - computedHotel);
      }
    }
  }

  const computedInsurance = (operation as any).customPricing?.insurancePrice ?? operation.insuranceCost ?? 0;
  const miscChargesSum = ((operation as any).miscCharges || []).reduce((s: number, c: any) => s + (c.amount || 0), 0);
  const computedMisc = operation.miscTotal || miscChargesSum;

  const isMicroOp = (operation as any).operationCategory === 'micro';
  const microTypes: string[] = Array.isArray((operation as any).microServiceTypes) ? (operation as any).microServiceTypes : [];
  const hasHotelOrLandMilestones = hotelMilestonesTotal > 0 || landMilestonesTotal > 0;
  const pkgHasNonTransportIncluded = Boolean(pkg && (pkg.hotelsIncluded || pkg.transfersIncluded || pkg.activitiesIncluded));
  const microHasNonTransport = microTypes.some((t) => ['hotel', 'activity', 'visa', 'insurance', 'other'].includes(t));
  const isTransportOnlyOp =
    transports.length > 0 &&
    accommodations.length === 0 &&
    activities.length === 0 &&
    ((operation as any).customPricing?.hotelPrice ?? 0) === 0 &&
    ((operation as any).customPricing?.landPrice ?? 0) === 0 &&
    ((pkg?.hotelPrice || 0) === 0) &&
    rawLand === 0 &&
    !hasHotelOrLandMilestones &&
    (!isMicroOp ? !pkgHasNonTransportIncluded : !microHasNonTransport);

  if (!isFlightManualOverride && isTransportOnlyOp) {
    const refSelling = Math.max(totalCustomerBilled, operation.sellingPrice || 0);
    if (refSelling > 0) {
      computedFlight = Math.max(computedFlight, Math.max(0, refSelling - computedVisa - computedInsurance - computedMisc));
    }
    computedHotel = 0;
    computedLand = 0;
  }

  const cpObj = (operation as any).customPricing || {};
  const hasExplicitComponentRatesOrItems =
    transportSelling > 0 ||
    hotelSelling > 0 ||
    actSelling > 0 ||
    cpObj.flightPrice !== undefined ||
    cpObj.hotelPrice !== undefined ||
    cpObj.landPrice !== undefined;

  let computedPackageRemaining = 0;
  if (computedHotel === 0 && computedLand === 0 && effectivePkgPrice) {
    const rawRem = Math.max(0, effectivePkgPrice - (pkg?.flightPrice || 0) - (pkg?.visaPrice || 0));
    computedPackageRemaining = rawRem * unitMultiplier;
  } else if (!hasExplicitComponentRatesOrItems && pkgTotalAvailable > 0) {
    // Keep bundle package total intact even when installments are split across categorized ('flight'/'land')
    // and general ('all') payment cards so saving unrelated sections never drops package value or deletes balances.
    const categorizedSum = computedFlight + computedHotel + computedLand + computedVisa;
    computedPackageRemaining = Math.max(0, pkgTotalAvailable - categorizedSum);
  } else if (generalMilestonesTotal > 0 && computedHotel === 0 && computedLand > 0 && effectivePkgPrice) {
    const remainingCap = Math.max(0, pkgTotalAvailable - (computedFlight + computedHotel + computedLand + computedVisa));
    computedPackageRemaining = Math.min(generalMilestonesTotal, remainingCap);
  }

  const formulaSelling = computedFlight + computedHotel + computedLand + computedVisa + computedInsurance + computedMisc + computedPackageRemaining;

  const isFromSyncPricing = Boolean((req as any)._fromSyncPricing);
  const preserveCustomerTotal = Boolean((req as any)._preserveCustomerTotal);
  let newSellingPrice = preserveCustomerTotal
    ? (totalCustomerBilled > 0 ? totalCustomerBilled : (operation.sellingPrice || 0))
    : formulaSelling > 0
      ? (isFromSyncPricing
          ? Math.max(formulaSelling, totalCustomerReceived)
          : Math.max(formulaSelling, totalCustomerBilled))
      : (totalCustomerBilled > 0 ? totalCustomerBilled : (operation.sellingPrice || 0));

  // Sync CustomerPayment schedule ONLY when explicitly triggered by pricing/pax sync (syncOperationPricing),
  // never manufacture phantom "Balance Due" cards during regular saves or non-billable passenger additions.
  if (isFromSyncPricing && newSellingPrice > 0 && Math.abs(newSellingPrice - totalCustomerBilled) > 0.01) {
    const diff = newSellingPrice - totalCustomerBilled;
    if (diff > 0) {
      // Find an existing upcoming/pending installment to absorb the increase
      const unpaid = customerPayments.find(cp => (cp.paidAmount || 0) === 0 && cp.status !== 'paid');
      if (unpaid) {
        unpaid.amount = (unpaid.amount || 0) + diff;
        await unpaid.save();
        totalCustomerBilled += diff;
      } else {
        const newCp = await CustomerPayment.create({
          operation: operation._id,
          booking: operation.bookings?.[0] || operation.booking,
          milestone: 'Balance Due (Pricing / Pax Adjustment)',
          category: 'all',
          amount: diff,
          paidAmount: 0,
          status: 'upcoming',
          dueDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        });
        customerPayments.push(newCp);
        totalCustomerBilled += diff;
      }
    } else if (diff < 0) {
      let toReduce = Math.abs(diff);
      for (const cp of [...customerPayments].reverse()) {
        if (toReduce <= 0) break;
        if ((cp.paidAmount || 0) === 0 && cp.status !== 'paid') {
          if (cp.amount <= toReduce) {
            toReduce -= cp.amount;
            totalCustomerBilled -= cp.amount;
            await CustomerPayment.findByIdAndDelete(cp._id);
            const idxToRemove = customerPayments.findIndex(item => String(item._id) === String(cp._id));
            if (idxToRemove !== -1) customerPayments.splice(idxToRemove, 1);
          } else {
            cp.amount -= toReduce;
            totalCustomerBilled -= toReduce;
            toReduce = 0;
            await cp.save();
          }
        }
      }
    }
  }

  // 5. Update and save Operation
  operation.totalVendorCost = totalVendorCost;
  operation.sellingPrice = newSellingPrice;
  // Include visa cost + insurance cost + misc charges in profit calculation
  const visaCost = (operation as any).visaCost || 0;
  const insuranceCost = (operation as any).insuranceCost || 0;
  const miscTotal = ((operation as any).miscCharges || []).reduce((s: number, c: any) => s + (c.amount || 0), 0);
  operation.miscTotal = miscTotal;
  const totalCostIncludingExtras = totalVendorCost + visaCost + insuranceCost + miscTotal;
  operation.grossProfit = newSellingPrice - totalCostIncludingExtras;
  operation.profitPercentage = newSellingPrice > 0
    ? Math.round(((newSellingPrice - totalCostIncludingExtras) / newSellingPrice) * 100)
    : 0;

  await operation.save();

  // 6. Synchronize Linked Bookings
  const allBookingIds = [...(operation.bookings || [])];
  if ((operation as any).booking && !allBookingIds.some(id => String(id) === String((operation as any).booking))) {
    allBookingIds.push((operation as any).booking);
  }

  if (allBookingIds.length > 0) {
    for (const bId of allBookingIds) {
      const bPayments = customerPayments.filter(cp => cp.booking && String(cp.booking) === String(bId));
      let bTotal = 0;
      let bPaid = 0;

      if (bPayments.length > 0) {
        bTotal = bPayments.reduce((s, cp) => s + (cp.amount || 0), 0);
        bPaid = bPayments.reduce((s, cp) => s + (cp.paidAmount || 0), 0);
      } else if (allBookingIds.length === 1) {
        bTotal = totalCustomerBilled > 0 ? totalCustomerBilled : newSellingPrice;
        bPaid = totalCustomerReceived;
      }

      let bStatus: 'pending' | 'partial' | 'paid' = 'pending';
      if (bTotal > 0 && bPaid >= bTotal) {
        bStatus = 'paid';
      } else if (bPaid > 0) {
        bStatus = 'partial';
      }

      const updateFields: any = { paymentStatus: bStatus };
      if (bTotal > 0) updateFields.totalAmount = bTotal;
      if (bPaid >= 0) updateFields.paidAmount = bPaid;

      await Booking.findByIdAndUpdate(bId, { $set: updateFields });
    }
  }

  // 7. Return with live data fields attached
  const pendingPayment = Math.max(0, newSellingPrice - totalCustomerReceived);
  const operationWithLiveData = {
    ...operation.toObject(),
    effectiveSelling: newSellingPrice,
    totalReceived: totalCustomerReceived,
    pendingPayment,
    grossProfit: operation.grossProfit,
    profitPercentage: operation.profitPercentage,
  };

  res.status(200).json({ status: 'success', message: 'Pricing and payments recalculated successfully', data: operationWithLiveData });
});

export const syncOperationPricing = asyncHandler(async (req: Request, res: Response) => {
  const opId = req.params.id;
  const operation = await Operation.findById(opId);
  if (!operation) throw new AppError('Operation not found', 404);

  const { priceUnit, adults, children, pax, customPricing, component, price } = req.body;

  if (priceUnit && ['person', 'couple', 'group', 'family'].includes(priceUnit)) {
    (operation as any).priceUnit = priceUnit;
  }

  // Handle single component update if passed (Admin UI sends the total component charge across all pax)
  if (component && price !== undefined) {
    (operation as any).customPricing = (operation as any).customPricing || {};
    const numPrice = Number(price);

    const linkedPkg: any = operation.package ? await Package.findById(operation.package).select('priceUnit').lean() : null;
    const effectiveUnit = String(priceUnit || (operation as any).priceUnit || linkedPkg?.priceUnit || 'person').toLowerCase();
    const effectiveAdults = adults !== undefined
      ? Math.max(1, Number(adults))
      : (operation.customers?.reduce((s: number, c: any) => s + (c.adults || c.pax || 1), 0) || (operation as any).customer?.adults || (operation as any).customer?.pax || 1);
    const effectiveChildren = children !== undefined
      ? Math.max(0, Number(children))
      : (operation.customers?.reduce((s: number, c: any) => s + (c.children || 0), 0) || (operation as any).customer?.children || 0);
    const effectivePax = Math.max(1, effectiveAdults + effectiveChildren);
    const effectiveMultiplier =
      effectiveUnit === 'group' || effectiveUnit === 'family'
        ? 1
        : effectiveUnit === 'couple'
        ? Math.max(1, Math.ceil(effectivePax / 2))
        : effectivePax;
    const perUnitPrice = effectiveMultiplier > 1 ? numPrice / effectiveMultiplier : numPrice;

    if (component === 'hotel') (operation as any).customPricing.hotelPrice = perUnitPrice;
    else if (component === 'flight') {
      (operation as any).customPricing.flightPrice = perUnitPrice;
      (operation as any).customPricing.flightManualOverride = true;
    }
    else if (component === 'land') (operation as any).customPricing.landPrice = perUnitPrice;
    else if (component === 'visa') (operation as any).customPricing.visaPrice = perUnitPrice;
    else if (component === 'insurance') (operation as any).customPricing.insurancePrice = numPrice;
    operation.markModified('customPricing');
  }

  // Handle full customPricing object if passed
  if (customPricing) {
    (operation as any).customPricing = {
      ...((operation as any).customPricing || {}),
      ...customPricing,
      ...(customPricing.flightPrice !== undefined ? { flightManualOverride: true } : {}),
    };
  }

  // Update pax counts if passed
  if (adults !== undefined || children !== undefined || pax !== undefined) {
    const newAdults = adults !== undefined ? Math.max(1, Number(adults)) : (operation.customers?.[0]?.adults || (operation as any).customer?.adults || 1);
    const newChildren = children !== undefined ? Math.max(0, Number(children)) : (operation.customers?.[0]?.children || (operation as any).customer?.children || 0);
    const newPax = pax !== undefined ? Math.max(1, Number(pax)) : (newAdults + newChildren);

    if (operation.customers && operation.customers.length > 0) {
      operation.customers[0].adults = newAdults;
      operation.customers[0].children = newChildren;
      operation.customers[0].pax = newPax;
      operation.markModified('customers');
    }
    if ((operation as any).customer) {
      (operation as any).customer.adults = newAdults;
      (operation as any).customer.children = newChildren;
      (operation as any).customer.pax = newPax;
      operation.markModified('customer');
    }

    // Sync to linked booking travellers
    const bookingId = operation.bookings?.[0] || operation.booking;
    if (bookingId) {
      await Booking.findByIdAndUpdate(bookingId, {
        $set: {
          'travellers.adults': newAdults,
          'travellers.children': newChildren,
        }
      });
    }
  }

  await operation.save();

  // Forward to recalculate
  req.params.id = opId;
  (req as any)._fromSyncPricing = true;
  return (recalculateOperation as any)(req, res);
});

export const deleteOperation = asyncHandler(async (req: Request, res: Response) => {
  if (req.user?.role !== 'admin') {
    throw new AppError('Only administrators can delete operations', 403);
  }
  
  const { reason } = req.body;
  if (!reason) {
    throw new AppError('Please provide a reason for deleting this operation.', 400);
  }

  const opId = req.params.id;
  const operation = await Operation.findById(opId);
  
  if (!operation) {
    throw new AppError('Operation not found', 404);
  }

  await logActivity({
    req,
    action: 'delete',
    entity: 'operation',
    entityId: String(opId),
    entityName: operation.operationId,
    description: `Deleted Post-Sales Operation ${operation.operationId}. Reason: ${reason}`
  });

  // Delete associated records
  await Promise.all([
    OperationTransport.deleteMany({ operation: opId }),
    OperationAccommodation.deleteMany({ operation: opId }),
    OperationActivity.deleteMany({ operation: opId }),
    VendorPayment.deleteMany({ operation: opId }),
    CustomerPayment.deleteMany({ operation: opId })
  ]);

  await Operation.findByIdAndDelete(opId);
  res.status(200).json({ status: 'success', message: 'Operation deleted successfully' });
});

// ─── GROUP / UNGROUP SERVICES ───
export const groupServices = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const { type, itemIds } = req.body; 

  if (!Array.isArray(itemIds) || itemIds.length < 2) {
    throw new AppError('At least 2 items required for grouping', 400);
  }

  const groupId = new mongoose.Types.ObjectId().toString();

  let Model: any;
  if (type === 'transports') Model = OperationTransport;
  else if (type === 'accommodations') Model = OperationAccommodation;
  else if (type === 'activities') Model = OperationActivity;
  else throw new AppError('Invalid service type', 400);

  const masterId = itemIds[0];
  const others = itemIds.slice(1);

  // Preserve and sum existing vendorCost and sellingPrice so grouping aggregates existing costs
  const items = await Model.find({ _id: { $in: itemIds }, operation: id });
  const sumCost = items.reduce((sum: number, it: any) => sum + (it.vendorCost || 0), 0);
  const sumSelling = items.reduce((sum: number, it: any) => sum + (it.sellingPrice || 0), 0);

  await Model.updateOne(
    { _id: masterId, operation: id }, 
    { $set: { groupId, isGroupMaster: true, vendorCost: sumCost, sellingPrice: sumSelling } }
  );
  
  await Model.updateMany(
    { _id: { $in: others }, operation: id }, 
    { $set: { groupId, isGroupMaster: false, vendorCost: 0, sellingPrice: 0 } }
  );

  res.status(200).json({ status: 'success', message: 'Grouped successfully' });
});

export const ungroupServices = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const { type, groupId } = req.body;

  let Model: any;
  if (type === 'transports') Model = OperationTransport;
  else if (type === 'accommodations') Model = OperationAccommodation;
  else if (type === 'activities') Model = OperationActivity;
  else throw new AppError('Invalid service type', 400);

  await Model.updateMany(
    { groupId, operation: id },
    { $unset: { groupId: 1, isGroupMaster: 1 } }
  );

  res.status(200).json({ status: 'success', message: 'Ungrouped successfully' });
});

// ─── IMPORT FROM ITINERARY ───

export const importFromItinerary = asyncHandler(async (req: Request, res: Response) => {
  const opId = req.params.id;

  const operation = await Operation.findById(opId);
  if (!operation) throw new AppError('Operation not found', 404);

  // Resolve linked package: check operation.package, bookings, or single booking
  let packageId: any = operation.package;
  let linkedBooking: any = null;
  const BookingModel = mongoose.model('Booking');
  if (operation.bookings && operation.bookings.length > 0) {
    linkedBooking = await BookingModel.findById(operation.bookings[0]).lean();
    if (linkedBooking?.package && !packageId) packageId = linkedBooking.package;
  }
  if (!packageId && (operation as any).booking) {
    if (!linkedBooking) linkedBooking = await BookingModel.findById((operation as any).booking).lean();
    if (linkedBooking?.package) packageId = linkedBooking.package;
  }
  if (!packageId) throw new AppError('This operation has no linked package/itinerary', 400);

  // Fetch full package data
  const pkg = await Package.findById(packageId).lean() as any;
  if (!pkg) throw new AppError('Linked package not found', 404);

  // Check what already exists to avoid duplicates
  const [existingTransports, existingAccommodations, existingActivities] = await Promise.all([
    OperationTransport.countDocuments({ operation: opId }),
    OperationAccommodation.countDocuments({ operation: opId }),
    OperationActivity.countDocuments({ operation: opId }),
  ]);

  const skipped: string[] = [];
  const created = { transports: 0, accommodations: 0, activities: 0 };

  // Date math helper based on operation's start date
  const startDate = operation.travelDates?.start ? new Date(operation.travelDates.start) : null;
  const computeDate = (dayNumber: number): Date | undefined => {
    if (!startDate || !dayNumber) return undefined;
    const d = new Date(startDate);
    d.setDate(d.getDate() + (dayNumber - 1));
    return d;
  };

  const mapTransferType = (type?: string): string => {
    if (!type) return 'road';
    const t = type.toLowerCase();
    if (t.includes('intercity') || t.includes('sleeper bus') || t.includes('overnight bus') || t.includes('cabin bus') || t.includes('vip bus')) return 'bus';
    if (t.includes('bus') || t.includes('coach')) return 'road';
    if (t.includes('ferry') || t.includes('boat')) return 'ferry';
    if (t.includes('cruise')) return 'cruise';
    if (t.includes('train')) return 'train';
    if (t.includes('flight')) return 'flight';
    return 'road';
  };

  // ── TRANSPORTS: FLIGHTS, TRAINS & INTERCITY BUSES ──
  // Road / local transfers now move directly under itinerary days (activities)
  const roadTransfersByDay: Record<number, any[]> = {};

  if (existingTransports > 0) {
    skipped.push('transport');
  } else {
    const transportDocs: object[] = [];

    // From pkg.flights[] (Custom Itinerary Flights tab & Package Flights)
    const validFlights = (pkg.flights || []).filter((f: any) => f && (f.airline || f.from || f.to || f.flightNumber || f.flightNo));
    for (const flight of validFlights) {
      const flightNo = (flight.flightNumber || flight.flightNo || '').trim();
      const legNotes = [
        flight.class ? `Class: ${flight.class}` : '',
        flight.notes || '',
      ].filter(Boolean).join(' · ');

      const isTrain = flight.type === 'train' || (
        flight.type !== 'flight' && (
          (flight.airline || '').toLowerCase().includes('train') ||
          (flight.airline || '').toLowerCase().includes('rail') ||
          (flight.airline || '').toLowerCase().includes('express') ||
          (flight.notes || '').toLowerCase().includes('train') ||
          (flight.notes || '').toLowerCase().includes('rail') ||
          flightNo.toLowerCase().includes('train')
        )
      );

      const mappedType = isTrain ? 'train' : 'flight';
      const carrierName = (flight.airline || '').trim();
      const defaultTitle = isTrain
        ? (carrierName ? (carrierName.toLowerCase().includes('train') || carrierName.toLowerCase().includes('express') ? carrierName : `${carrierName} Train`) : 'Train Journey')
        : (carrierName ? `${carrierName} Flight` : (flightNo ? `Flight ${flightNo}` : 'Flight'));

      transportDocs.push({
        operation: opId,
        type: mappedType,
        title: defaultTitle,
        airline: carrierName,
        flightNumber: flightNo,
        logoUrl: flight.logoUrl || '',
        pnr: flight.pnr || '',
        vendorName: '',
        vendorContact: '',
        vendorEmail: '',
        vendorCost: 0,
        sellingPrice: 0,
        paymentStatus: 'pending',
        remarks: '',
        legs: [{
          from:          flight.from || '',
          to:            flight.to || '',
          date:          flight.date || computeDate(flight.day),
          tripDay:       flight.day ? `Day ${flight.day}` : '',
          vehicleType:   isTrain ? 'Train' : 'Flight',
          airline:       carrierName,
          flightNumber:  flightNo,
          notes:         legNotes,
          pnr:           flight.pnr || '',
          departureTime: flight.departure || '',
          arrivalTime:   flight.arrival || '',
        }],
      });
    }

    // From pkg.transfers[] — flights, trains, and intercity buses go to transports; all other road transfers go to itinerary days
    for (const transfer of (pkg.transfers || [])) {
      const tType = transfer.legs && transfer.legs.length > 0 ? (transfer.legs[0]?.transferType || transfer.transferType) : transfer.transferType;
      const mappedType = mapTransferType(tType || transfer.vehicleType);

      if (mappedType === 'flight' || mappedType === 'train' || mappedType === 'bus') {
        const defaultVehicle = mappedType === 'train' ? 'Train' : mappedType === 'bus' ? 'Intercity Bus' : 'Flight';
        const defaultTitle = mappedType === 'train' ? 'Train Journey' : mappedType === 'bus' ? 'Intercity Bus' : 'Flight';
        let legs: object[];
        if (transfer.legs && transfer.legs.length > 0) {
          legs = transfer.legs.map((leg: any) => ({
            from:        leg.from || '',
            to:          leg.to || '',
            date:        computeDate(transfer.day),
            tripDay:     transfer.day ? `Day ${transfer.day}` : '',
            vehicleType: leg.vehicleType || leg.transferType || defaultVehicle,
            notes:       leg.stops && leg.stops.length > 0 ? `Stops: ${leg.stops.join(', ')}` : '',
          }));
        } else {
          legs = [{
            from:        transfer.from || '',
            to:          transfer.to || '',
            date:        computeDate(transfer.day),
            tripDay:     transfer.day ? `Day ${transfer.day}` : '',
            vehicleType: transfer.vehicleType || transfer.transferType || defaultVehicle,
            notes:       [transfer.description || '', ...(transfer.details || []), transfer.stops?.length ? `Stops: ${transfer.stops.join(', ')}` : ''].filter(Boolean).join(' · '),
          }];
        }

        transportDocs.push({
          operation: opId,
          type:          mappedType,
          title:         transfer.title || defaultTitle,
          vendorName:    '',
          vendorContact: '',
          vendorEmail:   '',
          vendorCost:    0,
          sellingPrice:  0,
          paymentStatus: 'pending',
          remarks:       transfer.description || '',
          legs,
        });
      } else {
        // Road transfers (car, bus, coach, taxi, etc.) — map to day itinerary
        const dayNum = Number(transfer.day) || 1;
        if (!roadTransfersByDay[dayNum]) roadTransfersByDay[dayNum] = [];

        if (transfer.legs && transfer.legs.length > 0) {
          for (const leg of transfer.legs) {
            roadTransfersByDay[dayNum].push({
              title:       transfer.title || '',
              from:        leg.from || '',
              to:          leg.to || '',
              vehicleType: leg.vehicleType || leg.transferType || transfer.vehicleType || 'Car',
              notes:       leg.stops && leg.stops.length > 0 ? `Stops: ${leg.stops.join(', ')}` : (transfer.description || ''),
              hasPricing:  false,
              vendorCost:  0,
              sellingPrice: 0,
            });
          }
        } else {
          roadTransfersByDay[dayNum].push({
            title:       transfer.title || '',
            from:        transfer.from || '',
            to:          transfer.to || '',
            vehicleType: transfer.vehicleType || transfer.transferType || 'Car',
            notes:       [transfer.description || '', ...(transfer.details || []), transfer.stops?.length ? `Stops: ${transfer.stops.join(', ')}` : ''].filter(Boolean).join(' · '),
            hasPricing:  false,
            vendorCost:  0,
            sellingPrice: 0,
          });
        }
      }
    }

    if (transportDocs.length > 0) {
      await OperationTransport.insertMany(transportDocs);
      created.transports = transportDocs.length;
    }
  }

  // ── ACCOMMODATIONS: stays[] ──
  if (existingAccommodations > 0) {
    skipped.push('accommodation');
  } else {
    const accDocs: object[] = [];
    const IST_MS = 5.5 * 60 * 60 * 1000;
    const DAY_MS = 24 * 60 * 60 * 1000;
    const parseCalendarDate = (val?: unknown): Date | undefined => {
      if (!val || typeof val !== 'string') return undefined;
      const trimmed = val.trim();
      // Ignore time-only strings like "12:00 PM" or "14:00"
      if (!trimmed || (/^\d{1,2}:\d{2}/.test(trimmed) && !/\d{4}/.test(trimmed))) return undefined;
      const d = new Date(trimmed);
      return isNaN(d.getTime()) ? undefined : d;
    };
    const istDayNumber = (d: Date): number => {
      const shifted = new Date(d.getTime() + IST_MS);
      return Math.floor(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) / DAY_MS);
    };
    const addDaysToDate = (base: Date, days: number): Date => {
      const d = new Date(base);
      d.setDate(d.getDate() + days);
      return d;
    };
    const isNonHotelDayText = (txt?: string): boolean => {
      const t = String(txt || '').trim().toLowerCase();
      if (!t || /^(none|nil|na|n\/a|no stay|no hotel|no accommodation|not included|not applicable|self|-+)$/.test(t)) return true;
      const mentionsLodging = /(hotel|resort|camp|tent|villa|homestay|lodge|palace|residency|inn|suites|cottage)/.test(t);
      if (!mentionsLodging && /(overnight|enroute|en route|in transit|transit|journey|departure|return trip|onboard|train|flight|bus)/.test(t)) {
        return true;
      }
      return false;
    };
    const sortedItinerary = [...(pkg.itinerary || [])].sort((a: any, b: any) => (Number(a.day) || 0) - (Number(b.day) || 0));
    const firstHotelDayEntry = sortedItinerary.find((d: any) => Number(d.day) > 0 && !isNonHotelDayText(d.accommodation));
    const firstHotelDay = firstHotelDayEntry ? Number(firstHotelDayEntry.day) : 1;

    const findMatchingItineraryDay = (candidates: string[], minDay: number): number | undefined => {
      const cleaned = candidates
        .map((c) => c.toLowerCase().replace(/\([^)]*\)/g, '').replace(/\b(hotel|resort|similar|or similar)\b/g, '').trim())
        .filter((c) => c.length >= 4);
      if (cleaned.length === 0) return undefined;
      for (const day of sortedItinerary) {
        const dayNum = Number(day.day) || 0;
        if (dayNum < minDay || isNonHotelDayText(day.accommodation)) continue;
        const accNorm = String(day.accommodation || '').toLowerCase();
        if (cleaned.some((cand) => accNorm.includes(cand) || (accNorm.length >= 4 && cand.includes(accNorm)))) {
          return dayNum;
        }
      }
      return undefined;
    };

    const pkgStartDate = parseCalendarDate(pkg.travelDates?.startDate ? String(pkg.travelDates.startDate) : undefined);
    let currentStayDay = 1;
    let stayIdx = 0;

    for (const stay of (pkg.stays || [])) {
      const nights = Math.max(1, Number(stay.nights) || 1);
      const stayLocation = stay.address || (stay as any).location || (stay as any).city || '';

      // Check if linked booking has a selected hotel option for this stay
      const selectedOption = linkedBooking?.selectedHotelOptions?.find(
        (o: any) => o.stayIndex === stayIdx || (o.stayName && (o.stayName === stay.name || o.stayName === stay.hotelName || o.stayName === stay.stayLocation))
      );

      const hotelName = selectedOption?.hotelName || stay.hotelName || stay.name || '';
      const roomType = selectedOption?.roomType || stay.roomType || '';
      const hotelRating = selectedOption?.rating || selectedOption?.hotelRating || stay.hotelRating || stay.rating || '';

      const explicitCheckIn = parseCalendarDate(stay.checkIn);
      const explicitCheckOut = parseCalendarDate(stay.checkOut);
      const hasCustomWindowCheckIn = Boolean(
        explicitCheckIn && (
          pkgStartDate ||
          pkg.isCustom ||
          pkg.enquiryId ||
          !startDate ||
          (istDayNumber(explicitCheckIn) >= istDayNumber(startDate) - 1 &&
           istDayNumber(explicitCheckIn) <= istDayNumber(startDate) + 60)
        )
      );
      let stayStartDay = currentStayDay;
      let checkInDate: Date | undefined;
      let checkOutDate: Date | undefined;

      if (hasCustomWindowCheckIn && explicitCheckIn) {
        if (pkgStartDate && startDate) {
          const offsetDays = istDayNumber(explicitCheckIn) - istDayNumber(pkgStartDate);
          if (Math.abs(offsetDays) <= 90) {
            stayStartDay = Math.max(1, 1 + offsetDays);
            checkInDate = computeDate(stayStartDay);
          }
        }
        if (!checkInDate) {
          checkInDate = explicitCheckIn;
          if (startDate) {
            stayStartDay = Math.max(1, 1 + (istDayNumber(explicitCheckIn) - istDayNumber(startDate)));
          }
        }
        if (explicitCheckOut && pkgStartDate && startDate) {
          const outOffsetDays = istDayNumber(explicitCheckOut) - istDayNumber(pkgStartDate);
          if (Math.abs(outOffsetDays) <= 90 && outOffsetDays >= stayStartDay) {
            checkOutDate = computeDate(1 + outOffsetDays);
          }
        }
        if (!checkOutDate && checkInDate) {
          checkOutDate = addDaysToDate(checkInDate, nights);
        }
      } else {
        const matchedDay = findMatchingItineraryDay(
          [hotelName, stay.name || '', stay.hotelName || '', ...(Array.isArray(stay.options) ? stay.options.map((o: any) => o?.name || '') : [])],
          currentStayDay
        );
        if (matchedDay !== undefined) {
          stayStartDay = matchedDay;
        } else if (stayIdx === 0 && firstHotelDay > 1) {
          stayStartDay = firstHotelDay;
        }
        checkInDate = computeDate(stayStartDay);
        checkOutDate = computeDate(stayStartDay + nights);
      }

      const checkInRemark = !explicitCheckIn && stay.checkIn ? `Time In: ${stay.checkIn}` : '';
      const checkOutRemark = !explicitCheckOut && stay.checkOut ? `Time Out: ${stay.checkOut}` : '';

      accDocs.push({
        operation: opId,
        type: 'hotel',
        name: hotelName,
        area: stayLocation,
        roomCategory: roomType,
        checkIn: checkInDate,
        checkOut: checkOutDate,
        nights: nights,
        rooms: stay.rooms || 1,
        confirmationNumber: stay.confirmationNo || '',
        tripDay: `Day ${stayStartDay}-${stayStartDay + nights}`,
        remarks: [
          stay.remark || '',
          hotelRating ? `${hotelRating} property` : '',
          stayLocation,
          checkInRemark,
          checkOutRemark,
        ].filter(Boolean).join(' | '),
        paymentStatus: 'pending',
      });
      currentStayDay = stayStartDay + nights;
      stayIdx++;
    }

    if (accDocs.length > 0) {
      await OperationAccommodation.insertMany(accDocs);
      created.accommodations = accDocs.length;
    }
  }

  // ── ACTIVITIES: itinerary[] + Road Transfers ──
  if (existingActivities > 0) {
    skipped.push('activities');
  } else {
    const actDocs: object[] = [];

    for (const day of (pkg.itinerary || [])) {
      const dayTransfers = roadTransfersByDay[day.day] || [];
      actDocs.push({
        operation: opId,
        title: day.title || `Day ${day.day}`,
        description: day.activities && day.activities.length > 0
          ? day.activities.map((a: any) => typeof a === 'string' ? a : (a.title || a.name || '')).filter(Boolean).join(' | ')
          : day.description || '',
        date: computeDate(day.day),
        tripDay: `Day ${day.day}`,
        paymentStatus: 'pending',
        transfers: dayTransfers,
      });
    }

    if (actDocs.length > 0) {
      await OperationActivity.insertMany(actDocs);
      created.activities = actDocs.length;
    }
  }

  res.status(200).json({
    status: 'success',
    message: `Import complete. Created: ${created.transports} transport(s), ${created.accommodations} stay(s), ${created.activities} itinerary day(s).${skipped.length > 0 ? ` Skipped (already had data): ${skipped.join(', ')}.` : ''}`,
    data: { created, skipped },
  });
});

// ─── TRANSPORT CRUD ───

export const addTransport = asyncHandler(async (req: Request, res: Response) => {
  const item = await OperationTransport.create({ ...req.body, operation: req.params.id });
  ensureVendorInDirectory({
    vendorName: item.vendorName,
    type: inferVendorTypeFromTransport(item.type),
    phone: item.vendorContact,
    email: item.vendorEmail,
  }).catch((err) => console.error('Vendor auto-sync error:', err));
  res.status(201).json({ status: 'success', data: item });
});
export const updateTransport = asyncHandler(async (req: Request, res: Response) => {
  const item = await OperationTransport.findByIdAndUpdate(req.params.itemId, req.body, { new: true });
  if (!item) throw new AppError('Transport not found', 404);
  ensureVendorInDirectory({
    vendorName: item.vendorName,
    type: inferVendorTypeFromTransport(item.type),
    phone: item.vendorContact,
    email: item.vendorEmail,
  }).catch((err) => console.error('Vendor auto-sync error:', err));
  res.status(200).json({ status: 'success', data: item });
});
export const deleteTransport = asyncHandler(async (req: Request, res: Response) => {
  await OperationTransport.findByIdAndDelete(req.params.itemId);
  res.status(204).json({ status: 'success', data: null });
});

// ─── ACCOMMODATION CRUD ───

export const addAccommodation = asyncHandler(async (req: Request, res: Response) => {
  const item = await OperationAccommodation.create({ ...req.body, operation: req.params.id });
  ensureVendorInDirectory({
    vendorName: item.vendorName,
    type: 'hotel',
  }).catch((err) => console.error('Vendor auto-sync error:', err));
  res.status(201).json({ status: 'success', data: item });
});
export const updateAccommodation = asyncHandler(async (req: Request, res: Response) => {
  const item = await OperationAccommodation.findByIdAndUpdate(req.params.itemId, req.body, { new: true });
  if (!item) throw new AppError('Accommodation not found', 404);

  // Sync hotel name and roomCategory to linked booking's selectedHotelOptions if changed
  if (req.body.name !== undefined || req.body.roomCategory !== undefined) {
    try {
      const op = await Operation.findById(item.operation);
      const bookingId = item.linkedBooking || op?.booking || (op?.bookings && op.bookings[0]);
      if (bookingId) {
        const booking = await Booking.findById(bookingId);
        if (booking) {
          const allAccs = await OperationAccommodation.find({ operation: item.operation }).sort({ checkIn: 1, createdAt: 1 });
          const accIdx = allAccs.findIndex(a => a._id.toString() === item._id.toString());
          if (accIdx !== -1) {
            const selectedOpts = [...(booking.selectedHotelOptions || [])];
            let opt = selectedOpts.find(o => o.stayIndex === accIdx);
            if (opt) {
              if (req.body.name !== undefined) opt.hotelName = req.body.name;
              if (req.body.roomCategory !== undefined) opt.roomType = req.body.roomCategory;
            } else {
              selectedOpts.push({
                stayIndex: accIdx,
                hotelName: item.name || '',
                roomType: item.roomCategory || '',
                priceDifferenceApplied: 0,
              });
            }
            booking.selectedHotelOptions = selectedOpts;
            await booking.save();
          }
        }
      }
    } catch (syncErr) {
      console.error('Failed to sync hotel change to booking:', syncErr);
    }
  }

  ensureVendorInDirectory({
    vendorName: item.vendorName,
    type: 'hotel',
  }).catch((err) => console.error('Vendor auto-sync error:', err));

  res.status(200).json({ status: 'success', data: item });
});
export const deleteAccommodation = asyncHandler(async (req: Request, res: Response) => {
  await OperationAccommodation.findByIdAndDelete(req.params.itemId);
  res.status(204).json({ status: 'success', data: null });
});

// ─── ACTIVITIES CRUD ───

export const addActivity = asyncHandler(async (req: Request, res: Response) => {
  const item = await OperationActivity.create({ ...req.body, operation: req.params.id });
  ensureVendorInDirectory({
    vendorName: item.vendorName,
    type: 'activity',
    phone: item.vendorContact,
    email: item.vendorEmail,
  }).catch((err) => console.error('Vendor auto-sync error:', err));
  for (const tr of (item.transfers || [])) {
    ensureVendorInDirectory({
      vendorName: tr.vendorName,
      type: 'vehicle',
      phone: tr.vendorContact,
    }).catch((err) => console.error('Vendor transfer auto-sync error:', err));
  }
  res.status(201).json({ status: 'success', data: item });
});
export const updateActivity = asyncHandler(async (req: Request, res: Response) => {
  const item = await OperationActivity.findByIdAndUpdate(req.params.itemId, req.body, { new: true });
  if (!item) throw new AppError('Activity not found', 404);
  ensureVendorInDirectory({
    vendorName: item.vendorName,
    type: 'activity',
    phone: item.vendorContact,
    email: item.vendorEmail,
  }).catch((err) => console.error('Vendor auto-sync error:', err));
  for (const tr of (item.transfers || [])) {
    ensureVendorInDirectory({
      vendorName: tr.vendorName,
      type: 'vehicle',
      phone: tr.vendorContact,
    }).catch((err) => console.error('Vendor transfer auto-sync error:', err));
  }
  res.status(200).json({ status: 'success', data: item });
});
export const deleteActivity = asyncHandler(async (req: Request, res: Response) => {
  await OperationActivity.findByIdAndDelete(req.params.itemId);
  res.status(204).json({ status: 'success', data: null });
});

// ─── VENDOR PAYMENTS ───

export const addVendorPayment = asyncHandler(async (req: Request, res: Response) => {
  const payment = await VendorPayment.create({ ...req.body, operation: req.params.id });
  res.status(201).json({ status: 'success', data: payment });
});
export const updateVendorPayment = asyncHandler(async (req: Request, res: Response) => {
  const payment = await VendorPayment.findByIdAndUpdate(req.params.paymentId, req.body, { new: true });
  if (!payment) throw new AppError('Payment not found', 404);
  res.status(200).json({ status: 'success', data: payment });
});
export const deleteVendorPayment = asyncHandler(async (req: Request, res: Response) => {
  await VendorPayment.findByIdAndDelete(req.params.paymentId);
  res.status(204).json({ status: 'success', data: null });
});

// ─── CUSTOMER PAYMENTS ───

export const addCustomerPayment = asyncHandler(async (req: Request, res: Response) => {
  const payment = await CustomerPayment.create({ ...req.body, operation: req.params.id });
  const initialPaid = Number(payment.paidAmount) || 0;
  if (initialPaid > 0 && req.params.id && payment.financeStatus !== 'pending_approval') {
    await Operation.findByIdAndUpdate(req.params.id, {
      $push: {
        paymentHistory: {
          amount: initialPaid,
          method: payment.paymentMode || 'Payment',
          transactionId: payment.transactionId || '',
          date: payment.paidDate || new Date(),
          status: 'paid',
          milestone: payment.milestone || '',
        },
      },
    });
  }
  res.status(201).json({ status: 'success', data: payment });
});

export const splitCustomerPayment = asyncHandler(async (req: Request, res: Response) => {
  const { amount, milestone } = req.body;
  const operationId = req.params.id as string;

  if (!amount || amount <= 0) {
    throw new AppError('Invalid split amount', 400);
  }

  // Find an installment that can absorb this split
  const payments = await CustomerPayment.find({ operation: operationId }).sort({ amount: -1 });
  let primaryPayment = null;

  for (const p of payments) {
    if ((p.amount - (p.paidAmount || 0)) >= amount) {
      primaryPayment = p;
      break;
    }
  }

  if (!primaryPayment) {
    throw new AppError('No single installment has enough pending balance to absorb this split amount.', 400);
  }

  // Deduct from primary
  primaryPayment.amount -= amount;
  if (primaryPayment.paidAmount > primaryPayment.amount) {
    primaryPayment.paidAmount = primaryPayment.amount; // cap it to prevent overpayment logic errors
  }
  await primaryPayment.save();

  // Create new split payment — inherit parent's category and record splitFrom
  const newPayment = await CustomerPayment.create({
    operation: operationId,
    booking: primaryPayment.booking,
    milestone: milestone || `Split from ${primaryPayment.milestone}`,
    category: (primaryPayment as any).category || 'all',
    amount,
    paidAmount: 0,
    dueDate: primaryPayment.dueDate,
    status: 'upcoming',
    splitFrom: primaryPayment._id,  // ← tracks which parent was deducted
  });

  res.status(201).json({ status: 'success', data: { newPayment, primaryPayment } });
});

export const allotCustomerPaymentAdvance = asyncHandler(async (req: Request, res: Response) => {
  const operationId = req.params.id as string;
  const { allocations, resetToPool } = req.body;

  const operation = await Operation.findById(operationId);
  if (!operation) throw new AppError('Operation not found', 404);

  const payments = await CustomerPayment.find({ operation: operationId }).sort({ createdAt: 1 });

  // Non-destructive allotment: NEVER delete, merge, shrink, or overwrite actual CustomerPayment cards
  // so Operations payment records stay 100% faithful to the user's real payments / Booking payment history.
  if (resetToPool) {
    operation.advanceAllotments = {
      flight: 0,
      hotel: 0,
      land: 0,
      visa: 0,
      insurance: 0,
      misc: 0,
    };
    operation.markModified('advanceAllotments');
    await operation.save();
    return res.status(200).json({
      status: 'success',
      data: payments,
      advanceAllotments: operation.advanceAllotments,
      message: 'Component advance allotments reset. Customer payment cards remain intact.',
    });
  }

  if (!Array.isArray(allocations) || allocations.length === 0) {
    throw new AppError('Please provide allocations array', 400);
  }

  // Validate against unassigned / general advance payments without mutating them
  const unassignedPayments = payments.filter(p => !p.category || p.category === 'all');
  const availablePaid = unassignedPayments.reduce((s, p) => s + (p.paidAmount || (p.status === 'paid' ? p.amount : 0)), 0);
  const availableAmount = unassignedPayments.reduce((s, p) => s + (p.amount || 0), 0);

  if (availablePaid <= 0 && availableAmount <= 0) {
    throw new AppError('No unassigned advance available in pool to allot.', 400);
  }

  const allowedCategories = new Set(['flight', 'hotel', 'land', 'visa', 'insurance', 'misc']);
  const validAllocations = allocations
    .map((a: any) => ({
      category: String(a.category || ''),
      amount: Math.round(Number(a.amount) || 0),
    }))
    .filter((a: any) => allowedCategories.has(a.category) && a.amount > 0);

  const totalRequested = validAllocations.reduce((s: number, a: any) => s + a.amount, 0);
  const maxPool = Math.max(availablePaid, availableAmount);

  if (totalRequested <= 0) {
    throw new AppError('Total allocated amount must be greater than zero.', 400);
  }

  if (totalRequested > maxPool + 10) {
    throw new AppError(`Total allocated (₹${totalRequested.toLocaleString('en-IN')}) cannot exceed available advance pool (₹${maxPool.toLocaleString('en-IN')}).`, 400);
  }

  const nextAllotments = {
    flight: 0,
    hotel: 0,
    land: 0,
    visa: 0,
    insurance: 0,
    misc: 0,
  };
  for (const a of validAllocations) {
    (nextAllotments as Record<string, number>)[a.category] += a.amount;
  }

  operation.advanceAllotments = nextAllotments;
  operation.markModified('advanceAllotments');
  await operation.save();

  res.status(200).json({
    status: 'success',
    data: payments,
    advanceAllotments: operation.advanceAllotments,
  });
});
export const updateCustomerPayment = asyncHandler(async (req: Request, res: Response) => {
  const payment = await CustomerPayment.findById(req.params.paymentId);
  if (!payment) throw new AppError('Payment not found', 404);

  const { financeDetails, paidAmount, transactionId, paymentMode, status, paidDate, financeStatus, ...rest } = req.body;

  // Protect verified online Razorpay payments from being overwritten back to 0/upcoming
  // when a stale admin browser tab clicks "Generate Link" or "Save".
  const hasVerifiedOnlinePayment =
    payment.paymentMode === 'razorpay' &&
    Boolean(payment.transactionId) &&
    (payment.paidAmount || 0) > 0;
  const isStaleZeroOverwrite =
    hasVerifiedOnlinePayment &&
    !financeDetails &&
    (paidAmount === undefined || Number(paidAmount) === 0) &&
    (!transactionId || String(transactionId).trim() === '');

  // Apply non-destructive metadata updates (milestone, amount, dueDate, paymentLink, etc.)
  Object.assign(payment, rest);

  const prevPaid = Number(payment.paidAmount) || 0;

  if (!isStaleZeroOverwrite) {
    if (transactionId !== undefined) payment.transactionId = transactionId;
    if (paymentMode !== undefined) payment.paymentMode = paymentMode;
    if (paidDate !== undefined) payment.paidDate = paidDate;
    if (status !== undefined) payment.status = status;
    if (financeStatus !== undefined && !financeDetails) payment.financeStatus = financeStatus;

    // Only route through finance approval if explicitly requested (e.g., from a finance form)
    if (financeDetails && financeDetails.mode) {
      payment.financeStatus = 'pending_approval';
      payment.requestedBy = req.user!._id;
      payment.financeDetails = {
        paidAmount: paidAmount || financeDetails.paidAmount,
        mode: financeDetails.mode,
        transactionId: financeDetails.transactionId,
        remarks: financeDetails.remarks,
        requestedBy: req.user!._id,
      };
      // Don't update the actual paidAmount or status until approved by finance
    } else if (paidAmount !== undefined) {
      payment.paidAmount = paidAmount;
    }
  }

  await payment.save(); // pre('save') hook recalculates status

  const paidDelta = (Number(payment.paidAmount) || 0) - prevPaid;
  if (!isStaleZeroOverwrite && !financeDetails && paidDelta > 0 && payment.operation) {
    await Operation.findByIdAndUpdate(payment.operation, {
      $push: {
        paymentHistory: {
          amount: paidDelta,
          method: payment.paymentMode || 'Payment',
          transactionId: payment.transactionId || '',
          date: payment.paidDate || new Date(),
          status: 'paid',
          milestone: payment.milestone || '',
        },
      },
    });
  }

  res.status(200).json({ status: 'success', data: payment });
});
export const deleteCustomerPayment = asyncHandler(async (req: Request, res: Response) => {
  const payment = await CustomerPayment.findById(req.params.paymentId);
  if (!payment) throw new AppError('Payment not found', 404);

  const opId = payment.operation;
  const bookingId = payment.booking;
  const paymentAmount = payment.amount || 0;
  const milestoneLower = (payment.milestone || '').toLowerCase();
  const isExtraCharge = milestoneLower.includes('extra passenger') || milestoneLower.includes('extra charge');

  // ── SPLIT CHILD HANDLING ──
  // If this is a split child, conditionally restore its amount to the parent
  // based on the user's choice (restoreToParent=true → add back, false → eliminate)
  const splitParentId = (payment as any).splitFrom;
  const restoreToParent = req.query.restoreToParent === 'true';
  if (splitParentId && paymentAmount > 0 && (payment.paidAmount || 0) === 0 && restoreToParent) {
    const parentPayment = await CustomerPayment.findById(splitParentId);
    if (parentPayment) {
      parentPayment.amount += paymentAmount;  // restore the deducted amount to parent
      await parentPayment.save();
    }
  }

  await CustomerPayment.findByIdAndDelete(req.params.paymentId);

  // If this payment was an extra passenger or extra charge milestone, deduct it from booking.totalAmount
  if (bookingId && isExtraCharge && paymentAmount > 0 && !splitParentId) {
    const booking = await Booking.findById(bookingId);
    if (booking && booking.totalAmount) {
      booking.totalAmount = Math.max(0, booking.totalAmount - paymentAmount);
      await booking.save();
    }
  }

  // Recalculate operation financials
  if (opId) {
    const [transports, accommodations, activities, remainingPayments] = await Promise.all([
      OperationTransport.find({ operation: opId }),
      OperationAccommodation.find({ operation: opId }),
      OperationActivity.find({ operation: opId }),
      CustomerPayment.find({ operation: opId }),
    ]);

    const totalVendorCost =
      transports.reduce((s, t) => s + (t.vendorCost || 0), 0) +
      accommodations.reduce((s, a) => s + (a.vendorCost || 0), 0) +
      activities.reduce((s, a) => {
        const actBase = a.vendorCost || 0;
        const transferCost = (a.transfers || []).reduce((ts: number, tr: any) => ts + (tr.hasPricing ? (tr.vendorCost || 0) : 0), 0);
        return s + actBase + transferCost;
      }, 0);

    const totalCustomerBilled = remainingPayments.reduce((s, cp) => s + (cp.amount || 0), 0);

    const operation = await Operation.findById(opId);
    if (operation) {
      operation.totalVendorCost = totalVendorCost;
      if (totalCustomerBilled > 0) {
        operation.sellingPrice = totalCustomerBilled;
      }
      operation.grossProfit = (operation.sellingPrice || 0) - totalVendorCost;
      operation.profitPercentage = operation.sellingPrice > 0
        ? Math.round(((operation.sellingPrice - totalVendorCost) / operation.sellingPrice) * 100)
        : 0;
      await operation.save();

      // Also sync linked bookings if needed
      if (bookingId) {
        const bPayments = remainingPayments.filter(cp => cp.booking && String(cp.booking) === String(bookingId));
        if (bPayments.length > 0) {
          const bTotal = bPayments.reduce((s, cp) => s + (cp.amount || 0), 0);
          const bPaid = bPayments.reduce((s, cp) => s + (cp.paidAmount || 0), 0);
          let bStatus: 'pending' | 'partial' | 'paid' = 'pending';
          if (bTotal > 0 && bPaid >= bTotal) bStatus = 'paid';
          else if (bPaid > 0) bStatus = 'partial';
          await Booking.findByIdAndUpdate(bookingId, { $set: { totalAmount: bTotal, paidAmount: bPaid, paymentStatus: bStatus } });
        }
      }
    }
  }

  res.status(200).json({ status: 'success', message: 'Payment deleted and operation recalculated' });
});

export const notifyCustomerPayment = asyncHandler(async (req: Request, res: Response) => {
  const payment = await CustomerPayment.findById(req.params.paymentId).populate('operation');
  if (!payment) throw new AppError('Payment not found', 404);

  const operation = payment.operation as unknown as {
    operationId?: string;
    destination?: string;
    microMeta?: { title?: string };
    customer?: { email?: string; name?: string };
    customers?: Array<{ email?: string; name?: string }>;
  };

  const customer = operation?.customers?.[0] || operation?.customer;
  if (!customer?.email) {
    throw new AppError('No email address on file for this customer', 400);
  }

  const balance = (payment.amount || 0) - (payment.paidAmount || 0);
  if (balance <= 0) {
    throw new AppError('This installment is already fully paid', 400);
  }

  const clientWebsiteBase = process.env.CLIENT_URL || 'https://www.letslivetours.com';
  const resolvedLink =
    payment.paymentLink || `${clientWebsiteBase.replace(/\/$/, '')}/pay-installment/${payment._id}`;

  if (!payment.paymentLink) {
    payment.paymentLink = resolvedLink;
    payment.paymentLinkEnabled = true;
    await payment.save();
  }

  const tripTitle = operation?.microMeta?.title || operation?.destination || operation?.operationId;

  await sendPaymentReminder(
    customer.email,
    customer.name || 'Customer',
    payment.milestone || 'Installment',
    balance,
    payment.dueDate,
    resolvedLink,
    tripTitle
  );

  res.status(200).json({ status: 'success', message: 'Payment reminder sent successfully', data: { paymentLink: resolvedLink } });
});

// ─── FINANCE ───

export const getFinanceOverview = asyncHandler(async (_req: Request, res: Response) => {
  const [vendorAgg, customerAgg, urgentCount] = await Promise.all([
    VendorPayment.aggregate([{ $group: { _id: null, totalPayable: { $sum: '$amount' }, totalPaid: { $sum: '$paidAmount' }, pending: { $sum: { $subtract: ['$amount', '$paidAmount'] } } } }]),
    CustomerPayment.aggregate([
      { $match: { status: { $ne: 'cancelled' } } },
      { $group: { _id: null, totalReceivable: { $sum: '$amount' }, totalReceived: { $sum: '$paidAmount' }, pending: { $sum: { $subtract: ['$amount', '$paidAmount'] } } } },
    ]),
    VendorPayment.countDocuments({ isUrgent: true, status: { $ne: 'paid' } }),
  ]);
  const vendor = vendorAgg[0] || { totalPayable: 0, totalPaid: 0, pending: 0 };
  const customer = customerAgg[0] || { totalReceivable: 0, totalReceived: 0, pending: 0 };
  res.status(200).json({ status: 'success', data: { vendorPayables: vendor.totalPayable, vendorPaid: vendor.totalPaid, vendorPending: vendor.pending, customerReceivables: customer.totalReceivable, customerReceived: customer.totalReceived, customerPending: customer.pending, netPosition: customer.totalReceived - vendor.totalPaid, urgentPaymentsCount: urgentCount } });
});

export const getUrgentPayments = asyncHandler(async (_req: Request, res: Response) => {
  const payments = await VendorPayment.find({ isUrgent: true, status: { $ne: 'paid' } }).populate('operation', 'operationId customer destination').sort({ dueDate: 1 }).limit(50);
  res.status(200).json({ status: 'success', data: payments });
});

// ─── SALESPERSON ───

export const getSalespersonStats = asyncHandler(async (_req: Request, res: Response) => {
  const stats = await Operation.aggregate([
    {
      $match: {
        status: { $ne: 'cancelled' },
        $or: [
          { salesperson: { $exists: true, $ne: null } },
          { assignedTo: { $exists: true, $ne: null } },
        ],
      },
    },
    {
      $addFields: {
        effectiveSalesperson: { $ifNull: ['$salesperson', '$assignedTo'] },
      },
    },
    { $group: { _id: '$effectiveSalesperson', totalBookings: { $sum: 1 }, totalRevenue: { $sum: '$sellingPrice' }, totalCost: { $sum: '$totalVendorCost' }, totalProfit: { $sum: '$grossProfit' }, completed: { $sum: { $cond: [{ $eq: ['$status', 'completed'] }, 1, 0] } } } },
    { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'user' } },
    { $unwind: '$user' },
    { $project: { _id: 1, name: { $concat: ['$user.firstName', ' ', '$user.lastName'] }, email: '$user.email', role: '$user.role', totalBookings: 1, totalRevenue: 1, totalCost: 1, totalProfit: 1, completed: 1, avgMargin: { $cond: [{ $gt: ['$totalRevenue', 0] }, { $multiply: [{ $divide: ['$totalProfit', '$totalRevenue'] }, 100] }, 0] } } },
    { $sort: { totalProfit: -1 } },
  ]);
  res.status(200).json({ status: 'success', data: stats });
});

// ─── POST-SALES ADVANCED PASSENGER MANAGEMENT ───

export const addOperationPassenger = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params; // operation ID
  const { mode, passengerData, bookingId, email, phone, firstName, lastName, billExtra, extraAmount, flightPrice, landPrice, visaPrice } = req.body;

  const operation = await Operation.findById(id).populate('package');
  if (!operation) throw new AppError('Operation not found', 404);

  const pkg = operation.package as any;
  const basePrice = pkg?.price || 0;

  const rawAge = (passengerData?.age !== '' && passengerData?.age !== undefined && passengerData?.age !== null)
    ? Number(passengerData.age)
    : undefined;
  const sanitizedPassenger: any = {
    ...passengerData,
    age: (rawAge !== undefined && !isNaN(rawAge)) ? rawAge : undefined,
    dob: passengerData?.dob ? new Date(passengerData.dob) : undefined,
    gender: passengerData?.gender ? String(passengerData.gender).trim().toLowerCase() : undefined,
  };
  if (sanitizedPassenger.age === undefined && sanitizedPassenger.dob && !isNaN(sanitizedPassenger.dob.getTime())) {
    const today = new Date();
    let calculatedAge = today.getFullYear() - sanitizedPassenger.dob.getFullYear();
    const m = today.getMonth() - sanitizedPassenger.dob.getMonth();
    if (m < 0 || (m === 0 && today.getDate() < sanitizedPassenger.dob.getDate())) {
      calculatedAge--;
    }
    if (calculatedAge >= 0) sanitizedPassenger.age = calculatedAge;
  }

  // Component price breakdown for passenger addition
  const rawFlightPrice = Number(flightPrice) || 0;
  const rawLandPrice = Number(landPrice) || 0;
  const rawVisaPrice = Number(visaPrice) || 0;
  const rawGenericExtra = (extraAmount !== undefined && extraAmount !== '' && !isNaN(Number(extraAmount))) ? Number(extraAmount) : 0;
  const componentTotal = rawFlightPrice + rawLandPrice + rawVisaPrice;
  const totalPassengerExtra = componentTotal > 0 ? (componentTotal + rawGenericExtra) : (rawGenericExtra > 0 ? rawGenericExtra : basePrice);
  const shouldBillExtra = Boolean(billExtra) && totalPassengerExtra > 0;

  if (mode === 'existing') {
    if (!bookingId) throw new AppError('Booking ID is required for existing mode', 400);
    const booking = await Booking.findById(bookingId);
    if (!booking) throw new AppError('Booking not found', 404);
    
    // 1. Add passenger to booking travellersDetails
    booking.travellersDetails = [...(booking.travellersDetails || []), sanitizedPassenger];
    
    // Calculate exact passenger counts directly from passengers added on this booking
    const allDetails = booking.travellersDetails || [];
    const adultDetailsCount = allDetails.filter((p: any) => p.type !== 'child' && p.type !== 'infant').length;
    const childDetailsCount = allDetails.filter((p: any) => p.type === 'child').length;
    const infantDetailsCount = allDetails.filter((p: any) => p.type === 'infant').length;

    booking.travellers = booking.travellers || { adults: 1, children: 0, infants: 0 };
    const prevPax = (booking.travellers.adults || 0) + (booking.travellers.children || 0);

    booking.travellers.adults = Math.max(1, adultDetailsCount);
    booking.travellers.children = childDetailsCount;
    booking.travellers.infants = infantDetailsCount;

    const newPax = (booking.travellers.adults || 0) + (booking.travellers.children || 0);
    const totalWithInfants = allDetails.length || (newPax + (booking.travellers.infants || 0));

    // 2. Financial Bookkeeping: ONLY bill if explicitly requested
    if (shouldBillExtra && totalPassengerExtra > 0) {
      booking.totalAmount = (booking.totalAmount || 0) + totalPassengerExtra;
      operation.sellingPrice = (operation.sellingPrice || 0) + totalPassengerExtra;

      if (rawFlightPrice > 0) {
        const opTransports = await OperationTransport.find({ operation: operation._id }).select('type').lean();
        const isTrainOnlyOp = opTransports.length > 0 && opTransports.every((t: any) => t.type === 'train');
        const isBusOnlyOp = opTransports.length > 0 && opTransports.every((t: any) => t.type === 'bus');
        await CustomerPayment.create({
          operation: operation._id,
          booking: booking._id,
          milestone: `${isTrainOnlyOp ? 'Train' : isBusOnlyOp ? 'Intercity Bus' : 'Flight'} Booking - ${sanitizedPassenger.name || 'Passenger'}`,
          category: 'flight',
          amount: rawFlightPrice,
          paidAmount: 0,
          status: 'upcoming',
          dueDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        });
      }

      if (rawLandPrice > 0) {
        await CustomerPayment.create({
          operation: operation._id,
          booking: booking._id,
          milestone: `Land Package - ${sanitizedPassenger.name || 'Passenger'}`,
          category: 'land',
          amount: rawLandPrice,
          paidAmount: 0,
          status: 'upcoming',
          dueDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        });
      }

      if (rawVisaPrice > 0) {
        await CustomerPayment.create({
          operation: operation._id,
          booking: booking._id,
          milestone: `Visa Fee - ${sanitizedPassenger.name || 'Passenger'}`,
          category: 'visa',
          amount: rawVisaPrice,
          paidAmount: 0,
          status: 'upcoming',
          dueDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        });
      }

      const remainingExtra = componentTotal > 0 ? rawGenericExtra : totalPassengerExtra;
      if (remainingExtra > 0 && componentTotal === 0) {
        await CustomerPayment.create({
          operation: operation._id,
          booking: booking._id,
          milestone: `Extra Passenger: ${sanitizedPassenger.name || 'Additional'}`,
          category: 'all',
          amount: remainingExtra,
          paidAmount: 0,
          status: 'upcoming',
          dueDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        });
      }
    }

    await booking.save();
    
    // Preserve existing bundled pricing so adding a passenger without extra billing (or with custom per-pax rates)
    // never silently multiplies the entire operation price by newPax during recalculateOperation.
    const existingUnit = String((operation as any).priceUnit || pkg?.priceUnit || 'person').toLowerCase();
    const prevUnitMultiplier =
      existingUnit === 'group' || existingUnit === 'family'
        ? 1
        : existingUnit === 'couple'
          ? Math.max(1, Math.ceil(Math.max(1, prevPax) / 2))
          : Math.max(1, prevPax);
    const curCustom = (operation as any).customPricing || {};
    const prevFlightTotal = curCustom.flightPrice !== undefined
      ? Math.round((curCustom.flightPrice || 0) * prevUnitMultiplier)
      : Math.round(((pkg?.flightPrice || 0) + (pkg?.trainsIncluded ? (pkg?.trainPrice || 0) : 0) + (pkg?.cruiseIncluded ? (pkg?.cruisePrice || 0) : 0)) * prevUnitMultiplier);
    const prevHotelTotal = curCustom.hotelPrice !== undefined
      ? Math.round((curCustom.hotelPrice || 0) * prevUnitMultiplier)
      : Math.round((pkg?.hotelPrice || 0) * prevUnitMultiplier);
    const prevLandTotal = curCustom.landPrice !== undefined
      ? Math.round((curCustom.landPrice || 0) * prevUnitMultiplier)
      : Math.round(((pkg?.landCost || 0) + (pkg?.activityAndTransportPrice || 0)) * prevUnitMultiplier);
    const prevVisaTotal = curCustom.visaPrice !== undefined
      ? Math.round((curCustom.visaPrice || 0) * prevUnitMultiplier)
      : Math.round((pkg?.visaPrice || 0) * prevUnitMultiplier);

    if (existingUnit !== 'group' && existingUnit !== 'family') {
      (operation as any).priceUnit = 'group';
      (operation as any).customPricing = {
        ...curCustom,
        ...(prevFlightTotal > 0 ? { flightPrice: prevFlightTotal } : {}),
        ...(prevHotelTotal > 0 ? { hotelPrice: prevHotelTotal } : {}),
        ...(prevLandTotal > 0 ? { landPrice: prevLandTotal } : {}),
        ...(prevVisaTotal > 0 ? { visaPrice: prevVisaTotal } : {}),
      };
    }

    if (shouldBillExtra && totalPassengerExtra > 0) {
      const updatedCustom = (operation as any).customPricing || {};
      (operation as any).customPricing = {
        ...updatedCustom,
        ...(rawFlightPrice > 0 ? { flightPrice: (updatedCustom.flightPrice || 0) + rawFlightPrice } : {}),
        ...(rawLandPrice > 0 ? { landPrice: (updatedCustom.landPrice || 0) + rawLandPrice } : {}),
        ...(rawVisaPrice > 0 ? { visaPrice: (updatedCustom.visaPrice || 0) + rawVisaPrice } : {}),
      };
    }
    operation.markModified('customPricing');

    // Update pax in operation customers array directly from updated passenger count
    const custIndex = operation.bookings?.findIndex((b: any) => String(b) === String(bookingId));
    if (custIndex !== undefined && custIndex !== -1 && operation.customers[custIndex]) {
       operation.customers[custIndex].pax = totalWithInfants;
       operation.customers[custIndex].adults = booking.travellers.adults || 1;
       operation.customers[custIndex].children = booking.travellers.children || 0;
       operation.markModified('customers');
    } else if ((operation as any).customer) {
       (operation as any).customer.pax = totalWithInfants;
       (operation as any).customer.adults = booking.travellers.adults || 1;
       (operation as any).customer.children = booking.travellers.children || 0;
       operation.markModified('customer');
    }

    await operation.save();

    // 3. Update Package Slots ONLY if passenger increases booked slots beyond original booking
    const addedSlots = newPax - prevPax;
    if (addedSlots > 0 && pkg && operation.departureId) {
      await mongoose.model('Package').updateOne(
        { _id: pkg._id, 'departures._id': operation.departureId },
        { $inc: { 'departures.$.bookedSlots': addedSlots } }
      );
    }

    // Forward to recalculate without altering CustomerPayments (addOperationPassenger already created exact billing if billExtra=true)
    req.params.id = String(operation._id);
    (req as any)._preserveCustomerTotal = true;
    return (recalculateOperation as any)(req, res);

  } else if (mode === 'new') {
    if (!email) throw new AppError('Email is required for new booking mode', 400);
    
    const newBookingPrice = totalPassengerExtra;

    // 1. Resolve User
    let user = await mongoose.model('User').findOne({ email });
    if (!user) {
      user = await mongoose.model('User').create({
        firstName: firstName || passengerData.name.split(' ')[0] || 'Guest',
        lastName: lastName || passengerData.name.split(' ').slice(1).join(' ') || '',
        email,
        phone: phone || '',
        role: 'user',
        password: Math.random().toString(36).slice(-8), // random pass
      });
    }

    if (!pkg?._id) throw new AppError('Cannot create a new booking for an operation without a linked package', 400);

    // 2. Create Booking
    const newBooking = await Booking.create({
      user: user._id,
      package: pkg._id,
      departureId: operation.departureId,
      totalAmount: newBookingPrice,
      paidAmount: 0,
      paymentStatus: 'pending',
      bookingStatus: 'confirmed',
      travelDate: operation.travelDates?.start || new Date(),
      returnDate: operation.travelDates?.end,
      travellers: { adults: sanitizedPassenger.type === 'adult' ? 1 : 0, children: sanitizedPassenger.type === 'child' ? 1 : 0, infants: sanitizedPassenger.type === 'infant' ? 1 : 0 },
      travellersDetails: [sanitizedPassenger],
      primaryTraveller: {
        firstName: user.firstName,
        lastName: user.lastName,
        email: user.email,
        phone: user.phone || '',
        panCard: passengerData.panCard || ''
      },
      bookingId: `BK${Date.now().toString().slice(-6)}`
    });

    // 3. Add to Operation
    operation.bookings.push(newBooking._id);
    operation.customers.push({
      name: `${user.firstName} ${user.lastName}`.trim(),
      email: user.email,
      phone: user.phone || '',
      pax: 1,
      adults: passengerData.type === 'adult' ? 1 : 0,
      children: passengerData.type === 'child' ? 1 : 0,
    });
    operation.sellingPrice = (operation.sellingPrice || 0) + newBookingPrice;
    await operation.save();

    // 4. Create Categorized Payments
    if (rawFlightPrice > 0) {
      const opTransports = await OperationTransport.find({ operation: operation._id }).select('type').lean();
      const isTrainOnlyOp = opTransports.length > 0 && opTransports.every((t: any) => t.type === 'train');
      const isBusOnlyOp = opTransports.length > 0 && opTransports.every((t: any) => t.type === 'bus');
      await CustomerPayment.create({
        operation: operation._id,
        booking: newBooking._id,
        milestone: `${isTrainOnlyOp ? 'Train' : isBusOnlyOp ? 'Intercity Bus' : 'Flight'} Booking - ${sanitizedPassenger.name || 'Passenger'}`,
        category: 'flight',
        amount: rawFlightPrice,
        paidAmount: 0,
        status: 'upcoming',
        dueDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      });
    }

    if (rawLandPrice > 0) {
      await CustomerPayment.create({
        operation: operation._id,
        booking: newBooking._id,
        milestone: `Land Package - ${sanitizedPassenger.name || 'Passenger'}`,
        category: 'land',
        amount: rawLandPrice,
        paidAmount: 0,
        status: 'upcoming',
        dueDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      });
    }

    if (rawVisaPrice > 0) {
      await CustomerPayment.create({
        operation: operation._id,
        booking: newBooking._id,
        milestone: `Visa Fee - ${sanitizedPassenger.name || 'Passenger'}`,
        category: 'visa',
        amount: rawVisaPrice,
        paidAmount: 0,
        status: 'upcoming',
        dueDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      });
    }

    const remainingNewExtra = componentTotal > 0 ? rawGenericExtra : totalPassengerExtra;
    if (remainingNewExtra > 0 && componentTotal === 0) {
      await CustomerPayment.create({
        operation: operation._id,
        booking: newBooking._id,
        milestone: 'Full Payment',
        amount: remainingNewExtra,
        paidAmount: 0,
        status: 'upcoming',
        dueDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      });
    }

    // 5. Update Package Slots
    if (pkg && operation.departureId) {
      await mongoose.model('Package').updateOne(
        { _id: pkg._id, 'departures._id': operation.departureId },
        { $inc: { 'departures.$.bookedSlots': 1 } }
      );
    }

    // Forward to recalculate
    req.params.id = String(operation._id);
    return (recalculateOperation as any)(req, res);
  } else {
    throw new AppError('Invalid mode. Must be existing or new', 400);
  }
});

// ─── MICRO BOOKINGS & QUOTATIONS (UNIFIED POST-SALES) ───

async function getNextMicroOperationId(): Promise<string> {
  const year = new Date().getFullYear();
  const existing = await Operation.find({
    operationId: { $regex: `^MB-${year}-\\d{4,}$` },
  })
    .select('operationId')
    .lean();

  let maxNum = 106; // Start sequentially from MB-YYYY-0107
  for (const doc of existing) {
    const parts = String(doc.operationId || '').split('-');
    const num = parseInt(parts[2] || '', 10);
    if (!isNaN(num) && num > maxNum) maxNum = num;
  }

  let nextNum = maxNum + 1;
  let candidate = `MB-${year}-${String(nextNum).padStart(4, '0')}`;
  while (await Operation.exists({ operationId: candidate })) {
    nextNum++;
    candidate = `MB-${year}-${String(nextNum).padStart(4, '0')}`;
  }
  return candidate;
}

async function syncMicroServiceChildren(params: {
  operationId: any;
  services: any[];
  resolvedTitle: string;
  paxCount: number;
  firstDate: Date;
  preservedOpsMap?: Record<string, any>;
}) {
  const { operationId, services, resolvedTitle, paxCount, firstDate, preservedOpsMap = {} } = params;
  const createdTransports: any[] = [];
  const createdAccommodations: any[] = [];
  const createdActivities: any[] = [];

  for (const s of services) {
    const stype = String(s.serviceType || 'flight').toLowerCase();
    const prev = s.existingId ? preservedOpsMap[String(s.existingId)] : undefined;
    const prevDetails = prev?.details || {};
    const details = { ...prevDetails, ...(s.details || {}) };

    // Preserve Ops-managed vendor/cost/payment/tax fields if omitted from the quote/package form
    const vName = s.vendorName !== undefined ? String(s.vendorName || '').trim() : String(prev?.vendorName || '').trim();
    const vCost = s.vendorCost !== undefined ? (Number(s.vendorCost) || 0) : (Number(prev?.vendorCost) || 0);
    const rawSelling = Number(s.sellingPrice);
    const fallbackUnitPrice = Number(details.unitSellingPrice) || 0;
    const detailUnit = String(details.priceUnit || 'group').toLowerCase();
    const detailMult = detailUnit === 'couple' ? Math.max(1, Math.ceil(paxCount / 2)) : (detailUnit === 'group' || detailUnit === 'family') ? 1 : Math.max(1, paxCount);
    const sPrice =
      Number.isFinite(rawSelling) && rawSelling > 0
        ? rawSelling
        : fallbackUnitPrice > 0
          ? Math.round(fallbackUnitPrice * detailMult)
          : (Number(details.sellingPrice) || 0);
    const refCode = String(
      s.referenceCode ||
      details.pnr ||
      details.confirmationNo ||
      details.ticketCode ||
      details.vehicleNumber ||
      prev?.referenceCode ||
      prev?.pnr ||
      prev?.confirmationNumber ||
      ''
    ).trim();

    const paidAmount = prev ? Math.min(vCost, Number(prev.paidAmount) || 0) : 0;
    const rawPayStatus = prev?.paymentStatus || (paidAmount >= vCost && vCost > 0 ? 'paid' : paidAmount > 0 ? 'partial' : 'pending');
    const paymentStatus = (['paid', 'partial', 'pending'].includes(rawPayStatus) ? rawPayStatus : 'pending') as 'pending' | 'partial' | 'paid';

    const resolvedGstRate = s.gstRate !== undefined ? (Number(s.gstRate) || 0) : (typeof prev?.gstRate === 'number' ? prev.gstRate : 0);
    const resolvedTaxMode = (['inclusive', 'exclusive', 'none'].includes(String(s.taxMode))
      ? s.taxMode
      : (prev?.taxMode || 'none')) as 'inclusive' | 'exclusive' | 'none';

    const commonMeta = {
      hsnSac: String(s.hsnSac ?? prev?.hsnSac ?? '').trim(),
      qty: Math.max(1, Number(s.qty ?? prev?.qty) || paxCount),
      qtyUnit: String(s.qtyUnit ?? prev?.qtyUnit ?? 'Pax'),
      gstRate: resolvedGstRate,
      taxMode: resolvedTaxMode,
      logoUrl: String(s.logoUrl ?? prev?.logoUrl ?? '').trim(),
      optionGroup: String(s.optionGroup ?? prev?.optionGroup ?? 'Primary Itinerary'),
      details,
    };

    if (stype === 'flight' || stype === 'train' || stype === 'cab') {
      const mappedType = stype === 'cab'
        ? (String(details.transportMode || '').toLowerCase().includes('ferry')
            ? 'ferry'
            : String(details.transportMode || '').toLowerCase().includes('bus')
              ? 'bus'
              : 'road')
        : stype;
      const prevLeg = prev?.legs?.[0] || {};
      const [schedDep, schedArr] = String(details.schedule || '')
        .split(/\s*(?:→|->)\s*/)
        .map((x: string) => x.trim());
      const resolvedDeparture = String(
        details.departureTime || details.departure || details.pickupTime || schedDep || prevLeg.departureTime || ''
      ).trim();
      const resolvedArrival = String(
        details.arrivalTime || details.arrival || schedArr || prevLeg.arrivalTime || ''
      ).trim();

      const rawLegs = (stype === 'cab' || stype === 'flight' || stype === 'train') && Array.isArray(details.legs) && details.legs.length > 0
        ? details.legs
        : [{}];

      const builtLegs = rawLegs.map((rawLeg: any, lIdx: number) => {
        const prevItemLeg = prev?.legs?.[lIdx] || prevLeg;
        return {
          from: rawLeg.from || (lIdx === 0 ? (details.from || details.pickup) : '') || prevItemLeg.from || '',
          to: rawLeg.to || (lIdx === 0 ? (details.to || details.drop) : '') || prevItemLeg.to || '',
          date: rawLeg.date ? new Date(rawLeg.date) : (s.serviceDate ? new Date(s.serviceDate) : (prevItemLeg.date || firstDate)),
          tripDay: rawLeg.tripDay || (stype === 'flight' || stype === 'train' ? `Seg ${lIdx + 1}` : `Day ${lIdx + 1}`),
          vehicleType: stype === 'flight' ? 'Flight' : stype === 'train' ? 'Train' : (rawLeg.vehicleType || details.vehicleType || rawLeg.transferType || details.transportMode || prevItemLeg.vehicleType || 'Cab'),
          airline: rawLeg.airline || details.airline || details.trainNameNo || details.operatorName || prevItemLeg.airline || '',
          flightNumber: rawLeg.flightNumber || (lIdx === 0 ? details.flightNumber : '') || prevItemLeg.flightNumber || '',
          pnr: rawLeg.pnr || refCode,
          departureTime: rawLeg.departureTime || rawLeg.departure || (lIdx === 0 ? resolvedDeparture : '') || prevItemLeg.departureTime || '',
          arrivalTime: rawLeg.arrivalTime || rawLeg.arrival || (lIdx === 0 ? resolvedArrival : '') || prevItemLeg.arrivalTime || '',
          driverName: rawLeg.driverName || details.driverName || prevItemLeg.driverName || '',
          driverContact: rawLeg.driverContact || details.driverContact || prevItemLeg.driverContact || '',
          vehicleNumber: rawLeg.vehicleNumber || details.vehicleNumber || prevItemLeg.vehicleNumber || '',
          duration: rawLeg.duration || (rawLegs.length === 1 ? details.duration : '') || prevItemLeg.duration || '',
          notes: rawLeg.layoverNote || (Array.isArray(rawLeg.stops) && rawLeg.stops.length > 0 ? `Stops: ${rawLeg.stops.join(', ')}` : '') || rawLeg.notes || (lIdx === 0 ? (details.inclusions || details.terminal) : '') || prevItemLeg.notes || '',
        };
      });

      const trDoc = await OperationTransport.create({
        operation: operationId,
        type: mappedType,
        title: String(s.title || resolvedTitle),
        airline: details.airline || details.trainNameNo || details.operatorName || prev?.airline || '',
        flightNumber: details.flightNumber || details.coachSeat || prev?.flightNumber || '',
        pnr: refCode,
        vendorName: vName,
        vendorCost: vCost,
        paidAmount,
        sellingPrice: sPrice,
        paymentStatus,
        referenceCode: refCode,
        serviceDate: s.serviceDate ? new Date(s.serviceDate) : (prev?.serviceDate || firstDate),
        ...commonMeta,
        legs: builtLegs,
      });
      createdTransports.push(trDoc);
      if (vName) {
        ensureVendorInDirectory({ vendorName: vName, type: inferVendorTypeFromTransport(mappedType) }).catch(console.error);
      }
    } else if (stype === 'hotel') {
      const checkInDate = details.checkIn ? new Date(details.checkIn) : (s.serviceDate ? new Date(s.serviceDate) : (prev?.checkIn || firstDate));
      const checkOutDate = details.checkOut
        ? new Date(details.checkOut)
        : (prev?.checkOut || new Date(checkInDate.getTime() + Math.max(1, Number(details.nights) || 1) * 24 * 60 * 60 * 1000));
      const accDoc = await OperationAccommodation.create({
        operation: operationId,
        type: 'hotel',
        name: details.hotelName || String(s.title || prev?.name || 'Hotel Stay'),
        area: details.city || details.area || prev?.area || '',
        roomCategory: details.roomCategory || details.roomCategories || prev?.roomCategory || 'Standard Room',
        mealPlan: details.mealPlan || prev?.mealPlan || 'CP',
        checkIn: isNaN(checkInDate.getTime()) ? firstDate : checkInDate,
        checkOut: isNaN(checkOutDate.getTime()) ? firstDate : checkOutDate,
        rooms: Math.max(1, Number(details.rooms ?? prev?.rooms) || 1),
        confirmationNumber: refCode,
        tripDay: 'Day 1',
        vendorName: vName,
        vendorCost: vCost,
        paidAmount,
        sellingPrice: sPrice,
        paymentStatus,
        ...commonMeta,
      });
      createdAccommodations.push(accDoc);
      if (vName) {
        ensureVendorInDirectory({ vendorName: vName, type: 'hotel' }).catch(console.error);
      }
    } else {
      const normalizedActCat = (['visa', 'insurance', 'other'].includes(stype) ? stype : 'activity') as
        | 'activity'
        | 'visa'
        | 'insurance'
        | 'other';
      const fallbackActTitle =
        normalizedActCat === 'visa'
          ? `${details.country || 'International'} ${details.visaType || 'Visa Assistance'}`.trim()
          : normalizedActCat === 'insurance'
            ? `${details.insurer || 'Travel'} Insurance${details.coverageAmount ? ` (${details.coverageAmount})` : ''}`.trim()
            : normalizedActCat === 'other'
              ? String(details.serviceName || details.serviceCategoryLabel || s.title || prev?.title || 'Agency Service').trim()
              : String(details.activityName || s.title || prev?.title || 'Activity').trim();
      const fallbackDesc =
        details.inclusions ||
        (Array.isArray(details.checklist) ? details.checklist.join(' · ') : '') ||
        (Array.isArray(details.benefits) ? details.benefits.join(' · ') : '') ||
        (Array.isArray(details.deliverables) ? details.deliverables.join(' · ') : '') ||
        (Array.isArray(details.inclusionsList) ? details.inclusionsList.join(' · ') : '') ||
        prev?.description ||
        '';
      const actDoc = await OperationActivity.create({
        operation: operationId,
        serviceCategory: normalizedActCat,
        title: String(s.title || fallbackActTitle),
        description: fallbackDesc,
        date: s.serviceDate ? new Date(s.serviceDate) : (prev?.date || firstDate),
        duration:
          details.slotTime ||
          details.timeSlot ||
          details.processingTime ||
          details.validity ||
          details.duration ||
          prev?.duration ||
          '',
        tripDay: 'Day 1',
        vendorName: vName,
        vendorCost: vCost,
        paidAmount,
        sellingPrice: sPrice,
        paymentStatus,
        referenceCode: refCode,
        ...commonMeta,
        details: {
          ...details,
          microServiceType: normalizedActCat,
        },
      });
      createdActivities.push(actDoc);
      if (vName) {
        ensureVendorInDirectory({
          vendorName: vName,
          type: normalizedActCat === 'activity' ? 'activity' : 'mixed',
        }).catch(console.error);
      }
    }
  }

  return { createdTransports, createdAccommodations, createdActivities };
}

const sanitizeMicroTravellers = (
  travellers: any[],
  guestName?: string,
  guestPhone = '',
  guestEmail = '',
  leadPanCard?: string
) => {
  const source =
    Array.isArray(travellers) && travellers.length > 0
      ? travellers
      : [{ id: 'T-1', name: guestName || 'Lead Guest', type: 'adult', phone: guestPhone, email: guestEmail }];

  return source.map((t: any, idx: number) => {
    const rawGender = String(t.gender || '').trim().toLowerCase();
    const gender = ['male', 'female', 'other'].includes(rawGender) ? rawGender : undefined;
    const dobStr = t.dob ? String(t.dob).trim() : '';
    let ageVal = t.age !== undefined && t.age !== '' && !isNaN(Number(t.age)) ? Number(t.age) : undefined;
    if (ageVal === undefined && dobStr) {
      const birth = new Date(dobStr);
      if (!isNaN(birth.getTime())) {
        const today = new Date();
        let calc = today.getFullYear() - birth.getFullYear();
        const m = today.getMonth() - birth.getMonth();
        if (m < 0 || (m === 0 && today.getDate() < birth.getDate())) calc--;
        if (calc >= 0) ageVal = calc;
      }
    }
    const passportNum = String(t.passportNumber || t.idNumber || '').trim().toUpperCase() || undefined;
    const rawPan = String(t.panCard || (idx === 0 ? leadPanCard || '' : '')).trim().toUpperCase() || undefined;
    const cleanPhone = idx === 0
      ? String(guestPhone || t.phone || '').trim()
      : String(t.phone || '').trim() || undefined;
    const cleanEmail = idx === 0
      ? String(guestEmail || t.email || '').trim() || undefined
      : String(t.email || '').trim() || undefined;

    const firstNameVal = String(t.firstName || '').trim();
    const lastNameVal = String(t.lastName || '').trim();
    const composedFullName = [firstNameVal, lastNameVal].filter(Boolean).join(' ').trim();
    const resolvedFullName =
      composedFullName ||
      String(t.name || '').trim() ||
      (idx === 0 ? (guestName || 'Lead Guest') : `Guest ${idx + 1}`);

    return {
      id: String(t.id || `T-${idx + 1}`),
      name: resolvedFullName,
      ...(firstNameVal ? { firstName: firstNameVal } : {}),
      ...(lastNameVal ? { lastName: lastNameVal } : {}),
      type: (['adult', 'child', 'infant'].includes(String(t.type)) ? t.type : 'adult') as 'adult' | 'child' | 'infant',
      ...(gender ? { gender } : {}),
      ...(dobStr ? { dob: dobStr } : {}),
      ...(ageVal !== undefined ? { age: ageVal } : {}),
      ...(cleanPhone ? { phone: cleanPhone } : {}),
      ...(cleanEmail ? { email: cleanEmail } : {}),
      ...(rawPan ? { panCard: rawPan } : {}),
      ...(passportNum ? { passportNumber: passportNum, idNumber: passportNum } : {}),
      ...(t.passportExpiry ? { passportExpiry: String(t.passportExpiry).trim() } : {}),
      ...(t.issuingCountry ? { issuingCountry: String(t.issuingCountry).trim() } : {}),
    };
  });
};

export const createMicroOperation = asyncHandler(async (req: Request, res: Response) => {
  const {
    bookingMode = 'booking',
    bookingTitle = '',
    guestName,
    guestPhone = '',
    guestEmail = '',
    isInternational = false,
    panCard = '',
    priceUnit = 'group',
    adults: reqAdults,
    children: reqChildren,
    infants: reqInfants,
    pax: reqPax,
    travellers = [],
    services = [],
    salespersonId,
    opsAssigneeId,
    collectionMethod,
    paymentMode = 'Razorpay Link',
    initialPaid = 0,
    transactionId = '',
    paymentRemarks = '',
    onlinePaymentAmount,
    placeOfSupply = 'Maharashtra (27)',
    customerGstin = '',
    billingAddress = '',
    notes = '',
    heroImage = '',
    galleryImages = [],
    highlights = [],
    inclusions = [],
    exclusions = [],
    policies = [],
    sourceEnquiryId,
    quotationOptions,
  } = req.body;

  if (!Array.isArray(services) || services.length === 0) {
    throw new AppError('Please add at least one service to create a micro booking/quote', 400);
  }

  const cleanTravellers = sanitizeMicroTravellers(travellers, guestName, guestPhone, guestEmail, panCard);

  const rosterAdults = cleanTravellers.filter((t: any) => t.type !== 'child' && t.type !== 'infant').length;
  const rosterChildren = cleanTravellers.filter((t: any) => t.type === 'child').length;
  const rosterInfants = cleanTravellers.filter((t: any) => t.type === 'infant').length;
  const resolvedAdults = Math.max(1, Number(reqAdults) || 0, rosterAdults);
  const resolvedChildren = Math.max(0, Number(reqChildren) || 0, rosterChildren);
  const resolvedInfants = Math.max(0, Number(reqInfants) || 0, rosterInfants);
  const paxCount = Math.max(1, Number(reqPax) || 0, resolvedAdults + resolvedChildren + resolvedInfants, cleanTravellers.length);
  const leadName = String(guestName || cleanTravellers[0]?.name || 'Guest').trim();

  const resolvedSalespersonId = salespersonId || req.user?._id;
  await validateOperationAssignees(opsAssigneeId || undefined, resolvedSalespersonId || undefined);

  const uniqueServiceTypes = Array.from(
    new Set(
      services
        .map((s: any) => String(s.serviceType || '').toLowerCase())
        .filter((t: string) => ['flight', 'hotel', 'train', 'activity', 'cab', 'visa', 'insurance', 'other'].includes(t))
    )
  );

  const firstSvc = services[0] || {};
  const firstDate = firstSvc.serviceDate ? new Date(firstSvc.serviceDate) : new Date();
  const lastDateRaw = services
    .map((s: any) => (s.details?.checkOut || s.details?.endDate || s.serviceDate ? new Date(s.details?.checkOut || s.details?.endDate || s.serviceDate) : firstDate))
    .sort((a: Date, b: Date) => b.getTime() - a.getTime())[0];

  const totalSelling = services.reduce((sum: number, s: any) => sum + (Number(s.sellingPrice) || 0), 0);
  const totalVendorCost = services.reduce((sum: number, s: any) => sum + (Number(s.vendorCost) || 0), 0);

  const serviceLabels: Record<string, string> = {
    flight: 'Flight',
    hotel: 'Hotel',
    train: 'Train',
    activity: 'Activity',
    cab: 'Transport',
    visa: 'Visa Assistance',
    insurance: 'Travel Insurance',
    other: 'Agency Service',
  };
  const resolvedTitle =
    String(bookingTitle || '').trim() ||
    (uniqueServiceTypes.length > 1
      ? `${uniqueServiceTypes.map((t) => serviceLabels[t] || t).join(' + ')} (${paxCount} Guests)`
      : String(firstSvc.title || `${serviceLabels[firstSvc.serviceType] || 'Micro'} Service`));

  const resolvedDestination =
    String(firstSvc.details?.city || firstSvc.details?.country || firstSvc.details?.region || firstSvc.details?.to || firstSvc.details?.drop || resolvedTitle).trim();

  const operationId = await getNextMicroOperationId();
  const publicToken = crypto.randomBytes(16).toString('hex');

  const isQuote = bookingMode === 'quote';
  const paidNum = Math.min(totalSelling, Math.max(0, Number(initialPaid) || 0));
  const isOnlineLink = !isQuote && (
    collectionMethod === 'online_link' ||
    (!collectionMethod && paymentMode === 'Razorpay Link' && paidNum <= 0)
  );
  const isOfflineConfirmed = !isQuote && !isOnlineLink;

  if (isOfflineConfirmed && paidNum <= 0) {
    throw new AppError(
      'Confirmed Micro Bookings cannot be punched without payment details. Enter an offline payment amount (> ₹0) to send for Finance Approval, or choose Client Online Pay Link.',
      400
    );
  }
  if (isOnlineLink && onlinePaymentAmount !== undefined && Number(onlinePaymentAmount) > totalSelling && totalSelling > 0) {
    throw new AppError('Requested online payment amount cannot exceed total selling amount.', 400);
  }

  const resolvedPriceUnit = ['person', 'couple', 'group', 'family'].includes(String(priceUnit))
    ? (priceUnit as 'person' | 'couple' | 'group' | 'family')
    : 'group';

  const operation = await Operation.create({
    operationId,
    operationCategory: 'micro',
    microServiceTypes: uniqueServiceTypes,
    publicToken,
    enquiry: sourceEnquiryId || undefined,
    priceUnit: resolvedPriceUnit,
    customer: {
      name: leadName,
      email: String(guestEmail || '').trim(),
      phone: String(guestPhone || '').trim(),
      pax: paxCount,
      adults: resolvedAdults,
      children: resolvedChildren,
      infants: resolvedInfants,
    },
    customers: [
      {
        name: leadName,
        email: String(guestEmail || '').trim(),
        phone: String(guestPhone || '').trim(),
        pax: paxCount,
        adults: resolvedAdults,
        children: resolvedChildren,
        infants: resolvedInfants,
      },
    ],
    destination: resolvedDestination,
    travelDates: {
      start: isNaN(firstDate.getTime()) ? new Date() : firstDate,
      end: isNaN(lastDateRaw?.getTime()) ? firstDate : lastDateRaw,
    },
    assignedTo: opsAssigneeId || undefined,
    salesperson: resolvedSalespersonId || undefined,
    sellingPrice: totalSelling,
    totalVendorCost,
    grossProfit: totalSelling - totalVendorCost,
    profitPercentage: totalSelling > 0 ? Math.round(((totalSelling - totalVendorCost) / totalSelling) * 100) : 0,
    // Confirmed Micro Bookings stay in 'planning' until Finance approves offline payment or Client completes online payment
    status: 'planning',
    notes: String(notes || '').trim(),
    microMeta: {
      title: resolvedTitle,
      bookingMode,
      isQuote,
      collectionMethod: isQuote ? undefined : (isOnlineLink ? 'online_link' : 'offline'),
      pendingFinanceApproval: isOfflineConfirmed && paidNum > 0,
      priceUnit: resolvedPriceUnit,
      adultsCount: resolvedAdults,
      childrenCount: resolvedChildren,
      infantsCount: resolvedInfants,
      paxCount,
      isInternational: Boolean(isInternational),
      ...(String(panCard || cleanTravellers[0]?.panCard || '').trim()
        ? { panCard: String(panCard || cleanTravellers[0]?.panCard || '').trim().toUpperCase() }
        : {}),
      placeOfSupply,
      customerGstin: String(customerGstin || '').trim().toUpperCase() || undefined,
      billingAddress: String(billingAddress || '').trim() || undefined,
      invoiceNumber: `INV-${operationId.replace('MB-', '')}`,
      invoiceDate: new Date().toISOString().split('T')[0],
      travellers: cleanTravellers,
      quotationOptions: Array.isArray(quotationOptions) ? quotationOptions : undefined,
      ...(heroImage ? { heroImage } : {}),
      ...(Array.isArray(galleryImages) && galleryImages.length > 0 ? { galleryImages } : {}),
      ...(Array.isArray(highlights) && highlights.length > 0 ? { highlights } : {}),
      ...(Array.isArray(inclusions) && inclusions.length > 0 ? { inclusions } : {}),
      ...(Array.isArray(exclusions) && exclusions.length > 0 ? { exclusions } : {}),
      ...(Array.isArray(policies) && policies.length > 0 ? { policies } : {}),
    },
  });

  const { createdTransports, createdAccommodations, createdActivities } = await syncMicroServiceChildren({
    operationId: operation._id,
    services,
    resolvedTitle,
    paxCount,
    firstDate,
  });

  const createdPayments: any[] = [];
  const clientWebsiteBase = process.env.CLIENT_URL || 'https://www.letslivetours.com';

  const inferredMicroPayCategory: 'flight' | 'hotel' | 'land' | 'visa' | 'insurance' | 'all' =
    uniqueServiceTypes.length > 0 && uniqueServiceTypes.every((t) => ['flight', 'train', 'cab'].includes(t))
      ? 'flight'
      : uniqueServiceTypes.length === 1 && uniqueServiceTypes[0] === 'hotel'
        ? 'hotel'
        : uniqueServiceTypes.length === 1 && uniqueServiceTypes[0] === 'visa'
          ? 'visa'
          : uniqueServiceTypes.length === 1 && uniqueServiceTypes[0] === 'insurance'
            ? 'insurance'
            : uniqueServiceTypes.length === 1 && uniqueServiceTypes[0] === 'activity'
              ? 'land'
              : 'all';

  if (isOfflineConfirmed && paidNum > 0) {
    // Offline / manual initial payment ALWAYS routes through Finance Approval just like regular Bookings
    const cp = await CustomerPayment.create({
      operation: operation._id,
      milestone: paidNum >= totalSelling ? 'Full Payment' : 'Advance Deposit',
      category: inferredMicroPayCategory,
      amount: paidNum,
      paidAmount: 0,
      status: 'upcoming',
      financeStatus: 'pending_approval',
      requestedBy: req.user?._id,
      financeDetails: {
        paidAmount: paidNum,
        mode: paymentMode || 'upi',
        transactionId: String(transactionId || '').trim() || '-',
        remarks: String(paymentRemarks || '').trim() || `Micro Booking ${operationId} offline payment — awaiting finance approval`,
        requestedBy: req.user?._id,
      },
      dueDate: new Date(),
    });
    createdPayments.push(cp);
    if (totalSelling > paidNum) {
      const remCp = await CustomerPayment.create({
        operation: operation._id,
        milestone: 'Balance Payment',
        category: inferredMicroPayCategory,
        amount: totalSelling - paidNum,
        paidAmount: 0,
        status: 'upcoming',
        dueDate: firstDate,
      });
      remCp.paymentLink = `${clientWebsiteBase.replace(/\/$/, '')}/pay-installment/${remCp._id}`;
      remCp.paymentLinkEnabled = true;
      await remCp.save();
      createdPayments.push(remCp);
    }
  } else if (totalSelling > 0) {
    const requestedOnlineAmt = isOnlineLink && Number(onlinePaymentAmount) > 0
      ? Math.min(totalSelling, Math.max(1, Math.round(Number(onlinePaymentAmount))))
      : totalSelling;
    const cp = await CustomerPayment.create({
      operation: operation._id,
      milestone: isQuote
        ? 'Full Service Quote Payment'
        : (requestedOnlineAmt < totalSelling ? 'Advance Online Deposit' : 'Full Service Invoice'),
      category: inferredMicroPayCategory,
      amount: requestedOnlineAmt,
      paidAmount: 0,
      status: 'upcoming',
      dueDate: firstDate,
    });
    cp.paymentLink = `${clientWebsiteBase.replace(/\/$/, '')}/pay-installment/${cp._id}`;
    cp.paymentLinkEnabled = true;
    await cp.save();
    createdPayments.push(cp);

    if (!isQuote && requestedOnlineAmt < totalSelling) {
      const balCp = await CustomerPayment.create({
        operation: operation._id,
        milestone: 'Balance Payment',
        category: inferredMicroPayCategory,
        amount: totalSelling - requestedOnlineAmt,
        paidAmount: 0,
        status: 'upcoming',
        dueDate: firstDate,
      });
      balCp.paymentLink = `${clientWebsiteBase.replace(/\/$/, '')}/pay-installment/${balCp._id}`;
      balCp.paymentLinkEnabled = true;
      await balCp.save();
      createdPayments.push(balCp);
    }
  }

  if (sourceEnquiryId) {
    const staffName = req.user ? `${req.user.firstName} ${req.user.lastName || ''}`.trim() : 'Sales';
    const existingEnq = await Enquiry.findById(sourceEnquiryId).select('status').lean();
    const isAlreadyConverted = existingEnq?.status === 'converted';

    if (isQuote) {
      await Enquiry.findByIdAndUpdate(sourceEnquiryId, {
        ...(isAlreadyConverted ? {} : { status: 'whatsapp-sent' }),
        microServices: uniqueServiceTypes,
        $push: {
          timeline: {
            type: 'system',
            title: `Micro Quote ${operationId} created`,
            description: `${resolvedTitle} · ₹${totalSelling.toLocaleString('en-IN')}`,
            by: req.user?._id,
            byName: staffName,
            date: new Date(),
            meta: { operationId: operation._id, operationCode: operationId, totalSelling, isQuote: true },
          },
        },
      }).catch(console.error);
    } else if (isOfflineConfirmed) {
      // Do NOT mark Enquiry 'converted' until Finance approves!
      await Enquiry.findByIdAndUpdate(sourceEnquiryId, {
        ...(isAlreadyConverted ? {} : { status: 'negotiation' }),
        microServices: uniqueServiceTypes,
        $push: {
          notes: {
            text: `Micro Booking ${operationId} created by ${staffName}. Offline payment of ₹${paidNum.toLocaleString('en-IN')} (${paymentMode}) submitted for Finance Approval.`,
            date: new Date(),
            by: req.user?._id,
          },
          timeline: {
            type: 'status_change',
            title: `Micro Booking #${operationId} Created (Pending Finance)`,
            description: `${resolvedTitle} · ₹${paidNum.toLocaleString('en-IN')} via ${paymentMode} awaiting finance approval before confirming.`,
            by: req.user?._id,
            byName: staffName,
            date: new Date(),
            meta: { operationId: operation._id, operationCode: operationId, totalSelling, paid: paidNum, mode: paymentMode, pendingApproval: true },
          },
        },
      }).catch(console.error);
    } else {
      // Online pay link — do NOT mark Enquiry 'converted' until client pays online!
      const reqAmt = createdPayments[0]?.amount || totalSelling;
      await Enquiry.findByIdAndUpdate(sourceEnquiryId, {
        ...(isAlreadyConverted ? {} : { status: 'whatsapp-sent' }),
        microServices: uniqueServiceTypes,
        $push: {
          notes: {
            text: `Micro Booking ${operationId} pay link generated by ${staffName} for ₹${reqAmt.toLocaleString('en-IN')} (Total: ₹${totalSelling.toLocaleString('en-IN')}). Awaiting client online payment.`,
            date: new Date(),
            by: req.user?._id,
          },
          timeline: {
            type: 'status_change',
            title: `Micro Booking #${operationId} — Client Pay Link Sent`,
            description: `${resolvedTitle} · ₹${reqAmt.toLocaleString('en-IN')} requested online (Total ₹${totalSelling.toLocaleString('en-IN')}). Will confirm automatically once paid.`,
            by: req.user?._id,
            byName: staffName,
            date: new Date(),
            meta: { operationId: operation._id, operationCode: operationId, totalSelling, requestedAmount: reqAmt, onlinePayLink: true },
          },
        },
      }).catch(console.error);
    }
  }

  await logActivity({
    req,
    action: 'create',
    entity: 'operation',
    entityId: String(operation._id),
    entityName: operationId,
    description: `Created Micro ${isQuote ? 'Quotation' : 'Booking'} ${operationId} for ${leadName} (₹${totalSelling.toLocaleString('en-IN')})`,
    meta: { operationCategory: 'micro', microServiceTypes: uniqueServiceTypes, totalSelling },
  });

  res.status(201).json({
    status: 'success',
    data: {
      operation,
      transports: createdTransports,
      accommodations: createdAccommodations,
      activities: createdActivities,
      customerPayments: createdPayments,
    },
  });
});

// Update existing Micro Quotation / Booking (services, travellers, pricing, GST meta)
export const updateMicroOperation = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const operation = await Operation.findById(id);
  if (!operation) throw new AppError('Micro booking/quote not found', 404);

  const {
    bookingMode = (operation.microMeta as any)?.bookingMode || 'quote',
    bookingTitle = '',
    guestName,
    guestPhone = '',
    guestEmail = '',
    isInternational,
    panCard,
    priceUnit,
    adults: reqAdults,
    children: reqChildren,
    infants: reqInfants,
    pax: reqPax,
    travellers = [],
    services = [],
    salespersonId,
    opsAssigneeId,
    placeOfSupply = 'Maharashtra (27)',
    customerGstin = '',
    billingAddress = '',
    notes = '',
    heroImage,
    galleryImages,
    highlights,
    inclusions,
    exclusions,
    policies,
  } = req.body;

  if (!Array.isArray(services) || services.length === 0) {
    throw new AppError('Please keep at least one service on the micro booking/quote', 400);
  }

  const cleanTravellers = sanitizeMicroTravellers(
    travellers,
    guestName || operation.customer?.name,
    guestPhone,
    guestEmail,
    panCard !== undefined ? panCard : (operation.microMeta as any)?.panCard
  );

  const rosterAdults = cleanTravellers.filter((t: any) => t.type !== 'child' && t.type !== 'infant').length;
  const rosterChildren = cleanTravellers.filter((t: any) => t.type === 'child').length;
  const rosterInfants = cleanTravellers.filter((t: any) => t.type === 'infant').length;
  const resolvedAdults = Math.max(1, Number(reqAdults) || 0, rosterAdults);
  const resolvedChildren = Math.max(0, Number(reqChildren) || 0, rosterChildren);
  const resolvedInfants = Math.max(0, Number(reqInfants) || 0, rosterInfants);
  const paxCount = Math.max(1, Number(reqPax) || 0, resolvedAdults + resolvedChildren + resolvedInfants, cleanTravellers.length);
  const leadName = String(guestName || cleanTravellers[0]?.name || 'Guest').trim();

  await validateOperationAssignees(opsAssigneeId || undefined, salespersonId || undefined);

  const uniqueServiceTypes = Array.from(
    new Set(
      services
        .map((s: any) => String(s.serviceType || '').toLowerCase())
        .filter((t: string) => ['flight', 'hotel', 'train', 'activity', 'cab', 'visa', 'insurance', 'other'].includes(t))
    )
  );

  const firstSvc = services[0] || {};
  const firstDate = firstSvc.serviceDate ? new Date(firstSvc.serviceDate) : (operation.travelDates?.start || new Date());
  const lastDateRaw = services
    .map((s: any) => (s.details?.checkOut || s.details?.endDate || s.serviceDate ? new Date(s.details?.checkOut || s.details?.endDate || s.serviceDate) : firstDate))
    .sort((a: Date, b: Date) => b.getTime() - a.getTime())[0];

  const totalSelling = services.reduce((sum: number, s: any) => sum + (Number(s.sellingPrice) || 0), 0);
  const totalVendorCost = services.reduce((sum: number, s: any) => sum + (Number(s.vendorCost) || 0), 0);

  const serviceLabels: Record<string, string> = {
    flight: 'Flight',
    hotel: 'Hotel',
    train: 'Train',
    activity: 'Activity',
    cab: 'Transport',
    visa: 'Visa Assistance',
    insurance: 'Travel Insurance',
    other: 'Agency Service',
  };
  const resolvedTitle =
    String(bookingTitle || '').trim() ||
    (uniqueServiceTypes.length > 1
      ? `${uniqueServiceTypes.map((t) => serviceLabels[t] || t).join(' + ')} (${paxCount} Guests)`
      : String(firstSvc.title || `${serviceLabels[firstSvc.serviceType] || 'Micro'} Service`));
  const resolvedDestination =
    String(firstSvc.details?.city || firstSvc.details?.country || firstSvc.details?.region || firstSvc.details?.to || firstSvc.details?.drop || resolvedTitle).trim();

  const [prevTr, prevAcc, prevAct] = await Promise.all([
    OperationTransport.find({ operation: operation._id }).lean(),
    OperationAccommodation.find({ operation: operation._id }).lean(),
    OperationActivity.find({ operation: operation._id }).lean(),
  ]);
  const preservedOpsMap: Record<string, any> = {};
  [...prevTr, ...prevAcc, ...prevAct].forEach((doc: any) => {
    preservedOpsMap[String(doc._id)] = doc;
  });

  await Promise.all([
    OperationTransport.deleteMany({ operation: operation._id }),
    OperationAccommodation.deleteMany({ operation: operation._id }),
    OperationActivity.deleteMany({ operation: operation._id }),
  ]);

  const { createdTransports, createdAccommodations, createdActivities } = await syncMicroServiceChildren({
    operationId: operation._id,
    services,
    resolvedTitle,
    paxCount,
    firstDate,
    preservedOpsMap,
  });

  const computedTotalCost = [...createdTransports, ...createdAccommodations, ...createdActivities].reduce(
    (sum: number, item: any) => sum + (Number(item.vendorCost) || 0),
    0
  );

  const existingMeta = (operation.microMeta as Record<string, any>) || {};
  const resolvedPriceUnit = ['person', 'couple', 'group', 'family'].includes(String(priceUnit || ''))
    ? (priceUnit as 'person' | 'couple' | 'group' | 'family')
    : (operation.priceUnit || existingMeta.priceUnit || 'group');
  operation.priceUnit = resolvedPriceUnit as any;
  operation.operationCategory = 'micro';
  operation.microServiceTypes = uniqueServiceTypes;
  operation.customer = {
    name: leadName,
    email: String(guestEmail || '').trim(),
    phone: String(guestPhone || '').trim(),
    pax: paxCount,
    adults: resolvedAdults,
    children: resolvedChildren,
    infants: resolvedInfants,
  };
  operation.customers = [
    {
      name: leadName,
      email: String(guestEmail || '').trim(),
      phone: String(guestPhone || '').trim(),
      pax: paxCount,
      adults: resolvedAdults,
      children: resolvedChildren,
      infants: resolvedInfants,
    },
  ];
  operation.destination = resolvedDestination;
  operation.travelDates = {
    start: isNaN(firstDate.getTime()) ? new Date() : firstDate,
    end: isNaN(lastDateRaw?.getTime()) ? firstDate : lastDateRaw,
  };
  if (opsAssigneeId !== undefined) operation.assignedTo = opsAssigneeId || undefined;
  if (salespersonId) operation.salesperson = salespersonId;
  operation.sellingPrice = totalSelling;
  operation.totalVendorCost = computedTotalCost;
  operation.grossProfit = totalSelling - computedTotalCost;
  operation.profitPercentage = totalSelling > 0 ? Math.round(((totalSelling - computedTotalCost) / totalSelling) * 100) : 0;
  operation.notes = String(notes || '').trim();
  if (bookingMode === 'booking' && operation.status === 'planning') {
    operation.status = 'booked';
  }
  if (!operation.publicToken) {
    operation.publicToken = crypto.randomBytes(16).toString('hex');
  }
  operation.microMeta = {
    ...existingMeta,
    title: resolvedTitle,
    bookingMode,
    isQuote: bookingMode === 'quote',
    priceUnit: resolvedPriceUnit,
    adultsCount: resolvedAdults,
    childrenCount: resolvedChildren,
    infantsCount: resolvedInfants,
    paxCount,
    ...(isInternational !== undefined ? { isInternational: Boolean(isInternational) } : {}),
    ...(panCard !== undefined
      ? { panCard: String(panCard || '').trim().toUpperCase() || undefined }
      : cleanTravellers[0]?.panCard
        ? { panCard: cleanTravellers[0].panCard }
        : {}),
    ...(placeOfSupply ? { placeOfSupply } : {}),
    ...(customerGstin ? { customerGstin: String(customerGstin).trim().toUpperCase() } : {}),
    ...(billingAddress ? { billingAddress: String(billingAddress).trim() } : {}),
    ...(heroImage !== undefined ? { heroImage } : {}),
    ...(Array.isArray(galleryImages) ? { galleryImages } : {}),
    ...(Array.isArray(highlights) ? { highlights } : {}),
    ...(Array.isArray(inclusions) ? { inclusions } : {}),
    ...(Array.isArray(exclusions) ? { exclusions } : {}),
    ...(Array.isArray(policies) ? { policies } : {}),
    travellers: cleanTravellers,
  };
  await operation.save();

  if (operation.enquiry) {
    await Enquiry.findByIdAndUpdate(operation.enquiry, {
      microServices: uniqueServiceTypes,
    }).catch(console.error);
  }

  // Keep unpaid single installment in sync with edited total selling price
  const existingPayments = await CustomerPayment.find({ operation: operation._id });
  if (existingPayments.length === 1 && (existingPayments[0].paidAmount || 0) === 0 && (!existingPayments[0].financeStatus || existingPayments[0].financeStatus === 'none')) {
    existingPayments[0].amount = totalSelling;
    await existingPayments[0].save();
  }

  await logActivity({
    req,
    action: 'update',
    entity: 'operation',
    entityId: String(operation._id),
    entityName: operation.operationId,
    description: `Updated Micro ${bookingMode === 'quote' ? 'Quotation' : 'Booking'} ${operation.operationId} (₹${totalSelling.toLocaleString('en-IN')})`,
    meta: { operationCategory: 'micro', microServiceTypes: uniqueServiceTypes, totalSelling },
  });

  res.status(200).json({
    status: 'success',
    data: {
      operation,
      transports: createdTransports,
      accommodations: createdAccommodations,
      activities: createdActivities,
      customerPayments: existingPayments,
    },
  });
});

// Public Customer View for Micro Quotation / Booking Web Link
export const getPublicMicroOperation = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const token = String(req.query.token || '').trim();

  const operation = await Operation.findById(id).lean();
  if (!operation) throw new AppError('Micro booking/quote not found', 404);

  if (operation.publicToken && token !== operation.publicToken) {
    throw new AppError('Invalid or expired access token', 403);
  }

  const [transports, accommodations, activities, customerPayments] = await Promise.all([
    OperationTransport.find({ operation: operation._id }).sort({ 'legs.0.date': 1, createdAt: 1 }).lean(),
    OperationAccommodation.find({ operation: operation._id }).sort({ checkIn: 1, createdAt: 1 }).lean(),
    OperationActivity.find({ operation: operation._id }).sort({ date: 1, createdAt: 1 }).lean(),
    CustomerPayment.find({ operation: operation._id }).sort({ dueDate: 1 }).lean(),
  ]);

  const totalBilled = customerPayments.reduce((s, cp) => s + (cp.amount || 0), 0) || operation.sellingPrice || 0;
  const totalPaid = customerPayments.reduce((s, cp) => s + (cp.paidAmount || 0), 0);
  const pendingAmount = Math.max(0, totalBilled - totalPaid);
  const isPaymentDone = Boolean(
    operation.status !== 'cancelled' &&
      (totalBilled > 0
        ? totalPaid >= totalBilled
        : ['booked', 'vendor-confirmed', 'ready-to-go', 'in-progress', 'completed'].includes(operation.status))
  );

  const mappedTransports = transports.map((t: any) => {
    const safeDetails = { ...(t.details || {}) };
    if (!isPaymentDone) {
      delete safeDetails.pnr;
      delete safeDetails.ticketUrl;
      delete safeDetails.ticketCode;
      delete safeDetails.confirmationNo;
    }
    const legPnrs = Array.isArray(t.legs)
      ? Array.from(new Set(t.legs.map((lg: any) => String(lg?.pnr || '').trim()).filter(Boolean)))
      : [];
    const legTicketUrl = Array.isArray(t.legs)
      ? String(t.legs.find((lg: any) => lg?.ticketUrl)?.ticketUrl || '').trim()
      : '';
    const safeLegs = Array.isArray(t.legs)
      ? t.legs.map((lg: any) => {
          if (isPaymentDone) return lg;
          return { ...lg, pnr: '', ticketUrl: '' };
        })
      : [];
    if (!isPaymentDone && Array.isArray(safeDetails.legs)) {
      safeDetails.legs = safeDetails.legs.map((lg: any) => ({ ...lg, pnr: '', ticketUrl: '' }));
    }
    return {
      _id: t._id,
      type: t.type,
      title: t.title,
      airline: t.airline,
      flightNumber: t.flightNumber,
      pnr: isPaymentDone ? (t.pnr || safeDetails.pnr || legPnrs.join(' · ') || '') : '',
      referenceCode: isPaymentDone ? (t.referenceCode || t.pnr || safeDetails.pnr || legPnrs[0] || '') : '',
      ticketUrl: isPaymentDone ? (t.ticketUrl || safeDetails.ticketUrl || legTicketUrl || '') : '',
      sellingPrice: t.sellingPrice,
      serviceDate: t.serviceDate,
      optionGroup: t.optionGroup,
      logoUrl: t.logoUrl || safeDetails.logoUrl || '',
      details: safeDetails,
      legs: safeLegs,
    };
  });

  await resolveMissingTransportLogos(mappedTransports);

  // Return strictly customer-safe fields (no vendor costs, vendor names, or profit margins)
  // Gate PNR, booking reference codes, and downloadable ticket links behind completed payment.
  res.status(200).json({
    status: 'success',
    data: {
      operation: {
        _id: operation._id,
        operationId: operation.operationId,
        operationCategory: operation.operationCategory || 'micro',
        microServiceTypes: operation.microServiceTypes || [],
        priceUnit: operation.priceUnit || (operation.microMeta as any)?.priceUnit || 'group',
        customer: operation.customer,
        customers: operation.customers,
        destination: operation.destination,
        travelDates: operation.travelDates,
        sellingPrice: totalBilled,
        totalPaid,
        pendingAmount,
        isPaymentDone,
        status: operation.status,
        microMeta: operation.microMeta || {},
        createdAt: operation.createdAt,
      },
      transports: mappedTransports,
      accommodations: accommodations.map((a: any) => {
        const safeDetails = { ...(a.details || {}) };
        if (!isPaymentDone) {
          delete safeDetails.confirmationNo;
          delete safeDetails.ticketUrl;
        }
        return {
          _id: a._id,
          type: a.type,
          name: a.name,
          area: a.area,
          roomCategory: a.roomCategory,
          mealPlan: a.mealPlan,
          checkIn: a.checkIn,
          checkOut: a.checkOut,
          nights: a.nights,
          rooms: a.rooms,
          confirmationNumber: isPaymentDone ? a.confirmationNumber : '',
          sellingPrice: a.sellingPrice,
          optionGroup: a.optionGroup,
          details: safeDetails,
        };
      }),
      activities: activities.map((act: any) => {
        const safeDetails = { ...(act.details || {}) };
        if (!isPaymentDone) {
          delete safeDetails.ticketUrl;
          delete safeDetails.referenceCode;
        }
        return {
          _id: act._id,
          serviceCategory: act.serviceCategory || act.details?.microServiceType || 'activity',
          title: act.title,
          description: act.description,
          date: act.date,
          duration: act.duration,
          referenceCode: isPaymentDone ? act.referenceCode : '',
          sellingPrice: act.sellingPrice,
          optionGroup: act.optionGroup,
          details: safeDetails,
        };
      }),
      customerPayments: customerPayments.map((cp: any) => ({
        _id: cp._id,
        milestone: cp.milestone,
        amount: cp.amount,
        paidAmount: cp.paidAmount,
        status: cp.status,
        financeStatus: cp.financeStatus || 'none',
        pendingFinanceAmount: cp.financeStatus === 'pending_approval' ? Number(cp.financeDetails?.paidAmount) || 0 : 0,
        paymentMode: cp.paymentMode || '',
        dueDate: cp.dueDate,
        paidDate: cp.paidDate,
        paymentLink: cp.paymentLink,
      })),
    },
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
//  CUSTOM AIRPORTS DIRECTORY (GLOBAL MANUAL SAVE FOR IATA DROPDOWN)
// ═══════════════════════════════════════════════════════════════════════════════

export const getCustomAirports = asyncHandler(async (_req: Request, res: Response) => {
  const airports = await CustomAirport.find()
    .sort({ updatedAt: -1 })
    .select('iata city name country createdAt updatedAt')
    .lean();

  res.json({
    status: 'success',
    data: airports,
  });
});

export const saveCustomAirport = asyncHandler(async (req: Request, res: Response) => {
  const rawIata = String(req.body?.iata || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
  const city = String(req.body?.city || '').trim().slice(0, 120);
  const name = String(req.body?.name || '').trim().slice(0, 200);
  const country = String(req.body?.country || '').trim().slice(0, 100);

  if (!rawIata || !city) {
    throw new AppError('Both Airport IATA/Code and City are required', 400);
  }

  const userId = (req as Request & { user?: { _id?: mongoose.Types.ObjectId } }).user?._id;

  const saved = await CustomAirport.findOneAndUpdate(
    { iata: rawIata, city },
    {
      $set: {
        iata: rawIata,
        city,
        name: name || `${city} Airport`,
        country: country || 'Custom',
        ...(userId ? { createdBy: userId } : {}),
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  ).lean();

  res.status(201).json({
    status: 'success',
    data: saved,
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
//  CUSTOM AIRLINES DIRECTORY (GLOBAL MANUAL SAVE FOR FLIGHT LOGOS)
// ═══════════════════════════════════════════════════════════════════════════════

export const getCustomAirlines = asyncHandler(async (_req: Request, res: Response) => {
  const airlines = await CustomAirline.find()
    .sort({ updatedAt: -1 })
    .select('name code localImage primaryColor accentColor aliases createdAt updatedAt')
    .lean();

  res.json({
    status: 'success',
    data: airlines,
  });
});

export const saveCustomAirline = asyncHandler(async (req: Request, res: Response) => {
  const name = String(req.body?.name || '').trim().slice(0, 120);
  const rawCode = String(req.body?.code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  const code = rawCode || name.replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || 'FL';
  const localImage = String(req.body?.localImage || req.body?.logoUrl || '').trim();
  const primaryColor = String(req.body?.primaryColor || '#004d5e').trim() || '#004d5e';
  const accentColor = String(req.body?.accentColor || '#F5A623').trim() || '#F5A623';
  const rawAliases = Array.isArray(req.body?.aliases) ? req.body.aliases : [];
  const aliases = Array.from(
    new Set([name.toLowerCase(), code.toLowerCase(), ...rawAliases.map((a: any) => String(a || '').trim().toLowerCase())].filter(Boolean))
  );

  if (!name) {
    throw new AppError('Airline name is required', 400);
  }

  const userId = (req as Request & { user?: { _id?: mongoose.Types.ObjectId } }).user?._id;

  const saved = await CustomAirline.findOneAndUpdate(
    { name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
    {
      $set: {
        name,
        code,
        ...(localImage ? { localImage } : {}),
        primaryColor,
        accentColor,
        aliases,
        ...(userId ? { createdBy: userId } : {}),
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  ).lean();

  res.status(201).json({
    status: 'success',
    data: saved,
  });
});
