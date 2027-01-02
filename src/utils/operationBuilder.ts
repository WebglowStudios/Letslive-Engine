import mongoose from 'mongoose';
import Booking from '../models/Booking.js';
import Operation from '../models/Operation.js';
import CustomerPayment from '../models/CustomerPayment.js';
import Enquiry from '../models/Enquiry.js';
import { sendConversionCongrats } from '../services/emailService.js';

/**
 * Automates the creation of an Operation and initial CustomerPayments 
 * from a newly confirmed Booking. 
 */
export async function autoCreateOperationFromBooking(bookingId: string | mongoose.Types.ObjectId) {
  try {
    const existingOp = await Operation.findOne({ bookings: bookingId });
    if (existingOp) {
      await syncEnquiryOnBookingPaymentSuccess(bookingId);
      return existingOp;
    }

    const populatedBooking = await Booking.findById(bookingId)
      .populate('package', 'name price isGroupTour customDestinationText priceUnit flightPrice trainPrice trainsIncluded cruiseIncluded cruisePrice hotelPrice landCost activityAndTransportPrice visaPrice')
      .populate('destination', 'name')
      .populate('user', 'firstName lastName email phone');

    if (!populatedBooking) {
      return null;
    }

    const pkg = populatedBooking.package as any;
    const dest = populatedBooking.destination as unknown as { name?: string };
    const usr = populatedBooking.user as unknown as { firstName?: string; lastName?: string; email?: string; phone?: string };
    const travellers = populatedBooking.travellers as { adults?: number; children?: number; infants?: number };
    const travellersDetails = populatedBooking.travellersDetails as any[] || [];
    
    // Calculate pax using the max of (package default), (booking adult+child), or (actual details entered)
    const packageBasePax = (pkg?.adultCount || 0) + (pkg?.childCount || 0);
    const bookingTravellers = (travellers?.adults || 1) + (travellers?.children || 0);
    const enteredPax = travellersDetails.length;
    const pax = Math.max(packageBasePax, bookingTravellers, enteredPax, 1);
    
    const adults = Math.max(pkg?.adultCount || travellers?.adults || 1, travellersDetails.filter(t => t.type === 'adult').length);
    const children = Math.max(pkg?.childCount || travellers?.children || 0, travellersDetails.filter(t => t.type === 'child').length);

    const primaryTraveller = populatedBooking.primaryTraveller as { firstName?: string; lastName?: string; email?: string; phone?: string; panCard?: string } | undefined;
    const leadName = primaryTraveller?.firstName 
      ? `${primaryTraveller.firstName} ${primaryTraveller.lastName || ''}`.trim()
      : (usr ? `${usr.firstName || ''} ${usr.lastName || ''}`.trim() : (travellersDetails[0]?.name || 'Customer'));

    const customerObj = {
      name: leadName,
      email: primaryTraveller?.email || usr?.email || '',
      phone: primaryTraveller?.phone || usr?.phone || '',
      pax,
      adults,
      children,
    };

    let op: any;

    // Check if Group Tour
    if (pkg?.isGroupTour && populatedBooking.departureId) {
      const groupOp = await Operation.findOne({ package: pkg._id, departureId: populatedBooking.departureId });
      
      if (groupOp) {
        groupOp.bookings.push(populatedBooking._id);
        groupOp.customers.push(customerObj);
        if (!groupOp.customer || !groupOp.customer.name) {
          groupOp.customer = customerObj;
        }
        groupOp.sellingPrice += (populatedBooking.totalAmount || 0);
        await groupOp.save();
        op = groupOp;
      }
    }

    if (!op) {
      // Create new Operation (Private Tour, OR First booking of a Group Tour)
      op = await Operation.create({
        booking: populatedBooking._id,
        bookings: [populatedBooking._id],
        departureId: populatedBooking.departureId || undefined,
        operationId: populatedBooking.bookingId || `OP${String(populatedBooking._id).slice(-6).toUpperCase()}`,
        package: pkg?._id || undefined,
        enquiry: populatedBooking.enquiry || undefined,
        customer: customerObj,
        customers: [customerObj],
        destination: dest?.name || pkg?.customDestinationText || 'TBD',
        travelDates: {
          start: populatedBooking.travelDate,
          end: populatedBooking.returnDate || populatedBooking.travelDate,
        },
        assignedTo: undefined,
        priceUnit: (pkg?.priceUnit as any) || 'person',
        customPricing: pkg ? {
          flightPrice: ((pkg.flightPrice || 0) + (pkg.trainsIncluded ? (pkg.trainPrice || 0) : 0) + (pkg.cruiseIncluded ? (pkg.cruisePrice || 0) : 0)) || pkg.flightPrice,
          hotelPrice: pkg.hotelPrice,
          landPrice: (pkg.landCost || 0) + (pkg.activityAndTransportPrice || 0),
          visaPrice: pkg.visaPrice,
        } : undefined,
        sellingPrice: populatedBooking.totalAmount || 0,
        status: 'planning',
      });
    }

    // Auto-generate Customer Payments (Installments)
    const total = populatedBooking.totalAmount || 0;
    const paid = populatedBooking.paidAmount || 0;
    const historyEntries = Array.isArray(populatedBooking.paymentHistory)
      ? populatedBooking.paymentHistory.filter((h: any) => !h.status || ['paid', 'success'].includes(String(h.status).toLowerCase()))
      : [];
    const historySum = historyEntries.reduce((s: number, h: any) => s + (Number(h.amount) || 0), 0);

    if (paid > 0 && historyEntries.length > 0 && Math.abs(historySum - paid) <= 1) {
      for (const h of historyEntries) {
        const amt = Number(h.amount) || 0;
        if (amt <= 0) continue;
        const isCoins = String(h.method || '').toLowerCase() === 'coins';
        await CustomerPayment.create({
          operation: op._id,
          booking: populatedBooking._id,
          milestone: isCoins
            ? "Paid via Let's Live Coins"
            : (paid >= total ? 'Full Payment' : 'Advance Deposit'),
          category: 'all',
          amount: amt,
          paidAmount: amt,
          paidDate: h.date || new Date(),
          paymentMode: h.method || 'razorpay',
          transactionId: h.transactionId || '',
          status: 'paid',
          financeStatus: 'approved',
          remarks: h.payerName ? `Paid online by ${h.payerName}` : '',
        });
      }
      if (total > paid) {
        await CustomerPayment.create({
          operation: op._id,
          booking: populatedBooking._id,
          milestone: 'Balance Payment',
          category: 'all',
          amount: total - paid,
          paidAmount: 0,
          status: 'upcoming',
        });
      }
    } else if (paid >= total && total > 0) {
      // Full payment
      await CustomerPayment.create({
        operation: op._id,
        booking: populatedBooking._id,
        milestone: 'Full Payment',
        category: 'all',
        amount: total,
        paidAmount: paid,
        status: 'paid',
      });
    } else if (paid > 0 && paid < total) {
      // Partial payment (Deposit paid, balance upcoming)
      await CustomerPayment.create({
        operation: op._id,
        booking: populatedBooking._id,
        milestone: 'Advance Deposit',
        category: 'all',
        amount: paid,
        paidAmount: paid,
        status: 'paid',
      });
      await CustomerPayment.create({
        operation: op._id,
        booking: populatedBooking._id,
        milestone: 'Balance Payment',
        category: 'all',
        amount: total - paid,
        paidAmount: 0,
        status: 'upcoming',
      });
    } else if (total > 0) {
      // No payment made yet
      await CustomerPayment.create({
        operation: op._id,
        booking: populatedBooking._id,
        milestone: 'Full Payment Pending',
        category: 'all',
        amount: total,
        paidAmount: 0,
        status: 'upcoming',
      });
    }

    // Carry over salesperson from Enquiry (or Finance requester on direct manual booking) to Operation
    if (!op.salesperson) {
      if (populatedBooking.enquiry) {
        const linkedEnquiry = await Enquiry.findById(populatedBooking.enquiry);
        if (linkedEnquiry?.assignedTo) {
          op.salesperson = (linkedEnquiry.assignedTo as any)._id || linkedEnquiry.assignedTo;
          await op.save();
        }
      } else if ((populatedBooking as any).financeDetails?.requestedBy) {
        op.salesperson = (populatedBooking as any).financeDetails.requestedBy;
        await op.save();
      }
    }

    // Convert enquiry now that payment / confirmation has occurred
    await syncEnquiryOnBookingPaymentSuccess(populatedBooking._id);

    return op;
  } catch (error) {
    console.error('Failed to auto-create Operation:', error);
    return null;
  }
}

/**
 * Safely marks the linked Enquiry as converted once payment is verified and confirmed.
 * Adds timeline event and notes, and notifies the assigned sales representative.
 */
export async function syncEnquiryOnBookingPaymentSuccess(bookingId: string | mongoose.Types.ObjectId) {
  try {
    const booking = await Booking.findById(bookingId);
    if (!booking || !booking.enquiry) return;

    // Only convert if payment is actually received or booking is confirmed
    if (
      booking.bookingStatus !== 'confirmed' &&
      booking.bookingStatus !== 'staff-confirmed' &&
      booking.paymentStatus !== 'paid' &&
      booking.paymentStatus !== 'partial'
    ) {
      return;
    }

    const linkedEnquiry = await Enquiry.findById(booking.enquiry).populate('assignedTo', 'firstName lastName email');
    if (!linkedEnquiry) return;

    if (linkedEnquiry.status !== 'converted') {
      const refCode = booking.bookingId || String(booking._id).slice(-6).toUpperCase();
      const totalAmount = booking.totalAmount || 0;
      const paidAmount = booking.paidAmount || 0;

      linkedEnquiry.status = 'converted';
      linkedEnquiry.conversionValue = totalAmount;
      linkedEnquiry.bookingRef = booking._id as unknown as mongoose.Types.ObjectId;
      linkedEnquiry.unifiedBookingId = booking.bookingId;

      linkedEnquiry.notes.push({
        text: `Payment confirmed! Customer completed booking online. Booking Ref: ${refCode} (Paid: ₹${paidAmount.toLocaleString('en-IN')})`,
        date: new Date(),
      });

      linkedEnquiry.timeline.push({
        type: 'converted',
        title: `Lead converted! Booking #${refCode}`,
        description: `Customer completed payment online. Total amount: ₹${totalAmount.toLocaleString('en-IN')}`,
        date: new Date(),
        meta: { bookingId: booking._id, totalAmount, paidAmount, bookingRef: refCode },
      });

      await linkedEnquiry.save();

      // Congrats email to the staff who owned this enquiry (fire-and-forget)
      const assignedStaff = linkedEnquiry.assignedTo as unknown as { firstName: string; lastName?: string; email: string } | null;
      if (assignedStaff?.email) {
        const customerName = `${linkedEnquiry.firstName} ${linkedEnquiry.lastName || ''}`.trim();
        sendConversionCongrats(
          assignedStaff.email,
          `${assignedStaff.firstName} ${assignedStaff.lastName || ''}`.trim(),
          customerName,
          totalAmount
        ).catch(console.error);
      }
    }
  } catch (err) {
    console.error('Failed to sync enquiry on booking payment success:', err);
  }
}
