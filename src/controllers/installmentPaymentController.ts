import { Request, Response } from 'express';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { AppError } from '../middleware/errorHandler.js';
import crypto from 'crypto';
import CustomerPayment from '../models/CustomerPayment.js';
import Operation from '../models/Operation.js';
import Booking from '../models/Booking.js';
import { getRazorpay } from './paymentController.js';
import { env } from '../config/env.js';
import { syncMicroOperationAndEnquiryOnPayment } from '../utils/installmentSyncHelper.js';

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/operations/payments/:paymentId/details
// Public endpoint for the frontend to fetch payment details
// ─────────────────────────────────────────────────────────────────────────────
export const getInstallmentDetails = asyncHandler(async (req: Request, res: Response) => {
  const payment = await CustomerPayment.findById(req.params.paymentId).populate({
    path: 'operation',
    populate: { path: 'package', select: 'name' },
  });
  if (!payment) throw new AppError('Payment not found', 404);

  const op = payment.operation as unknown as {
    _id: string;
    operationId?: string;
    packageName?: string;
    destination?: string;
    package?: { name?: string };
    microMeta?: { title?: string };
    customer?: { name?: string; email?: string; phone?: string };
    customers?: Array<{ name?: string; email?: string; phone?: string }>;
  };

  const resolvedCustomer = op?.customers?.[0] || op?.customer;

  const resolvedPackageName =
    op?.microMeta?.title ||
    op?.packageName ||
    op?.package?.name ||
    op?.destination ||
    op?.operationId ||
    'Travel Booking';

  const pendingFinanceAmount =
    payment.financeStatus === 'pending_approval'
      ? Math.max(0, Number(payment.financeDetails?.paidAmount) || 0)
      : 0;
  const amountDue = Math.max(0, (payment.amount || 0) - (payment.paidAmount || 0) - pendingFinanceAmount);

  res.status(200).json({
    status: 'success',
    data: {
      paymentId: payment._id,
      milestone: payment.milestone,
      amountDue,
      totalAmount: payment.amount,
      paidAmount: payment.paidAmount || 0,
      pendingFinanceAmount,
      financeStatus: payment.financeStatus || 'none',
      status: payment.status,
      packageName: resolvedPackageName,
      customerName: resolvedCustomer?.name,
      customerEmail: resolvedCustomer?.email,
      customerPhone: resolvedCustomer?.phone,
      keyId: env.RAZORPAY_KEY_ID,
    },
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/operations/payments/:paymentId/create-order
// ─────────────────────────────────────────────────────────────────────────────
export const createInstallmentOrder = asyncHandler(async (req: Request, res: Response) => {
  const payment = await CustomerPayment.findById(req.params.paymentId);
  if (!payment) throw new AppError('Payment not found', 404);

  const pendingFinanceAmount =
    payment.financeStatus === 'pending_approval'
      ? Math.max(0, Number(payment.financeDetails?.paidAmount) || 0)
      : 0;
  const amountDue = Math.max(0, (payment.amount || 0) - (payment.paidAmount || 0) - pendingFinanceAmount);
  if (amountDue <= 0) {
    throw new AppError(
      pendingFinanceAmount > 0
        ? 'Remaining balance is currently under verification by our accounts team'
        : 'This installment is already fully paid',
      400
    );
  }

  const { customAmount } = req.body;
  let finalAmount = amountDue;

  if (customAmount) {
    const parsedAmount = Number(customAmount);
    if (isNaN(parsedAmount) || parsedAmount <= 0) {
      throw new AppError('Custom amount must be a valid positive number', 400);
    }
    if (parsedAmount > amountDue) {
      throw new AppError('Custom amount cannot exceed the total amount due', 400);
    }
    finalAmount = parsedAmount;
  }

  const razorpay = getRazorpay();
  const amountPaise = Math.round(finalAmount * 100);

  const options = {
    amount: amountPaise,
    currency: 'INR',
    receipt: `rcpt_${payment._id}`,
    notes: {
      customerPaymentId: String(payment._id),
      bookingId: String(payment.booking || ''),
      milestone: payment.milestone,
      baseAmount: String(finalAmount),
    },
  };

  const order = await razorpay.orders.create(options);

  res.status(200).json({
    status: 'success',
    data: {
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
    },
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/operations/payments/:paymentId/verify
// ─────────────────────────────────────────────────────────────────────────────
export const verifyInstallmentPayment = asyncHandler(async (req: Request, res: Response) => {
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
  const paymentId = req.params.paymentId;

  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    throw new AppError('Incomplete payment details', 400);
  }

  // 1. Verify HMAC signature
  const body = razorpay_order_id + '|' + razorpay_payment_id;
  const expectedSignature = crypto
    .createHmac('sha256', env.RAZORPAY_KEY_SECRET)
    .update(body)
    .digest('hex');

  if (expectedSignature !== razorpay_signature) {
    throw new AppError('Payment verification failed — invalid signature', 400);
  }

  // 2. Find CustomerPayment
  const payment = await CustomerPayment.findById(paymentId);
  if (!payment) throw new AppError('Payment not found', 404);

  // Avoid duplicate verification
  if (payment.transactionId === razorpay_payment_id || payment.status === 'paid') {
    res.status(200).json({ status: 'success', message: 'Payment already verified', data: payment });
    return;
  }

  const razorpay = getRazorpay();
  const [rzpPayment, rzpOrder] = await Promise.all([
    razorpay.payments.fetch(razorpay_payment_id),
    razorpay_order_id ? razorpay.orders.fetch(razorpay_order_id).catch(() => null) : null,
  ]);

  // Determine the true base amount intended to be paid (excluding customer-paid MDR / Razorpay convenience fees)
  let baseAmountINR: number | undefined;
  if (rzpOrder && rzpOrder.amount) {
    baseAmountINR = Math.round(Number(rzpOrder.amount) / 100);
  } else if (rzpPayment.notes?.baseAmount) {
    const parsed = Number(rzpPayment.notes.baseAmount);
    if (!isNaN(parsed) && parsed > 0) baseAmountINR = parsed;
  }

  const chargedINR = Math.round((rzpPayment.amount as number) / 100);
  const remainingDue = Math.max(0, (payment.amount || 0) - (payment.paidAmount || 0));
  if (remainingDue <= 0) {
    res.status(200).json({ status: 'success', message: 'Installment already fully paid', data: payment });
    return;
  }

  // Cap credited amount to remainingDue so concurrent/overage payments never push paidAmount above amount
  const rawINR = baseAmountINR ?? chargedINR;
  const amountINR = Math.min(rawINR, remainingDue);

  // 3. Atomically claim this transactionId on CustomerPayment to prevent webhook + verify double-credit
  const claimedPayment = await CustomerPayment.findOneAndUpdate(
    {
      _id: payment._id,
      transactionId: { $ne: razorpay_payment_id },
      status: { $ne: 'paid' },
    },
    {
      $inc: { paidAmount: amountINR },
      $set: {
        paidDate: new Date(),
        paymentMode: 'razorpay',
        transactionId: razorpay_payment_id,
        financeStatus: 'approved',
      },
    },
    { new: true }
  );

  if (!claimedPayment) {
    const latest = await CustomerPayment.findById(paymentId);
    res.status(200).json({ status: 'success', message: 'Payment already verified', data: latest });
    return;
  }

  claimedPayment.status = claimedPayment.paidAmount >= claimedPayment.amount ? 'paid' : 'partial';
  await claimedPayment.save();

  // 4. Update Booking atomically if linked
  if (claimedPayment.booking) {
    const updatedBooking = await Booking.findOneAndUpdate(
      {
        _id: claimedPayment.booking,
        'paymentHistory.transactionId': { $ne: razorpay_payment_id },
      },
      {
        $inc: { paidAmount: amountINR },
        $push: {
          paymentHistory: {
            amount: amountINR,
            method: 'razorpay',
            transactionId: razorpay_payment_id,
            date: new Date(),
            status: 'success',
          },
        },
      },
      { new: true }
    );
    if (updatedBooking) {
      updatedBooking.paymentStatus = updatedBooking.paidAmount >= updatedBooking.totalAmount ? 'paid' : 'partial';
      if (updatedBooking.bookingStatus === 'pending') updatedBooking.bookingStatus = 'confirmed';
      await updatedBooking.save();
    }
  } else if (claimedPayment.operation) {
    await syncMicroOperationAndEnquiryOnPayment({
      operationId: claimedPayment.operation,
      creditedAmount: amountINR,
      razorpayPaymentId: razorpay_payment_id,
      milestone: claimedPayment.milestone,
    });
  }

  res.status(200).json({ status: 'success', data: claimedPayment });
});
