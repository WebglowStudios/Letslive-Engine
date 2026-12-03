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
  const { bookingId, paymentType = 'full', customAmount, joinToken } = req.body as {
    bookingId: string;
    paymentType: 'full' | 'deposit' | 'balance';
    customAmount?: number;
    joinToken?: string;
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

  const razorpay = getRazorpay();

  // Razorpay amounts are in paise (1 INR = 100 paise). Must be an integer.
  let order;
  try {
    order = await razorpay.orders.create({
      amount: Math.round(chargeAmount * 100),
      currency: 'INR',
      receipt: `${receiptLabel}-${String(booking._id).slice(-8)}`,
      notes: {
        bookingId: String(booking._id),
        internalBookingId: booking.bookingId || '',
        paymentType: receiptLabel,
        userId: String(req.user!._id),
        baseAmount: String(chargeAmount),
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
      orderId: order.id,
      amount: chargeAmount,         // in INR for display
      amountPaise: chargeAmount * 100,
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

  // 3. Apply payment & merge any staged co-traveller joiner atomically + idempotently
  const result = await applySuccessfulBookingPayment({
    booking,
    razorpayPaymentId: razorpay_payment_id,
    amountINR: amount,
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
