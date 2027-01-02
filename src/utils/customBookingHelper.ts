import mongoose from 'mongoose';
import Booking, { IBooking, IPendingJoiner } from '../models/Booking.js';
import Operation from '../models/Operation.js';
import CustomerPayment from '../models/CustomerPayment.js';
import Enquiry from '../models/Enquiry.js';
import Package from '../models/Package.js';
import { autoCreateOperationFromBooking, syncEnquiryOnBookingPaymentSuccess } from './operationBuilder.js';
import { redeemCoinsAtomically } from '../services/coinService.js';

const PLACEHOLDER_TRAVELLER_REGEX = /^(?:guest|traveller|passenger)\s+\d+$/i;

export function calculateAgeFromDob(dob?: Date | string): number | undefined {
  if (!dob) return undefined;
  const d = new Date(dob);
  if (isNaN(d.getTime())) return undefined;
  const today = new Date();
  let age = today.getFullYear() - d.getFullYear();
  const m = today.getMonth() - d.getMonth();
  if (m < 0 || (m === 0 && today.getDate() < d.getDate())) {
    age--;
  }
  return age >= 0 ? age : undefined;
}

export function isPlaceholderTravellerName(name?: string): boolean {
  if (!name) return true;
  return PLACEHOLDER_TRAVELLER_REGEX.test(name.trim());
}

/**
 * Matches an incoming traveller against already-recorded non-placeholder travellers
 * so returning payers (paying another installment for themselves) don't duplicate
 * traveller rows or trigger duplicate per-person/couple charges.
 */
export function findMatchingTravellerIndex(existingList: any[], candidate: any): number {
  const candName = String(candidate?.name || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const candPassport = String(candidate?.passportNumber || '').trim().toUpperCase();
  const candPhone = String(candidate?.phone || '').replace(/\D/g, '').slice(-10);

  return existingList.findIndex((existing) => {
    if (!existing || isPlaceholderTravellerName(existing.name)) return false;
    const exPassport = String(existing.passportNumber || '').trim().toUpperCase();
    if (candPassport && exPassport && candPassport === exPassport) return true;
    const exName = String(existing.name || '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (candName && exName && candName === exName) {
      const exPhone = String(existing.phone || '').replace(/\D/g, '').slice(-10);
      if (!candPhone || !exPhone || candPhone === exPhone) return true;
    }
    return false;
  });
}

/**
 * Finds the active shared Booking for a custom itinerary package.
 * Abandoned online checkouts (`bookingStatus: 'pending'` with `paidAmount: 0`)
 * are ignored so unpaid drop-offs never block genuine bookings.
 */
export async function findActiveBookingForCustomPackage(packageId: string | mongoose.Types.ObjectId) {
  return Booking.findOne({
    package: packageId,
    bookingStatus: { $nin: ['cancelled', 'eliminated'] },
    $or: [
      { paidAmount: { $gt: 0 } },
      { bookingStatus: { $in: ['confirmed', 'staff-confirmed', 'vendor-confirmed', 'ready-to-go', 'in-progress', 'completed'] } },
    ],
  }).sort({ createdAt: 1 });
}

export interface GroupBookingSummary {
  hasActiveBooking: boolean;
  bookingId: string;
  bookingCode: string;
  totalAmount: number;
  paidAmount: number;
  remainingAmount: number;
  paymentStatus: string;
  expectedPax: number;
  billedPax: number;
  bookedCount: number;
  travellers: { name: string; age?: number; type: 'adult' | 'child' | 'infant' }[];
}

/**
 * Builds a privacy-safe summary of people who have already booked via a custom itinerary link.
 * Exposes only booking progress + each joined traveller's name, age, and type.
 */
export async function buildGroupBookingSummary(
  pkg: { _id: any; isCustom?: boolean; adultCount?: number; childCount?: number; price?: number; priceUnit?: string },
  preloadedBooking?: IBooking | null
): Promise<GroupBookingSummary | null> {
  if (!pkg?.isCustom) return null;

  const booking = preloadedBooking !== undefined
    ? preloadedBooking
    : await findActiveBookingForCustomPackage(pkg._id);

  if (!booking) return null;

  const rawDetails = Array.isArray(booking.travellersDetails) ? booking.travellersDetails : [];
  const joinedDetails = rawDetails.filter((t) => !isPlaceholderTravellerName(t?.name));

  // Fallback to primaryTraveller if travellersDetails is empty
  const travellersList = joinedDetails.length > 0
    ? joinedDetails.map((t) => ({
        name: String(t.name || '').trim(),
        age: t.age ?? calculateAgeFromDob(t.dob),
        type: (t.type || 'adult') as 'adult' | 'child' | 'infant',
      }))
    : booking.primaryTraveller?.firstName
      ? [
          {
            name: `${booking.primaryTraveller.firstName} ${booking.primaryTraveller.lastName || ''}`.trim(),
            age: booking.primaryTraveller.age ?? calculateAgeFromDob(booking.primaryTraveller.dob),
            type: 'adult' as const,
          },
        ]
      : [];

  const totalAmount = booking.totalAmount || 0;
  const paidAmount = booking.paidAmount || 0;
  const remainingAmount = Math.max(0, totalAmount - paidAmount);
  const expectedPax = (pkg.adultCount || 0) + (pkg.childCount || 0) || Math.max(travellersList.length, 1);
  const paxFromTravellers = Math.max(
    (booking.travellers?.adults || 1) + (booking.travellers?.children || 0),
    travellersList.length,
    1
  );
  const basePrice = pkg.price || 0;
  const preDiscountBase = totalAmount + (booking.discountAmount || 0) - (booking.hotelUpgradeTotal || 0);
  let billedPax = paxFromTravellers;
  if (pkg.priceUnit === 'person' && basePrice > 0) {
    billedPax = Math.max(billedPax, Math.round(preDiscountBase / basePrice));
  } else if (pkg.priceUnit === 'couple' && basePrice > 0) {
    billedPax = Math.max(billedPax, Math.round(preDiscountBase / basePrice) * 2);
  } else if (pkg.priceUnit === 'group' || pkg.priceUnit === 'family') {
    billedPax = Math.max(billedPax, expectedPax);
  }

  return {
    hasActiveBooking: true,
    bookingId: String(booking._id),
    bookingCode: booking.bookingId || String(booking._id).slice(-6).toUpperCase(),
    totalAmount,
    paidAmount,
    remainingAmount,
    paymentStatus: booking.paymentStatus,
    expectedPax,
    billedPax,
    bookedCount: travellersList.length,
    travellers: travellersList,
  };
}

/**
 * Splits/updates an Operation's CustomerPayment schedule when a payment lands.
 * Ensures each member / payment-mode leg creates a clean paid card and deducts from the Balance card.
 */
async function syncCustomGroupPaymentToOperation(
  operationId: mongoose.Types.ObjectId,
  bookingId: mongoose.Types.ObjectId,
  isMultiBookingOp: boolean,
  creditedAmount: number,
  totalAmountDelta: number,
  txnId: string,
  payerName: string,
  paymentMethod = 'razorpay'
) {
  if (creditedAmount <= 0 && totalAmountDelta <= 0) return;

  // Idempotency against CustomerPayment
  if (creditedAmount > 0 && txnId) {
    const existingByTxn = await CustomerPayment.findOne({
      operation: operationId,
      transactionId: txnId,
    });
    if (existingByTxn) return;
  }

  const isCoins = paymentMethod === 'coins';
  const labelName = isCoins
    ? (payerName ? `${payerName} (Let's Live Coins)` : "Paid via Let's Live Coins")
    : (payerName ? `${payerName} (Group Payment)` : 'Online Payment');
  const remarkText = isCoins
    ? `Settled via Let's Live Coins${payerName ? ` by ${payerName}` : ''}`
    : `Paid online by ${payerName || 'traveller'}`;

  // If this payment came from adding an unbilled extra person (`totalAmountDelta > 0`),
  // record their paid portion separately and add any unpaid difference without shrinking
  // existing group members' pending balance cards.
  if (totalAmountDelta > 0) {
    const paidAgainstDelta = Math.min(creditedAmount, totalAmountDelta);
    if (paidAgainstDelta > 0) {
      await CustomerPayment.create({
        operation: operationId,
        booking: bookingId,
        milestone: labelName,
        category: 'all',
        amount: paidAgainstDelta,
        paidAmount: paidAgainstDelta,
        paidDate: new Date(),
        paymentMode: paymentMethod,
        transactionId: txnId,
        status: 'paid',
        financeStatus: 'approved',
        remarks: remarkText,
      });
    }
    const unpaidDelta = Math.max(0, totalAmountDelta - paidAgainstDelta);
    if (unpaidDelta > 0) {
      await CustomerPayment.create({
        operation: operationId,
        booking: bookingId,
        milestone: payerName ? `${payerName} (Balance)` : 'Additional Traveller Balance',
        category: 'all',
        amount: unpaidDelta,
        paidAmount: 0,
        status: 'upcoming',
        financeStatus: 'none',
      });
    }
    creditedAmount = Math.max(0, creditedAmount - paidAgainstDelta);
    if (creditedAmount <= 0) return;
  }

  const cpFilter: Record<string, any> = {
    operation: operationId,
    status: { $in: ['upcoming', 'overdue', 'partial'] },
  };
  if (isMultiBookingOp) {
    cpFilter.booking = bookingId;
  }

  const upcomingPayments = await CustomerPayment.find(cpFilter).sort({ dueDate: 1, _id: 1 });

  let remaining = creditedAmount;

  for (const cp of upcomingPayments) {
    if (remaining <= 0) break;
    const pendingOnCard = cp.amount - (cp.paidAmount || 0);
    if (pendingOnCard <= 0) continue;

    if (remaining < pendingOnCard && (cp.paidAmount || 0) === 0) {
      // Shrink remaining balance on the upcoming card and create a dedicated paid card
      cp.amount = pendingOnCard - remaining;
      await cp.save();

      await CustomerPayment.create({
        operation: operationId,
        booking: bookingId,
        milestone: labelName,
        category: cp.category || 'all',
        amount: remaining,
        paidAmount: remaining,
        paidDate: new Date(),
        paymentMode: paymentMethod,
        transactionId: txnId,
        status: 'paid',
        financeStatus: 'approved',
        dueDate: cp.dueDate,
        remarks: remarkText,
      });
      remaining = 0;
    } else if (remaining < pendingOnCard && (cp.paidAmount || 0) > 0 && isCoins) {
      // Preserve clean split between cash already paid on cp and this Coins leg
      cp.amount = cp.amount - remaining;
      if (cp.paidAmount >= cp.amount) cp.status = 'paid';
      await cp.save();

      await CustomerPayment.create({
        operation: operationId,
        booking: bookingId,
        milestone: labelName,
        category: cp.category || 'all',
        amount: remaining,
        paidAmount: remaining,
        paidDate: new Date(),
        paymentMode: 'coins',
        transactionId: txnId,
        status: 'paid',
        financeStatus: 'approved',
        remarks: remarkText,
      });
      remaining = 0;
    } else {
      const toPay = Math.min(pendingOnCard, remaining);
      cp.paidAmount = (cp.paidAmount || 0) + toPay;
      cp.paidDate = new Date();
      cp.paymentMode = paymentMethod;
      cp.transactionId = txnId;
      cp.financeStatus = 'approved';
      if (cp.paidAmount >= cp.amount) {
        cp.status = 'paid';
      } else {
        cp.status = 'partial';
      }
      await cp.save();
      remaining -= toPay;
    }
  }

  if (remaining > 0) {
    await CustomerPayment.create({
      operation: operationId,
      booking: bookingId,
      milestone: labelName,
      category: 'all',
      amount: remaining,
      paidAmount: remaining,
      paidDate: new Date(),
      paymentMode: paymentMethod,
      transactionId: txnId,
      status: 'paid',
      financeStatus: 'approved',
      remarks: remarkText,
    });
  }
}

export interface ApplyPaymentResult {
  alreadyProcessed: boolean;
  creditedAmount: number;
  coinsRedeemed: number;
  coinTransactionId?: string;
  booking: IBooking;
  appliedJoiner: IPendingJoiner | null;
  justConfirmed: boolean;
  payerName: string;
  payerEmail: string;
}

/**
 * Atomically & idempotently applies a verified/captured Razorpay and/or Let's Live Coins
 * payment to a Booking, merges any pending co-traveller joiner details, and keeps
 * Operation, CustomerPayments, and Enquiry totals synchronized under one booking.
 */
export async function applySuccessfulBookingPayment(params: {
  booking: IBooking;
  razorpayPaymentId?: string;
  razorpayOrderId?: string;
  amountINR: number;
  coinsINR?: number;
  coinUserId?: string;
  coinIdempotencyKey?: string;
  joinToken?: string;
}): Promise<ApplyPaymentResult> {
  const {
    booking,
    razorpayPaymentId = '',
    razorpayOrderId = '',
    amountINR,
    coinsINR = 0,
    coinUserId,
    coinIdempotencyKey,
    joinToken,
  } = params;

  const primaryTxnId = razorpayPaymentId || coinIdempotencyKey || '';

  // 1. Idempotency guard against duplicate verify + webhook calls
  const alreadyRecorded = primaryTxnId
    ? (booking.paymentHistory || []).some((p) => p.transactionId === primaryTxnId)
    : false;
  if (alreadyRecorded) {
    return {
      alreadyProcessed: true,
      creditedAmount: 0,
      coinsRedeemed: 0,
      booking,
      appliedJoiner: null,
      justConfirmed: false,
      payerName: '',
      payerEmail: '',
    };
  }

  // 2. Consume matching pending joiner (if a co-traveller joined via shared custom link)
  let appliedJoiner: IPendingJoiner | null = null;
  if (joinToken && Array.isArray(booking.pendingJoiners) && booking.pendingJoiners.length > 0) {
    const idx = booking.pendingJoiners.findIndex((j) => j.token === joinToken);
    if (idx !== -1) {
      appliedJoiner = booking.pendingJoiners[idx];
      booking.pendingJoiners.splice(idx, 1);
    }
  }
  // Prune expired pending joiners older than 48 hours
  if (Array.isArray(booking.pendingJoiners) && booking.pendingJoiners.length > 0) {
    const cutoff = Date.now() - 48 * 60 * 60 * 1000;
    booking.pendingJoiners = booking.pendingJoiners.filter(
      (j) => new Date(j.createdAt).getTime() >= cutoff
    );
  }

  if (appliedJoiner && appliedJoiner.intent !== 'pay-balance') {
    if (appliedJoiner.totalAmountDelta && appliedJoiner.totalAmountDelta > 0) {
      booking.totalAmount = (booking.totalAmount || 0) + appliedJoiner.totalAmountDelta;
    }

    const existingDetails = [...(booking.travellersDetails || [])];
    const incomingDetails = Array.isArray(appliedJoiner.travellersDetails) ? appliedJoiner.travellersDetails : [];

    for (const td of incomingDetails) {
      // If same traveller is paying another installment, merge/enrich existing record instead of duplicating
      const matchedIdx = findMatchingTravellerIndex(existingDetails, td);
      if (matchedIdx !== -1) {
        const cur = existingDetails[matchedIdx];
        existingDetails[matchedIdx] = {
          ...cur,
          age: td.age ?? cur.age,
          dob: td.dob ?? cur.dob,
          phone: td.phone || cur.phone,
          gender: td.gender || cur.gender,
          passportNumber: td.passportNumber || cur.passportNumber,
          passportExpiry: td.passportExpiry || cur.passportExpiry,
          issuingCountry: td.issuingCountry || cur.issuingCountry,
        };
        continue;
      }

      // Replace placeholder entries like "Guest 5" first if present
      const placeholderIdx = existingDetails.findIndex((e) => isPlaceholderTravellerName(e?.name));
      if (placeholderIdx !== -1) {
        existingDetails[placeholderIdx] = td;
      } else {
        existingDetails.push(td);
      }
    }
    booking.travellersDetails = existingDetails;

    // Recompute traveller counts directly from merged passenger details
    const namedAdults = existingDetails.filter((t) => t.type !== 'child' && t.type !== 'infant').length;
    const namedChildren = existingDetails.filter((t) => t.type === 'child').length;
    const namedInfants = existingDetails.filter((t) => t.type === 'infant').length;
    booking.travellers = {
      adults: existingDetails.length > 0 ? Math.max(1, namedAdults) : (booking.travellers?.adults || 1),
      children: existingDetails.length > 0 ? namedChildren : (booking.travellers?.children || 0),
      infants: existingDetails.length > 0 ? namedInfants : (booking.travellers?.infants || 0),
    };

    // Preserve co-traveller PAN & special requests cleanly
    const extraNotes: string[] = [];
    const jName = `${appliedJoiner.primaryTraveller?.firstName || ''} ${appliedJoiner.primaryTraveller?.lastName || ''}`.trim();
    if (appliedJoiner.primaryTraveller?.panCard) {
      extraNotes.push(`${jName || 'Co-traveller'} PAN: ${appliedJoiner.primaryTraveller.panCard}`);
    }
    if (appliedJoiner.specialRequests && appliedJoiner.specialRequests.trim()) {
      extraNotes.push(`${jName || 'Co-traveller'} note: ${appliedJoiner.specialRequests.trim()}`);
    }
    if (extraNotes.length > 0) {
      booking.specialRequests = [booking.specialRequests, extraNotes.join(' | ')].filter(Boolean).join('\n');
    }
  }

  const rawPayerName = appliedJoiner?.primaryTraveller
    ? `${appliedJoiner.primaryTraveller.firstName || ''} ${appliedJoiner.primaryTraveller.lastName || ''}`.trim()
    : `${booking.primaryTraveller?.firstName || ''} ${booking.primaryTraveller?.lastName || ''}`.trim();
  const forTarget = appliedJoiner?.forTravellerName && appliedJoiner.forTravellerName !== 'Whole Group'
    ? appliedJoiner.forTravellerName.trim()
    : '';
  const payerName = forTarget && rawPayerName && forTarget.toLowerCase() !== rawPayerName.toLowerCase()
    ? `${rawPayerName} (for ${forTarget})`
    : (forTarget || rawPayerName);
  const payerEmail = appliedJoiner?.primaryTraveller?.email
    || appliedJoiner?.contactEmail
    || booking.primaryTraveller?.email
    || booking.contactEmail
    || '';

  // 3. Apply Coins (if requested & verified) + Cash payment safely (claim Booking FIRST to eliminate verify+webhook & double-click races)
  const bookingDue = Math.max(0, booking.totalAmount - (booking.paidAmount || 0));
  const rawCash = Math.max(0, Math.round(Number(amountINR) || 0));
  const requestedCoins = Math.max(0, Math.round(Number(coinsINR) || 0));
  const allowedCoins = Math.min(requestedCoins, Math.max(0, bookingDue - Math.min(rawCash, bookingDue)));

  // Deterministic claim key: Razorpay payments lock on razorpayPaymentId; 100% coin checkouts lock on paid state snapshot
  const resolvedIdempotencyKey =
    coinIdempotencyKey ||
    (razorpayPaymentId
      ? `bk:${booking._id}:${razorpayPaymentId}`
      : `bk_full:${booking._id}:paid_${Math.round(booking.paidAmount || 0)}:${allowedCoins}`);

  // For Razorpay payments, atomically reserve the razorpayPaymentId on paymentHistory BEFORE debiting any Coins
  // so concurrent /verify + webhook calls never both run redeemCoinsAtomically.
  let razorpayClaimed = false;
  if (razorpayPaymentId) {
    const preClaim = await Booking.findOneAndUpdate(
      {
        _id: booking._id,
        'paymentHistory.transactionId': { $ne: razorpayPaymentId },
      },
      {
        $push: {
          paymentHistory: {
            amount: 0,
            method: 'razorpay',
            transactionId: razorpayPaymentId,
            date: new Date(),
            status: 'pending_claim',
            payerName: payerName || undefined,
            payerEmail: payerEmail || undefined,
          },
        },
      },
      { new: true }
    );
    if (!preClaim) {
      return {
        alreadyProcessed: true,
        creditedAmount: 0,
        coinsRedeemed: 0,
        booking,
        appliedJoiner: null,
        justConfirmed: false,
        payerName,
        payerEmail,
      };
    }
    razorpayClaimed = true;
  }

  let redeemedCoins = 0;
  let coinTxId = '';
  if (allowedCoins > 0 && coinUserId) {
    let coinRes: any;
    try {
      coinRes = await redeemCoinsAtomically({
        userId: coinUserId,
        requestedCoins: allowedCoins,
        targetType: 'booking',
        bookingId: booking._id,
        bookingRef: booking.bookingId || String(booking._id).slice(-6).toUpperCase(),
        gatewayOrderId: razorpayOrderId,
        gatewayPaymentId: razorpayPaymentId,
        checkoutKind: rawCash > 0 ? 'checkout_split' : 'checkout_full',
        reason:
          rawCash > 0
            ? `Split payment (₹${allowedCoins.toLocaleString('en-IN')} Coins + ₹${rawCash.toLocaleString('en-IN')} Razorpay) for Booking #${booking.bookingId || String(booking._id).slice(-6).toUpperCase()}`
            : `100% Coin payment for Booking #${booking.bookingId || String(booking._id).slice(-6).toUpperCase()}`,
        idempotencyKey: resolvedIdempotencyKey,
      });
    } catch (coinErr) {
      if (razorpayClaimed && razorpayPaymentId) {
        await Booking.updateOne(
          { _id: booking._id },
          { $pull: { paymentHistory: { transactionId: razorpayPaymentId, status: 'pending_claim' } } }
        ).catch(() => {});
      }
      throw coinErr;
    }
    if (coinRes.alreadyProcessed && rawCash === 0) {
      return {
        alreadyProcessed: true,
        creditedAmount: 0,
        coinsRedeemed: 0,
        booking,
        appliedJoiner: null,
        justConfirmed: false,
        payerName,
        payerEmail,
      };
    }
    redeemedCoins = coinRes.redeemedCoins;
    coinTxId = coinRes.transaction?.transactionId || '';

    if (redeemedCoins < allowedCoins && rawCash > 0) {
      const shortfall = allowedCoins - redeemedCoins;
      const warnMsg = `⚠️ Coin wallet balance was insufficient at Razorpay capture (requested ₹${allowedCoins.toLocaleString('en-IN')}, redeemed ₹${redeemedCoins.toLocaleString('en-IN')}, shortfall ₹${shortfall.toLocaleString('en-IN')}). Cash portion ₹${rawCash.toLocaleString('en-IN')} credited cleanly.`;
      booking.specialRequests = [booking.specialRequests, warnMsg].filter(Boolean).join('\n');
    }
  }

  const remainingDueAfterCoins = Math.max(0, bookingDue - redeemedCoins);
  const isConcurrentOverpayment = bookingDue === 0 && rawCash > 0;
  const creditedCash = remainingDueAfterCoins > 0 && rawCash > remainingDueAfterCoins ? remainingDueAfterCoins : rawCash;
  if (remainingDueAfterCoins > 0 && rawCash > remainingDueAfterCoins) {
    console.warn(`[PARTIAL OVERPAYMENT CLAMP] Booking #${booking.bookingId || booking._id}: rawCash=₹${rawCash}, remainingDueAfterCoins=₹${remainingDueAfterCoins}`);
  }
  const creditedAmount = creditedCash + redeemedCoins;

  if (isConcurrentOverpayment && razorpayPaymentId) {
    const refCode = booking.bookingId || String(booking._id).slice(-6).toUpperCase();
    const warnMsg = `⚠️ Concurrent / overpayment of ₹${rawCash.toLocaleString('en-IN')} received via Razorpay (${razorpayPaymentId}) after Booking #${refCode} was already fully paid.`;
    booking.specialRequests = [booking.specialRequests, warnMsg].filter(Boolean).join('\n');
    console.warn(`[OVERPAYMENT ALERT] ${warnMsg}`);
  }

  const newEntries: any[] = [];
  if (redeemedCoins > 0 && coinTxId) {
    newEntries.push({
      amount: redeemedCoins,
      method: 'coins',
      transactionId: coinTxId,
      date: new Date(),
      status: 'success',
      payerName: payerName || undefined,
      payerEmail: payerEmail || undefined,
    });
  }
  if (creditedCash > 0 || (razorpayPaymentId && isConcurrentOverpayment)) {
    newEntries.push({
      amount: creditedCash,
      method: 'razorpay',
      transactionId: razorpayPaymentId,
      date: new Date(),
      status: 'success',
      payerName: payerName || undefined,
      payerEmail: payerEmail || undefined,
    });
  }

  if (newEntries.length === 0) {
    if (razorpayClaimed) {
      await Booking.updateOne({ _id: booking._id }, { $pull: { paymentHistory: { transactionId: razorpayPaymentId, status: 'pending_claim' } } }).catch(() => {});
    }
    return {
      alreadyProcessed: false,
      creditedAmount: 0,
      coinsRedeemed: 0,
      booking,
      appliedJoiner,
      justConfirmed: false,
      payerName,
      payerEmail,
    };
  }

  // Finalize payment entries atomically on Booking
  const newPaidAmount = (booking.paidAmount || 0) + creditedAmount;
  const wasConfirmed = booking.bookingStatus === 'confirmed';
  const nextPaymentStatus = newPaidAmount >= booking.totalAmount ? 'paid' : 'partial';
  const nextBookingStatus = booking.bookingStatus === 'pending' ? 'confirmed' : booking.bookingStatus;
  const dedupeKey = razorpayPaymentId || coinTxId;

  let atomicUpdated: any = null;
  if (razorpayClaimed && razorpayPaymentId) {
    // Update the reserved pending_claim entry in place (never double-credits) and push coins entry if split
    const coinsEntryList = redeemedCoins > 0 && coinTxId
      ? [{
          amount: redeemedCoins,
          method: 'coins',
          transactionId: coinTxId,
          date: new Date(),
          status: 'success',
          payerName: payerName || undefined,
          payerEmail: payerEmail || undefined,
        }]
      : [];
    atomicUpdated = await Booking.findOneAndUpdate(
      {
        _id: booking._id,
        'paymentHistory': { $elemMatch: { transactionId: razorpayPaymentId, status: 'pending_claim' } },
      },
      {
        ...(coinsEntryList.length > 0 ? { $push: { paymentHistory: { $each: coinsEntryList } } } : {}),
        $inc: { paidAmount: creditedAmount },
        $set: {
          'paymentHistory.$.amount': creditedCash,
          'paymentHistory.$.status': 'success',
          paymentStatus: nextPaymentStatus,
          bookingStatus: nextBookingStatus,
          totalAmount: booking.totalAmount,
          travellersDetails: booking.travellersDetails,
          travellers: booking.travellers,
          pendingJoiners: booking.pendingJoiners,
          specialRequests: booking.specialRequests,
        },
      },
      { new: true }
    );
  } else {
    atomicUpdated = await Booking.findOneAndUpdate(
      {
        _id: booking._id,
        paidAmount: booking.paidAmount || 0,
        'paymentHistory.transactionId': { $ne: dedupeKey },
      },
      {
        $push: { paymentHistory: { $each: newEntries } },
        $inc: { paidAmount: creditedAmount },
        $set: {
          paymentStatus: nextPaymentStatus,
          bookingStatus: nextBookingStatus,
          totalAmount: booking.totalAmount,
          travellersDetails: booking.travellersDetails,
          travellers: booking.travellers,
          pendingJoiners: booking.pendingJoiners,
          specialRequests: booking.specialRequests,
        },
      },
      { new: true }
    );
  }

  if (!atomicUpdated) {
    return {
      alreadyProcessed: true,
      creditedAmount: 0,
      coinsRedeemed: 0,
      booking,
      appliedJoiner: null,
      justConfirmed: false,
      payerName: '',
      payerEmail: '',
    };
  }

  booking.paymentHistory = atomicUpdated.paymentHistory;
  booking.paidAmount = atomicUpdated.paidAmount;
  booking.paymentStatus = atomicUpdated.paymentStatus;
  booking.bookingStatus = atomicUpdated.bookingStatus;

  const justConfirmed = !wasConfirmed && booking.bookingStatus === 'confirmed';

  // Increment Group Tour departure slots atomically on first confirmation
  // (works whether confirmed via /payments/verify OR Razorpay webhook)
  if (justConfirmed && booking.departureId && booking.package) {
    try {
      const pkg = await Package.findById(booking.package);
      if (pkg && pkg.isGroupTour && pkg.departures) {
        const dep = pkg.departures.find((d: any) => String(d._id) === String(booking.departureId));
        if (dep) {
          const pax = (booking.travellers?.adults || 1) + (booking.travellers?.children || 0);
          dep.bookedSlots = (dep.bookedSlots || 0) + pax;
          if (dep.totalSlots > 0 && dep.bookedSlots >= dep.totalSlots) {
            dep.status = 'sold-out';
          }
          await pkg.save();
        }
      }
    } catch (slotErr) {
      console.error('Failed to increment group tour departure slots:', slotErr);
    }
  }

  // 4. Sync Enquiry, Operation, and CustomerPayments
  if (booking.bookingStatus === 'confirmed') {
    await syncEnquiryOnBookingPaymentSuccess(booking._id);

    const existingOp = await Operation.findOne({
      $or: [{ bookings: booking._id }, { booking: booking._id }],
    });

    if (!existingOp) {
      const createdOp = await autoCreateOperationFromBooking(booking._id);
      // Tag the initial paid CustomerPayment card if autoCreate didn't resolve a txnId
      if (createdOp && razorpayPaymentId) {
        const firstPaidCard = await CustomerPayment.findOne({
          operation: createdOp._id,
          booking: booking._id,
          status: 'paid',
          transactionId: { $in: ['', null] },
        });
        if (firstPaidCard) {
          firstPaidCard.transactionId = razorpayPaymentId;
          firstPaidCard.paymentMode = 'razorpay';
          firstPaidCard.paidDate = new Date();
          firstPaidCard.financeStatus = 'approved';
          if (payerName) {
            firstPaidCard.remarks = `Paid online by ${payerName}`;
          }
          await firstPaidCard.save();
        }
      }
    } else {
      // Sync pax & sellingPrice if co-traveller join updated passenger count or totalAmount (single-booking ops only)
      const isSingleBookingOp = (existingOp.bookings?.length || 0) <= 1;
      if (isSingleBookingOp) {
        const totalPax = (booking.travellersDetails?.length || 0) > 0
          ? booking.travellersDetails.length
          : (booking.travellers?.adults || 1) + (booking.travellers?.children || 0) + (booking.travellers?.infants || 0);
        if (appliedJoiner?.totalAmountDelta && appliedJoiner.totalAmountDelta > 0) {
          existingOp.sellingPrice = booking.totalAmount;
        }
        if (existingOp.customers && existingOp.customers.length > 0) {
          existingOp.customers[0].pax = Math.max(1, totalPax);
          existingOp.customers[0].adults = booking.travellers?.adults || 1;
          existingOp.customers[0].children = booking.travellers?.children || 0;
          existingOp.markModified('customers');
        }
        if (existingOp.customer) {
          existingOp.customer.pax = Math.max(1, totalPax);
          existingOp.customer.adults = booking.travellers?.adults || 1;
          existingOp.customer.children = booking.travellers?.children || 0;
          existingOp.markModified('customer');
        }
        await existingOp.save();
      }

      const deltaAmt = appliedJoiner?.totalAmountDelta || 0;
      const isMultiOp = (existingOp.bookings?.length || 0) > 1;
      if (redeemedCoins > 0 && coinTxId) {
        const coinDeltaPortion = Math.min(deltaAmt, redeemedCoins);
        await syncCustomGroupPaymentToOperation(
          existingOp._id,
          booking._id,
          isMultiOp,
          redeemedCoins,
          coinDeltaPortion,
          coinTxId,
          payerName,
          'coins'
        );
      }
      if (creditedCash > 0 && razorpayPaymentId) {
        const cashDeltaPortion = Math.max(0, deltaAmt - Math.min(deltaAmt, redeemedCoins));
        await syncCustomGroupPaymentToOperation(
          existingOp._id,
          booking._id,
          isMultiOp,
          creditedCash,
          cashDeltaPortion,
          razorpayPaymentId,
          payerName,
          'razorpay'
        );
      }

      // Record co-traveller payment on linked Enquiry without changing bookingRef/unifiedBookingId
      if (booking.enquiry && appliedJoiner) {
        const refCode = booking.bookingId || String(booking._id).slice(-6).toUpperCase();
        const isBalancePay = appliedJoiner.intent === 'pay-balance';
        const modeSummary =
          redeemedCoins > 0 && creditedCash > 0
            ? `₹${creditedCash.toLocaleString('en-IN')} Razorpay + ₹${redeemedCoins.toLocaleString('en-IN')} Coins`
            : (redeemedCoins > 0 ? "Let's Live Coins" : 'Razorpay');
        const noteText = isBalancePay
          ? `${payerName || 'Customer'} paid ₹${creditedAmount.toLocaleString('en-IN')} (${modeSummary}) toward pending balance of Booking #${refCode} (Total paid: ₹${booking.paidAmount.toLocaleString('en-IN')} / ₹${booking.totalAmount.toLocaleString('en-IN')}).`
          : `${payerName || 'Co-traveller'} joined group booking #${refCode} and paid ₹${creditedAmount.toLocaleString('en-IN')} (${modeSummary}). Total paid: ₹${booking.paidAmount.toLocaleString('en-IN')} / ₹${booking.totalAmount.toLocaleString('en-IN')}.`;
        const timelineTitle = isBalancePay
          ? `Balance payment received on Booking #${refCode}`
          : `${payerName || 'Co-traveller'} joined Booking #${refCode}`;
        await Enquiry.findByIdAndUpdate(booking.enquiry, {
          conversionValue: booking.totalAmount,
          $push: {
            notes: {
              text: noteText,
              date: new Date(),
            },
            timeline: {
              type: 'system',
              title: timelineTitle,
              description: `Paid ₹${creditedAmount.toLocaleString('en-IN')} via ${modeSummary}${payerName ? ` (${payerName})` : ''}. Total paid: ₹${booking.paidAmount.toLocaleString('en-IN')} of ₹${booking.totalAmount.toLocaleString('en-IN')}.`,
              date: new Date(),
              meta: {
                bookingId: booking._id,
                payerName,
                creditedAmount,
                coinsRedeemed: redeemedCoins,
                totalPaid: booking.paidAmount,
                totalAmount: booking.totalAmount,
              },
            },
          },
        }).catch(console.error);
      }
    }
  }

  return {
    alreadyProcessed: false,
    creditedAmount,
    coinsRedeemed: redeemedCoins,
    coinTransactionId: coinTxId || undefined,
    booking,
    appliedJoiner,
    justConfirmed,
    payerName,
    payerEmail,
  };
}
