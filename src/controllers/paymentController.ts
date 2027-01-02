import { Request, Response } from 'express';
import crypto from 'crypto';
import Razorpay from 'razorpay';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { AppError } from '../middleware/errorHandler.js';
import { env } from '../config/env.js';
import Booking from '../models/Booking.js';
import Package from '../models/Package.js';
import User from '../models/User.js';
import { sendBookingConfirmation, sendAdminNewBooking } from '../services/emailService.js';
import { applySuccessfulBookingPayment, buildGroupBookingSummary } from '../utils/customBookingHelper.js';
import { computeActiveBalance, expireDueCoinLots } from '../services/coinService.js';

// Lazily initialise Razorpay so the server doesn't crash on boot if keys are missing
export function getRazorpay(): Razorpay {
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
    throw new AppError('Razorpay is not configured on this server', 503);
  }
  return new Razorpay({
    key_id: env.RAZORPAY_KEY_ID,
    key_secret: env.RAZORPAY_KEY_SECRET,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/payments/create-order
// Body: { bookingId, paymentType: 'full' | 'deposit' | 'balance' }
//
// Creates a Razorpay order for:
//   - 'full'    → charge totalAmount in one go
//   - 'deposit' → charge the configured deposit amount
//   - 'balance' → charge the outstanding balance (totalAmount - paidAmount)
// ─────────────────────────────────────────────────────────────────────────────
export const createOrder = asyncHandler(async (req: Request, res: Response) => {
  const { bookingId, paymentType = 'full', customAmount, joinToken, coinsToUse } = req.body as {
    bookingId: string;
    paymentType: 'full' | 'deposit' | 'balance';
    customAmount?: number;
    joinToken?: string;
    coinsToUse?: number;
  };

  if (!bookingId) throw new AppError('bookingId is required', 400);

  const booking = await Booking.findById(bookingId).populate('package');
  if (!booking) throw new AppError('Booking not found', 404);

  const joiner = joinToken
    ? (booking.pendingJoiners || []).find((j: any) => j.token === joinToken)
    : undefined;

  if (joinToken && !joiner) {
    throw new AppError('Checkout join session expired or already completed. Please refresh and try again.', 400);
  }

  // Ownership check (primary booking owner OR staged co-traveller joiner)
  const isOwner = booking.user.toString() === String(req.user!._id);
  const isJoinerOwner = Boolean(joiner && String(joiner.user) === String(req.user!._id));
  if (!isOwner && !isJoinerOwner) {
    throw new AppError('Not authorised', 403);
  }

  const pkg = booking.package as unknown as {
    isCustom?: boolean;
    priceUnit?: string;
    adultCount?: number;
    childCount?: number;
    paymentConfig?: {
      mode: 'full' | 'partial';
      depositType: 'percent' | 'fixed';
      depositValue: number;
      depositLabel?: string;
      balanceDueDays?: number;
    };
  };

  const paymentConfig = pkg?.paymentConfig;
  const joinAmountDelta = joiner?.intent === 'pay-balance' ? 0 : (joiner?.totalAmountDelta || 0);
  const totalAmount = booking.totalAmount + joinAmountDelta;
  const alreadyPaid = booking.paidAmount || 0;
  const outstanding = Math.max(0, totalAmount - alreadyPaid);

  if (booking.paymentStatus === 'paid' && joinAmountDelta <= 0) {
    throw new AppError('This booking is already fully paid', 400);
  }
  if (outstanding <= 0) {
    throw new AppError('No outstanding balance remaining on this booking', 400);
  }

  let chargeAmount: number;
  let receiptLabel: string;

  if (customAmount !== undefined && customAmount !== null && String(customAmount) !== '') {
    const parsedCustom = Math.round(Number(customAmount));
    if (!Number.isFinite(parsedCustom) || parsedCustom <= 0) {
      throw new AppError('Custom payment amount must be greater than zero', 400);
    }
    if (parsedCustom > outstanding) {
      throw new AppError(`Amount cannot exceed the remaining balance of ₹${outstanding.toLocaleString('en-IN')}`, 400);
    }
    chargeAmount = parsedCustom;
    receiptLabel = parsedCustom >= outstanding ? (alreadyPaid > 0 ? 'balance' : 'full') : 'deposit';
  } else if (paymentType === 'deposit') {
    if (!paymentConfig || paymentConfig.mode !== 'partial') {
      throw new AppError('This package does not support deposit payments', 400);
    }
    if (alreadyPaid > 0 && !joiner && !pkg?.isCustom) {
      throw new AppError('Deposit has already been paid', 400);
    }
    const rawDeposit =
      paymentConfig.depositType === 'percent'
        ? Math.round((paymentConfig.depositValue / 100) * totalAmount)
        : paymentConfig.depositValue;
    chargeAmount = Math.min(rawDeposit, outstanding);
    receiptLabel = chargeAmount >= outstanding && alreadyPaid > 0 ? 'balance' : 'deposit';
  } else if (paymentType === 'balance') {
    chargeAmount = outstanding;
    receiptLabel = 'balance';
  } else {
    // full (always deducts alreadyPaid on shared/partial bookings)
    chargeAmount = outstanding;
    receiptLabel = alreadyPaid > 0 ? 'balance' : 'full';
  }

  if (chargeAmount <= 0) {
    throw new AppError('Charge amount must be greater than zero', 400);
  }

  let validatedCoins = Math.max(0, Math.round(Number(coinsToUse) || 0));
  if (validatedCoins > 0) {
    if (validatedCoins > chargeAmount) validatedCoins = chargeAmount;
    await expireDueCoinLots(req.user!._id);
    const activeBal = await computeActiveBalance(req.user!._id);
    if (validatedCoins > activeBal) {
      throw new AppError(
        `Insufficient Let's Live Coins balance (Available: ₹${activeBal.toLocaleString('en-IN')})`,
        400
      );
    }
  }

  const gatewayAmount = chargeAmount - validatedCoins;

  // 100% Coin Payment — instant completion, zero Razorpay gateway fees
  if (gatewayAmount === 0 && validatedCoins > 0) {
    const populatedBooking = await Booking.findById(booking._id).populate('package').populate('user');
    const targetBooking = populatedBooking || booking;
    const coinRes = await applySuccessfulBookingPayment({
      booking: targetBooking,
      amountINR: 0,
      coinsINR: validatedCoins,
      coinUserId: String(req.user!._id),
      coinIdempotencyKey: `bk_full:${booking._id}:paid_${Math.round(targetBooking.paidAmount || booking.paidAmount || 0)}:${validatedCoins}`,
      joinToken,
    });

    if (!coinRes.alreadyProcessed && (coinRes.justConfirmed || coinRes.appliedJoiner)) {
      const pkgDoc = targetBooking.package as unknown as { _id: string; name?: string };
      const usrDoc = targetBooking.user as unknown as { firstName?: string; lastName?: string; email?: string };
      const travellers = targetBooking.travellers as { adults?: number; children?: number };
      const adults = travellers?.adults || 1;
      const children = travellers?.children || 0;
      const recipientEmail = coinRes.payerEmail || usrDoc?.email;
      const recipientFirstName = coinRes.appliedJoiner?.primaryTraveller?.firstName || usrDoc?.firstName || 'Customer';
      const customerName = coinRes.payerName || `${usrDoc?.firstName || ''} ${usrDoc?.lastName || ''}`.trim() || 'Customer';

      if (recipientEmail) {
        sendBookingConfirmation(recipientEmail, recipientFirstName, {
          bookingId: targetBooking.bookingId || String(targetBooking._id),
          packageName: pkgDoc?.name || 'Package',
          travelDate: targetBooking.travelDate
            ? new Date(targetBooking.travelDate).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' })
            : 'TBD',
          amount: coinRes.creditedAmount || targetBooking.totalAmount,
          travellers: `${adults} Adult${adults > 1 ? 's' : ''}${children ? `, ${children} Child${children > 1 ? 'ren' : ''}` : ''}`,
          brand: targetBooking.brand,
        }).catch((err) => console.error('Failed to send booking confirmation:', err));
      }

      sendAdminNewBooking(
        `${customerName} (100% Coins)`,
        pkgDoc?.name || 'Package',
        coinRes.creditedAmount || targetBooking.totalAmount,
        targetBooking.travelDate
          ? new Date(targetBooking.travelDate).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' })
          : 'TBD'
      ).catch((err) => console.error('Failed to send admin booking notification:', err));
    }

    res.status(200).json({
      status: 'success',
      data: {
        paymentMethod: 'coins_only',
        completed: true,
        bookingId: String(targetBooking._id),
        internalBookingId: targetBooking.bookingId,
        paidAmount: coinRes.booking.paidAmount,
        totalAmount: coinRes.booking.totalAmount,
        paymentStatus: coinRes.booking.paymentStatus,
        bookingStatus: coinRes.booking.bookingStatus,
        coinsRedeemed: coinRes.coinsRedeemed,
        coinTransactionId: coinRes.coinTransactionId,
      },
    });
    return;
  }

  const razorpay = getRazorpay();

  // Razorpay amounts are in paise (1 INR = 100 paise). Must be an integer.
  let order;
  try {
    order = await razorpay.orders.create({
      amount: Math.round(gatewayAmount * 100),
      currency: 'INR',
      receipt: `${receiptLabel}-${String(booking._id).slice(-8)}`,
      notes: {
        bookingId: String(booking._id),
        internalBookingId: booking.bookingId || '',
        paymentType: receiptLabel,
        userId: String(req.user!._id),
        baseAmount: String(gatewayAmount),
        ...(validatedCoins > 0
          ? {
              coinsToUse: String(validatedCoins),
              coinUserId: String(req.user!._id),
              totalSettled: String(chargeAmount),
            }
          : {}),
        ...(joinToken ? { joinToken } : {}),
        ...(joiner?.intent ? { paymentIntent: joiner.intent } : {}),
        ...(joiner?.forTravellerName ? { forTravellerName: joiner.forTravellerName } : {}),
      },
    });
  } catch (rzpErr) {
    console.error("[Razorpay Error] orders.create failed:", rzpErr);
    throw new AppError('Failed to initiate Razorpay order', 500);
  }

  res.status(200).json({
    status: 'success',
    data: {
      paymentMethod: validatedCoins > 0 ? 'split' : 'razorpay',
      completed: false,
      orderId: order.id,
      amount: gatewayAmount,         // in INR for display
      gatewayAmount,
      coinsToUse: validatedCoins,
      totalSettled: chargeAmount,
      amountPaise: Math.round(gatewayAmount * 100),
      currency: 'INR',
      keyId: env.RAZORPAY_KEY_ID,
      bookingId: String(booking._id),
      internalBookingId: booking.bookingId,
      paymentType: receiptLabel,
    },
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/payments/verify
// Body: { razorpay_order_id, razorpay_payment_id, razorpay_signature,
//         bookingId, paymentType, amount }
// ─────────────────────────────────────────────────────────────────────────────
export const verifyPayment = asyncHandler(async (req: Request, res: Response) => {
  const {
    razorpay_order_id,
    razorpay_payment_id,
    razorpay_signature,
    bookingId,
    amount, // in INR
    joinToken,
  } = req.body as {
    razorpay_order_id: string;
    razorpay_payment_id: string;
    razorpay_signature: string;
    bookingId: string;
    paymentType?: 'full' | 'deposit' | 'balance';
    amount: number;
    joinToken?: string;
  };

  // 1. Verify HMAC signature
  const body = razorpay_order_id + '|' + razorpay_payment_id;
  const expectedSignature = crypto
    .createHmac('sha256', env.RAZORPAY_KEY_SECRET)
    .update(body)
    .digest('hex');

  if (expectedSignature !== razorpay_signature) {
    throw new AppError('Payment verification failed — invalid signature', 400);
  }

  // 2. Find booking and verify authorization
  const booking = await Booking.findById(bookingId).populate('package').populate('user');
  if (!booking) throw new AppError('Booking not found', 404);

  const usr = booking.user as unknown as { _id: string; firstName?: string; lastName?: string; email?: string; phone?: string };
  const isOwner = usr._id.toString() === String(req.user!._id);
  const pendingMatch = joinToken
    ? (booking.pendingJoiners || []).find((j: any) => j.token === joinToken && String(j.user) === String(req.user!._id))
    : undefined;
  const alreadyRecordedByPaymentId = (booking.paymentHistory || []).some(
    (p) => p.transactionId === razorpay_payment_id
  );

  if (!isOwner && !pendingMatch && !alreadyRecordedByPaymentId) {
    throw new AppError('Not authorised', 403);
  }

  // 3. Read authoritative cash + coins split from Razorpay Order notes so client cannot tamper
  let cashINR = Number(amount) || 0;
  let coinsINR = 0;
  let coinUserId = '';
  try {
    const razorpay = getRazorpay();
    const order = await razorpay.orders.fetch(razorpay_order_id);
    if (order?.notes?.bookingId && String(order.notes.bookingId) !== String(booking._id)) {
      throw new AppError('Order does not match this booking', 400);
    }
    const orderCash = Number(order?.notes?.baseAmount) || Math.round((Number(order?.amount) || 0) / 100);
    if (orderCash > 0) cashINR = orderCash;
    coinsINR = Number(order?.notes?.coinsToUse || 0) || 0;
    coinUserId = String(order?.notes?.coinUserId || '');
  } catch (err) {
    if (err instanceof AppError) throw err;
    console.error('[verifyPayment] Could not verify Razorpay order:', err);
    throw new AppError('Unable to verify Razorpay order details. Please try again.', 502);
  }

  // 4. Apply payment & merge any staged co-traveller joiner atomically + idempotently
  const result = await applySuccessfulBookingPayment({
    booking,
    razorpayPaymentId: razorpay_payment_id,
    razorpayOrderId: razorpay_order_id,
    amountINR: cashINR,
    coinsINR,
    coinUserId: coinUserId || undefined,
    joinToken,
  });

  if (!result.alreadyProcessed && (result.justConfirmed || result.appliedJoiner)) {
    const pkg = booking.package as unknown as { _id: string; name: string };
    const travellers = booking.travellers as { adults?: number; children?: number };
    const adults = travellers?.adults || 1;
    const children = travellers?.children || 0;

    const recipientEmail = result.payerEmail || usr.email;
    const recipientFirstName = result.appliedJoiner?.primaryTraveller?.firstName || usr.firstName || 'Customer';
    const customerName = result.payerName || `${usr.firstName || ''} ${usr.lastName || ''}`.trim() || 'Customer';

    if (recipientEmail) {
      sendBookingConfirmation(recipientEmail, recipientFirstName, {
        bookingId: booking.bookingId || String(booking._id),
        packageName: pkg?.name || 'Package',
        travelDate: booking.travelDate
          ? new Date(booking.travelDate).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' })
          : 'TBD',
        amount: result.creditedAmount || booking.totalAmount,
        travellers: `${adults} Adult${adults > 1 ? 's' : ''}${children ? `, ${children} Child${children > 1 ? 'ren' : ''}` : ''}`,
        brand: booking.brand,
      }).catch((err) => console.error('Failed to send booking confirmation:', err));
    }

    const adminLabel = result.appliedJoiner
      ? (result.appliedJoiner.intent === 'pay-balance'
          ? `${customerName} (Balance Payment #${booking.bookingId || String(booking._id).slice(-6).toUpperCase()})`
          : `${customerName} (Joined #${booking.bookingId || String(booking._id).slice(-6).toUpperCase()})`)
      : customerName;
    sendAdminNewBooking(
      adminLabel,
      pkg?.name || 'Package',
      result.creditedAmount || booking.totalAmount,
      booking.travelDate
        ? new Date(booking.travelDate).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' })
        : 'TBD'
    ).catch((err) => console.error('Failed to send admin booking notification:', err));
  }

  res.status(200).json({
    status: 'success',
    data: {
      bookingId: String(booking._id),
      internalBookingId: booking.bookingId,
      paidAmount: booking.paidAmount,
      totalAmount: booking.totalAmount,
      paymentStatus: booking.paymentStatus,
      bookingStatus: booking.bookingStatus,
      razorpayPaymentId: razorpay_payment_id,
    },
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/payments/config/:packageId
// Returns the payment config for a given package (deposit % etc.)
// Used by the frontend to decide what to show before checkout
// ─────────────────────────────────────────────────────────────────────────────
export const getPaymentConfig = asyncHandler(async (req: Request, res: Response) => {
  const pkg = await Package.findById(req.params.packageId).select('paymentConfig price name isCustom adultCount childCount priceUnit');
  if (!pkg) throw new AppError('Package not found', 404);

  const pc = (pkg as unknown as {
    paymentConfig?: {
      mode: 'full' | 'partial';
      depositType: 'percent' | 'fixed';
      depositValue: number;
      depositLabel?: string;
      balanceDueDays?: number;
    };
  }).paymentConfig;

  const mode = pc?.mode || 'full';
  const depositType = pc?.depositType || 'percent';
  const depositValue = pc?.depositValue ?? 30;
  const price = pkg.price;

  const depositAmount =
    mode === 'partial'
      ? depositType === 'percent'
        ? Math.round((depositValue / 100) * price)
        : depositValue
      : price;

  const groupBookingSummary = pkg.isCustom ? await buildGroupBookingSummary(pkg as any) : null;

  res.status(200).json({
    status: 'success',
    data: {
      mode,
      depositType,
      depositValue,
      depositLabel: pc?.depositLabel || null,
      balanceDueDays: pc?.balanceDueDays || 30,
      depositAmount, // pre-calculated in INR
      keyId: env.RAZORPAY_KEY_ID,
      groupBookingSummary,
    },
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/payments/create-link
// Body: { amount, description, customerName, customerEmail, customerPhone, bookingId, customerPaymentId }
// ─────────────────────────────────────────────────────────────────────────────
export const generatePaymentLink = asyncHandler(async (req: Request, res: Response) => {
  const { amount, description, customerName, customerEmail, customerPhone, bookingId, customerPaymentId } = req.body;

  if (!amount || amount <= 0) {
    throw new AppError('A valid amount is required', 400);
  }
  if (!bookingId && !customerPaymentId) {
    throw new AppError('Either bookingId or customerPaymentId is required', 400);
  }

  const razorpay = getRazorpay();

  const notes: Record<string, string> = {};
  if (bookingId) notes.bookingId = bookingId;
  if (customerPaymentId) notes.customerPaymentId = customerPaymentId;
  notes.baseAmount = String(amount);

  // Razorpay amounts are in paise
  const amountPaise = Math.round(Number(amount) * 100);

  try {
    const customerObj: any = {
      name: customerName || 'Customer',
    };
    const notifyObj: any = {
      sms: false,
      email: false,
    };

    if (customerEmail && customerEmail.includes('@')) {
      customerObj.email = customerEmail;
      notifyObj.email = true;
    }

    // Basic check for a valid-looking phone number (not just recurring digits)
    if (customerPhone && customerPhone.length >= 10 && !/^(\d)\1+$/.test(customerPhone.replace(/\D/g, ''))) {
      customerObj.contact = customerPhone;
      notifyObj.sms = true;
    }

    const paymentLink = await razorpay.paymentLink.create({
      amount: amountPaise,
      currency: 'INR',
      accept_partial: false,
      description: description || 'Payment for Letslivetours',
      customer: customerObj,
      notify: notifyObj,
      reminder_enable: true,
      notes: notes,
    });

    res.status(200).json({
      status: 'success',
      data: {
        id: paymentLink.id,
        short_url: paymentLink.short_url,
        status: paymentLink.status,
      },
    });
  } catch (error) {
    console.error('[Razorpay Error] paymentLink.create failed:', error);
    throw new AppError('Failed to generate Razorpay Payment Link', 500);
  }
});

function verifyPayTokenMatch(expected?: string, provided?: string): boolean {
  if (!expected || !provided || expected.length !== provided.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(provided));
}

function getPendingFinanceAmount(booking: any): number {
  return booking?.paymentFinanceStatus === 'pending_approval'
    ? Math.max(0, Number(booking?.financeDetails?.paidAmount) || 0)
    : 0;
}

function getBookingRemainingPayable(booking: any): number {
  const total = Number(booking?.totalAmount) || 0;
  const paid = Number(booking?.paidAmount) || 0;
  return Math.max(0, total - paid - getPendingFinanceAmount(booking));
}

function getBookingPaySummary(booking: any) {
  const pkg = booking.package as any;
  const usr = booking.user as any;
  const pendingFinanceAmount = getPendingFinanceAmount(booking);
  const remainingAmount = getBookingRemainingPayable(booking);
  const rawSuggested = Number(booking.paymentLinkAmount) || 0;
  const suggestedAmount = remainingAmount > 0
    ? (rawSuggested > 0 && rawSuggested <= remainingAmount ? rawSuggested : remainingAmount)
    : 0;

  const firstName = booking.primaryTraveller?.firstName || usr?.firstName || '';
  const lastName = booking.primaryTraveller?.lastName || usr?.lastName || '';
  const customerName = `${firstName} ${lastName}`.trim() || 'Guest';
  const rawDur = pkg?.duration;
  const formattedDuration = typeof rawDur === 'object' && rawDur !== null
    ? `${rawDur.nights ?? 0}N / ${rawDur.days ?? 0}D`
    : String(rawDur || '');

  return {
    _id: String(booking._id),
    bookingId: booking.bookingId,
    bookingStatus: booking.bookingStatus,
    paymentStatus: booking.paymentStatus,
    paymentFinanceStatus: booking.paymentFinanceStatus,
    packageName: pkg?.name || 'Holiday Package',
    packageSlug: pkg?.slug || '',
    duration: formattedDuration,
    travelDate: booking.travelDate,
    returnDate: booking.returnDate,
    customerName,
    customerEmail: booking.primaryTraveller?.email || booking.contactEmail || usr?.email || '',
    customerPhone: booking.primaryTraveller?.phone || booking.contactPhone || usr?.phone || '',
    travellers: booking.travellers || { adults: 1, children: 0, infants: 0 },
    travellerNames: Array.isArray(booking.travellersDetails)
      ? booking.travellersDetails.map((t: any) => ({
          name: t?.name || 'Traveller',
          type: t?.type || 'adult',
          age: t?.age,
        }))
      : [],
    totalAmount: Number(booking.totalAmount) || 0,
    paidAmount: Number(booking.paidAmount) || 0,
    pendingFinanceAmount,
    remainingAmount,
    suggestedAmount,
    keyId: env.RAZORPAY_KEY_ID,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/payments/booking-link/:bookingId (Staff+)
// Generates or updates a no-login client review & pay link token
// Body: { requestedAmount?: number, regenerate?: boolean }
// ─────────────────────────────────────────────────────────────────────────────
export const generateBookingPayLink = asyncHandler(async (req: Request, res: Response) => {
  const bookingId = String(req.params.bookingId || '').trim();
  const { requestedAmount, regenerate } = req.body as {
    requestedAmount?: number;
    regenerate?: boolean;
  };

  const query = /^[a-fA-F0-9]{24}$/.test(bookingId)
    ? Booking.findById(bookingId)
    : Booking.findOne({ bookingId });
  const booking = await query;

  if (!booking) {
    throw new AppError('Booking not found', 404);
  }
  if (['cancelled', 'eliminated'].includes(booking.bookingStatus)) {
    throw new AppError('Cannot generate payment link for a cancelled booking', 400);
  }

  const remainingAmount = getBookingRemainingPayable(booking);
  if (remainingAmount <= 0) {
    throw new AppError(
      getPendingFinanceAmount(booking) > 0
        ? 'Remaining balance is already awaiting Finance Approval'
        : 'This booking is already fully paid',
      400
    );
  }

  const parsedRequested = requestedAmount !== undefined ? Math.round(Number(requestedAmount)) : remainingAmount;
  if (isNaN(parsedRequested) || parsedRequested <= 0 || parsedRequested > remainingAmount) {
    throw new AppError(`Requested amount must be between ₹1 and ₹${remainingAmount.toLocaleString('en-IN')}`, 400);
  }

  if (!booking.paymentLinkToken || regenerate) {
    booking.paymentLinkToken = crypto.randomBytes(20).toString('hex');
  }
  booking.paymentLinkAmount = parsedRequested;
  booking.paymentLinkCreatedAt = new Date();
  await booking.save();

  res.status(200).json({
    status: 'success',
    data: {
      bookingId: String(booking._id),
      bookingCode: booking.bookingId,
      token: booking.paymentLinkToken,
      requestedAmount: parsedRequested,
      remainingAmount,
      totalAmount: booking.totalAmount,
      paidAmount: booking.paidAmount || 0,
    },
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/payments/public-booking/:bookingId/details?token=...
// Public token-verified endpoint: lets elderly/offline clients review pre-filled info & pay
// ─────────────────────────────────────────────────────────────────────────────
export const getPublicBookingPaymentDetails = asyncHandler(async (req: Request, res: Response) => {
  const bookingId = String(req.params.bookingId || '').trim();
  const token = String(req.query.token || '').trim();

  if (!/^[a-fA-F0-9]{24}$/.test(bookingId) || !token) {
    throw new AppError('Invalid payment link', 400);
  }

  const booking = await Booking.findById(bookingId)
    .populate('package', 'name slug duration isInternational')
    .populate('user', 'firstName lastName email phone');

  if (!booking || !verifyPayTokenMatch(booking.paymentLinkToken, token)) {
    throw new AppError('Invalid or expired payment link', 403);
  }
  if (['cancelled', 'eliminated'].includes(booking.bookingStatus)) {
    throw new AppError('This booking has been cancelled', 400);
  }

  res.status(200).json({
    status: 'success',
    data: getBookingPaySummary(booking),
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/payments/public-booking/:bookingId/create-order
// Body: { token, customAmount? }
// ─────────────────────────────────────────────────────────────────────────────
export const createPublicBookingOrder = asyncHandler(async (req: Request, res: Response) => {
  const bookingId = String(req.params.bookingId || '').trim();
  const { token, customAmount, coinsToUse } = req.body as { token?: string; customAmount?: number; coinsToUse?: number };

  if (!/^[a-fA-F0-9]{24}$/.test(bookingId) || !token) {
    throw new AppError('Invalid payment link', 400);
  }

  const booking = await Booking.findById(bookingId);
  if (!booking || !verifyPayTokenMatch(booking.paymentLinkToken, String(token))) {
    throw new AppError('Invalid or expired payment link', 403);
  }
  if (['cancelled', 'eliminated'].includes(booking.bookingStatus)) {
    throw new AppError('This booking has been cancelled', 400);
  }

  const remainingAmount = getBookingRemainingPayable(booking);
  if (remainingAmount <= 0) {
    throw new AppError(
      getPendingFinanceAmount(booking) > 0
        ? 'Remaining balance is currently under verification by our accounts team'
        : 'This booking is already fully paid',
      400
    );
  }

  const suggested = booking.paymentLinkAmount && booking.paymentLinkAmount > 0 && booking.paymentLinkAmount <= remainingAmount
    ? booking.paymentLinkAmount
    : remainingAmount;

  const chargeAmount = customAmount !== undefined ? Math.round(Number(customAmount)) : suggested;
  if (isNaN(chargeAmount) || chargeAmount <= 0 || chargeAmount > remainingAmount) {
    throw new AppError(`Payment amount must be between ₹1 and ₹${remainingAmount.toLocaleString('en-IN')}`, 400);
  }

  let validatedCoins = Math.max(0, Math.round(Number(coinsToUse) || 0));
  if (validatedCoins > 0) {
    if (!req.user) {
      throw new AppError("Please sign in to your LetsLive account to apply Let's Live Coins", 401);
    }
    if (validatedCoins > chargeAmount) validatedCoins = chargeAmount;
    await expireDueCoinLots(req.user._id);
    const activeBal = await computeActiveBalance(req.user._id);
    if (validatedCoins > activeBal) {
      throw new AppError(
        `Insufficient Let's Live Coins balance (Available: ₹${activeBal.toLocaleString('en-IN')})`,
        400
      );
    }
  }

  const gatewayAmount = chargeAmount - validatedCoins;
  const paymentType = chargeAmount >= remainingAmount ? 'full' : 'deposit';

  // 100% Coin Payment — complete immediately with zero payment gateway fees
  if (gatewayAmount === 0 && validatedCoins > 0) {
    const populatedBooking = await Booking.findById(booking._id).populate('package').populate('user');
    const target = populatedBooking || booking;
    const coinRes = await applySuccessfulBookingPayment({
      booking: target,
      amountINR: 0,
      coinsINR: validatedCoins,
      coinUserId: String(req.user!._id),
      coinIdempotencyKey: `pubbk_full:${booking._id}:paid_${Math.round(target.paidAmount || booking.paidAmount || 0)}:${validatedCoins}`,
    });

    const nextRemaining = getBookingRemainingPayable(coinRes.booking || target);
    if (!coinRes.alreadyProcessed) {
      await Booking.findByIdAndUpdate(booking._id, { paymentLinkAmount: nextRemaining }).catch(() => {});
    }

    if (!coinRes.alreadyProcessed && coinRes.justConfirmed) {
      const pkg = target.package as unknown as { _id: string; name: string };
      const usr = target.user as unknown as { _id: string; firstName?: string; email?: string };
      const travellers = target.travellers as { adults?: number; children?: number };
      const adults = travellers?.adults || 1;
      const children = travellers?.children || 0;
      const recipientEmail = coinRes.payerEmail || usr?.email;
      const recipientFirstName = target.primaryTraveller?.firstName || usr?.firstName || 'Customer';

      if (recipientEmail) {
        sendBookingConfirmation(recipientEmail, recipientFirstName, {
          bookingId: target.bookingId || String(target._id),
          packageName: pkg?.name || 'Package',
          travelDate: target.travelDate
            ? new Date(target.travelDate).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' })
            : 'TBD',
          amount: coinRes.creditedAmount || target.totalAmount,
          travellers: `${adults} Adult${adults > 1 ? 's' : ''}${children ? `, ${children} Child${children > 1 ? 'ren' : ''}` : ''}`,
          brand: target.brand,
        }).catch((err) => console.error('Failed to send booking confirmation:', err));
      }
    }

    res.status(200).json({
      status: 'success',
      data: {
        paymentMethod: 'coins_only',
        completed: true,
        coinsRedeemed: coinRes.coinsRedeemed,
        coinTransactionId: coinRes.coinTransactionId,
        summary: getBookingPaySummary(coinRes.booking || target),
      },
    });
    return;
  }

  const razorpay = getRazorpay();

  let order;
  try {
    order = await razorpay.orders.create({
      amount: Math.round(gatewayAmount * 100),
      currency: 'INR',
      receipt: `paylink-${String(booking._id).slice(-8)}`,
      notes: {
        bookingId: String(booking._id),
        internalBookingId: booking.bookingId || '',
        paymentType,
        source: 'public_pay_link',
        baseAmount: String(gatewayAmount),
        ...(validatedCoins > 0
          ? {
              coinsToUse: String(validatedCoins),
              coinUserId: String(req.user!._id),
              totalSettled: String(chargeAmount),
            }
          : {}),
      },
    });
  } catch (rzpErr) {
    console.error('[Razorpay Error] public-booking orders.create failed:', rzpErr);
    throw new AppError('Failed to initiate Razorpay order', 500);
  }

  res.status(200).json({
    status: 'success',
    data: {
      paymentMethod: validatedCoins > 0 ? 'split' : 'razorpay',
      completed: false,
      orderId: order.id,
      amount: gatewayAmount,
      gatewayAmount,
      coinsToUse: validatedCoins,
      totalSettled: chargeAmount,
      amountPaise: Math.round(gatewayAmount * 100),
      currency: 'INR',
      keyId: env.RAZORPAY_KEY_ID,
      bookingId: String(booking._id),
      internalBookingId: booking.bookingId,
      paymentType,
    },
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/payments/public-booking/:bookingId/verify
// Body: { token, razorpay_order_id, razorpay_payment_id, razorpay_signature, amount? }
// ─────────────────────────────────────────────────────────────────────────────
export const verifyPublicBookingPayment = asyncHandler(async (req: Request, res: Response) => {
  const bookingId = String(req.params.bookingId || '').trim();
  const {
    token,
    razorpay_order_id,
    razorpay_payment_id,
    razorpay_signature,
    amount,
  } = req.body as {
    token?: string;
    razorpay_order_id: string;
    razorpay_payment_id: string;
    razorpay_signature: string;
    amount?: number;
  };

  if (!/^[a-fA-F0-9]{24}$/.test(bookingId) || !token) {
    throw new AppError('Invalid payment link', 400);
  }

  const body = `${razorpay_order_id}|${razorpay_payment_id}`;
  const expectedSignature = crypto
    .createHmac('sha256', env.RAZORPAY_KEY_SECRET)
    .update(body)
    .digest('hex');

  if (expectedSignature !== razorpay_signature) {
    throw new AppError('Payment verification failed — invalid signature', 400);
  }

  const booking = await Booking.findById(bookingId).populate('package').populate('user');
  if (!booking || !verifyPayTokenMatch(booking.paymentLinkToken, String(token))) {
    throw new AppError('Invalid or expired payment link', 403);
  }

  // Fetch authoritative amount + coinsToUse from Razorpay order to prevent client tampering
  let verifiedAmountINR = Number(amount) || 0;
  let coinsINR = 0;
  let coinUserId = '';
  try {
    const razorpay = getRazorpay();
    const order = await razorpay.orders.fetch(razorpay_order_id);
    if (order?.notes?.bookingId && String(order.notes.bookingId) !== String(booking._id)) {
      throw new AppError('Order does not match this booking', 400);
    }
    const orderAmountINR = Number(order?.notes?.baseAmount) || (Number(order?.amount) || 0) / 100;
    if (orderAmountINR > 0) {
      verifiedAmountINR = orderAmountINR;
    }
    coinsINR = Number(order?.notes?.coinsToUse || 0) || 0;
    coinUserId = String(order?.notes?.coinUserId || '');
  } catch (err) {
    if (err instanceof AppError) throw err;
    console.error('[verifyPublicBookingPayment] Could not verify Razorpay order:', err);
    throw new AppError('Unable to verify Razorpay order details. Please try again.', 502);
  }

  if (!verifiedAmountINR || verifiedAmountINR <= 0) {
    throw new AppError('Invalid payment amount', 400);
  }

  const result = await applySuccessfulBookingPayment({
    booking,
    razorpayPaymentId: razorpay_payment_id,
    razorpayOrderId: razorpay_order_id,
    amountINR: verifiedAmountINR,
    coinsINR,
    coinUserId: coinUserId || undefined,
  });

  // Update paymentLinkAmount to the updated remaining balance so reloading
  // after a partial deposit prompts for the remaining balance instead of the old deposit.
  const targetBooking = result.booking || booking;
  const nextRemaining = getBookingRemainingPayable(targetBooking);
  if (!result.alreadyProcessed) {
    targetBooking.paymentLinkAmount = nextRemaining;
    await Booking.findByIdAndUpdate(booking._id, { paymentLinkAmount: nextRemaining }).catch(() => {});
  }

  if (!result.alreadyProcessed && result.justConfirmed) {
    const pkg = booking.package as unknown as { _id: string; name: string };
    const usr = booking.user as unknown as { _id: string; firstName?: string; email?: string };
    const travellers = booking.travellers as { adults?: number; children?: number };
    const adults = travellers?.adults || 1;
    const children = travellers?.children || 0;
    const recipientEmail = result.payerEmail || usr?.email;
    const recipientFirstName = booking.primaryTraveller?.firstName || usr?.firstName || 'Customer';

    if (recipientEmail) {
      sendBookingConfirmation(recipientEmail, recipientFirstName, {
        bookingId: booking.bookingId || String(booking._id),
        packageName: pkg?.name || 'Package',
        travelDate: booking.travelDate
          ? new Date(booking.travelDate).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' })
          : 'TBD',
        amount: result.creditedAmount || booking.totalAmount,
        travellers: `${adults} Adult${adults > 1 ? 's' : ''}${children ? `, ${children} Child${children > 1 ? 'ren' : ''}` : ''}`,
        brand: booking.brand,
      }).catch((err) => console.error('Failed to send booking confirmation:', err));
    }
  }

  res.status(200).json({
    status: 'success',
    message: 'Payment verified and booking updated',
    data: getBookingPaySummary(result.booking || booking),
  });
});
