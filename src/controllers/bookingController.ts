import { Request, Response } from 'express';
import mongoose from 'mongoose';
import Booking from '../models/Booking.js';
import Package from '../models/Package.js';
import User from '../models/User.js';
import Enquiry from '../models/Enquiry.js';
import Operation from '../models/Operation.js';
import Coupon from '../models/Coupon.js';
import CustomerPayment from '../models/CustomerPayment.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { AppError } from '../middleware/errorHandler.js';
import { sendBookingConfirmation, sendAdminNewBooking, sendConversionCongrats, sendBookingCancelledUserEmail, sendBookingCancelledStaffEmail, sendCancellationOtpEmail, sendCancellationApprovalEmail } from '../services/emailService.js';
import { logActivity } from '../utils/logActivity.js';
import ActivityLog from '../models/ActivityLog.js';
import { autoCreateOperationFromBooking } from '../utils/operationBuilder.js';
import { cascadeBookingDateUpdate } from '../utils/dateSync.js';
import {
  buildGroupBookingSummary,
  calculateAgeFromDob,
  findActiveBookingForCustomPackage,
  findMatchingTravellerIndex,
  isPlaceholderTravellerName,
} from '../utils/customBookingHelper.js';
import crypto from 'crypto';
import { generateAccessToken, generateRefreshToken, setTokenCookies } from '../utils/generateToken.js';

const sanitizeTravellersDetails = (details?: any[]): any[] => {
  if (!details || !Array.isArray(details)) return [];
  return details.map((t: any) => {
    const rawAge = (t.age !== '' && t.age !== undefined && t.age !== null) ? Number(t.age) : undefined;
    let age = (rawAge !== undefined && !isNaN(rawAge)) ? rawAge : undefined;
    let dob = t.dob ? new Date(t.dob) : undefined;
    if (age === undefined && dob && !isNaN(dob.getTime())) {
      const today = new Date();
      let calculatedAge = today.getFullYear() - dob.getFullYear();
      const m = today.getMonth() - dob.getMonth();
      if (m < 0 || (m === 0 && today.getDate() < dob.getDate())) {
        calculatedAge--;
      }
      if (calculatedAge >= 0) age = calculatedAge;
    }
    return {
      ...t,
      age,
      dob,
      gender: t.gender ? String(t.gender).trim().toLowerCase() : undefined,
    };
  });
};

// @desc    Create a booking
// @route   POST /api/bookings
export const createBooking = asyncHandler(async (req: Request, res: Response) => {
  let userId = req.user?._id;

  if (!userId) {
    const email = req.body.primaryTraveller?.email || req.body.contactEmail;
    if (!email) throw new AppError('Email is required for guest checkout', 400);

    let user = await User.findOne({ email });
    if (!user) {
      user = await User.create({
        email,
        firstName: req.body.primaryTraveller?.firstName || req.body.contactEmail?.split('@')[0] || 'Guest',
        lastName: req.body.primaryTraveller?.lastName || '',
        phone: req.body.primaryTraveller?.phone || req.body.contactPhone,
        password: crypto.randomBytes(8).toString('hex'),
      });
    }

    userId = user._id;

    // Only issue session cookies for true public guest checkouts.
    // If this request already carries an authenticated user (admin/staff acting
    // on behalf of a customer), NEVER overwrite their session — that would be a
    // session-hijack / account-switch vulnerability.
    if (!req.user) {
      const accessToken = generateAccessToken(String(userId));
      const refreshToken = generateRefreshToken(String(userId));
      setTokenCookies(res, accessToken, refreshToken);
    }
  }

  const { package: packageId, travellers } = req.body;

  if (req.body.travellersDetails) {
    req.body.travellersDetails = sanitizeTravellersDetails(req.body.travellersDetails);
  }
  if (req.body.primaryTraveller) {
    const pt = req.body.primaryTraveller;
    const rawPtAge = (pt.age !== '' && pt.age !== undefined && pt.age !== null) ? Number(pt.age) : undefined;
    const computedPtAge = (rawPtAge !== undefined && !isNaN(rawPtAge)) ? rawPtAge : calculateAgeFromDob(pt.dob);
    req.body.primaryTraveller = {
      ...pt,
      dob: pt.dob ? new Date(pt.dob) : undefined,
      age: computedPtAge,
    };
    // Ensure primary traveller entry in travellersDetails[0] carries age/dob too
    if (Array.isArray(req.body.travellersDetails) && req.body.travellersDetails.length > 0 && computedPtAge !== undefined) {
      if (req.body.travellersDetails[0].age === undefined) {
        req.body.travellersDetails[0].age = computedPtAge;
      }
      if (!req.body.travellersDetails[0].dob && req.body.primaryTraveller.dob) {
        req.body.travellersDetails[0].dob = req.body.primaryTraveller.dob;
      }
    }
  }

  const pkg = await Package.findById(packageId);
  if (!pkg) {
    throw new AppError('Package not found', 404);
  }

  // Handle explicit balance payment intent on an existing shared custom itinerary booking
  // BEFORE running new-traveller passport/PAN/amount calculations, so paying remaining dues
  // never adds a duplicate traveller or increases the total amount.
  if (req.body.paymentIntent === 'pay-balance') {
    if (!pkg.isCustom) {
      throw new AppError('Shared balance payment checkout is only supported for custom itinerary links.', 400);
    }
    const existingBooking = await findActiveBookingForCustomPackage(pkg._id);
    if (!existingBooking) {
      throw new AppError('No active booking found for this itinerary. Please confirm your initial booking first.', 400);
    }
    const remainingAmount = Math.max(0, (existingBooking.totalAmount || 0) - (existingBooking.paidAmount || 0));
    if (remainingAmount <= 0) {
      throw new AppError('This booking has already been fully paid. No remaining balance is due.', 400);
    }

    const joinToken = crypto.randomBytes(16).toString('hex');
    const forTravellerName = typeof req.body.forTravellerName === 'string'
      ? req.body.forTravellerName.trim().slice(0, 120)
      : undefined;

    const joinEntry = {
      token: joinToken,
      user: userId,
      intent: 'pay-balance' as const,
      forTravellerName: forTravellerName || 'Whole Group',
      primaryTraveller: req.body.primaryTraveller || {},
      travellers: { adults: 0, children: 0, infants: 0 },
      travellersDetails: [],
      contactPhone: req.body.contactPhone || req.body.primaryTraveller?.phone,
      contactEmail: req.body.contactEmail || req.body.primaryTraveller?.email,
      specialRequests: req.body.specialRequests,
      totalAmountDelta: 0,
      createdAt: new Date(),
    };

    const cutoff = Date.now() - 48 * 60 * 60 * 1000;
    const freshPending = (existingBooking.pendingJoiners || []).filter(
      (j: any) => new Date(j.createdAt).getTime() >= cutoff
    );
    freshPending.push(joinEntry as any);
    existingBooking.pendingJoiners = freshPending as any;
    await existingBooking.save();

    const summary = await buildGroupBookingSummary(pkg as any, existingBooking);

    res.status(200).json({
      status: 'success',
      joinedExisting: true,
      paymentIntent: 'pay-balance',
      joinToken,
      totalAmountDelta: 0,
      groupBookingSummary: summary,
      data: {
        _id: existingBooking._id,
        bookingId: existingBooking.bookingId,
        totalAmount: existingBooking.totalAmount || 0,
        paidAmount: existingBooking.paidAmount || 0,
        remainingAmount,
        paymentStatus: existingBooking.paymentStatus,
        bookingStatus: existingBooking.bookingStatus,
      },
    });
    return;
  }

  const adults = travellers?.adults || 1;
  const children = travellers?.children || 0;
  const infants = travellers?.infants || 0;
  const totalPax = adults + children + infants;

  if (pkg.isInternational) {
    if (!req.body.primaryTraveller?.panCard) {
      throw new AppError('PAN Card details are required for international bookings', 400);
    }
    if (!req.body.travellersDetails || req.body.travellersDetails.length !== totalPax) {
      throw new AppError(`Passport details are required for all ${totalPax} travellers`, 400);
    }
    for (const t of req.body.travellersDetails) {
      if (!t.passportNumber || !t.passportExpiry || !t.issuingCountry) {
        throw new AppError(`Passport number, expiry date, and issuing country are required for traveller: ${t.name || 'Unknown'}`, 400);
      }
    }
  }

  let basePrice = pkg.price;
  if (req.body.departureId && pkg.isGroupTour && pkg.departures) {
    const dep = pkg.departures.find((d: any) => String(d._id) === String(req.body.departureId));
    if (!dep) {
      throw new AppError('Selected departure not found', 404);
    }
    if (dep.status === 'sold-out' || dep.status === 'cancelled') {
      throw new AppError('This group departure is sold out or cancelled', 400);
    }
    const requestedPax = adults + children;
    if (dep.totalSlots > 0 && (dep.bookedSlots || 0) + requestedPax > dep.totalSlots) {
      const slotsLeft = Math.max(0, dep.totalSlots - (dep.bookedSlots || 0));
      throw new AppError(
        `Only ${slotsLeft} slot${slotsLeft === 1 ? '' : 's'} remaining on this departure`,
        400
      );
    }
    if (dep.price > 0) {
      basePrice = dep.price;
    }
  }

  // Hotel Options calculation
  let hotelUpgradePerPax = 0;
  const selectedHotelOptions = Array.isArray(req.body.selectedHotelOptions) ? req.body.selectedHotelOptions : [];
  if (selectedHotelOptions.length > 0) {
    for (const opt of selectedHotelOptions) {
      const diff = Number(opt.priceDifferenceApplied || 0);
      if (!isNaN(diff) && diff !== 0) {
        hotelUpgradePerPax += diff;
      }
    }
  }

  let hotelUpgradeTotal = 0;
  if (pkg.priceUnit === 'group' || pkg.priceUnit === 'family') {
    hotelUpgradeTotal = hotelUpgradePerPax;
  } else if (pkg.priceUnit === 'couple') {
    hotelUpgradeTotal = hotelUpgradePerPax * Math.max(1, Math.ceil((adults + children) / 2));
  } else {
    hotelUpgradeTotal = hotelUpgradePerPax * (adults + children);
  }

  let totalAmount = (basePrice * adults + basePrice * children) + hotelUpgradeTotal;
  if (pkg.priceUnit === 'group' || pkg.priceUnit === 'family') {
    const includedPax = (pkg.adultCount || 0) + (pkg.childCount || 0) || 1;
    const paxTotal = adults + children;
    if (paxTotal > includedPax && pkg.extraPersonPrice) {
      totalAmount = basePrice + ((paxTotal - includedPax) * pkg.extraPersonPrice) + hotelUpgradeTotal;
    } else {
      totalAmount = basePrice + hotelUpgradeTotal;
    }
  } else if (pkg.priceUnit === 'couple') {
    const paxTotal = adults + children;
    const couplesCount = Math.max(1, Math.ceil(paxTotal / 2));
    totalAmount = basePrice * couplesCount + hotelUpgradeTotal;
  }

  let discountAmount = 0;
  let appliedCouponCode = undefined;
  let appliedCouponDoc: any = null;

  if (req.body.couponCode && String(req.body.couponCode).trim()) {
    const cleanCouponCode = String(req.body.couponCode).trim().toUpperCase();
    const coupon = await Coupon.findOne({
      code: cleanCouponCode,
      isActive: true,
      approvalStatus: { $nin: ['pending_approval', 'rejected'] },
    });
    if (!coupon) {
      throw new AppError('Invalid or inactive coupon code', 400);
    }
    const now = new Date();
    if (now < coupon.validFrom || now > coupon.validUntil) {
      throw new AppError('This coupon code has expired or is not active yet', 400);
    }
    if (coupon.assignedToUser || coupon.assignedToEmail) {
      const buyerEmail = String(req.user?.email || req.body?.contactEmail || req.body?.primaryTraveller?.email || '').trim().toLowerCase();
      const buyerId = req.user?._id ? String(req.user._id) : '';
      const matchesUser = Boolean(coupon.assignedToUser && buyerId && String(coupon.assignedToUser) === buyerId);
      const matchesEmail = Boolean(coupon.assignedToEmail && buyerEmail && coupon.assignedToEmail.toLowerCase() === buyerEmail);
      if (!matchesUser && !matchesEmail) {
        throw new AppError('This coupon code is assigned to a specific customer account', 403);
      }
    }
    if (coupon.validPackages && coupon.validPackages.length > 0) {
      if (!coupon.validPackages.some(id => id.toString() === String(pkg._id))) {
        throw new AppError('This coupon is not valid for the selected package', 400);
      }
    }
    if (coupon.minOrderValue && totalAmount < coupon.minOrderValue) {
      throw new AppError(`Minimum booking amount of ₹${coupon.minOrderValue.toLocaleString('en-IN')} is required for this coupon`, 400);
    }
    if (coupon.usageLimit && coupon.usedCount >= coupon.usageLimit) {
      throw new AppError('This coupon usage limit has been reached', 400);
    }

    if (coupon.type === 'percentage') {
      discountAmount = (totalAmount * coupon.value) / 100;
      if (coupon.maxDiscount && discountAmount > coupon.maxDiscount) discountAmount = coupon.maxDiscount;
    } else {
      discountAmount = coupon.value;
    }
    if (discountAmount > totalAmount) discountAmount = totalAmount;

    totalAmount -= discountAmount;
    appliedCouponCode = coupon.code;
    appliedCouponDoc = coupon;
  }

  // If this is a shared Custom Itinerary link that already has an active Booking,
  // do NOT create a duplicate Booking — stage this user's details as a pending joiner
  // so their payment deducts from the existing booking and merges their traveller info on success.
  if (pkg.isCustom) {
    const existingBooking = await findActiveBookingForCustomPackage(pkg._id);
    if (existingBooking) {
      const existingDetailsList = Array.isArray(existingBooking.travellersDetails) ? existingBooking.travellersDetails : [];
      const existingNamedCount = existingDetailsList.filter(
        (t: any) => !isPlaceholderTravellerName(t?.name)
      ).length || 1;
      const incomingDetailsList = Array.isArray(req.body.travellersDetails) ? req.body.travellersDetails : [];
      const netNewTravellers = incomingDetailsList.filter(
        (td: any) => findMatchingTravellerIndex(existingDetailsList, td) === -1
      );
      if (incomingDetailsList.length > 0 && netNewTravellers.length === 0) {
        throw new AppError(
          'This traveller is already listed on the booking. Please use "Pay Full Balance" or "Pay Partial Amount" instead of adding a duplicate traveller.',
          400
        );
      }
      const incomingCount = incomingDetailsList.length > 0
        ? netNewTravellers.length
        : (adults + children);

      let totalAmountDelta = 0;
      if (pkg.priceUnit === 'group' || pkg.priceUnit === 'family') {
        const includedPax = (pkg.adultCount || 0) + (pkg.childCount || 0) || 1;
        const alreadyBilledPax = Math.max(
          includedPax,
          (existingBooking.travellers?.adults || 1) + (existingBooking.travellers?.children || 0)
        );
        const projectedPax = existingNamedCount + incomingCount;
        if (projectedPax > alreadyBilledPax) {
          if (pkg.extraPersonPrice && pkg.extraPersonPrice > 0) {
            totalAmountDelta = (projectedPax - alreadyBilledPax) * pkg.extraPersonPrice;
          } else {
            throw new AppError(
              'Maximum included traveller capacity for this group package has been reached. Please contact our team to add extra travellers.',
              400
            );
          }
        }
      } else if (pkg.priceUnit === 'couple') {
        const preDiscountBase = (existingBooking.totalAmount || 0) + (existingBooking.discountAmount || 0) - (existingBooking.hotelUpgradeTotal || 0);
        const couplesFromAmount = basePrice > 0 ? Math.max(1, Math.round(preDiscountBase / basePrice)) : 1;
        const couplesFromTravellers = Math.max(
          1,
          Math.ceil(((existingBooking.travellers?.adults || 1) + (existingBooking.travellers?.children || 0)) / 2)
        );
        const currentBilledCouples = Math.max(couplesFromAmount, couplesFromTravellers);
        const projectedCouples = Math.max(1, Math.ceil((existingNamedCount + incomingCount) / 2));
        if (projectedCouples > currentBilledCouples) {
          totalAmountDelta = (projectedCouples - currentBilledCouples) * (basePrice + hotelUpgradePerPax);
        }
      } else {
        // priceUnit === 'person'
        const preDiscountBase = (existingBooking.totalAmount || 0) + (existingBooking.discountAmount || 0) - (existingBooking.hotelUpgradeTotal || 0);
        const paxFromAmount = basePrice > 0 ? Math.max(1, Math.round(preDiscountBase / basePrice)) : existingNamedCount;
        const paxFromTravellers = Math.max(1, (existingBooking.travellers?.adults || 1) + (existingBooking.travellers?.children || 0));
        const currentBilledPax = Math.max(paxFromAmount, paxFromTravellers);
        const projectedPax = existingNamedCount + incomingCount;
        if (projectedPax > currentBilledPax) {
          totalAmountDelta = (projectedPax - currentBilledPax) * (basePrice + hotelUpgradePerPax);
        }
      }

      const effectiveTotal = (existingBooking.totalAmount || 0) + totalAmountDelta;
      const remainingAmount = Math.max(0, effectiveTotal - (existingBooking.paidAmount || 0));

      if (remainingAmount <= 0 && totalAmountDelta === 0 && netNewTravellers.length > 0) {
        // Booking is already paid for this included/billed slot (e.g., Pooja adding family member on a paid group package).
        // Add the traveller details immediately with ₹0 due instead of demanding a duplicate payment.
        const existingDetails = [...(existingBooking.travellersDetails || [])];
        for (const td of netNewTravellers) {
          const placeholderIdx = existingDetails.findIndex((e) => isPlaceholderTravellerName(e?.name));
          if (placeholderIdx !== -1) {
            existingDetails[placeholderIdx] = td;
          } else {
            existingDetails.push(td);
          }
        }
        existingBooking.travellersDetails = existingDetails;
        const namedAdults = existingDetails.filter((t) => t.type !== 'child' && t.type !== 'infant').length;
        const namedChildren = existingDetails.filter((t) => t.type === 'child').length;
        const namedInfants = existingDetails.filter((t) => t.type === 'infant').length;
        existingBooking.travellers = {
          adults: Math.max(1, namedAdults),
          children: namedChildren,
          infants: namedInfants,
        };
        await existingBooking.save();

        const existingOp = await Operation.findOne({
          $or: [{ bookings: existingBooking._id }, { booking: existingBooking._id }],
        });
        if (existingOp) {
          const totalPaxNow = existingDetails.length || ((existingBooking.travellers.adults || 1) + (existingBooking.travellers.children || 0) + (existingBooking.travellers.infants || 0));
          const custIdx = existingOp.bookings?.findIndex((b: any) => String(b) === String(existingBooking._id));
          if (custIdx !== undefined && custIdx !== -1 && existingOp.customers?.[custIdx]) {
            existingOp.customers[custIdx].pax = totalPaxNow;
            existingOp.customers[custIdx].adults = existingBooking.travellers.adults;
            existingOp.customers[custIdx].children = existingBooking.travellers.children;
            existingOp.markModified('customers');
          } else if ((existingOp.bookings?.length || 0) <= 1 && existingOp.customers && existingOp.customers.length > 0) {
            existingOp.customers[0].pax = totalPaxNow;
            existingOp.customers[0].adults = existingBooking.travellers.adults;
            existingOp.customers[0].children = existingBooking.travellers.children;
            existingOp.markModified('customers');
          }
          if ((existingOp.bookings?.length || 0) <= 1 && existingOp.customer) {
            existingOp.customer.pax = totalPaxNow;
            existingOp.customer.adults = existingBooking.travellers.adults;
            existingOp.customer.children = existingBooking.travellers.children;
            existingOp.markModified('customer');
          }
          await existingOp.save();
        }

        const summary = await buildGroupBookingSummary(pkg as any, existingBooking);
        res.status(200).json({
          status: 'success',
          joinedExisting: true,
          addedDirectlyFreeSlot: true,
          paymentIntent: 'add-traveller',
          totalAmountDelta: 0,
          groupBookingSummary: summary,
          data: {
            _id: existingBooking._id,
            bookingId: existingBooking.bookingId,
            totalAmount: existingBooking.totalAmount || 0,
            paidAmount: existingBooking.paidAmount || 0,
            remainingAmount: 0,
            paymentStatus: existingBooking.paymentStatus,
            bookingStatus: existingBooking.bookingStatus,
          },
        });
        return;
      }

      if (remainingAmount <= 0) {
        throw new AppError(
          'This custom itinerary booking has already been fully paid. No duplicate payment is needed.',
          400
        );
      }

      const joinToken = crypto.randomBytes(16).toString('hex');
      const joinEntry = {
        token: joinToken,
        user: userId,
        intent: 'add-traveller' as const,
        primaryTraveller: req.body.primaryTraveller || {},
        travellers: { adults, children, infants },
        travellersDetails: Array.isArray(req.body.travellersDetails) ? req.body.travellersDetails : [],
        contactPhone: req.body.contactPhone || req.body.primaryTraveller?.phone,
        contactEmail: req.body.contactEmail || req.body.primaryTraveller?.email,
        specialRequests: req.body.specialRequests,
        totalAmountDelta,
        createdAt: new Date(),
      };

      const cutoff = Date.now() - 48 * 60 * 60 * 1000;
      const freshPending = (existingBooking.pendingJoiners || []).filter(
        (j: any) => new Date(j.createdAt).getTime() >= cutoff
      );
      freshPending.push(joinEntry as any);
      existingBooking.pendingJoiners = freshPending as any;
      await existingBooking.save();

      const summary = await buildGroupBookingSummary(pkg as any, existingBooking);

      res.status(200).json({
        status: 'success',
        joinedExisting: true,
        paymentIntent: 'add-traveller',
        joinToken,
        totalAmountDelta,
        groupBookingSummary: summary,
        data: {
          _id: existingBooking._id,
          bookingId: existingBooking.bookingId,
          totalAmount: effectiveTotal,
          paidAmount: existingBooking.paidAmount || 0,
          remainingAmount,
          paymentStatus: existingBooking.paymentStatus,
          bookingStatus: existingBooking.bookingStatus,
        },
      });
      return;
    }
  }

  // Get user details for enquiry creation
  const user = await User.findById(userId);
  const customerName = user ? `${user.firstName} ${user.lastName}`.trim() : 'Customer';
  const customerEmail = user?.email || req.body.contactEmail || '';
  const customerPhone = user?.phone || req.body.contactPhone || '';

  // Auto-create enquiry for this booking (so every booking has an enquiry trail)
  let enquiryId = req.body.enquiryId;

  if (!enquiryId && pkg.enquiryId) {
    enquiryId = String(pkg.enquiryId);
  }

  if (!enquiryId) {
    // Create a new enquiry for this booking — always link to the booking user
    const newEnquiry = await Enquiry.create({
      type: 'booking',
      firstName: user?.firstName || req.body.primaryTraveller?.firstName || 'Customer',
      lastName: user?.lastName || req.body.primaryTraveller?.lastName || '',
      email: customerEmail,
      phone: customerPhone,
      packageName: pkg.name,
      package: pkg._id,
      destination: pkg.destination ? String(pkg.destination) : undefined,
      travelDate: req.body.travelDate,
      message: `Checkout initiated via website. ${req.body.specialRequests || ''}`.trim(),
      status: 'new', // Do NOT mark converted until payment is verified!
      priority: 'high',
      source: 'website',
      user: userId,  // ← link to the customer so it appears in their dashboard
      brand: req.body.brand || 'letslivetours',
    });
    enquiryId = String(newEnquiry._id);
  }

  // Clean up any stale unpaid abandoned online checkout drafts by this user for the same package
  const draftFilter = {
    user: userId,
    package: pkg._id,
    bookingSource: 'online' as const,
    bookingStatus: 'pending' as const,
    paymentStatus: 'pending' as const,
    paidAmount: 0,
  };
  const staleCouponDrafts = await Booking.find({
    ...draftFilter,
    couponCode: { $exists: true, $type: 'string', $ne: '' },
  })
    .select('couponCode')
    .lean();
  for (const draft of staleCouponDrafts) {
    if (draft.couponCode) {
      await Coupon.updateOne(
        { code: draft.couponCode, usedCount: { $gt: 0 } },
        { $inc: { usedCount: -1 } }
      ).catch(() => {});
    }
  }
  await Booking.deleteMany(draftFilter);

  // Record the exact passenger counts added via the booking link
  const storedTravellers = { adults, children, infants };

  const booking = await Booking.create({
    ...req.body,
    travellers: storedTravellers,
    user: userId,
    destination: pkg.destination,
    enquiry: enquiryId,
    selectedHotelOptions,
    hotelUpgradeTotal,
    totalAmount,
    couponCode: appliedCouponCode,
    discountAmount,
  });

  if (appliedCouponDoc) {
    await Coupon.updateOne({ _id: appliedCouponDoc._id }, { $inc: { usedCount: 1 } });
  }

  // Link booking to the enquiry (so it shows in CRM with pending status),
  // but DO NOT mark converted or set conversionValue until payment is verified!
  if (enquiryId) {
    const refCode = booking.bookingId || String(booking._id).slice(-6).toUpperCase();
    await Enquiry.findByIdAndUpdate(enquiryId, {
      user: userId,   // ← backfill the user link in case enquiry was submitted anonymously
      bookingRef: booking._id,
      $push: {
        notes: {
          text: `Customer initiated checkout via website for Booking Ref: ${refCode} (Total: ₹${totalAmount.toLocaleString('en-IN')}). Awaiting payment.`,
          date: new Date(),
        },
        timeline: {
          type: 'status_change',
          title: `Checkout initiated: Booking #${refCode}`,
          description: `Customer reached payment page for "${pkg.name}" (₹${totalAmount.toLocaleString('en-IN')}). Awaiting payment confirmation.`,
          date: new Date(),
          meta: { bookingId: booking._id, totalAmount, bookingRef: refCode, pendingPayment: true },
        },
      },
    });
  }

  // Emails are no longer sent here! They have been moved to payment verification
  // and webhook processing to ensure they only send when payment succeeds.

  res.status(201).json({
    status: 'success',
    data: booking,
  });

  // Log user booking created (fire-and-forget)
  const booker = await User.findById(userId).select('firstName lastName email role').lean();
  if (booker) {
    ActivityLog.create({
      user: userId,
      userName: `${booker.firstName} ${booker.lastName}`,
      userRole: booker.role,
      action: 'create',
      entity: 'booking',
      entityId: String(booking._id),
      entityName: pkg.name,
      description: `Customer booked "${pkg.name}" — ${booking.bookingId || String(booking._id).slice(-6).toUpperCase()}`,
      meta: { packageId: String(pkg._id), totalAmount: booking.totalAmount, travelDate: booking.travelDate },
    }).catch(console.error);
  }
});

// @desc    Create a manual / offline booking (admin/staff only)
// @route   POST /api/bookings/manual
export const createManualBooking = asyncHandler(async (req: Request, res: Response) => {
  const staffId = req.user!._id;
  const {
    enquiryId,
    packageId,
    userId: customerId,
    travelDate,
    returnDate,
    travellers,
    travellersDetails,
    primaryTraveller,
    totalAmount,
    offlinePayment,
    specialRequests,
    collectionMethod,
    onlinePaymentAmount,
  } = req.body;

  if (!customerId) throw new AppError('Customer user ID is required. Please search and select an existing customer account.', 400);
  if (!packageId) throw new AppError('Package ID is required.', 400);
  if (!travelDate) throw new AppError('Travel date is required.', 400);
  if (!totalAmount || totalAmount <= 0) throw new AppError('Total amount must be greater than 0.', 400);

  const pkg = await Package.findById(packageId);
  if (!pkg) throw new AppError('Package not found', 404);

  const customer = await User.findById(customerId);
  if (!customer) throw new AppError('Customer account not found. Please select a valid customer.', 404);

  if (enquiryId) {
    const existingSamePkg = await Booking.findOne({
      enquiry: enquiryId,
      package: packageId,
      bookingStatus: { $nin: ['cancelled', 'eliminated'] },
    }).select('bookingId bookingStatus paidAmount paymentFinanceStatus');

    if (existingSamePkg) {
      const hasCommittedBooking =
        existingSamePkg.bookingStatus !== 'pending' ||
        (Number(existingSamePkg.paidAmount) || 0) > 0 ||
        existingSamePkg.paymentFinanceStatus === 'pending_approval';
      if (hasCommittedBooking) {
        const refCode = existingSamePkg.bookingId || String(existingSamePkg._id).slice(-6).toUpperCase();
        throw new AppError(
          `This itinerary already has an active booking (#${refCode}) on this enquiry. Open that booking to collect further payments or select a different itinerary.`,
          400
        );
      }
    }
  }

  if (collectionMethod === 'online_link' && onlinePaymentAmount !== undefined && Number(onlinePaymentAmount) > Number(totalAmount)) {
    throw new AppError('Requested online payment amount cannot exceed the total booking amount.', 400);
  }

  const sanitizedTravellers = sanitizeTravellersDetails(travellersDetails);

  // International package validation
  if (pkg.isInternational) {
    if (!primaryTraveller?.panCard) throw new AppError('PAN Card is required for international bookings.', 400);
    const adults = travellers?.adults || 1;
    const children = travellers?.children || 0;
    const infants = travellers?.infants || 0;
    const totalPax = adults + children + infants;
    if (!travellersDetails || travellersDetails.length !== totalPax) {
      throw new AppError(`Passport details are required for all ${totalPax} travellers.`, 400);
    }
    for (const t of travellersDetails) {
      if (!t.passportNumber || !t.passportExpiry || !t.issuingCountry) {
        throw new AppError(`Passport number, expiry, and issuing country required for: ${t.name || 'Unknown'}`, 400);
      }
    }
  }

  const isOnlinePayLink = collectionMethod === 'online_link';
  const paid = isOnlinePayLink ? 0 : (Number(offlinePayment?.paidAmount) || 0);
  const requestedOnlineAmt = isOnlinePayLink
    ? Math.min(
        totalAmount,
        Math.max(1, Math.round(Number(onlinePaymentAmount) > 0 ? Number(onlinePaymentAmount) : Number(totalAmount)))
      )
    : 0;
  const paymentLinkToken = isOnlinePayLink ? crypto.randomBytes(20).toString('hex') : undefined;

  // If a payment amount was entered (offline mode), route it through Finance Approval
  // (same flow as the ops payment tab — admin must approve before paidAmount is updated)
  const needsApproval = !isOnlinePayLink && paid > 0;

  const paymentHistory: any[] = []; // stays empty until finance approval or online payment

  const booking = await Booking.create({
    user: customerId,
    package: packageId,
    destination: pkg.destination,
    enquiry: enquiryId || undefined,
    travelDate,
    returnDate,
    travellers: travellers || { adults: 1, children: 0, infants: 0 },
    travellersDetails: sanitizedTravellers || [],
    primaryTraveller: primaryTraveller || {},
    selectedHotelOptions: req.body.selectedHotelOptions || [],
    hotelUpgradeTotal: req.body.hotelUpgradeTotal || 0,
    totalAmount,
    paidAmount: 0,                          // stays 0 until finance approves or client pays online
    paymentStatus: 'pending',               // stays pending until finance approves or client pays online
    paymentFinanceStatus: needsApproval ? 'pending_approval' : 'none',
    bookingStatus: (needsApproval || isOnlinePayLink) ? 'pending' : 'staff-confirmed',
    bookingSource: 'admin_manual',
    specialRequests,
    contactEmail: customer.email,
    contactPhone: customer.phone || '',
    paymentHistory,
    ...(isOnlinePayLink ? {
      paymentLinkToken,
      paymentLinkAmount: requestedOnlineAmt,
      paymentLinkCreatedAt: new Date(),
    } : {}),
    financeDetails: needsApproval ? {
      paidAmount: paid,
      mode: offlinePayment?.mode || 'cash',
      transactionId: offlinePayment?.transactionId || '-',
      remarks: offlinePayment?.remarks || `Offline payment recorded by staff — awaiting finance approval`,
      requestedBy: staffId,
    } : undefined,
  });

  // Auto-create Operation only if immediately confirmed (₹0 Pay Later)
  // (For Finance Approval or Client Online Pay Link, Operation is created upon approval / online payment)
  if (!needsApproval && !isOnlinePayLink) {
    await autoCreateOperationFromBooking(String(booking._id));
  }

  // Update linked enquiry if provided
  if (enquiryId) {
    const staff = await User.findById(staffId).select('firstName lastName').lean();
    const staffName = staff ? `${staff.firstName} ${staff.lastName}` : 'Staff';
    const refCode = booking.bookingId || String(booking._id).slice(-6).toUpperCase();
    const paymentNote = isOnlinePayLink
      ? `Client online pay link generated for ₹${requestedOnlineAmt.toLocaleString('en-IN')}`
      : needsApproval
        ? `₹${paid.toLocaleString('en-IN')} via ${offlinePayment?.mode || 'cash'} — pending finance approval`
        : 'No payment recorded';

    const updateDoc: any = {
      user: customerId,
      bookingRef: booking._id,
      unifiedBookingId: booking.bookingId,
    };

    if (!needsApproval && !isOnlinePayLink) {
      updateDoc.status = 'converted';
      updateDoc.conversionValue = totalAmount;
    }

    const timelineEvent = isOnlinePayLink
      ? {
        type: 'status_change',
        title: `Booking #${refCode} Created — Client Pay Link Sent`,
        description: `Booking details filled by ${staffName}. ${paymentNote} (Total: ₹${totalAmount.toLocaleString('en-IN')}). Lead will auto-convert when client completes online payment.`,
        by: staffId,
        byName: staffName,
        date: new Date(),
        meta: { bookingId: booking._id, totalAmount, requestedAmount: requestedOnlineAmt, onlinePayLink: true },
      }
      : needsApproval
        ? {
          type: 'status_change',
          title: `Booking #${refCode} Created (Pending Finance)`,
          description: `Manual booking created by ${staffName}. ${paymentNote} (Total: ₹${totalAmount.toLocaleString('en-IN')}). Awaiting finance approval before converting lead.`,
          by: staffId,
          byName: staffName,
          date: new Date(),
          meta: { bookingId: booking._id, totalAmount, paid, mode: offlinePayment?.mode, pendingApproval: true },
        }
        : {
          type: 'converted',
          title: `Lead converted! Booking #${refCode}`,
          description: `Manual booking created by ${staffName}. ${paymentNote} (Total: ₹${totalAmount.toLocaleString('en-IN')})`,
          by: staffId,
          byName: staffName,
          date: new Date(),
          meta: { bookingId: booking._id, totalAmount, paid, mode: offlinePayment?.mode, pendingApproval: false },
        };

    await Enquiry.findByIdAndUpdate(enquiryId, {
      ...updateDoc,
      $push: {
        notes: {
          text: `Manual booking created by ${staffName}. Payment: ${paymentNote}. Booking Ref: ${refCode}`,
          date: new Date(),
          by: staffId,
        },
        timeline: timelineEvent,
      },
    });
  }

  // Send booking confirmation email only if already confirmed (otherwise sent upon finance approval / online payment)
  if (!needsApproval && !isOnlinePayLink) {
    sendBookingConfirmation(
      customer.email,
      customer.firstName,
      {
        packageName: pkg.name,
        travelDate: new Date(booking.travelDate).toLocaleDateString('en-IN'),
        amount: totalAmount,
        travellers: String((booking.travellers?.adults || 1) + (booking.travellers?.children || 0) + (booking.travellers?.infants || 0)),
        bookingId: String(booking.bookingId || booking._id),
        brand: booking.brand,
      }
    ).catch(console.error);
  }

  // Activity log
  ActivityLog.create({
    user: staffId,
    userName: `${req.user!.firstName} ${req.user!.lastName}`,
    userRole: req.user!.role,
    action: 'create',
    entity: 'booking',
    entityId: String(booking._id),
    entityName: pkg.name,
    description: `Manual offline booking created for ${customer.firstName} ${customer.lastName} — ${booking.bookingId || String(booking._id).slice(-6).toUpperCase()} | ₹${paid} via ${offlinePayment?.mode || 'cash'}`,
    meta: { packageId: String(pkg._id), totalAmount, paidAmount: paid, mode: offlinePayment?.mode },
  }).catch(console.error);

  res.status(201).json({
    status: 'success',
    data: booking,
  });
});

export const getUserBookings = asyncHandler(async (req: Request, res: Response) => {
  const rawBookings = await Booking.find({
    user: req.user!._id,
    bookingStatus: { $ne: 'eliminated' },
    // Hide abandoned unpaid online checkout drafts (paidAmount: 0, pending status & payment)
    // so dropped payment attempts never appear as duplicate bookings alongside real trips.
    $nor: [
      {
        bookingSource: 'online',
        bookingStatus: 'pending',
        paymentStatus: 'pending',
        paidAmount: { $lte: 0 },
      },
    ],
  })
    .populate({
      path: 'package',
      select: 'name slug images duration isInternational visaIncluded flightsIncluded trainsIncluded hideTrainInfo destination customDestinationText priceUnit adultCount childCount',
      populate: { path: 'destination', select: 'name slug country region' },
    })
    .populate('destination', 'name slug')
    .sort({ createdAt: -1 })
    .lean();

  const bookings = rawBookings;

  const bookingIds = bookings.map(b => b._id);
  const bookingIdSet = new Set(bookingIds.map((id) => String(id)));
  const operations = bookingIds.length > 0
    ? await Operation.find({
        $or: [
          { bookings: { $in: bookingIds } },
          { booking: { $in: bookingIds } },
        ]
      }).select('status voucherGenerated bookings booking').lean()
    : [];

  const enhanced = bookings.map((b: any) => {
    const op = operations.find(o =>
      (o.bookings && o.bookings.some(bid => String(bid) === String(b._id))) ||
      (o.booking && String(o.booking) === String(b._id))
    );
    const opStatus = op?.status;
    const isVendorConfirmed = opStatus === 'vendor-confirmed' ||
      opStatus === 'ready-to-go' ||
      b.bookingStatus === 'vendor-confirmed' ||
      b.bookingStatus === 'ready-to-go' ||
      ['in-progress', 'completed'].includes(opStatus || '') ||
      Boolean(op?.voucherGenerated);
    return {
      ...b,
      // Explicitly preserve status since .lean() omits Mongoose virtuals
      status: b.status || b.bookingStatus || 'pending',
      operationStatus: opStatus || null,
      isVendorConfirmed,
    };
  });

  // Also include customer's standalone Micro Bookings (Operations with operationCategory: 'micro')
  const userEmail = String((req.user as any)?.email || '').trim().toLowerCase();
  const userPhoneDigits = String((req.user as any)?.phone || '').replace(/\D/g, '');
  const microMatchOr: Record<string, unknown>[] = [];

  if (userEmail) {
    const emailRx = new RegExp(`^${userEmail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
    microMatchOr.push(
      { 'customer.email': emailRx },
      { 'customers.email': emailRx },
      { 'microMeta.travellers.email': emailRx }
    );
  }
  if (userPhoneDigits.length >= 10) {
    const last10 = userPhoneDigits.slice(-10);
    const phonePattern = last10.split('').join('[\\s-]*');
    const phoneRx = new RegExp(`${phonePattern}$`);
    microMatchOr.push(
      { 'customer.phone': phoneRx },
      { 'customers.phone': phoneRx },
      { 'microMeta.travellers.phone': phoneRx }
    );
  }

  const userEnquiryQuery: Record<string, unknown>[] = [{ user: req.user!._id }];
  if (userEmail) {
    const emailRx = new RegExp(`^${userEmail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
    userEnquiryQuery.push({ email: emailRx });
  }
  const userEnquiries = await Enquiry.find({ $or: userEnquiryQuery }).select('_id').lean();
  if (userEnquiries.length > 0) {
    microMatchOr.push({ enquiry: { $in: userEnquiries.map((e) => e._id) } });
  }

  let mappedMicro: any[] = [];
  if (microMatchOr.length > 0) {
    const microOps = await Operation.find({
      operationCategory: 'micro',
      $or: microMatchOr,
    })
      .select('operationId operationCategory microServiceTypes publicToken microMeta customer customers destination travelDates sellingPrice status voucherGenerated bookings booking createdAt')
      .sort({ createdAt: -1 })
      .lean();

    const uniqueMicroOps = microOps.filter((m: any) => {
      const hasLinkedBooked =
        (m.booking && bookingIdSet.has(String(m.booking))) ||
        (Array.isArray(m.bookings) && m.bookings.some((bid: any) => bookingIdSet.has(String(bid))));
      return !hasLinkedBooked;
    });

    if (uniqueMicroOps.length > 0) {
      const microIds = uniqueMicroOps.map((m: any) => m._id);
      const microCps = await CustomerPayment.find({ operation: { $in: microIds } })
        .select('operation amount paidAmount status')
        .lean();

      const cpsByOp = new Map<string, any[]>();
      for (const cp of microCps) {
        const k = String(cp.operation);
        const arr = cpsByOp.get(k) || [];
        arr.push(cp);
        cpsByOp.set(k, arr);
      }

      mappedMicro = uniqueMicroOps
        .filter((m: any) => {
          const cps = cpsByOp.get(String(m._id)) || [];
          const totalReceived = cps.reduce((s, cp) => s + (Number(cp.paidAmount) || 0), 0);
          const meta: any = m.microMeta || {};
          const isUnpaidQuote = (meta.bookingMode === 'quote' || meta.isQuote === true) && totalReceived <= 0 && m.status === 'planning';
          return !isUnpaidQuote;
        })
        .map((m: any) => {
          const cps = cpsByOp.get(String(m._id)) || [];
          const totalBilled = cps.reduce((s, cp) => s + (Number(cp.amount) || 0), 0) || Number(m.sellingPrice) || 0;
          const totalReceived = cps.reduce((s, cp) => s + (Number(cp.paidAmount) || 0), 0);
          const meta: any = m.microMeta || {};
          const cust = m.customers?.[0] || m.customer || {};
          const roster = Array.isArray(meta.travellers) ? meta.travellers : [];
          const adults = Math.max(
            1,
            Number(meta.adultsCount ?? cust.adults) || 0,
            roster.filter((t: any) => t.type !== 'child' && t.type !== 'infant').length
          );
          const children = Math.max(
            0,
            Number(meta.childrenCount ?? cust.children) || 0,
            roster.filter((t: any) => t.type === 'child').length
          );
          const infants = Math.max(
            0,
            Number(meta.infantsCount ?? cust.infants) || 0,
            roster.filter((t: any) => t.type === 'infant').length
          );
          const paxSum = adults + children + infants;
          const targetPax = Math.max(paxSum, Number(meta.paxCount ?? cust.pax) || 0);
          const resolvedAdults = targetPax > paxSum ? adults + (targetPax - paxSum) : adults;

          let mappedStatus = 'pending';
          if (m.status === 'cancelled') mappedStatus = 'cancelled';
          else if (m.status === 'completed') mappedStatus = 'completed';
          else if (m.status === 'vendor-confirmed') mappedStatus = 'vendor-confirmed';
          else if (m.status === 'ready-to-go') mappedStatus = 'ready-to-go';
          else if (m.status === 'in-progress') mappedStatus = 'in-progress';
          else if (m.status === 'booked' || totalReceived > 0 || (meta.bookingMode === 'booking' && !meta.pendingFinanceApproval)) mappedStatus = 'confirmed';

          const isVendorConfirmed =
            m.status === 'vendor-confirmed' ||
            m.status === 'ready-to-go' ||
            ['in-progress', 'completed'].includes(m.status || '') ||
            Boolean(m.voucherGenerated);

          const coverImages = [
            meta.heroImage,
            ...(Array.isArray(meta.galleryImages) ? meta.galleryImages : []),
          ].filter(Boolean);

          const serviceTypes = Array.isArray(m.microServiceTypes) ? m.microServiceTypes : [];
          const detailHref = m.publicToken
            ? `/micro-booking/${m._id}?token=${m.publicToken}`
            : `/micro-booking/${m._id}`;

          const mappedPaymentStatus =
            totalBilled > 0
              ? totalReceived >= totalBilled
                ? 'paid'
                : totalReceived > 0
                  ? 'partial'
                  : 'pending'
              : ['booked', 'vendor-confirmed', 'ready-to-go', 'in-progress', 'completed'].includes(m.status)
                ? 'paid'
                : 'pending';

          return {
            _id: m._id,
            bookingId: m.operationId,
            isMicroBooking: true,
            microServiceTypes: serviceTypes,
            publicToken: m.publicToken || '',
            detailHref,
            destination: { name: m.destination || meta.title || 'Custom Service' },
            package: {
              _id: String(m._id),
              name: meta.title || m.destination || m.operationId || 'Micro Booking',
              destination: { name: m.destination || '' },
              customDestinationText: m.destination || '',
              images: coverImages,
            },
            travelDate: m.travelDates?.start || m.createdAt,
            returnDate: m.travelDates?.end || m.travelDates?.start || m.createdAt,
            status: mappedStatus,
            bookingStatus: mappedStatus,
            operationStatus: m.status || null,
            paymentStatus: mappedPaymentStatus,
            isVendorConfirmed,
            totalAmount: totalBilled,
            paidAmount: totalReceived,
            travellers: {
              adults: resolvedAdults,
              children,
              infants,
            },
            createdAt: m.createdAt,
          };
        });
    }
  }

  const combined = [...enhanced, ...mappedMicro].sort(
    (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
  );

  res.status(200).json({
    status: 'success',
    results: combined.length,
    data: combined,
  });
});

// @desc    Get booking by ID
// @route   GET /api/bookings/:id
export const getBookingById = asyncHandler(async (req: Request, res: Response) => {
  const booking = await Booking.findById(req.params.id)
    .populate('user', 'firstName lastName email phone')
    .populate({
      path: 'package',
      populate: { path: 'destination', select: 'name slug country region' },
    })
    .populate('destination')
    .populate({
      path: 'enquiry',
      populate: {
        path: 'assignedTo',
        select: 'firstName lastName avatar description phone'
      }
    });

  if (!booking) {
    throw new AppError('Booking not found', 404);
  }

  // Check ownership or staff+
  const isOwner = booking.user && booking.user._id ? booking.user._id.toString() === req.user!._id.toString() : false;
  const isStaffOrAbove = ["admin", "manager", "staff", "ops-staff", "ops-manager", "sales-staff", "sales-manager"].includes(req.user!.role);

  if (!isOwner && !isStaffOrAbove) {
    throw new AppError('Not authorized to view this booking', 403);
  }

  // Synchronize paidAmount with actual CustomerPayment cards if they exist
  const CustomerPayment = (await import('../models/CustomerPayment.js')).default;
  const Operation = (await import('../models/Operation.js')).default;
  const OperationTransport = (await import('../models/OperationTransport.js')).default;
  const OperationAccommodation = (await import('../models/OperationAccommodation.js')).default;
  const OperationActivity = (await import('../models/OperationActivity.js')).default;

  let payments: any[] = [];
  let operationSummary: any = null;
  const operation = await Operation.findOne({
    $or: [{ bookings: booking._id }, { booking: booking._id }]
  }).lean();
  if (operation) {
    const [opTransports, opAccommodations, opActivities] = await Promise.all([
      OperationTransport.find({ operation: operation._id }).sort({ 'legs.0.date': 1, createdAt: 1 }).lean(),
      OperationAccommodation.find({ operation: operation._id }).sort({ checkIn: 1, createdAt: 1 }).lean(),
      OperationActivity.find({ operation: operation._id }).sort({ date: 1, createdAt: 1 }).lean(),
    ]);
    if ((operation.bookings?.length || 0) <= 1) {
      payments = await CustomerPayment.find({ operation: operation._id });
      // Auto-repair any cards missing the booking reference on single-booking operations
      const brokenCards = payments.filter(p => !p.booking);
      for (const p of brokenCards) {
        p.booking = booking._id;
        await p.save();
      }
    } else {
      payments = await CustomerPayment.find({ booking: booking._id });
    }
    operationSummary = {
      _id: operation._id,
      operationId: operation.operationId,
      travelDates: operation.travelDates,
      customPricing: operation.customPricing,
      sellingPrice: operation.sellingPrice,
      visaCost: operation.visaCost,
      insuranceCost: operation.insuranceCost,
      miscCharges: operation.miscCharges,
      taxInvoice: (operation as any).taxInvoice,
      transports: opTransports,
      accommodations: opAccommodations,
      activities: opActivities,
      customerPayments: payments.map((p: any) => (typeof p.toObject === 'function' ? p.toObject() : p)),
    };
  } else {
    payments = await CustomerPayment.find({ booking: booking._id });
  }

  if (payments.length > 0) {
    const totalPaidFromCards = payments.reduce((sum, p) => sum + (p.paidAmount || 0), 0);
    if (booking.paidAmount !== totalPaidFromCards) {
      booking.paidAmount = totalPaidFromCards;
      if (booking.paidAmount >= booking.totalAmount) {
        booking.paymentStatus = 'paid';
      } else if (booking.paidAmount > 0) {
        booking.paymentStatus = 'partial';
      } else {
        booking.paymentStatus = 'pending';
      }
      await Booking.updateOne(
        { _id: booking._id },
        { $set: { paidAmount: booking.paidAmount, paymentStatus: booking.paymentStatus } }
      );
    }
  }

  const isVendorConfirmed = operation?.status === 'vendor-confirmed' ||
    operation?.status === 'ready-to-go' ||
    booking.bookingStatus === 'vendor-confirmed' ||
    booking.bookingStatus === 'ready-to-go' ||
    ['in-progress', 'completed'].includes(operation?.status || '') ||
    Boolean(operation?.voucherGenerated);

  const bookingData = {
    ...booking.toObject(),
    operationStatus: operation?.status || null,
    operationSummary,
    isVendorConfirmed,
    voucherAvailable: isVendorConfirmed,
  };

  res.status(200).json({
    status: 'success',
    data: bookingData,
  });
});

// @desc    Get complete voucher data for a booking
// @route   GET /api/bookings/:id/voucher-data
export const getBookingVoucherData = asyncHandler(async (req: Request, res: Response) => {
  const booking = await Booking.findById(req.params.id)
    .populate('user', 'firstName lastName email phone')
    .populate({
      path: 'package',
      populate: { path: 'destination', select: 'name slug country region' },
    })
    .populate('destination');

  if (!booking) {
    throw new AppError('Booking not found', 404);
  }

  // Check ownership or staff+
  const isOwner = booking.user && (booking.user as any)._id
    ? (booking.user as any)._id.toString() === req.user!._id.toString()
    : false;
  const isStaffOrAbove = ['admin', 'manager', 'staff', 'ops-staff', 'ops-manager', 'sales-staff', 'sales-manager'].includes(req.user!.role);

  if (!isOwner && !isStaffOrAbove) {
    throw new AppError('Not authorized to access this voucher', 403);
  }

  const Operation = (await import('../models/Operation.js')).default;
  const OperationTransport = (await import('../models/OperationTransport.js')).default;
  const OperationAccommodation = (await import('../models/OperationAccommodation.js')).default;
  const OperationActivity = (await import('../models/OperationActivity.js')).default;

  const operation = await Operation.findOne({
    $or: [{ bookings: booking._id }, { booking: booking._id }]
  });

  if (!operation) {
    throw new AppError('Post-sales operation not found for this booking', 404);
  }

  const isConfirmed = operation.status === 'vendor-confirmed' ||
    operation.status === 'ready-to-go' ||
    booking.bookingStatus === 'vendor-confirmed' ||
    booking.bookingStatus === 'ready-to-go' ||
    ['in-progress', 'completed'].includes(operation.status) ||
    Boolean(operation.voucherGenerated);

  if (!isConfirmed && !isStaffOrAbove) {
    throw new AppError('Voucher is not yet available. It will be unlocked once vendors are confirmed by operations.', 400);
  }

  const [transports, accommodations, activities, customerPayments] = await Promise.all([
    OperationTransport.find({ operation: operation._id }).sort({ 'legs.0.date': 1, createdAt: 1 }).lean(),
    OperationAccommodation.find({ operation: operation._id }).sort({ checkIn: 1, createdAt: 1 }).lean(),
    OperationActivity.find({ operation: operation._id }).sort({ date: 1, createdAt: 1 }).lean(),
    operation.operationCategory === 'micro'
      ? (await import('../models/CustomerPayment.js')).default.find({ operation: operation._id }).sort({ dueDate: 1, createdAt: 1 }).lean()
      : Promise.resolve([]),
  ]);

  const pkg = booking.package as any;

  let itinerary = pkg?.itinerary || [];
  let transferSummary = pkg?.transferSummary || '';
  const hasPolicies = Boolean(
    (pkg?.paymentPolicy?.length > 0) ||
    (pkg?.cancellationPolicy?.length > 0) ||
    (pkg?.flightCancellationPolicy?.length > 0)
  );

  // Fallback to activities if package has no itinerary
  if ((!itinerary || itinerary.length === 0) && activities.length > 0) {
    itinerary = activities.map((a: any, i: number) => {
      const dayMatch = (a.tripDay || '').match(/\d+/);
      const dayNum = dayMatch ? parseInt(dayMatch[0], 10) : (i + 1);
      return {
        day: dayNum,
        title: a.title || `Day ${dayNum}`,
        description: a.description || '',
        meals: [],
      };
    }).sort((a: any, b: any) => a.day - b.day);
  }

  const tripStartDate = booking.travelDate || operation.travelDates?.start;
  const tripEndDate = booking.returnDate || operation.travelDates?.end;

  const parseDayNumber = (tripDayStr?: string, itemDate?: Date | string): number | undefined => {
    const str = String(tripDayStr || '').trim();
    const m = str.match(/\d+/);
    if (m) return parseInt(m[0], 10);
    if (str && /arrival|pickup/i.test(str)) return 1;
    if (str && /departure|drop|return/i.test(str)) return itinerary?.length || undefined;
    if (itemDate && tripStartDate) {
      const startD = new Date(tripStartDate);
      const legD = new Date(itemDate);
      if (!isNaN(startD.getTime()) && !isNaN(legD.getTime())) {
        const IST = 5.5 * 3600000;
        const sShift = new Date(startD.getTime() + IST);
        const lShift = new Date(legD.getTime() + IST);
        const sUtc = Date.UTC(sShift.getUTCFullYear(), sShift.getUTCMonth(), sShift.getUTCDate());
        const lUtc = Date.UTC(lShift.getUTCFullYear(), lShift.getUTCMonth(), lShift.getUTCDate());
        return Math.round((lUtc - sUtc) / 86400000) + 1;
      }
    }
    return undefined;
  };

  const resolveLegDate = (explicitDate?: Date | string, dayNum?: number): Date | string | undefined => {
    if (explicitDate) return explicitDate;
    if (tripStartDate && dayNum && dayNum >= 1) {
      const d = new Date(tripStartDate);
      if (!isNaN(d.getTime())) {
        d.setDate(d.getDate() + (dayNum - 1));
        return d;
      }
    }
    return dayNum ? `Day ${dayNum}` : undefined;
  };

  const mapVoucherLeg = (t: any, leg: any, fallbackLabel: string) => {
    const dayNum = parseDayNumber(leg.tripDay, leg.date);
    const otherMode = fallbackLabel === 'Flight' ? 'train' : 'flight';
    const resolvedAirline = leg.airline || t.airline || (
      t.title &&
      !t.title.toLowerCase().includes('transfer') &&
      !t.title.toLowerCase().includes('group') &&
      !t.title.toLowerCase().includes(otherMode)
        ? (fallbackLabel === 'Flight' ? t.title.replace(/\s*flight$/i, '').trim() : t.title)
        : ''
    ) || fallbackLabel;
    return {
      airline: resolvedAirline,
      flightNumber: leg.flightNumber || t.flightNumber || '',
      logoUrl: t.logoUrl || '',
      pnr: leg.pnr || t.pnr || '',
      vehicleType: leg.vehicleType || '',
      vehicleNumber: leg.vehicleNumber || '',
      driverName: leg.driverName || '',
      driverContact: leg.driverContact || '',
      duration: leg.duration || '',
      ticketUrl: leg.ticketUrl || t.ticketUrl || '',
      day: dayNum,
      tripDay: leg.tripDay || (dayNum ? `Day ${dayNum}` : ''),
      date: resolveLegDate(leg.date, dayNum),
      from: leg.from,
      to: leg.to,
      departure: leg.departureTime,
      arrival: leg.arrivalTime,
      title: t.title || '',
      notes: leg.notes || '',
    };
  };

  let pdfFlights: any[] = transports
    .filter((t: any) => t.type === 'flight')
    .flatMap((t: any) => (t.legs || []).map((leg: any) => mapVoucherLeg(t, leg, 'Flight')));

  let pdfTrains: any[] = transports
    .filter((t: any) => t.type === 'train')
    .flatMap((t: any) => (t.legs || []).map((leg: any) => mapVoucherLeg(t, leg, 'Railway')));

  const pdfBuses: any[] = transports
    .filter((t: any) => t.type === 'bus')
    .flatMap((t: any) => (t.legs || []).map((leg: any) => mapVoucherLeg(t, leg, 'Intercity Bus')));

  if (pdfFlights.length === 0 && pdfTrains.length === 0) {
    const pkgFlights = pkg?.flights || [];
    pkgFlights.filter((f: any) => f && (f.airline || f.from || f.to || f.flightNumber || f.flightNo)).forEach((f: any) => {
      const dayNum = f.day ? Number(f.day) : undefined;
      const entry = {
        airline: f.airline || (f.type === 'train' ? 'Railway' : 'Flight'),
        flightNumber: f.flightNumber || f.flightNo || '',
        logoUrl: f.logoUrl || '',
        pnr: f.pnr || '',
        day: dayNum,
        tripDay: dayNum ? `Day ${dayNum}` : '',
        date: resolveLegDate(undefined, dayNum),
        from: f.from,
        to: f.to,
        departure: f.departure,
        arrival: f.arrival,
        notes: [f.class ? `Class: ${f.class}` : '', f.notes || ''].filter(Boolean).join(' · '),
      };
      if (f.type === 'train') {
        pdfTrains.push(entry);
      } else {
        pdfFlights.push(entry);
      }
    });
  }

  const pdfTransports = transports.filter((t: any) => t.type !== 'flight' && t.type !== 'train' && t.type !== 'bus');

  const leadCustomer = (operation.customer && operation.customer.name && operation.customer.name.trim())
    ? operation.customer
    : (operation.customers && operation.customers.length > 0 && operation.customers[0]?.name ? operation.customers[0] : null);

  const customerName = booking.primaryTraveller?.firstName
    ? `${booking.primaryTraveller.firstName} ${booking.primaryTraveller.lastName || ''}`.trim()
    : (leadCustomer?.name || (booking.travellersDetails && booking.travellersDetails[0]?.name) || `${(booking.user as any)?.firstName || 'Valued Guest'} ${(booking.user as any)?.lastName || ''}`.trim());

  const bkgDetails = booking.travellersDetails || [];
  const adultsFromDetails = bkgDetails.filter((t: any) => t.type === 'adult').length;
  const childrenFromDetails = bkgDetails.filter((t: any) => t.type === 'child').length;

  const adults = booking.travellers?.adults
    ?? leadCustomer?.adults
    ?? (adultsFromDetails > 0 ? adultsFromDetails : undefined)
    ?? pkg?.adultCount;

  const children = booking.travellers?.children
    ?? leadCustomer?.children
    ?? (childrenFromDetails > 0 ? childrenFromDetails : undefined)
    ?? pkg?.childCount;

  const totalPax = (adults !== undefined || children !== undefined)
    ? ((adults || 0) + (children || 0) + (booking.travellers?.infants || 0) || 1)
    : (leadCustomer?.pax || (booking.travellers?.adults || 1) + (booking.travellers?.children || 0) + (booking.travellers?.infants || 0));

  const voucherData = {
    operationId: operation.operationId,
    destination: operation.destination,
    travelDates: tripStartDate ? { start: tripStartDate, end: tripEndDate } : undefined,
    customerName,
    pax: totalPax,
    adults,
    children,
    paymentStatus: booking.paymentStatus,
    totalAmount: booking.totalAmount,
    paidAmount: booking.paidAmount,
    isInternational: pkg?.isInternational,
    visaIncluded: pkg?.visaIncluded,
    flightsIncluded: pkg?.flightsIncluded,
    trainsIncluded: pkg?.trainsIncluded,
    hideTrainInfo: pkg?.hideTrainInfo,
    flights: pdfFlights,
    trains: pdfTrains,
    buses: pdfBuses,
    accommodations,
    transports: pdfTransports,
    itinerary,
    activities,
    transferSummary,
    packageSlug: pkg?.slug || '',
    hasPolicies,
    dateChangeHistory: booking.dateChangeHistory,
    travellersDetails: bkgDetails,
    operationCategory: operation.operationCategory,
    ...(operation.operationCategory === 'micro'
      ? {
          microPayload: {
            op: operation.toObject ? operation.toObject() : operation,
            transports,
            accommodations,
            activities,
            customerPayments,
          },
        }
      : {}),
  };

  res.status(200).json({
    status: 'success',
    data: voucherData,
  });
});

// @desc    Cancel a booking
// @route   PUT /api/bookings/:id/cancel
export const cancelBooking = asyncHandler(async (req: Request, res: Response) => {
  const booking = await Booking.findById(req.params.id)
    .populate('user', 'firstName lastName email')
    .populate({
      path: 'enquiry',
      populate: { path: 'assignedTo', select: 'firstName lastName email' }
    });

  if (!booking) {
    throw new AppError('Booking not found', 404);
  }

  // Check ownership
  const userIdStr = (booking.user as any)._id ? (booking.user as any)._id.toString() : booking.user.toString();
  if (userIdStr !== req.user!._id.toString()) {
    throw new AppError('Not authorized to cancel this booking', 403);
  }

  if (!['pending', 'confirmed'].includes(booking.bookingStatus)) {
    throw new AppError('This booking cannot be cancelled', 400);
  }

  const wasConfirmed = booking.bookingStatus === 'confirmed';
  booking.bookingStatus = 'cancelled';
  booking.cancellationReason = req.body.cancellationReason;
  booking.cancelledAt = new Date();
  await booking.save();

  // Free up group tour slots if it was a confirmed booking (and reopen departure if no longer full)
  if (wasConfirmed && booking.departureId && booking.package) {
    const Package = (await import('../models/Package.js')).default;
    const travellers = booking.travellers as { adults?: number; children?: number };
    const pax = (travellers?.adults || 1) + (travellers?.children || 0);
    const pkg = await Package.findById(booking.package);
    if (pkg && pkg.isGroupTour && pkg.departures) {
      const departure = pkg.departures.find((d: any) => String(d._id) === String(booking.departureId));
      if (departure) {
        departure.bookedSlots = Math.max(0, (departure.bookedSlots || 0) - pax);
        if (departure.status === 'sold-out' && (departure.totalSlots === 0 || departure.bookedSlots < departure.totalSlots)) {
          departure.status = 'available';
        }
        await pkg.save().catch(console.error);
      }
    }
  }

  // Cancel ghost receivables (CustomerPayments)
  const CustomerPayment = (await import('../models/CustomerPayment.js')).default;
  await CustomerPayment.updateMany(
    { booking: booking._id, status: { $in: ['upcoming', 'overdue'] } },
    { $set: { status: 'cancelled' } }
  ).catch(console.error);

  // Log user booking cancellation (fire-and-forget)
  const cancelUser = req.user!;
  ActivityLog.create({
    user: cancelUser._id,
    userName: `${cancelUser.firstName} ${cancelUser.lastName}`,
    userRole: cancelUser.role,
    action: 'status_change',
    entity: 'booking',
    entityId: String(booking._id),
    entityName: String(booking._id),
    description: `Customer cancelled booking ${String(booking._id).slice(-6).toUpperCase()}${req.body.cancellationReason ? ` — reason: ${req.body.cancellationReason}` : ''}`,
    meta: { reason: req.body.cancellationReason },
  }).catch(console.error);

  // Send emails
  const customer = booking.user as any;
  const reason = req.body.cancellationReason || "No reason provided";
  const bookingDisplayId = booking.bookingId || String(booking._id).slice(-6).toUpperCase();

  if (customer.email) {
    sendBookingCancelledUserEmail(
      customer.email,
      `${customer.firstName} ${customer.lastName}`,
      bookingDisplayId,
      reason
    ).catch(console.error);
  }

  const enquiry = booking.enquiry as any;
  if (enquiry?.assignedTo?.email) {
    sendBookingCancelledStaffEmail(
      enquiry.assignedTo.email,
      `${enquiry.assignedTo.firstName} ${enquiry.assignedTo.lastName}`,
      `${customer.firstName} ${customer.lastName}`,
      bookingDisplayId,
      reason
    ).catch(console.error);
  }

  res.status(200).json({
    status: 'success',
    data: booking,
  });
});

// @desc    Get all bookings (admin)
// @route   GET /api/bookings/all
export const getAllBookings = asyncHandler(async (req: Request, res: Response) => {
  const page = parseInt(req.query.page as string) || 1;
  const limit = parseInt(req.query.limit as string) || 10;
  const skip = (page - 1) * limit;

  const filter: Record<string, unknown> = {};

  const statusParam = req.query.bookingStatus ? String(req.query.bookingStatus).trim() : "";
  const includeInactive = req.query.includeInactive === "true" || req.query.showCancelledPending === "true";

  if (statusParam && statusParam !== "all" && statusParam !== "all-active") {
    if (statusParam === "active") {
      filter.bookingStatus = { $nin: ["pending", "cancelled", "eliminated"] };
    } else if (statusParam.includes(",")) {
      filter.bookingStatus = { $in: statusParam.split(",").map((s) => s.trim()) };
    } else {
      filter.bookingStatus = statusParam;
    }
  } else if (!includeInactive) {
    // Normally, exclude pending, cancelled, and eliminated bookings by default
    filter.bookingStatus = { $nin: ["pending", "cancelled", "eliminated"] };
  }

  if (req.query.package) filter.package = req.query.package;
  if (req.query.departureId) filter.departureId = req.query.departureId;
  if (req.query.paymentStatus) filter.paymentStatus = req.query.paymentStatus;
  if (req.query.brand && req.query.brand !== 'all') filter.brand = req.query.brand;

  if (req.query.search) {
    const q = String(req.query.search).trim();
    if (q) {
      const searchRegex = new RegExp(q, "i");
      filter.$or = [
        { bookingId: searchRegex },
        { "customer.name": searchRegex },
        { "customer.email": searchRegex },
        { "customer.phone": searchRegex },
        { "primaryTraveller.firstName": searchRegex },
        { "primaryTraveller.lastName": searchRegex },
        { "primaryTraveller.email": searchRegex },
      ];
    }
  }

  const [bookings, total] = await Promise.all([
    Booking.find(filter)
      .populate('user', 'firstName lastName email')
      .populate('package', 'name')
      .populate('destination', 'name')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit),
    Booking.countDocuments(filter),
  ]);

  res.status(200).json({
    status: 'success',
    results: bookings.length,
    total,
    page,
    pages: Math.ceil(total / limit),
    data: bookings,
  });
});

// @desc    Update booking status (admin)
// @route   PUT /api/bookings/:id/status
export const updateBookingStatus = asyncHandler(async (req: Request, res: Response) => {
  const { bookingStatus, paymentStatus, financeDetails } = req.body;

  const booking = await Booking.findById(req.params.id);
  if (!booking) {
    throw new AppError('Booking not found', 404);
  }

  const prevStatus = booking.bookingStatus;

  if (bookingStatus) {
    booking.bookingStatus = bookingStatus;
    // Auto-sync payment status when booking status changes
    if (bookingStatus === 'confirmed' && booking.paymentStatus === 'pending') {
      booking.paymentStatus = 'paid';
    }
    if (bookingStatus === 'cancelled' && booking.paymentStatus === 'paid') {
      booking.paymentStatus = 'refunded';
    }
  }
  if (financeDetails && (paymentStatus === 'paid' || paymentStatus === 'partial')) {
    // Intercept standard payment update and push to approval queue
    booking.paymentFinanceStatus = 'pending_approval';
    booking.financeDetails = {
      paidAmount: financeDetails.paidAmount,
      mode: financeDetails.mode,
      transactionId: financeDetails.transactionId,
      remarks: financeDetails.remarks,
      requestedBy: req.user!._id,
    };
    // Do NOT update booking.paymentStatus here; it will be updated when approved
  } else if (paymentStatus) {
    booking.paymentStatus = paymentStatus;
  }

  await booking.save();

  // Handle Group Tour Slots Update only when crossing confirmed <-> cancelled boundaries
  const becameConfirmed = bookingStatus === 'confirmed' && !['confirmed', 'staff-confirmed', 'vendor-confirmed', 'ready-to-go', 'in-progress', 'completed'].includes(prevStatus);
  const becameCancelled = bookingStatus === 'cancelled' && prevStatus !== 'cancelled' && ['confirmed', 'staff-confirmed', 'vendor-confirmed', 'ready-to-go', 'in-progress', 'completed'].includes(prevStatus);

  if ((becameConfirmed || becameCancelled) && booking.departureId) {
    const pkg = await Package.findById(booking.package);
    if (pkg && pkg.isGroupTour && pkg.departures) {
      const departure = pkg.departures.find(d => String(d._id) === String(booking.departureId));
      if (departure) {
        const pax = (booking.travellers?.adults || 1) + (booking.travellers?.children || 0);

        if (becameConfirmed) {
          departure.bookedSlots = (departure.bookedSlots || 0) + pax;
          if (departure.totalSlots > 0 && departure.bookedSlots >= departure.totalSlots) {
            departure.status = 'sold-out';
          }
        } else if (becameCancelled) {
          departure.bookedSlots = Math.max(0, (departure.bookedSlots || 0) - pax);
          if (departure.status === 'sold-out' && (departure.totalSlots === 0 || departure.bookedSlots < departure.totalSlots)) {
            departure.status = 'available';
          }
        }
        await pkg.save();
      }
    }
  }

  // Cancel ghost receivables (CustomerPayments) when cancelled
  if (bookingStatus === 'cancelled') {
    const CustomerPayment = (await import('../models/CustomerPayment.js')).default;
    await CustomerPayment.updateMany(
      { booking: booking._id, status: { $in: ['upcoming', 'overdue'] } },
      { $set: { status: 'cancelled' } }
    ).catch(console.error);
  }

  await logActivity({
    req,
    action: 'status_change',
    entity: 'booking',
    entityId: String(booking._id),
    entityName: String(booking._id),
    description: `Updated booking #${String(booking._id).slice(-6).toUpperCase()} — status: ${bookingStatus || booking.bookingStatus}, payment: ${paymentStatus || booking.paymentStatus}`,
    meta: { bookingStatus, paymentStatus },
  });

  // Auto-create Operation when booking is confirmed for the first time
  if (bookingStatus === 'confirmed') {
    await autoCreateOperationFromBooking(booking._id);
  }

  res.status(200).json({
    status: 'success',
    data: booking,
  });
});

// @desc    Update booking dates (admin/manager only)
// @route   PUT /api/bookings/:id/dates
export const updateBookingDates = asyncHandler(async (req: Request, res: Response) => {
  const { travelDate, returnDate, reason } = req.body;

  if (!travelDate) {
    throw new AppError('Travel date is required', 400);
  }
  if (!reason) {
    throw new AppError('Reason is required for changing dates', 400);
  }

  const booking = await Booking.findById(req.params.id);
  if (!booking) {
    throw new AppError('Booking not found', 404);
  }

  const oldTravelDate = booking.travelDate;
  const oldReturnDate = booking.returnDate;

  booking.travelDate = new Date(travelDate);
  const hasExplicitReturn = Boolean(returnDate);
  if (hasExplicitReturn) {
    booking.returnDate = new Date(returnDate);
  }

  booking.dateChangeHistory = booking.dateChangeHistory || [];
  booking.dateChangeHistory.push({
    oldDate: oldTravelDate,
    newDate: booking.travelDate,
    reason,
    changedBy: req.user!._id,
    changedAt: new Date()
  });

  await booking.save();

  // Cascade to Operation, child services, Enquiry & linked Custom Package
  await cascadeBookingDateUpdate({
    booking,
    oldTravelDate,
    oldReturnDate,
    hasExplicitReturn,
  });

  await logActivity({
    req,
    action: 'status_change',
    entity: 'booking',
    entityId: String(booking._id),
    entityName: String(booking._id),
    description: `Updated travel dates for booking #${String(booking._id).slice(-6).toUpperCase()} to ${booking.travelDate.toISOString().split('T')[0]}. Reason: ${reason}`,
    meta: { oldTravelDate, newTravelDate: booking.travelDate, reason },
  });

  res.status(200).json({
    status: 'success',
    data: booking,
  });
});

// @desc    Update booking passenger details and sync with operation
// @route   PUT /api/bookings/:id/passengers
// @access  Admin/Manager
export const updateBookingPassengers = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const { travellersDetails } = req.body;

  const booking = await Booking.findById(id).populate('package');
  if (!booking) {
    throw new AppError('Booking not found', 404);
  }

  // Update booking passenger details & sync exact pax counts from added passengers
  const sanitizedDetails = sanitizeTravellersDetails(travellersDetails);
  booking.travellersDetails = sanitizedDetails;
  if (sanitizedDetails.length > 0) {
    const detAdults = sanitizedDetails.filter((t: any) => t.type !== 'child' && t.type !== 'infant').length;
    const detChildren = sanitizedDetails.filter((t: any) => t.type === 'child').length;
    const detInfants = sanitizedDetails.filter((t: any) => t.type === 'infant').length;
    booking.travellers = {
      adults: Math.max(1, detAdults),
      children: detChildren,
      infants: detInfants,
    };
  }
  await booking.save();

  // Find associated operation and sync pax directly from actual added passengers
  const op = await Operation.findOne({ $or: [{ bookings: id }, { booking: id }] } as any);
  if (op) {
    const newAdults = booking.travellers?.adults || 1;
    const newChildren = booking.travellers?.children || 0;
    const newPax = sanitizedDetails.length > 0
      ? sanitizedDetails.length
      : Math.max(1, newAdults + newChildren + (booking.travellers?.infants || 0));

    const custIndex = op.bookings?.findIndex((b: any) => String(b) === String(id));
    if (custIndex !== undefined && custIndex !== -1 && op.customers?.[custIndex]) {
      op.customers[custIndex].pax = newPax;
      op.customers[custIndex].adults = newAdults;
      op.customers[custIndex].children = newChildren;
      op.markModified('customers');
      await op.save();
    } else if (op.customers && op.customers.length > 0 && (op.bookings?.length || 0) <= 1) {
      op.customers[0].pax = newPax;
      op.customers[0].adults = newAdults;
      op.customers[0].children = newChildren;
      op.markModified('customers');
      await op.save();
    }
    if ((op.bookings?.length || 0) <= 1 && (op as any).customer) {
      (op as any).customer.pax = newPax;
      (op as any).customer.adults = newAdults;
      (op as any).customer.children = newChildren;
      op.markModified('customer');
      await op.save();
    }
  }

  res.status(200).json({ status: 'success', data: booking });
});

// @desc    Update primary traveller details for a booking
// @route   PUT /api/bookings/:id/primary-traveller
// @access  Admin/Manager/Staff
export const updateBookingPrimaryTraveller = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const {
    firstName,
    lastName,
    email,
    phone,
    panCard,
    passportNumber,
    passportExpiry,
    issuingCountry,
    dob,
    gender,
    age,
  } = req.body;

  const booking = await Booking.findById(id);
  if (!booking) {
    throw new AppError('Booking not found', 404);
  }

  // Safe merge — don't crash if primaryTraveller doesn't exist yet
  const existing = booking.primaryTraveller || {};
  booking.primaryTraveller = {
    firstName: firstName ?? (existing as any).firstName ?? '',
    lastName: lastName ?? (existing as any).lastName ?? '',
    email: email ?? (existing as any).email ?? '',
    phone: phone ?? (existing as any).phone ?? '',
    panCard: panCard !== undefined ? panCard : ((existing as any).panCard ?? ''),
    passportNumber: passportNumber !== undefined ? passportNumber : ((existing as any).passportNumber ?? ''),
    passportExpiry: passportExpiry !== undefined ? (passportExpiry ? new Date(passportExpiry) : undefined) : (existing as any).passportExpiry,
    issuingCountry: issuingCountry !== undefined ? issuingCountry : ((existing as any).issuingCountry ?? ''),
    dob: dob !== undefined ? (dob ? new Date(dob) : undefined) : (existing as any).dob,
    gender: gender !== undefined ? gender : ((existing as any).gender ?? ''),
    age: age !== undefined ? (age ? Number(age) : undefined) : (existing as any).age,
  };

  // Sync matching primary traveller in booking.travellersDetails
  const oldFullName = `${(existing as any).firstName || ''} ${(existing as any).lastName || ''}`.trim().toLowerCase();
  const newFullName = `${firstName !== undefined ? firstName : ((existing as any).firstName || '')} ${lastName !== undefined ? lastName : ((existing as any).lastName || '')}`.trim();

  if (Array.isArray(booking.travellersDetails)) {
    const matchIdx = booking.travellersDetails.findIndex((d: any) =>
      (oldFullName && d.name?.trim().toLowerCase() === oldFullName) ||
      (newFullName && d.name?.trim().toLowerCase() === newFullName.toLowerCase())
    );
    if (matchIdx !== -1) {
      booking.travellersDetails[matchIdx] = {
        ...booking.travellersDetails[matchIdx],
        name: newFullName || booking.travellersDetails[matchIdx].name,
        phone: phone !== undefined ? phone : booking.travellersDetails[matchIdx].phone,
        passportNumber: passportNumber !== undefined ? passportNumber : booking.travellersDetails[matchIdx].passportNumber,
        passportExpiry: passportExpiry !== undefined ? (passportExpiry ? new Date(passportExpiry) : undefined) : booking.travellersDetails[matchIdx].passportExpiry,
        issuingCountry: issuingCountry !== undefined ? issuingCountry : booking.travellersDetails[matchIdx].issuingCountry,
        dob: dob !== undefined ? (dob ? new Date(dob) : undefined) : booking.travellersDetails[matchIdx].dob,
        gender: gender !== undefined ? gender : booking.travellersDetails[matchIdx].gender,
        age: age !== undefined ? (age ? Number(age) : undefined) : booking.travellersDetails[matchIdx].age,
      };
      booking.markModified('travellersDetails');
    }
  }

  await booking.save();

  // Sync with Operation — check both new (bookings[]) and legacy (booking) fields
  const op = await Operation.findOne({
    $or: [
      { bookings: id },
      { booking: id },
    ]
  } as any);

  if (op) {
    const fullName = `${firstName || ''} ${lastName || ''}`.trim();
    let opChanged = false;
    if (op.customers && op.customers.length > 0 && op.bookings.length <= 1) {
      // New ops — update customer snapshot
      op.customers[0].name = fullName || op.customers[0].name;
      op.customers[0].email = email || op.customers[0].email;
      op.customers[0].phone = phone || op.customers[0].phone;
      op.markModified('customers');
      opChanged = true;
    }
    if ((op as any).customer && op.bookings.length <= 1) {
      // Keep legacy/singular customer snapshot in sync so reads never show stale name/contact
      (op as any).customer = {
        ...(op as any).customer,
        name: fullName || (op as any).customer.name,
        email: email || (op as any).customer.email,
        phone: phone || (op as any).customer.phone,
      };
      op.markModified('customer');
      opChanged = true;
    }
    if (opChanged) {
      await op.save();
    }
  }

  res.status(200).json({ status: 'success', data: booking });
});

// @desc    Update selected hotel options for a booking (Admin/Manager/Staff)
// @route   PUT /api/bookings/:id/hotel-options
// @access  Admin/Manager/Staff
export const updateBookingHotelOptions = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const { selectedHotelOptions } = req.body;

  if (!Array.isArray(selectedHotelOptions)) {
    throw new AppError('selectedHotelOptions must be an array', 400);
  }

  const booking = await Booking.findById(id).populate('package');
  if (!booking) {
    throw new AppError('Booking not found', 404);
  }

  const pkg = booking.package as any;
  const adults = booking.travellers?.adults || 1;
  const children = booking.travellers?.children || 0;

  // Calculate new hotel upgrade total
  let hotelUpgradePerPax = 0;
  for (const opt of selectedHotelOptions) {
    const diff = Number(opt.priceDifferenceApplied || 0);
    if (!isNaN(diff) && diff !== 0) {
      hotelUpgradePerPax += diff;
    }
  }

  let newHotelUpgradeTotal = 0;
  if (pkg?.priceUnit === 'group' || pkg?.priceUnit === 'family') {
    newHotelUpgradeTotal = hotelUpgradePerPax;
  } else if (pkg?.priceUnit === 'couple') {
    newHotelUpgradeTotal = hotelUpgradePerPax * Math.max(1, Math.round((adults + children) / 2));
  } else {
    newHotelUpgradeTotal = hotelUpgradePerPax * (adults + children);
  }

  const oldUpgradeTotal = booking.hotelUpgradeTotal || 0;
  const priceDelta = newHotelUpgradeTotal - oldUpgradeTotal;

  // Update booking fields
  booking.selectedHotelOptions = selectedHotelOptions;
  booking.hotelUpgradeTotal = newHotelUpgradeTotal;
  booking.totalAmount = Math.max(0, (booking.totalAmount || 0) + priceDelta);

  // Reconcile paymentStatus
  if (booking.paidAmount >= booking.totalAmount && booking.totalAmount > 0) {
    booking.paymentStatus = 'paid';
  } else if (booking.paidAmount > 0 && booking.paidAmount < booking.totalAmount) {
    booking.paymentStatus = 'partial';
  } else if (booking.totalAmount > 0 && booking.paidAmount === 0) {
    booking.paymentStatus = 'pending';
  }

  await booking.save();

  // Log activity
  await logActivity({
    req,
    action: 'update',
    entity: 'booking',
    entityId: String(booking._id),
    entityName: booking.bookingId || String(booking._id),
    description: `Updated selected hotel options for booking ${booking.bookingId}. Price adjusted by ₹${priceDelta}.`,
    meta: { priceDelta, newHotelUpgradeTotal, selectedHotelOptions },
  });

  // Sync with Operation if exists
  const op = await Operation.findOne({ $or: [{ bookings: id }, { booking: id }] } as any);
  if (op) {
    op.sellingPrice = Math.max(0, (op.sellingPrice || 0) + priceDelta);
    await op.save();

    // Sync CustomerPayment installments if balance payment exists
    const balancePayment = await CustomerPayment.findOne({
      $or: [{ operation: op._id }, { booking: booking._id }],
      milestone: { $regex: /balance|pending/i },
      status: { $ne: 'paid' }
    });
    if (balancePayment) {
      const remainingDue = Math.max(0, booking.totalAmount - (booking.paidAmount || 0));
      balancePayment.amount = remainingDue;
      await balancePayment.save();
    }

    // Sync OperationAccommodation docs
    try {
      const OperationAccommodation = (await import('../models/OperationAccommodation.js')).default;
      const accommodations = await OperationAccommodation.find({ operation: op._id }).sort({ checkIn: 1 });
      for (const sel of selectedHotelOptions) {
        const targetAcc = accommodations[sel.stayIndex];
        if (targetAcc) {
          if (sel.hotelName) targetAcc.name = sel.hotelName;
          if (sel.roomType) targetAcc.roomCategory = sel.roomType;
          await targetAcc.save();
        }
      }
    } catch (e) {
      console.error('Error updating OperationAccommodation for booking hotel options:', e);
    }
  }

  res.status(200).json({
    status: 'success',
    data: booking,
    priceDelta,
    newTotal: booking.totalAmount,
  });
});

// @desc    Save customized Tax Invoice configuration for a booking (and synced single-booking operation)
// @route   PUT /api/bookings/:id/tax-invoice
// @access  Admin/Manager/Staff
export const updateBookingTaxInvoice = asyncHandler(async (req: Request, res: Response) => {
  const { taxInvoice } = req.body;
  const booking = await Booking.findById(req.params.id);
  if (!booking) throw new AppError('Booking not found', 404);

  booking.taxInvoice = taxInvoice;
  booking.markModified('taxInvoice');
  await booking.save();

  const op = await Operation.findOne({
    $or: [{ bookings: booking._id }, { booking: booking._id }],
  });
  if (op && (op.bookings?.length || 0) <= 1) {
    op.taxInvoice = taxInvoice;
    op.markModified('taxInvoice');
    await op.save();
  }

  res.status(200).json({ status: 'success', data: booking.taxInvoice });
});

/**
 * Computes package-only cancellation refund breakdown (excluding non-refundable flights
 * when package cancellationConfig.excludeFlightFromRefund !== false).
 */
async function computeBookingCancellationRefund(
  booking: any,
  overrideDeductionPercent?: number,
  overrideExcludeFlight?: boolean
) {
  const pkg = booking.package && typeof booking.package === 'object'
    ? booking.package
    : await Package.findById(booking.package).lean();

  const paidAmount = Math.max(0, Number(booking.paidAmount) || 0);
  const cfg = pkg?.cancellationConfig || {};
  const deductionPercent =
    overrideDeductionPercent !== undefined && !isNaN(Number(overrideDeductionPercent))
      ? Math.max(0, Math.min(100, Number(overrideDeductionPercent)))
      : Math.max(0, Math.min(100, Number(cfg.deductionPercent) || 0));
  const excludeFlight =
    overrideExcludeFlight !== undefined
      ? Boolean(overrideExcludeFlight)
      : cfg.excludeFlightFromRefund !== false;

  let flightTotalSelling = 0;
  if (excludeFlight) {
    const pax = Math.max(
      1,
      (booking.travellers?.adults || 1) + (booking.travellers?.children || 0)
    );
    const unit = pkg?.priceUnit || 'person';
    const mult = unit === 'group' || unit === 'family' ? 1 : unit === 'couple' ? Math.max(1, Math.ceil(pax / 2)) : pax;
    const op = await Operation.findOne({
      $or: [{ bookings: booking._id }, { booking: booking._id }],
    })
      .select('customPricing')
      .lean();
    if (op?.customPricing?.flightPrice && op.customPricing.flightPrice > 0) {
      flightTotalSelling = Math.round(Number(op.customPricing.flightPrice) * mult) || 0;
    } else if (pkg?.flightPrice && pkg.flightPrice > 0) {
      flightTotalSelling = Number(pkg.flightPrice) * mult;
    } else {
      const OperationTransport = (await import('../models/OperationTransport.js')).default;
      const opDoc = await Operation.findOne({ $or: [{ bookings: booking._id }, { booking: booking._id }] }).select('_id').lean();
      if (opDoc) {
        const flightItems = await OperationTransport.find({ operation: opDoc._id, type: 'flight' }).select('sellingPrice').lean();
        flightTotalSelling = flightItems.reduce((s, t: any) => s + (Number(t.sellingPrice) || 0), 0);
      }
      if (flightTotalSelling <= 0) {
        const flightCps = await CustomerPayment.find({
          $or: [{ booking: booking._id }, ...(opDoc ? [{ operation: opDoc._id }] : [])],
          category: 'flight',
          status: { $ne: 'cancelled' },
        })
          .select('amount paidAmount')
          .lean();
        flightTotalSelling = flightCps.reduce((s, cp: any) => s + (Number(cp.amount) || Number(cp.paidAmount) || 0), 0);
      }
    }
  }

  const flightExcludedAmount = excludeFlight ? Math.min(paidAmount, Math.round(flightTotalSelling)) : 0;
  const refundBasePackageAmount = Math.max(0, paidAmount - flightExcludedAmount);
  const calculatedRefundAmount = Math.max(
    0,
    Math.round(refundBasePackageAmount * (1 - deductionPercent / 100))
  );

  return {
    paidAmount,
    flightExcludedAmount,
    refundBasePackageAmount,
    deductionPercentApplied: deductionPercent,
    calculatedRefundAmount,
    excludeFlightFromRefund: excludeFlight,
  };
}

// @desc    Ops initiates cancellation with OTP & package-only refund calculation
// @route   POST /api/bookings/:id/cancellation/initiate
// @access  Staff+
export const initiateBookingCancellation = asyncHandler(async (req: Request, res: Response) => {
  const {
    reason,
    deductionPercent,
    excludeFlightFromRefund,
    issueAsCoins = true,
    coinValidityMonths = 18,
    markEliminated = true,
  } = req.body;

  if (!reason || !String(reason).trim()) {
    throw new AppError('Cancellation reason is required', 400);
  }

  const booking = await Booking.findById(req.params.id)
    .populate('user', 'firstName lastName email')
    .populate('package', 'name priceUnit flightPrice cancellationConfig');
  if (!booking) throw new AppError('Booking not found', 404);
  if (['cancelled', 'eliminated'].includes(booking.bookingStatus)) {
    throw new AppError('Booking is already cancelled or eliminated', 400);
  }
  if (booking.cancellationRequest?.status === 'awaiting_approval') {
    throw new AppError('Cancellation is already OTP-verified and awaiting Admin approval', 400);
  }

  const breakdown = await computeBookingCancellationRefund(
    booking,
    deductionPercent,
    excludeFlightFromRefund
  );

  const otp = String(crypto.randomInt(100000, 999999));
  const otpCodeHash = crypto.createHash('sha256').update(otp).digest('hex');
  const otpExpiresAt = new Date(Date.now() + 15 * 60 * 1000);

  booking.cancellationRequest = {
    status: 'otp_pending',
    reason: String(reason).trim(),
    requestedBy: req.user!._id as mongoose.Types.ObjectId,
    requestedAt: new Date(),
    otpCodeHash,
    otpExpiresAt,
    otpAttempts: 0,
    refundBasePackageAmount: breakdown.refundBasePackageAmount,
    flightExcludedAmount: breakdown.flightExcludedAmount,
    deductionPercentApplied: breakdown.deductionPercentApplied,
    calculatedRefundAmount: breakdown.calculatedRefundAmount,
    issueAsCoins: Boolean(issueAsCoins),
    coinValidityMonths: coinValidityMonths === null ? null : Number(coinValidityMonths) || 18,
    markEliminated: Boolean(markEliminated),
  };
  await booking.save();

  const admins = await User.find({ role: 'admin', isActive: true }).select('email').lean();
  const recipients = Array.from(
    new Set(
      [
        req.user?.email,
        process.env.ADMIN_EMAIL,
        ...admins.map((a) => a.email),
      ]
        .filter(Boolean)
        .map((e) => String(e).trim())
    )
  );

  const customerUser = booking.user as any;
  const customerName = booking.primaryTraveller?.firstName
    ? `${booking.primaryTraveller.firstName} ${booking.primaryTraveller.lastName || ''}`.trim()
    : `${customerUser?.firstName || ''} ${customerUser?.lastName || ''}`.trim() || 'Customer';
  const pkgName = (booking.package as any)?.name || 'Tour Package';
  const refCode = booking.bookingId || String(booking._id).slice(-6).toUpperCase();

  await sendCancellationOtpEmail({
    recipients,
    bookingId: refCode,
    customerName,
    packageName: pkgName,
    otp,
    reason: String(reason).trim(),
    refundSummary: {
      paidAmount: breakdown.paidAmount,
      flightExcludedAmount: breakdown.flightExcludedAmount,
      refundBasePackageAmount: breakdown.refundBasePackageAmount,
      deductionPercentApplied: breakdown.deductionPercentApplied,
      calculatedRefundAmount: breakdown.calculatedRefundAmount,
      issueAsCoins: Boolean(issueAsCoins),
    },
    requestedByName: `${req.user?.firstName || ''} ${req.user?.lastName || ''}`.trim() || 'Ops Team',
  });

  res.status(200).json({
    status: 'success',
    message: `Cancellation OTP dispatched to ${recipients.join(', ')}`,
    data: {
      cancellationRequestStatus: booking.cancellationRequest.status,
      otpExpiresAt,
      recipients,
      ...breakdown,
    },
  });
});

// @desc    Ops verifies Cancellation OTP -> sends approval request to Shubham / Admin
// @route   POST /api/bookings/:id/cancellation/verify-otp
// @access  Staff+
export const verifyBookingCancellationOtp = asyncHandler(async (req: Request, res: Response) => {
  const otp = String(req.body?.otp || '').trim();
  if (!otp) throw new AppError('OTP is required', 400);

  const booking = await Booking.findById(req.params.id)
    .populate('user', 'firstName lastName email')
    .populate('package', 'name');
  if (!booking) throw new AppError('Booking not found', 404);

  const cr = booking.cancellationRequest;
  if (!cr || cr.status !== 'otp_pending' || !cr.otpCodeHash) {
    throw new AppError('No pending OTP cancellation request on this booking', 400);
  }
  if (cr.otpExpiresAt && new Date(cr.otpExpiresAt).getTime() < Date.now()) {
    throw new AppError('Cancellation OTP has expired. Please initiate a fresh cancellation request.', 400);
  }

  const providedHash = crypto.createHash('sha256').update(otp).digest('hex');
  const providedBuf = Buffer.from(providedHash, 'hex');
  const expectedBuf = Buffer.from(cr.otpCodeHash, 'hex');
  const isOtpMatch =
    providedBuf.length === expectedBuf.length &&
    crypto.timingSafeEqual(providedBuf, expectedBuf);
  if (!isOtpMatch) {
    cr.otpAttempts = (cr.otpAttempts || 0) + 1;
    if (cr.otpAttempts >= 5) {
      cr.status = 'none';
      cr.otpCodeHash = undefined;
      cr.otpExpiresAt = undefined;
      booking.markModified('cancellationRequest');
      await booking.save();
      throw new AppError('Too many invalid OTP attempts. Please initiate a fresh cancellation request.', 429);
    }
    booking.markModified('cancellationRequest');
    await booking.save();
    throw new AppError('Invalid cancellation OTP', 400);
  }

  cr.status = 'awaiting_approval';
  cr.otpVerifiedAt = new Date();
  cr.otpAttempts = 0;
  cr.otpCodeHash = undefined;
  booking.markModified('cancellationRequest');
  await booking.save();

  const admins = await User.find({ role: 'admin', isActive: true }).select('email').lean();
  const recipients = Array.from(
    new Set([process.env.ADMIN_EMAIL, ...admins.map((a) => a.email)].filter(Boolean).map((e) => String(e).trim()))
  );
  const customerUser = booking.user as any;
  const customerName = booking.primaryTraveller?.firstName
    ? `${booking.primaryTraveller.firstName} ${booking.primaryTraveller.lastName || ''}`.trim()
    : `${customerUser?.firstName || ''} ${customerUser?.lastName || ''}`.trim() || 'Customer';
  const refCode = booking.bookingId || String(booking._id).slice(-6).toUpperCase();

  await sendCancellationApprovalEmail({
    recipients,
    bookingId: refCode,
    customerName,
    packageName: (booking.package as any)?.name || 'Tour Package',
    reason: cr.reason,
    refundSummary: {
      paidAmount: booking.paidAmount || 0,
      flightExcludedAmount: cr.flightExcludedAmount || 0,
      refundBasePackageAmount: cr.refundBasePackageAmount || 0,
      deductionPercentApplied: cr.deductionPercentApplied || 0,
      calculatedRefundAmount: cr.calculatedRefundAmount || 0,
      issueAsCoins: Boolean(cr.issueAsCoins),
    },
    requestedByName: `${req.user?.firstName || ''} ${req.user?.lastName || ''}`.trim() || 'Ops Team',
  });

  res.status(200).json({
    status: 'success',
    message: 'OTP verified. Cancellation approval email sent to Admin / Shubham.',
    data: booking.cancellationRequest,
  });
});

