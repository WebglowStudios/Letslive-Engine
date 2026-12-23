import { Request, Response } from 'express';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import Booking from '../models/Booking.js';
import Operation from '../models/Operation.js';
import CustomerPayment from '../models/CustomerPayment.js';
import { syncBookingPaymentToOperation } from '../utils/paymentSync.js';
import Enquiry from '../models/Enquiry.js';
import { autoCreateOperationFromBooking, syncEnquiryOnBookingPaymentSuccess } from '../utils/operationBuilder.js';
import { sendBookingConfirmation, sendAdminNewBooking } from '../services/emailService.js';
import { getRazorpay } from './paymentController.js';
import { applySuccessfulBookingPayment } from '../utils/customBookingHelper.js';
import { syncMicroOperationAndEnquiryOnPayment } from '../utils/installmentSyncHelper.js';

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/webhooks/razorpay
//
// Razorpay calls this endpoint directly (server-to-server) when a payment is
// captured. This fires regardless of whether the customer's browser stays open,
// closing the race condition in the normal browser-based /payments/verify flow.
//
// IMPORTANT: This handler must receive the RAW body (not parsed by express.json)
// so we can verify the HMAC signature. The route mounts this with
// express.raw({ type: 'application/json' }) BEFORE express.json() in index.ts.
//
// Razorpay signature verification:
//   expectedSignature = HMAC-SHA256(rawBody, RAZORPAY_WEBHOOK_SECRET)
//   Compare to X-Razorpay-Signature header
// ─────────────────────────────────────────────────────────────────────────────

export async function razorpayWebhook(req: Request, res: Response): Promise<void> {
  const signature = req.headers['x-razorpay-signature'] as string | undefined;

  // ── 1. Always return 200 quickly to Razorpay (they retry on non-2xx) ──────
  // We do validation first but acknowledge fast.

  if (!signature) {
    console.warn('[WEBHOOK] Missing X-Razorpay-Signature header');
    res.status(400).json({ status: 'error', message: 'Missing signature' });
    return;
  }

  // ── 2. Verify HMAC-SHA256 signature ──────────────────────────────────────
  const webhookSecret = env.RAZORPAY_WEBHOOK_SECRET;

  if (!webhookSecret) {
    // If secret not configured, log a warning and accept gracefully in dev.
    // In production this should never happen — env validation would catch it.
    console.warn('[WEBHOOK] RAZORPAY_WEBHOOK_SECRET is not set — skipping signature verification (DEV ONLY)');
  } else {
    const rawBody = req.body as Buffer;
    const expectedSignature = crypto
      .createHmac('sha256', webhookSecret)
      .update(rawBody)
      .digest('hex');

    if (expectedSignature !== signature) {
      console.warn('[WEBHOOK] Signature mismatch — rejecting');
      res.status(400).json({ status: 'error', message: 'Invalid signature' });
      return;
    }
  }

  // ── 3. Parse the raw body now that signature is verified ─────────────────
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse((req.body as Buffer).toString('utf8'));
  } catch {
    console.error('[WEBHOOK] Failed to parse body');
    res.status(400).json({ status: 'error', message: 'Invalid JSON body' });
    return;
  }

  const event = payload.event as string;
  console.log(`[WEBHOOK] Received event: ${event}`);

  // ── 4. Handle payment.captured, payment_link.paid OR order.paid ─────────
  const isPaymentCapture = event === 'payment.captured';
  const isPaymentLinkPaid = event === 'payment_link.paid';
  const isOrderPaid = event === 'order.paid';

  if (!isPaymentCapture && !isPaymentLinkPaid && !isOrderPaid) {
    // Acknowledge other events without doing anything
    res.status(200).json({ status: 'ok', message: `Event ${event} acknowledged` });
    return;
  }

  // ── 5. Extract payment data ───────────────────────────────────────────────
  // payment.captured  → payload.payment.entity
  // payment_link.paid → payload.payment.entity (payment data) + payload.payment_link.entity (link data/notes)
  // order.paid        → payload.order.entity (order data) + optional payload.payment.entity
  const paymentEntityWrapper = (payload.payload as Record<string, unknown>)?.payment as Record<string, unknown> | undefined;
  let entity = paymentEntityWrapper?.entity as Record<string, unknown> | undefined;

  const orderEntityWrapper = (payload.payload as Record<string, unknown>)?.order as Record<string, unknown> | undefined;
  const orderEntity = orderEntityWrapper?.entity as Record<string, unknown> | undefined;

  // For payment_link.paid, notes are on the payment_link entity
  const paymentLinkEntityWrapper = (payload.payload as Record<string, unknown>)?.payment_link as Record<string, unknown> | undefined;
  const paymentLinkEntity = paymentLinkEntityWrapper?.entity as Record<string, unknown> | undefined;

  if (!entity && orderEntity) {
    entity = orderEntity;
  }

  if (!entity) {
    console.error('[WEBHOOK] Malformed payload — no payment.entity or order.entity');
    res.status(200).json({ status: 'ok', message: 'Malformed payload ignored' });
    return;
  }

  const razorpayPaymentId = (entity.id as string) || (paymentEntityWrapper?.entity as any)?.id;
  const razorpayOrderId = (entity.order_id as string) || (orderEntity?.id as string);
  // Razorpay amounts are in paise — convert to INR
  const amountPaise = entity.amount as number;
  let amountINR = Math.round(amountPaise / 100);

  // Notes: for payment_link.paid, the notes we set are on the payment_link entity
  // For order.paid, notes are on the order entity
  // For payment.captured (order-based), notes are on the payment entity or order entity
  let linkNotes = paymentLinkEntity?.notes as Record<string, string> | undefined;
  let paymentNotes = entity.notes as Record<string, string> | undefined;
  let orderNotes = orderEntity?.notes as Record<string, string> | undefined;
  
  // Try to safely extract notes
  let notes = (linkNotes && Object.keys(linkNotes).length > 0)
    ? linkNotes
    : ((orderNotes && Object.keys(orderNotes).length > 0)
      ? orderNotes
      : ((paymentNotes && Object.keys(paymentNotes).length > 0) ? paymentNotes : undefined));

  let bookingId = notes?.bookingId;
  let customerPaymentId = notes?.customerPaymentId;

  // Fallback 1: If Razorpay didn't include the notes in the webhook payload, but we know it's a payment link, fetch it directly!
  if (!bookingId && !customerPaymentId && entity.payment_link_id) {
    console.log(`[WEBHOOK] Missing notes in payload for payment_link_id ${entity.payment_link_id}. Fetching from Razorpay API...`);
    try {
      const razorpay = getRazorpay();
      const pl = await razorpay.paymentLink.fetch(entity.payment_link_id as string);
      if (pl && pl.notes) {
        notes = pl.notes as Record<string, string>;
        bookingId = notes.bookingId;
        customerPaymentId = notes.customerPaymentId;
      }
    } catch (fetchErr) {
      console.error(`[WEBHOOK] Failed to fetch payment link ${entity.payment_link_id}:`, fetchErr);
    }
  }

  // Fallback 2: If notes missing from payment, fetch from order
  if (!bookingId && !customerPaymentId && razorpayOrderId) {
    console.log(`[WEBHOOK] Missing notes in payment payload for order ${razorpayOrderId}. Fetching order from Razorpay API...`);
    try {
      const razorpay = getRazorpay();
      const rzpOrder = await razorpay.orders.fetch(razorpayOrderId);
      if (rzpOrder && rzpOrder.notes) {
        notes = { ...rzpOrder.notes, ...notes } as Record<string, string>;
        bookingId = notes.bookingId;
        customerPaymentId = notes.customerPaymentId;
      }
    } catch (fetchErr) {
      console.error(`[WEBHOOK] Failed to fetch order ${razorpayOrderId}:`, fetchErr);
    }
  }

  if (!bookingId && !customerPaymentId) {
    console.warn(`[WEBHOOK] ${event} for ${razorpayOrderId || razorpayPaymentId} — no bookingId or customerPaymentId in notes. Possibly a non-booking payment. Skipping.`);
    res.status(200).json({ status: 'ok', message: 'No target ID in notes — skipped' });
    return;
  }

  // Check if baseAmount is specified in notes or order (excluding customer-paid MDR / convenience fee)
  if (notes?.baseAmount) {
    const parsedBase = Number(notes.baseAmount);
    if (!isNaN(parsedBase) && parsedBase > 0) {
      amountINR = parsedBase;
    }
  } else if (razorpayOrderId) {
    try {
      const razorpay = getRazorpay();
      const rzpOrder = await razorpay.orders.fetch(razorpayOrderId);
      if (rzpOrder?.amount) {
        amountINR = Math.round(Number(rzpOrder.amount) / 100);
      }
    } catch {
      // fallback to amountINR
    }
  } else if (entity.payment_link_id) {
    try {
      const razorpay = getRazorpay();
      const pl = await razorpay.paymentLink.fetch(entity.payment_link_id as string);
      if (pl?.amount) {
        amountINR = Math.round(Number(pl.amount) / 100);
      }
    } catch {
      // fallback to amountINR
    }
  }

  console.log(`[WEBHOOK] ${event} — paymentId: ${razorpayPaymentId}, bookingId: ${bookingId}, customerPaymentId: ${customerPaymentId}, amount: ₹${amountINR}, notes:`, JSON.stringify(notes));

  try {
    // ── 6. Handle Operation Installment Payment ────────────────────────────────
    if (customerPaymentId) {
      const cp = await CustomerPayment.findById(customerPaymentId);
      if (!cp) {
        console.error(`[WEBHOOK] CustomerPayment ${customerPaymentId} not found`);
        res.status(200).json({ status: 'ok', message: 'CustomerPayment not found' });
        return;
      }
      
      // Idempotency check for CustomerPayment (handles both paid AND partial installments + concurrent /verify)
      const targetBookingId = bookingId || cp.booking;
      if (cp.status === 'paid' || cp.transactionId === razorpayPaymentId) {
        console.log(`[WEBHOOK] CustomerPayment ${customerPaymentId} already processed (${cp.transactionId}) — skipping (idempotent)`);
        res.status(200).json({ status: 'ok', message: 'Already processed' });
        return;
      }

      if (targetBookingId) {
        const alreadyInBooking = await Booking.exists({
          _id: targetBookingId,
          'paymentHistory.transactionId': razorpayPaymentId,
        });
        if (alreadyInBooking) {
          console.log(`[WEBHOOK] Payment ${razorpayPaymentId} already recorded on booking ${targetBookingId} — skipping (idempotent)`);
          res.status(200).json({ status: 'ok', message: 'Already processed' });
          return;
        }
      }

      // Prevent MDR / duplicate payments from ever pushing paidAmount above cp.amount
      const remainingDue = Math.max(0, (cp.amount || 0) - (cp.paidAmount || 0));
      if (remainingDue <= 0) {
        console.log(`[WEBHOOK] CustomerPayment ${customerPaymentId} has no remaining balance due — skipping`);
        res.status(200).json({ status: 'ok', message: 'Already settled' });
        return;
      }
      const creditedAmount = Math.min(amountINR, remainingDue);

      // Atomically claim transactionId so concurrent webhook + verify calls cannot double-credit
      const claimedCp = await CustomerPayment.findOneAndUpdate(
        {
          _id: cp._id,
          transactionId: { $ne: razorpayPaymentId },
          status: { $ne: 'paid' },
        },
        {
          $inc: { paidAmount: creditedAmount },
          $set: {
            transactionId: razorpayPaymentId,
            paymentMode: 'razorpay',
            paidDate: new Date(),
            financeStatus: 'approved',
          },
        },
        { new: true }
      );

      if (!claimedCp) {
        console.log(`[WEBHOOK] CustomerPayment ${customerPaymentId} claimed concurrently — skipping (idempotent)`);
        res.status(200).json({ status: 'ok', message: 'Already processed' });
        return;
      }

      claimedCp.status = claimedCp.paidAmount >= claimedCp.amount ? 'paid' : 'partial';
      await claimedCp.save();

      if (targetBookingId) {
        const updatedBooking = await Booking.findOneAndUpdate(
          {
            _id: targetBookingId,
            'paymentHistory.transactionId': { $ne: razorpayPaymentId },
          },
          {
            $inc: { paidAmount: creditedAmount },
            $push: {
              paymentHistory: {
                amount: creditedAmount,
                method: 'razorpay',
                transactionId: razorpayPaymentId,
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
      } else if (claimedCp.operation) {
        await syncMicroOperationAndEnquiryOnPayment({
          operationId: claimedCp.operation,
          creditedAmount,
          razorpayPaymentId,
          milestone: claimedCp.milestone,
        });
      }

      console.log(`[WEBHOOK] CustomerPayment ${customerPaymentId} credited ₹${creditedAmount}`);
      res.status(200).json({ status: 'ok' });
      return;
    }

    // ── 7. Handle Direct Booking Payment ───────────────────────────────────────
    if (bookingId) {
      const booking = await Booking.findById(bookingId);

      if (!booking) {
        console.error(`[WEBHOOK] Booking ${bookingId} not found`);
        res.status(200).json({ status: 'ok', message: 'Booking not found' });
        return;
      }

      const joinToken = notes?.joinToken;
      const result = await applySuccessfulBookingPayment({
        booking,
        razorpayPaymentId,
        amountINR,
        joinToken,
      });

      if (result.alreadyProcessed) {
        console.log(`[WEBHOOK] Payment ${razorpayPaymentId} already recorded for booking ${bookingId} — skipping (idempotent)`);
        res.status(200).json({ status: 'ok', message: 'Already processed' });
        return;
      }

      if (notes?.source === 'public_pay_link' && booking.paymentLinkToken) {
        const pendingFin = booking.paymentFinanceStatus === 'pending_approval'
          ? Math.max(0, Number(booking.financeDetails?.paidAmount) || 0)
          : 0;
        const nextRemaining = Math.max(0, (Number(booking.totalAmount) || 0) - (Number(booking.paidAmount) || 0) - pendingFin);
        await Booking.findByIdAndUpdate(booking._id, { paymentLinkAmount: nextRemaining }).catch(() => {});
      }

      console.log(`[WEBHOOK] Booking ${bookingId} updated — paidAmount: ₹${booking.paidAmount}, paymentStatus: ${booking.paymentStatus}, bookingStatus: ${booking.bookingStatus}`);

      // Respond to Razorpay immediately
      res.status(200).json({ status: 'ok' });

      // Send email notifications on first confirmation or co-traveller join
      if (result.justConfirmed || result.appliedJoiner) {
        try {
          const populatedBooking = await Booking.findById(booking._id)
            .populate('package', 'name price')
            .populate('user', 'firstName lastName email phone');

          if (populatedBooking) {
            const pkg = populatedBooking.package as unknown as { name?: string };
            const usr = populatedBooking.user as unknown as { firstName?: string; lastName?: string; email?: string };
            const travellers = populatedBooking.travellers as { adults?: number; children?: number };
            const adults = travellers?.adults || 1;
            const children = travellers?.children || 0;
            const recipientEmail = result.payerEmail || usr?.email;
            const recipientFirstName = result.appliedJoiner?.primaryTraveller?.firstName || usr?.firstName || 'Customer';
            const customerName = result.payerName || (usr ? `${usr.firstName || ''} ${usr.lastName || ''}`.trim() : 'Customer');

            if (recipientEmail) {
              sendBookingConfirmation(recipientEmail, recipientFirstName, {
                bookingId: populatedBooking.bookingId || String(populatedBooking._id),
                packageName: pkg?.name || 'Package',
                travelDate: populatedBooking.travelDate
                  ? new Date(populatedBooking.travelDate).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' })
                  : 'TBD',
                amount: result.creditedAmount || populatedBooking.totalAmount,
                travellers: `${adults} Adult${adults > 1 ? 's' : ''}${children ? `, ${children} Child${children > 1 ? 'ren' : ''}` : ''}`,
                brand: populatedBooking.brand,
              }).catch((err) => console.error('[WEBHOOK] Failed to send booking confirmation:', err));
            }

            sendAdminNewBooking(
              result.appliedJoiner ? `${customerName} (Joined #${populatedBooking.bookingId || String(populatedBooking._id).slice(-6).toUpperCase()})` : customerName,
              pkg?.name || 'Package',
              result.creditedAmount || populatedBooking.totalAmount,
              populatedBooking.travelDate
                ? new Date(populatedBooking.travelDate).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' })
                : 'TBD'
            ).catch((err) => console.error('[WEBHOOK] Failed to send admin booking notification:', err));
          }
        } catch (emailErr) {
          console.error('[WEBHOOK] Error sending confirmation notifications:', emailErr);
        }
      }
    }
  } catch (err) {
    // If DB fails AFTER we already responded 200, Razorpay won't retry.
    // This is acceptable — the payment IS recorded in Razorpay's system.
    // The booking can be manually reconciled if needed.
    console.error('[WEBHOOK] Error processing payment.captured:', err);
  }
}
