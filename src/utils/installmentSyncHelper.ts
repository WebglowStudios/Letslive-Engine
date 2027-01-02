import mongoose from 'mongoose';
import CustomerPayment from '../models/CustomerPayment.js';
import Booking from '../models/Booking.js';
import Operation from '../models/Operation.js';
import Enquiry from '../models/Enquiry.js';
import { sendBookingConfirmation, sendAdminNewBooking } from '../services/emailService.js';
import { redeemCoinsAtomically } from '../services/coinService.js';

interface SyncMicroPaymentInput {
  operationId?: mongoose.Types.ObjectId | string | null;
  creditedAmount: number;
  razorpayPaymentId: string;
  milestone?: string;
  paymentMethod?: string;
  suppressEmails?: boolean;
  confirmedTotalPaid?: number;
}

/**
 * Promotes a Micro Operation from quote/planning to booked when online/coin payment succeeds,
 * records the paymentHistory transaction idempotently, converts its linked Enquiry idempotently,
 * and dispatches confirmation emails on initial booking conversion.
 */
export async function syncMicroOperationAndEnquiryOnPayment({
  operationId,
  creditedAmount,
  razorpayPaymentId,
  milestone,
  paymentMethod = 'razorpay',
  suppressEmails = false,
  confirmedTotalPaid,
}: SyncMicroPaymentInput): Promise<void> {
  if (!operationId || creditedAmount <= 0) return;

  const op = await Operation.findById(operationId);
  if (!op) return;

  // Idempotently log online / coins transaction on Operation.paymentHistory
  await Operation.updateOne(
    {
      _id: op._id,
      'paymentHistory.transactionId': { $ne: razorpayPaymentId },
    },
    {
      $push: {
        paymentHistory: {
          amount: creditedAmount,
          method: paymentMethod,
          transactionId: razorpayPaymentId,
          date: new Date(),
          status: 'paid',
          milestone: milestone || '',
        },
      },
    }
  );

  if (op.operationCategory !== 'micro') return;

  const wasPlanningOrQuote =
    op.status === 'planning' ||
    op.microMeta?.bookingMode === 'quote' ||
    Boolean(op.microMeta?.isQuote);

  let changed = false;
  if (op.status === 'planning') {
    op.status = 'booked';
    changed = true;
  }

  if (op.microMeta && (op.microMeta.bookingMode === 'quote' || op.microMeta.isQuote)) {
    op.microMeta = {
      ...op.microMeta,
      bookingMode: 'booking',
      isQuote: false,
    };
    op.markModified('microMeta');
    changed = true;
  }

  if (changed) {
    await op.save();
  }

  const cust = op.customers?.[0] || op.customer;
  const customerName = cust?.name || 'Customer';
  const customerEmail = cust?.email || '';
  const paxCount = cust?.pax || op.customers?.reduce((sum, c) => sum + (c.pax || 0), 0) || 1;
  const microTitle =
    op.microMeta?.title ||
    op.destination ||
    (op.microServiceTypes?.length ? `${op.microServiceTypes.join(' + ')} Booking` : op.operationId);

  const methodLabel = paymentMethod === 'coins' ? "Let's Live Coins" : 'Razorpay';

  if (op.enquiry) {
    const formattedPaid = `₹${Number(creditedAmount || 0).toLocaleString('en-IN')}`;
    await Enquiry.findOneAndUpdate(
      {
        _id: op.enquiry,
        'timeline.meta.razorpayPaymentId': { $ne: razorpayPaymentId },
      },
      {
        $set: {
          status: 'converted',
          conversionValue: op.sellingPrice || creditedAmount,
          unifiedBookingId: op.operationId,
        },
        $push: {
          notes: {
            text: `Payment of ${formattedPaid} (${methodLabel}) received for Micro Booking #${op.operationId}.`,
            date: new Date(),
          },
          timeline: {
            type: 'converted',
            title: `Micro Booking #${op.operationId} Paid (${methodLabel})`,
            description: `Customer paid ${formattedPaid} via ${methodLabel} (${razorpayPaymentId}).`,
            byName: paymentMethod === 'coins' ? "Let's Live Coins Checkout" : 'Razorpay Checkout',
            date: new Date(),
            meta: {
              operationId: op._id,
              operationCode: op.operationId,
              paidAmount: creditedAmount,
              razorpayPaymentId,
              method: paymentMethod,
            },
          },
        },
      }
    ).catch((err) => console.error('[syncMicroOperationAndEnquiryOnPayment] Failed to update Enquiry:', err));
  }

  if (wasPlanningOrQuote && !suppressEmails) {
    const emailAmount = confirmedTotalPaid !== undefined ? confirmedTotalPaid : creditedAmount;
    const formattedTravelDate = op.travelDates?.start
      ? new Date(op.travelDates.start).toLocaleDateString('en-IN', {
          day: 'numeric',
          month: 'long',
          year: 'numeric',
        })
      : 'TBD';

    if (customerEmail) {
      sendBookingConfirmation(customerEmail, customerName.split(' ')[0] || 'Customer', {
        bookingId: op.operationId,
        packageName: microTitle,
        travelDate: formattedTravelDate,
        amount: emailAmount,
        travellers: `${paxCount} Traveller${paxCount > 1 ? 's' : ''}`,
      }).catch((err) => console.error('[syncMicroOperationAndEnquiryOnPayment] Failed confirmation email:', err));
    }

    sendAdminNewBooking(
      `${customerName} (Micro #${op.operationId})`,
      microTitle,
      emailAmount,
      formattedTravelDate
    ).catch((err) => console.error('[syncMicroOperationAndEnquiryOnPayment] Failed admin email:', err));
  }
}

/**
 * Shared atomic & idempotent handler for CustomerPayment installments (Packages Ops & Micro-Bookings)
 * supporting Razorpay-only, Split Coins + Razorpay, and 100% Coin settlements.
 */
export async function applySuccessfulInstallmentPayment(params: {
  paymentId: string;
  razorpayPaymentId?: string;
  razorpayOrderId?: string;
  cashINR: number;
  coinsINR?: number;
  coinUserId?: string;
  coinIdempotencyKey?: string;
}) {
  const {
    paymentId,
    razorpayPaymentId = '',
    razorpayOrderId = '',
    cashINR,
    coinsINR = 0,
    coinUserId,
    coinIdempotencyKey,
  } = params;

  const payment = await CustomerPayment.findById(paymentId);
  if (!payment) return { notFound: true as const, alreadyProcessed: false, payment: null, redeemedCoins: 0, cashCredited: 0 };

  const dedupeKey = razorpayPaymentId || coinIdempotencyKey || '';
  if ((dedupeKey && payment.transactionId === dedupeKey) || payment.status === 'paid') {
    return { notFound: false as const, alreadyProcessed: true, payment, redeemedCoins: 0, cashCredited: 0 };
  }

  const remainingDue = Math.max(0, (payment.amount || 0) - (payment.paidAmount || 0));
  if (remainingDue <= 0) {
    return { notFound: false as const, alreadyProcessed: true, payment, redeemedCoins: 0, cashCredited: 0 };
  }

  const rawCash = Math.max(0, Math.round(Number(cashINR) || 0));
  const requestedCoins = Math.max(0, Math.round(Number(coinsINR) || 0));
  const cashCredited = Math.min(rawCash, remainingDue);
  const allowedCoins = Math.min(requestedCoins, Math.max(0, remainingDue - cashCredited));

  // Claim CustomerPayment atomically BEFORE redeeming coins so concurrent webhook/verify/double-click never burns coins without crediting
  const resolvedKey =
    coinIdempotencyKey ||
    (razorpayPaymentId
      ? `cp:${payment._id}:${razorpayPaymentId}`
      : `cp_full:${payment._id}:paid_${Math.round(payment.paidAmount || 0)}:${allowedCoins}`);

  const claimedDoc = await CustomerPayment.findOneAndUpdate(
    {
      _id: payment._id,
      status: { $ne: 'paid' },
      paidAmount: payment.paidAmount || 0,
      ...(razorpayPaymentId ? { transactionId: { $ne: razorpayPaymentId } } : {}),
    },
    {
      $set: { transactionId: razorpayPaymentId || resolvedKey },
    },
    { new: true }
  );

  if (!claimedDoc) {
    const latest = await CustomerPayment.findById(paymentId);
    return { notFound: false as const, alreadyProcessed: true, payment: latest, redeemedCoins: 0, cashCredited: 0 };
  }

  let redeemedCoins = 0;
  let coinTxId = '';

  if (allowedCoins > 0 && coinUserId) {
    const opDoc = claimedDoc.operation
      ? await Operation.findById(claimedDoc.operation).select('operationId microMeta destination').lean()
      : null;
    const refLabel = opDoc?.operationId || claimedDoc.milestone || String(claimedDoc._id).slice(-6);
    const titleLabel = opDoc?.microMeta?.title || opDoc?.destination || claimedDoc.milestone || '';

    let coinRes: any;
    try {
      coinRes = await redeemCoinsAtomically({
        userId: coinUserId,
        requestedCoins: allowedCoins,
        targetType: 'customer_payment',
        bookingId: claimedDoc.booking,
        operationId: claimedDoc.operation,
        customerPaymentId: claimedDoc._id,
        bookingRef: refLabel,
        packageTitle: titleLabel,
        gatewayOrderId: razorpayOrderId,
        gatewayPaymentId: razorpayPaymentId,
        checkoutKind: cashCredited > 0 ? 'checkout_split' : 'checkout_full',
        reason:
          cashCredited > 0
            ? `Split installment (₹${allowedCoins.toLocaleString('en-IN')} Coins + ₹${cashCredited.toLocaleString('en-IN')} Razorpay) for ${claimedDoc.milestone || refLabel}`
            : `100% Coin payment for ${claimedDoc.milestone || refLabel}`,
        idempotencyKey: resolvedKey,
      });
    } catch (coinErr) {
      await CustomerPayment.updateOne(
        { _id: claimedDoc._id, transactionId: razorpayPaymentId || resolvedKey },
        { $set: { transactionId: payment.transactionId || '' } }
      ).catch(() => {});
      throw coinErr;
    }
    redeemedCoins = coinRes.redeemedCoins;
    coinTxId = coinRes.transaction?.transactionId || '';
  }

  // Case A: 100% Coin Payment (cashCredited === 0)
  if (cashCredited === 0) {
    if (redeemedCoins <= 0 || !coinTxId) {
      await CustomerPayment.updateOne({ _id: claimedDoc._id, transactionId: resolvedKey }, { $set: { transactionId: payment.transactionId || '' } }).catch(() => {});
      return { notFound: false as const, alreadyProcessed: false, payment: claimedDoc, redeemedCoins: 0, cashCredited: 0 };
    }
    const nextPaidAmount = (claimedDoc.paidAmount || 0) + redeemedCoins;
    const claimedCoinPayment = await CustomerPayment.findByIdAndUpdate(
      claimedDoc._id,
      {
        $inc: { paidAmount: redeemedCoins },
        $set: {
          paidDate: new Date(),
          paymentMode: 'coins',
          transactionId: coinTxId,
          financeStatus: 'approved',
          status: nextPaidAmount >= claimedDoc.amount ? 'paid' : 'partial',
        },
      },
      { new: true }
    );
    if (!claimedCoinPayment) {
      return { notFound: false as const, alreadyProcessed: true, payment: claimedDoc, redeemedCoins: 0, cashCredited: 0 };
    }

    if (claimedCoinPayment.booking) {
      const updatedBooking = await Booking.findOneAndUpdate(
        {
          _id: claimedCoinPayment.booking,
          'paymentHistory.transactionId': { $ne: coinTxId },
        },
        {
          $inc: { paidAmount: redeemedCoins },
          $push: {
            paymentHistory: {
              amount: redeemedCoins,
              method: 'coins',
              transactionId: coinTxId,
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
    } else if (claimedCoinPayment.operation) {
      await syncMicroOperationAndEnquiryOnPayment({
        operationId: claimedCoinPayment.operation,
        creditedAmount: redeemedCoins,
        razorpayPaymentId: coinTxId,
        milestone: claimedCoinPayment.milestone,
        paymentMethod: 'coins',
      });
    }

    return {
      notFound: false as const,
      alreadyProcessed: false,
      payment: claimedCoinPayment,
      redeemedCoins,
      cashCredited: 0,
      coinTransactionId: coinTxId,
    };
  }

  // Case B: Razorpay or Split (Razorpay + Coins)
  const nextPaidCash = (claimedDoc.paidAmount || 0) + cashCredited;
  const nextAmountAfterCoins = Math.max(nextPaidCash, claimedDoc.amount - redeemedCoins);
  const updateFields: Record<string, any> = {
    $inc: { paidAmount: cashCredited, ...(redeemedCoins > 0 ? { amount: -redeemedCoins } : {}) },
    $set: {
      paidDate: new Date(),
      paymentMode: 'razorpay',
      transactionId: razorpayPaymentId,
      financeStatus: 'approved',
      status: nextPaidCash >= nextAmountAfterCoins ? 'paid' : 'partial',
    },
  };

  const claimedPayment = await CustomerPayment.findByIdAndUpdate(claimedDoc._id, updateFields, { new: true });

  if (!claimedPayment) {
    const latest = await CustomerPayment.findById(paymentId);
    return { notFound: false as const, alreadyProcessed: true, payment: latest, redeemedCoins: 0, cashCredited: 0 };
  }

  if (redeemedCoins > 0 && coinTxId) {
    await CustomerPayment.create({
      operation: claimedPayment.operation,
      booking: claimedPayment.booking,
      milestone: `${claimedPayment.milestone || 'Installment'} (Let's Live Coins)`,
      category: claimedPayment.category || 'all',
      amount: redeemedCoins,
      paidAmount: redeemedCoins,
      paidDate: new Date(),
      paymentMode: 'coins',
      transactionId: coinTxId,
      status: 'paid',
      financeStatus: 'approved',
      remarks: 'Split payment settled via Let\'s Live Coins',
      splitFrom: claimedPayment._id,
    });
  }

  const totalSettled = cashCredited + redeemedCoins;
  if (claimedPayment.booking) {
    const entries: any[] = [];
    if (redeemedCoins > 0 && coinTxId) {
      entries.push({ amount: redeemedCoins, method: 'coins', transactionId: coinTxId, date: new Date(), status: 'success' });
    }
    entries.push({ amount: cashCredited, method: 'razorpay', transactionId: razorpayPaymentId, date: new Date(), status: 'success' });

    const updatedBooking = await Booking.findOneAndUpdate(
      {
        _id: claimedPayment.booking,
        'paymentHistory.transactionId': { $ne: razorpayPaymentId },
      },
      {
        $inc: { paidAmount: totalSettled },
        $push: { paymentHistory: { $each: entries } },
      },
      { new: true }
    );
    if (updatedBooking) {
      updatedBooking.paymentStatus = updatedBooking.paidAmount >= updatedBooking.totalAmount ? 'paid' : 'partial';
      if (updatedBooking.bookingStatus === 'pending') updatedBooking.bookingStatus = 'confirmed';
      await updatedBooking.save();
    }
  } else if (claimedPayment.operation) {
    if (redeemedCoins > 0 && coinTxId) {
      await syncMicroOperationAndEnquiryOnPayment({
        operationId: claimedPayment.operation,
        creditedAmount: redeemedCoins,
        razorpayPaymentId: coinTxId,
        milestone: `${claimedPayment.milestone} (Let's Live Coins)`,
        paymentMethod: 'coins',
        suppressEmails: true,
      });
    }
    await syncMicroOperationAndEnquiryOnPayment({
      operationId: claimedPayment.operation,
      creditedAmount: cashCredited,
      razorpayPaymentId,
      milestone: claimedPayment.milestone,
      paymentMethod: 'razorpay',
      confirmedTotalPaid: cashCredited + redeemedCoins,
    });
  }

  return {
    notFound: false as const,
    alreadyProcessed: false,
    payment: claimedPayment,
    redeemedCoins,
    cashCredited,
    coinTransactionId: coinTxId || undefined,
  };
}
