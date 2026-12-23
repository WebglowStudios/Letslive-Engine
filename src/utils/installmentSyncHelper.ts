import mongoose from 'mongoose';
import Operation from '../models/Operation.js';
import Enquiry from '../models/Enquiry.js';
import { sendBookingConfirmation, sendAdminNewBooking } from '../services/emailService.js';

interface SyncMicroPaymentInput {
  operationId?: mongoose.Types.ObjectId | string | null;
  creditedAmount: number;
  razorpayPaymentId: string;
  milestone?: string;
}

/**
 * Promotes a Micro Operation from quote/planning to booked when online Razorpay payment succeeds,
 * records the paymentHistory transaction idempotently, converts its linked Enquiry idempotently,
 * and dispatches confirmation emails on initial booking conversion.
 */
export async function syncMicroOperationAndEnquiryOnPayment({
  operationId,
  creditedAmount,
  razorpayPaymentId,
  milestone,
}: SyncMicroPaymentInput): Promise<void> {
  if (!operationId || creditedAmount <= 0) return;

  const op = await Operation.findById(operationId);
  if (!op) return;

  // Idempotently log online Razorpay transaction on Operation.paymentHistory
  await Operation.updateOne(
    {
      _id: op._id,
      'paymentHistory.transactionId': { $ne: razorpayPaymentId },
    },
    {
      $push: {
        paymentHistory: {
          amount: creditedAmount,
          method: 'razorpay',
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
            text: `Online Razorpay payment of ${formattedPaid} received for Micro Booking #${op.operationId}.`,
            date: new Date(),
          },
          timeline: {
            type: 'converted',
            title: `Micro Booking #${op.operationId} Paid Online`,
            description: `Customer paid ${formattedPaid} via Razorpay (${razorpayPaymentId}).`,
            byName: 'Razorpay Checkout',
            date: new Date(),
            meta: {
              operationId: op._id,
              operationCode: op.operationId,
              paidAmount: creditedAmount,
              razorpayPaymentId,
            },
          },
        },
      }
    ).catch((err) => console.error('[syncMicroOperationAndEnquiryOnPayment] Failed to update Enquiry:', err));
  }

  if (wasPlanningOrQuote) {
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
        amount: creditedAmount,
        travellers: `${paxCount} Traveller${paxCount > 1 ? 's' : ''}`,
      }).catch((err) => console.error('[syncMicroOperationAndEnquiryOnPayment] Failed confirmation email:', err));
    }

    sendAdminNewBooking(
      `${customerName} (Micro #${op.operationId})`,
      microTitle,
      creditedAmount,
      formattedTravelDate
    ).catch((err) => console.error('[syncMicroOperationAndEnquiryOnPayment] Failed admin email:', err));
  }
}
