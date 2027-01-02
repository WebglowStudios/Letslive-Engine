import { Request, Response } from 'express';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { AppError } from '../middleware/errorHandler.js';
import Booking from '../models/Booking.js';
import CustomerPayment from '../models/CustomerPayment.js';
import Operation from '../models/Operation.js';
import Enquiry from '../models/Enquiry.js';
import User from '../models/User.js';
import Package from '../models/Package.js';
import CoinLot from '../models/CoinLot.js';
import Coupon from '../models/Coupon.js';
import { syncBookingPaymentToOperation } from '../utils/paymentSync.js';
import { autoCreateOperationFromBooking } from '../utils/operationBuilder.js';
import { sendBookingConfirmation, sendBookingCancelledUserEmail } from '../services/emailService.js';
import { processCoinLotApproval, issueCoinsToUser } from '../services/coinService.js';

// @desc    Get all pending finance approvals
// @route   GET /api/finance/approvals
export const getPendingApprovals = asyncHandler(async (req: Request, res: Response) => {
  const [bookingApprovals, opsApprovals, coinApprovals, cancellationApprovals, couponApprovals] = await Promise.all([
    Booking.find({ paymentFinanceStatus: 'pending_approval' })
      .populate('user', 'firstName lastName email')
      .populate('package', 'name')
      .populate('financeDetails.requestedBy', 'firstName lastName')
      .sort({ updatedAt: -1 }),
    CustomerPayment.find({ financeStatus: 'pending_approval' })
      .populate('operation')
      .populate('requestedBy', 'firstName lastName')
      .sort({ updatedAt: -1 }),
    CoinLot.find({ financeStatus: 'pending_approval' })
      .populate('user', 'firstName lastName email phone')
      .populate('issuedBy', 'firstName lastName')
      .sort({ updatedAt: -1 }),
    Booking.find({ 'cancellationRequest.status': 'awaiting_approval' })
      .populate('user', 'firstName lastName email phone')
      .populate('package', 'name')
      .populate('cancellationRequest.requestedBy', 'firstName lastName')
      .sort({ updatedAt: -1 }),
    Coupon.find({ approvalStatus: 'pending_approval' })
      .populate('requestedBy', 'firstName lastName email')
      .populate('assignedToUser', 'firstName lastName email')
      .sort({ createdAt: -1 }),
  ]);

  res.status(200).json({
    status: 'success',
    data: {
      bookings: bookingApprovals,
      operations: opsApprovals,
      coins: coinApprovals,
      cancellations: cancellationApprovals,
      coupons: couponApprovals,
    },
  });
});

// @desc    Approve or reject a payment
// @route   POST /api/finance/approvals/:type/:id
export const processApproval = asyncHandler(async (req: Request, res: Response) => {
  const { type, id } = req.params;
  const { action } = req.body; // 'approve' | 'reject'

  if (!['approve', 'reject'].includes(action)) {
    throw new AppError('Invalid action', 400);
  }

  if (type === 'booking') {
    const booking = await Booking.findById(id);
    if (!booking) throw new AppError('Booking not found', 404);
    if (booking.paymentFinanceStatus !== 'pending_approval') {
      throw new AppError('Booking payment is not pending approval', 400);
    }

    if (action === 'approve') {
      const approvedAmount = (booking.financeDetails?.paidAmount !== undefined && booking.financeDetails?.paidAmount !== null && booking.financeDetails?.paidAmount > 0)
        ? booking.financeDetails.paidAmount
        : (booking.totalAmount - booking.paidAmount);

      booking.paymentFinanceStatus = 'approved';
      booking.bookingStatus = 'staff-confirmed';
      booking.paidAmount += approvedAmount;
      booking.paymentStatus = booking.paidAmount >= booking.totalAmount ? 'paid' : 'partial';
      
      const method = booking.financeDetails?.mode || 'Unknown';
      const transactionId = booking.financeDetails?.transactionId || '';
      const requesterId = booking.financeDetails?.requestedBy;
      
      // Update payment history
      booking.paymentHistory.push({
        amount: approvedAmount,
        method: method,
        transactionId: transactionId,
        date: new Date(),
        status: 'paid',
      });

      // Save approved paidAmount before Operation creation/sync so autoCreateOperationFromBooking
      // sees the updated totals and reads requesterId if needed.
      const existingOp = await Operation.findOne({
        $or: [{ bookings: booking._id }, { booking: booking._id }],
      });

      if (!existingOp) {
        await booking.save();
        const createdOp = await autoCreateOperationFromBooking(String(booking._id));
        booking.financeDetails = undefined;
        await booking.save();
        if (createdOp && requesterId && !createdOp.salesperson) {
          createdOp.salesperson = requesterId;
          await createdOp.save();
        }
      } else {
        booking.financeDetails = undefined;
        await booking.save();
        if (requesterId && !existingOp.salesperson) {
          existingOp.salesperson = requesterId;
          await existingOp.save();
        }
        await syncBookingPaymentToOperation(booking._id, approvedAmount, method, transactionId);
      }

      // Convert linked enquiry now that payment is approved
      if (booking.enquiry) {
        const staffName = req.user ? `${req.user.firstName} ${req.user.lastName}` : 'Finance';
        const refCode = booking.bookingId || String(booking._id).slice(-6).toUpperCase();
        await Enquiry.findByIdAndUpdate(booking.enquiry, {
          status: 'converted',
          conversionValue: booking.totalAmount,
          bookingRef: booking._id,
          unifiedBookingId: booking.bookingId,
          $push: {
            notes: {
              text: `Finance approved offline payment of ₹${approvedAmount.toLocaleString('en-IN')}. Booking #${refCode} confirmed and lead marked as converted.`,
              date: new Date(),
              by: req.user!._id,
            },
            timeline: {
              type: 'converted',
              title: `Lead converted! Booking #${refCode}`,
              description: `Finance approved payment of ₹${approvedAmount.toLocaleString('en-IN')}. Booking confirmed.`,
              by: req.user!._id,
              byName: staffName,
              date: new Date(),
              meta: { bookingId: booking._id, totalAmount: booking.totalAmount, approvedAmount },
            },
          },
        });
      }

      // Send booking confirmation email to customer (fire-and-forget)
      const customer = await User.findById(booking.user).select('email firstName');
      const pkg = await Package.findById(booking.package).select('name');
      if (customer?.email && pkg?.name) {
        sendBookingConfirmation(
          customer.email,
          customer.firstName,
          {
            packageName: pkg.name,
            travelDate: new Date(booking.travelDate).toLocaleDateString('en-IN'),
            amount: booking.totalAmount,
            travellers: String((booking.travellers?.adults || 1) + (booking.travellers?.children || 0) + (booking.travellers?.infants || 0)),
            bookingId: String(booking.bookingId || booking._id),
          }
        ).catch(console.error);
      }
    } else {
      booking.paymentFinanceStatus = 'rejected';
      booking.bookingStatus = 'cancelled';

      const rejectedAmount = booking.financeDetails?.paidAmount || 0;
      const staffName = req.user ? `${req.user.firstName} ${req.user.lastName}` : 'Finance';
      const refCode = booking.bookingId || String(booking._id).slice(-6).toUpperCase();

      // If linked to an enquiry, revert lead status to in-progress (do NOT keep converted)
      if (booking.enquiry) {
        await Enquiry.findByIdAndUpdate(booking.enquiry, {
          status: 'in-progress',
          $unset: { conversionValue: 1 },
          $push: {
            notes: {
              text: `Finance disapproved/rejected offline payment of ₹${rejectedAmount.toLocaleString('en-IN')}. Booking #${refCode} cancelled. Lead returned to In-Progress.`,
              date: new Date(),
              by: req.user!._id,
            },
            timeline: {
              type: 'status_change',
              title: `Finance Disapproved Payment - Booking Cancelled`,
              description: `Finance rejected payment of ₹${rejectedAmount.toLocaleString('en-IN')}. Booking #${refCode} cancelled. Lead status returned to In-Progress.`,
              by: req.user!._id,
              byName: staffName,
              date: new Date(),
              meta: { bookingId: booking._id, rejectedAmount },
            },
          },
        });
      }

      // If an operation was already created for this booking, mark it cancelled
      await Operation.findOneAndUpdate(
        { $or: [{ bookings: booking._id }, { booking: booking._id }] },
        { status: 'cancelled' }
      );
    }

    await booking.save();
    return res.status(200).json({ status: 'success', data: booking });

  } else if (type === 'operation') {
    const payment = await CustomerPayment.findById(id);
    if (!payment) throw new AppError('Payment not found', 404);
    if (payment.financeStatus !== 'pending_approval') {
      throw new AppError('Operation payment is not pending approval', 400);
    }

    let difference = 0;

    if (action === 'approve') {
      payment.financeStatus = 'approved';
      const newlyPaid = payment.financeDetails?.paidAmount ?? payment.amount;
      difference = newlyPaid - (payment.paidAmount || 0);

      payment.paidAmount = newlyPaid;
      payment.paymentMode = payment.financeDetails?.mode || payment.paymentMode;
      payment.transactionId = payment.financeDetails?.transactionId || payment.transactionId;
      payment.paidDate = new Date();
      payment.status =
        payment.amount > 0 && payment.paidAmount >= payment.amount
          ? 'paid'
          : payment.paidAmount > 0
            ? 'partial'
            : 'upcoming';
      
      // Clear financeDetails payload after successful approval
      payment.financeDetails = undefined;
    } else {
      payment.financeStatus = 'rejected';
    }

    await payment.save();

    // Trigger operation save to recalculate if needed
    const op = await Operation.findById(payment.operation);
    if (op) {
      if (action === 'approve' && difference !== 0) {
        if (!Array.isArray((op as any).paymentHistory)) {
          (op as any).paymentHistory = [];
        }
        (op as any).paymentHistory.push({
          amount: difference,
          method: payment.paymentMode || 'Unknown',
          transactionId: payment.transactionId || '',
          date: payment.paidDate || new Date(),
          status: 'paid',
          milestone: payment.milestone || '',
        });
        op.markModified('paymentHistory');

        const booking = await Booking.findById(payment.booking);
        if (booking) {
          booking.paidAmount += difference;
          if (booking.paidAmount >= booking.totalAmount) {
            booking.paymentStatus = 'paid';
          } else if (booking.paidAmount > 0) {
            booking.paymentStatus = 'partial';
          } else {
            booking.paymentStatus = 'pending';
          }
          booking.paymentHistory.push({
            amount: difference,
            method: payment.paymentMode || 'Unknown',
            transactionId: payment.transactionId || '',
            date: new Date(),
            status: 'paid'
          });
          await booking.save();
        }
        if (op.operationCategory !== 'micro') {
          await op.save();
        }
      }
      if (action === 'approve' && op.operationCategory === 'micro') {
        if (op.status === 'planning') {
          op.status = 'booked';
        }
        if (op.microMeta) {
          op.microMeta = {
            ...(op.microMeta as Record<string, any>),
            bookingMode: 'booking',
            isQuote: false,
            pendingFinanceApproval: false,
          };
          op.markModified('microMeta');
        }
        await op.save();
        if (op.enquiry) {
          const staffName = req.user ? `${req.user.firstName} ${req.user.lastName}` : 'Finance';
          await Enquiry.findByIdAndUpdate(op.enquiry, {
            status: 'converted',
            conversionValue: op.sellingPrice,
            unifiedBookingId: op.operationId,
            $push: {
              notes: {
                text: `Finance approved offline payment of ₹${payment.paidAmount.toLocaleString('en-IN')} for Micro Booking #${op.operationId}.`,
                date: new Date(),
                by: req.user!._id,
              },
              timeline: {
                type: 'converted',
                title: `Micro Booking #${op.operationId} Payment Approved`,
                description: `Finance approved payment of ₹${payment.paidAmount.toLocaleString('en-IN')}.`,
                by: req.user!._id,
                byName: staffName,
                date: new Date(),
                meta: { operationId: op._id, operationCode: op.operationId, paidAmount: payment.paidAmount },
              },
            },
          });
        }
      } else if (action === 'reject' && op.operationCategory === 'micro') {
        const rejectedAmt = payment.financeDetails?.paidAmount ?? payment.amount ?? 0;
        const staffName = req.user ? `${req.user.firstName} ${req.user.lastName}` : 'Finance';
        const otherApprovedExists = await CustomerPayment.exists({
          operation: op._id,
          _id: { $ne: payment._id },
          $or: [{ paidAmount: { $gt: 0 } }, { financeStatus: 'approved' }],
        });
        if (!otherApprovedExists && op.status === 'planning') {
          op.status = 'cancelled';
        }
        if (op.microMeta) {
          op.microMeta = {
            ...(op.microMeta as Record<string, any>),
            pendingFinanceApproval: false,
          };
          op.markModified('microMeta');
        }
        if (op.enquiry) {
          const [otherBookingOnEnq, otherConfirmedMicro] = await Promise.all([
            Booking.exists({
              enquiry: op.enquiry,
              bookingStatus: { $in: ['confirmed', 'staff-confirmed', 'vendor-confirmed', 'ready-to-go', 'completed', 'in-progress'] },
            }),
            Operation.exists({
              enquiry: op.enquiry,
              operationCategory: 'micro',
              _id: { $ne: op._id },
              status: { $in: ['booked', 'vendor-confirmed', 'ready-to-go', 'in-progress', 'completed'] },
            }),
          ]);
          const hasOtherConverted = Boolean(otherApprovedExists || otherBookingOnEnq || otherConfirmedMicro);
          await Enquiry.findByIdAndUpdate(op.enquiry, {
            ...(!hasOtherConverted ? { status: 'in-progress', $unset: { conversionValue: 1 } } : {}),
            $push: {
              notes: {
                text: `Finance disapproved offline payment of ₹${Number(rejectedAmt).toLocaleString('en-IN')} for Micro Booking #${op.operationId}.`,
                date: new Date(),
                by: req.user!._id,
              },
              timeline: {
                type: 'status_change',
                title: `Finance Disapproved Micro Booking #${op.operationId} Payment`,
                description: `Finance rejected payment of ₹${Number(rejectedAmt).toLocaleString('en-IN')}.${!otherApprovedExists ? ' Micro booking cancelled.' : ''}`,
                by: req.user!._id,
                byName: staffName,
                date: new Date(),
                meta: { operationId: op._id, operationCode: op.operationId, rejectedAmount: rejectedAmt },
              },
            },
          });
        }
      }
      await op.save();
    }

    return res.status(200).json({ status: 'success', data: payment });
  } else if (type === 'coin') {
    const lot = await processCoinLotApproval({
      lotId: String(id),
      action,
      adminUser: req.user!,
    });
    return res.status(200).json({ status: 'success', data: lot });
  } else if (type === 'cancellation') {
    const booking = await Booking.findById(id)
      .populate('user', 'firstName lastName email phone')
      .populate('package', 'name isGroupTour departures');
    if (!booking) throw new AppError('Booking not found', 404);
    const cr = booking.cancellationRequest;
    if (!cr || cr.status !== 'awaiting_approval') {
      throw new AppError('Booking cancellation is not awaiting approval', 400);
    }

    if (action === 'approve') {
      const wasConfirmed = ['confirmed', 'staff-confirmed', 'vendor-confirmed', 'ready-to-go', 'in-progress', 'completed'].includes(
        booking.bookingStatus
      );
      const nextStatus = cr.markEliminated !== false ? 'eliminated' : 'cancelled';
      const approvedAt = new Date();
      const claimed = await Booking.findOneAndUpdate(
        { _id: id, 'cancellationRequest.status': 'awaiting_approval' },
        {
          $set: {
            bookingStatus: nextStatus,
            cancellationReason: cr.reason,
            cancelledAt: approvedAt,
            ...((cr.calculatedRefundAmount || 0) > 0 && booking.paidAmount > 0 ? { paymentStatus: 'refunded' } : {}),
            'cancellationRequest.status': 'approved',
            'cancellationRequest.approvedBy': req.user!._id as any,
            'cancellationRequest.approvedAt': approvedAt,
          },
        },
        { new: true }
      );
      if (!claimed) {
        throw new AppError('Booking cancellation has already been processed', 409);
      }

      if (booking.enquiry) {
        const activeSiblings = await Booking.countDocuments({
          enquiry: booking.enquiry,
          _id: { $ne: booking._id },
          bookingStatus: { $nin: ['cancelled', 'eliminated'] },
        });
        if (activeSiblings === 0) {
          await Enquiry.findByIdAndUpdate(booking.enquiry, {
            $set: { status: 'closed', conversionValue: 0 },
          }).catch(console.error);
        }
      }

      // Free up group tour slots if confirmed
      const pkg = booking.package as any;
      if (wasConfirmed && booking.departureId && pkg?.isGroupTour && Array.isArray(pkg.departures)) {
        const dep = pkg.departures.find((d: any) => String(d._id) === String(booking.departureId));
        if (dep) {
          const pax = (booking.travellers?.adults || 1) + (booking.travellers?.children || 0);
          dep.bookedSlots = Math.max(0, (dep.bookedSlots || 0) - pax);
          if (dep.status === 'sold-out' && (dep.totalSlots === 0 || dep.bookedSlots < dep.totalSlots)) {
            dep.status = 'available';
          }
          await Package.updateOne({ _id: pkg._id }, { $set: { departures: pkg.departures } }).catch(console.error);
        }
      }

      // Cancel upcoming ghost receivables & standalone Operations (preserve multi-booking group operations with other active guests)
      await CustomerPayment.updateMany(
        { booking: booking._id, status: { $in: ['upcoming', 'overdue'] } },
        { $set: { status: 'cancelled' } }
      ).catch(console.error);

      const linkedOps = await Operation.find({ $or: [{ bookings: booking._id }, { booking: booking._id }] });
      for (const opDoc of linkedOps) {
        const allOpBookingIds = Array.from(
          new Set([
            ...(opDoc.booking ? [String(opDoc.booking)] : []),
            ...(Array.isArray(opDoc.bookings) ? opDoc.bookings.map((id: any) => String(id)) : []),
          ])
        ).filter((bid) => bid !== String(booking._id));

        let hasActiveSibling = false;
        if (allOpBookingIds.length > 0) {
          const activeCount = await Booking.countDocuments({
            _id: { $in: allOpBookingIds },
            bookingStatus: { $nin: ['cancelled', 'eliminated'] },
          });
          hasActiveSibling = activeCount > 0;
        }

        if (!hasActiveSibling) {
          await Operation.updateOne({ _id: opDoc._id }, { $set: { status: 'cancelled' } }).catch(console.error);
          await CustomerPayment.updateMany(
            { operation: opDoc._id, status: { $in: ['upcoming', 'overdue'] } },
            { $set: { status: 'cancelled' } }
          ).catch(console.error);
        }
      }

      // Issue Package-Only Refund in Let's Live Coins if selected
      const refundCoins = Number(cr.calculatedRefundAmount) || 0;
      const usr = booking.user as any;
      const refCode = booking.bookingId || String(booking._id).slice(-6).toUpperCase();
      if (cr.issueAsCoins && refundCoins > 0) {
        await issueCoinsToUser({
          userId: usr?._id ? String(usr._id) : String(booking.user),
          userEmail: booking.primaryTraveller?.email || usr?.email,
          userPhone: booking.primaryTraveller?.phone || usr?.phone,
          coins: refundCoins,
          type: 'refund_credit',
          reason: `Approved package-only cancellation refund (${cr.deductionPercentApplied || 0}% deduction, ₹${(cr.flightExcludedAmount || 0).toLocaleString('en-IN')} flight excluded): ${cr.reason}`,
          validityMonths: cr.coinValidityMonths === undefined ? 18 : cr.coinValidityMonths,
          sourceBookingId: String(booking._id),
          bookingRef: refCode,
          packageTitle: pkg?.name || 'Tour Package',
          markSourceCancelled: false,
          performedBy: {
            _id: req.user!._id as any,
            role: 'admin',
            firstName: req.user!.firstName,
            lastName: req.user!.lastName,
          },
          idempotencyKey: `cancel_approve:${booking._id}`,
        }).catch((err) => console.error('[Cancellation Coins Issue Error]:', err));
      }

      const custEmail = booking.primaryTraveller?.email || usr?.email;
      const custName = booking.primaryTraveller?.firstName
        ? `${booking.primaryTraveller.firstName} ${booking.primaryTraveller.lastName || ''}`.trim()
        : `${usr?.firstName || ''} ${usr?.lastName || ''}`.trim() || 'Customer';
      if (custEmail) {
        sendBookingCancelledUserEmail(
          custEmail,
          custName,
          refCode,
          `${cr.reason}${cr.issueAsCoins && refundCoins > 0 ? ` — Refunded ₹${refundCoins.toLocaleString('en-IN')} in Let's Live Coins (Package portion only)` : ''}`
        ).catch(console.error);
      }
      return res.status(200).json({ status: 'success', data: claimed });
    } else {
      const rejectedAt = new Date();
      const rejectionReason = String(req.body?.rejectionReason || 'Rejected by Admin / Shubham');
      const rejected = await Booking.findOneAndUpdate(
        { _id: id, 'cancellationRequest.status': 'awaiting_approval' },
        {
          $set: {
            'cancellationRequest.status': 'rejected',
            'cancellationRequest.approvedBy': req.user!._id as any,
            'cancellationRequest.approvedAt': rejectedAt,
            'cancellationRequest.rejectionReason': rejectionReason,
          },
        },
        { new: true }
      );
      if (!rejected) {
        throw new AppError('Booking cancellation has already been processed', 409);
      }
      return res.status(200).json({ status: 'success', data: rejected });
    }
  } else if (type === 'coupon') {
    const coupon = await Coupon.findById(id);
    if (!coupon) throw new AppError('Coupon not found', 404);
    if (coupon.approvalStatus !== 'pending_approval') {
      throw new AppError('Coupon is not pending approval', 400);
    }

    if (action === 'approve') {
      coupon.approvalStatus = 'approved';
      coupon.isActive = true;
      coupon.approvedBy = req.user!._id as any;
      coupon.approvedAt = new Date();
    } else {
      coupon.approvalStatus = 'rejected';
      coupon.isActive = false;
      coupon.approvedBy = req.user!._id as any;
      coupon.approvedAt = new Date();
      coupon.rejectionReason = String(req.body?.rejectionReason || 'Rejected by Accounts / Admin');
    }
    await coupon.save();
    return res.status(200).json({ status: 'success', data: coupon });
  }

  throw new AppError('Invalid approval type', 400);
});
