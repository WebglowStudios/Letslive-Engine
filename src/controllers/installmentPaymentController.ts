import { Request, Response } from 'express';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { AppError } from '../middleware/errorHandler.js';
import crypto from 'crypto';
import CustomerPayment from '../models/CustomerPayment.js';
import Operation from '../models/Operation.js';
import { getRazorpay } from './paymentController.js';
import { env } from '../config/env.js';
import { applySuccessfulInstallmentPayment } from '../utils/installmentSyncHelper.js';
import { computeActiveBalance, expireDueCoinLots } from '../services/coinService.js';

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
  if (payment.status === 'cancelled') {
    throw new AppError('This installment has been cancelled', 400);
  }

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
// Supports Razorpay-only, Split Coins + Razorpay, or 100% Coin Payment
// ─────────────────────────────────────────────────────────────────────────────
export const createInstallmentOrder = asyncHandler(async (req: Request, res: Response) => {
  const payment = await CustomerPayment.findById(req.params.paymentId);
  if (!payment) throw new AppError('Payment not found', 404);
  if (payment.status === 'cancelled') {
    throw new AppError('This installment has been cancelled', 400);
  }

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

  const { customAmount, coinsToUse } = req.body as { customAmount?: number; coinsToUse?: number };
  let finalAmount = amountDue;

  if (customAmount !== undefined && customAmount !== null && String(customAmount) !== '') {
    const parsedAmount = Math.round(Number(customAmount));
    if (isNaN(parsedAmount) || parsedAmount <= 0) {
      throw new AppError('Custom amount must be a valid positive number', 400);
    }
    if (parsedAmount > amountDue) {
      throw new AppError('Custom amount cannot exceed the total amount due', 400);
    }
    finalAmount = parsedAmount;
  }

  let validatedCoins = Math.max(0, Math.round(Number(coinsToUse) || 0));
  if (validatedCoins > 0) {
    if (!req.user) {
      throw new AppError("Please sign in to your LetsLive account to apply Let's Live Coins", 401);
    }
    if (validatedCoins > finalAmount) {
      validatedCoins = finalAmount;
    }
    await expireDueCoinLots(req.user._id);
    const activeBalance = await computeActiveBalance(req.user._id);
    if (validatedCoins > activeBalance) {
      throw new AppError(
        `Insufficient Let's Live Coins balance (Available: ₹${activeBalance.toLocaleString('en-IN')})`,
        400
      );
    }
  }

  const gatewayAmount = finalAmount - validatedCoins;

  // 100% Coin Payment — complete immediately with zero payment gateway fees
  if (gatewayAmount === 0 && validatedCoins > 0) {
    const coinResult = await applySuccessfulInstallmentPayment({
      paymentId: String(payment._id),
      cashINR: 0,
      coinsINR: validatedCoins,
      coinUserId: String(req.user!._id),
    });

    if (coinResult.notFound) throw new AppError('Payment not found', 404);
    if (!coinResult.alreadyProcessed && coinResult.redeemedCoins <= 0) {
      throw new AppError('Unable to redeem coins for this payment. Please check your wallet balance.', 400);
    }

    res.status(200).json({
      status: 'success',
      data: {
        paymentMethod: 'coins_only',
        completed: true,
        coinsRedeemed: coinResult.redeemedCoins,
        coinTransactionId: coinResult.coinTransactionId,
        amount: 0,
        currency: 'INR',
        customerPayment: coinResult.payment,
      },
    });
    return;
  }

  const razorpay = getRazorpay();
  const amountPaise = Math.round(gatewayAmount * 100);

  const options = {
    amount: amountPaise,
    currency: 'INR',
    receipt: `rcpt_${payment._id}`,
    notes: {
      customerPaymentId: String(payment._id),
      bookingId: String(payment.booking || ''),
      milestone: payment.milestone,
      baseAmount: String(gatewayAmount),
      ...(validatedCoins > 0
        ? {
            coinsToUse: String(validatedCoins),
            coinUserId: String(req.user!._id),
            totalSettled: String(finalAmount),
          }
        : {}),
    },
  };

  const order = await razorpay.orders.create(options);

  res.status(200).json({
    status: 'success',
    data: {
      paymentMethod: validatedCoins > 0 ? 'split' : 'razorpay',
      completed: false,
      orderId: order.id,
      amount: order.amount,
      gatewayAmount,
      coinsToUse: validatedCoins,
      totalSettled: finalAmount,
      currency: order.currency,
    },
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/operations/payments/:paymentId/verify
// ─────────────────────────────────────────────────────────────────────────────
export const verifyInstallmentPayment = asyncHandler(async (req: Request, res: Response) => {
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
  const paymentId = String(req.params.paymentId || '');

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

  const payment = await CustomerPayment.findById(paymentId);
  if (!payment) throw new AppError('Payment not found', 404);

  if (payment.transactionId === razorpay_payment_id || payment.status === 'paid') {
    res.status(200).json({ status: 'success', message: 'Payment already verified', data: payment });
    return;
  }

  const razorpay = getRazorpay();
  const [rzpPayment, rzpOrder] = await Promise.all([
    razorpay.payments.fetch(razorpay_payment_id),
    razorpay_order_id ? razorpay.orders.fetch(razorpay_order_id).catch(() => null) : null,
  ]);
  const orderCpId = rzpOrder?.notes?.customerPaymentId || rzpPayment?.notes?.customerPaymentId;
  if (!orderCpId || String(orderCpId) !== String(paymentId)) {
    throw new AppError('Payment does not belong to this installment', 400);
  }

  let baseAmountINR: number | undefined;
  if (rzpOrder && rzpOrder.amount) {
    baseAmountINR = Math.round(Number(rzpOrder.amount) / 100);
  } else if (rzpPayment.notes?.baseAmount) {
    const parsed = Number(rzpPayment.notes.baseAmount);
    if (!isNaN(parsed) && parsed > 0) baseAmountINR = parsed;
  }

  const chargedINR = Math.round((rzpPayment.amount as number) / 100);
  const cashINR = baseAmountINR ?? chargedINR;
  const coinsINR = Number(rzpOrder?.notes?.coinsToUse || rzpPayment.notes?.coinsToUse || 0) || 0;
  const coinUserId = (rzpOrder?.notes?.coinUserId || rzpPayment.notes?.coinUserId || '') as string;

  const result = await applySuccessfulInstallmentPayment({
    paymentId,
    razorpayPaymentId: razorpay_payment_id,
    razorpayOrderId: razorpay_order_id,
    cashINR,
    coinsINR,
    coinUserId: coinUserId || undefined,
  });

  if (result.notFound) throw new AppError('Payment not found', 404);

  res.status(200).json({
    status: 'success',
    message: result.alreadyProcessed ? 'Payment already verified' : 'Payment verified',
    data: result.payment,
    meta: {
      redeemedCoins: result.redeemedCoins,
      cashCredited: result.cashCredited,
    },
  });
});
