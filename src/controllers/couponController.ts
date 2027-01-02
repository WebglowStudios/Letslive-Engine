import { Request, Response } from 'express';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { AppError } from '../middleware/errorHandler.js';
import Coupon from '../models/Coupon.js';
import User from '../models/User.js';

// @desc    Create a new coupon (Admin direct; Non-admin <= 10% self-approved, > 10% goes to Accounts Approval)
// @route   POST /api/coupons
// @access  Staff+
export const createCoupon = asyncHandler(async (req: Request, res: Response) => {
  const {
    code,
    type,
    value,
    validPackages,
    minOrderValue,
    maxDiscount,
    validFrom,
    validUntil,
    usageLimit,
    isActive,
    autoApply,
    assignedToEmail,
    assignedPersonName,
  } = req.body;

  if (!code || !type || value === undefined || !validFrom || !validUntil) {
    throw new AppError('Please provide all required fields (code, type, value, validFrom, validUntil)', 400);
  }

  const numValue = Number(value);
  if (isNaN(numValue) || numValue <= 0) {
    throw new AppError('Discount value must be greater than zero', 400);
  }

  const existing = await Coupon.findOne({ code: String(code).toUpperCase().trim() });
  if (existing) {
    throw new AppError('A coupon with this code already exists', 400);
  }

  const isAdmin = req.user?.role === 'admin';
  const requiresAccountsApproval =
    !isAdmin && ((type === 'percentage' && numValue > 10) || type === 'fixed');

  let assignedUserDoc = null;
  const normalizedAssignedEmail = assignedToEmail ? String(assignedToEmail).trim().toLowerCase() : '';
  if (normalizedAssignedEmail) {
    assignedUserDoc = await User.findOne({ email: normalizedAssignedEmail }).select('_id firstName lastName email');
  }

  const coupon = await Coupon.create({
    code: String(code).toUpperCase().trim(),
    type,
    value: numValue,
    validPackages: validPackages || [],
    minOrderValue,
    maxDiscount,
    validFrom,
    validUntil: (() => {
      const d = new Date(validUntil);
      if (!isNaN(d.getTime()) && d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0) {
        d.setUTCHours(23, 59, 59, 999);
      }
      return d;
    })(),
    usageLimit,
    autoApply: Boolean(autoApply),
    isActive: requiresAccountsApproval ? false : (isActive !== undefined ? isActive : true),
    approvalStatus: requiresAccountsApproval ? 'pending_approval' : 'approved',
    assignedToUser: assignedUserDoc?._id || undefined,
    assignedToEmail: normalizedAssignedEmail || undefined,
    assignedPersonName:
      (assignedPersonName ? String(assignedPersonName).trim() : '') ||
      (assignedUserDoc ? `${assignedUserDoc.firstName} ${assignedUserDoc.lastName || ''}`.trim() : undefined),
    requestedBy: req.user?._id,
    approvedBy: requiresAccountsApproval ? undefined : req.user?._id,
    approvedAt: requiresAccountsApproval ? undefined : new Date(),
  });

  res.status(201).json({
    status: 'success',
    message: requiresAccountsApproval
      ? 'Discount exceeds 10% self-limit — submitted to Accounts / Admin Approval queue.'
      : 'Discount code created and active.',
    pendingApproval: requiresAccountsApproval,
    data: coupon,
  });
});

// @desc    Get all coupons
// @route   GET /api/coupons
// @access  Staff+
export const getCoupons = asyncHandler(async (_req: Request, res: Response) => {
  const coupons = await Coupon.find()
    .sort('-createdAt')
    .populate('validPackages', 'name slug')
    .populate('assignedToUser', 'firstName lastName email')
    .populate('requestedBy', 'firstName lastName role');

  res.status(200).json({
    status: 'success',
    results: coupons.length,
    data: coupons,
  });
});

// @desc    Get a single coupon
// @route   GET /api/coupons/:id
// @access  Staff+
export const getCoupon = asyncHandler(async (req: Request, res: Response) => {
  const coupon = await Coupon.findById(req.params.id)
    .populate('validPackages', 'name slug')
    .populate('assignedToUser', 'firstName lastName email');
  if (!coupon) throw new AppError('Coupon not found', 404);

  res.status(200).json({
    status: 'success',
    data: coupon,
  });
});

// @desc    Update coupon
// @route   PUT /api/coupons/:id
// @access  Admin
export const updateCoupon = asyncHandler(async (req: Request, res: Response) => {
  if (req.body.code) req.body.code = String(req.body.code).toUpperCase().trim();
  if (req.body.validUntil) {
    const d = new Date(req.body.validUntil);
    if (!isNaN(d.getTime()) && d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0) {
      d.setUTCHours(23, 59, 59, 999);
      req.body.validUntil = d;
    }
  }
  if (req.body.assignedToEmail !== undefined) {
    const cleanEmail = String(req.body.assignedToEmail || '').trim().toLowerCase();
    req.body.assignedToEmail = cleanEmail;
    if (cleanEmail) {
      const assignedUser = await User.findOne({ email: cleanEmail }).select('_id');
      req.body.assignedToUser = assignedUser ? assignedUser._id : null;
    } else {
      req.body.assignedToUser = null;
      if (req.body.assignedPersonName === undefined) req.body.assignedPersonName = '';
    }
  }

  const coupon = await Coupon.findByIdAndUpdate(req.params.id, req.body, {
    new: true,
    runValidators: true,
  }).populate('validPackages', 'name slug');

  if (!coupon) throw new AppError('Coupon not found', 404);

  res.status(200).json({
    status: 'success',
    data: coupon,
  });
});

// @desc    Delete coupon
// @route   DELETE /api/coupons/:id
// @access  Admin
export const deleteCoupon = asyncHandler(async (req: Request, res: Response) => {
  const coupon = await Coupon.findByIdAndDelete(req.params.id);
  if (!coupon) throw new AppError('Coupon not found', 404);

  res.status(204).json({
    status: 'success',
    data: null,
  });
});

// @desc    Validate and calculate discount for a coupon
// @route   POST /api/coupons/validate
// @access  Public / Optional Auth
export const validateCoupon = asyncHandler(async (req: Request, res: Response) => {
  const { code, packageId, totalAmount, customerEmail } = req.body;

  if (!code || !totalAmount) {
    throw new AppError('Please provide coupon code and total amount', 400);
  }

  const coupon = await Coupon.findOne({
    code: String(code).toUpperCase().trim(),
    isActive: true,
    approvalStatus: { $ne: 'pending_approval' },
  });

  if (!coupon || coupon.approvalStatus === 'rejected') {
    throw new AppError('Invalid, inactive, or unapproved coupon code', 400);
  }

  const now = new Date();
  if (now < coupon.validFrom || now > coupon.validUntil) {
    throw new AppError('This coupon is currently expired or not yet active', 400);
  }

  if (coupon.usageLimit && coupon.usedCount >= coupon.usageLimit) {
    throw new AppError('This coupon has reached its usage limit', 400);
  }

  // Particular-person assignment enforcement
  if (coupon.assignedToUser || coupon.assignedToEmail) {
    const reqUserId = req.user?._id ? String(req.user._id) : '';
    const reqEmail = String(req.user?.email || customerEmail || '').trim().toLowerCase();
    const matchesUser = Boolean(coupon.assignedToUser && reqUserId && String(coupon.assignedToUser) === reqUserId);
    const matchesEmail = Boolean(coupon.assignedToEmail && reqEmail && coupon.assignedToEmail.toLowerCase() === reqEmail);
    if (!matchesUser && !matchesEmail) {
      throw new AppError('This coupon code is assigned to a specific customer and cannot be used here', 403);
    }
  }

  if (coupon.minOrderValue && totalAmount < coupon.minOrderValue) {
    throw new AppError(`Minimum order value of ₹${coupon.minOrderValue} is required to use this coupon`, 400);
  }

  if (coupon.validPackages && coupon.validPackages.length > 0) {
    if (!packageId) {
      throw new AppError('This coupon is only valid for specific packages', 400);
    }
    const isValidForPackage = coupon.validPackages.some((id) => id.toString() === packageId.toString());
    if (!isValidForPackage) {
      throw new AppError('This coupon is not valid for this package', 400);
    }
  }

  let discountAmount = 0;
  if (coupon.type === 'percentage') {
    discountAmount = (totalAmount * coupon.value) / 100;
    if (coupon.maxDiscount && discountAmount > coupon.maxDiscount) {
      discountAmount = coupon.maxDiscount;
    }
  } else if (coupon.type === 'fixed') {
    discountAmount = coupon.value;
  }

  if (discountAmount > totalAmount) {
    discountAmount = totalAmount;
  }

  res.status(200).json({
    status: 'success',
    data: {
      code: coupon.code,
      type: coupon.type,
      value: coupon.value,
      autoApply: Boolean(coupon.autoApply),
      discountAmount,
      finalAmount: totalAmount - discountAmount,
      assignedPersonName: coupon.assignedPersonName || undefined,
    },
  });
});

// @desc    Find the best eligible auto-apply coupon for checkout
// @route   POST /api/coupons/auto-apply
// @access  Public / Optional Auth
export const getBestAutoApplyCoupon = asyncHandler(async (req: Request, res: Response) => {
  const { packageId, totalAmount, customerEmail } = req.body as {
    packageId?: string;
    totalAmount?: number;
    customerEmail?: string;
  };

  const numericTotal = Number(totalAmount) || 0;
  if (numericTotal <= 0) {
    res.status(200).json({ status: 'success', data: null });
    return;
  }

  const now = new Date();
  const candidates = await Coupon.find({
    autoApply: true,
    isActive: true,
    approvalStatus: 'approved',
    validFrom: { $lte: now },
    validUntil: { $gte: now },
  }).lean();

  const reqUserId = req.user?._id ? String(req.user._id) : '';
  const reqEmail = String(req.user?.email || customerEmail || '').trim().toLowerCase();

  let best: {
    code: string;
    type: 'percentage' | 'fixed';
    value: number;
    autoApply: boolean;
    discountAmount: number;
    finalAmount: number;
    assignedPersonName?: string;
  } | null = null;

  for (const coupon of candidates) {
    if (coupon.usageLimit && coupon.usedCount >= coupon.usageLimit) continue;
    if (coupon.minOrderValue && numericTotal < coupon.minOrderValue) continue;

    if (coupon.assignedToUser || coupon.assignedToEmail) {
      const matchesUser = Boolean(coupon.assignedToUser && reqUserId && String(coupon.assignedToUser) === reqUserId);
      const matchesEmail = Boolean(coupon.assignedToEmail && reqEmail && coupon.assignedToEmail.toLowerCase() === reqEmail);
      if (!matchesUser && !matchesEmail) continue;
    }

    if (coupon.validPackages && coupon.validPackages.length > 0) {
      if (!packageId || !coupon.validPackages.some((id) => id.toString() === String(packageId))) {
        continue;
      }
    }

    let discountAmount = 0;
    if (coupon.type === 'percentage') {
      discountAmount = (numericTotal * coupon.value) / 100;
      if (coupon.maxDiscount && discountAmount > coupon.maxDiscount) {
        discountAmount = coupon.maxDiscount;
      }
    } else if (coupon.type === 'fixed') {
      discountAmount = coupon.value;
    }
    if (discountAmount > numericTotal) discountAmount = numericTotal;
    if (discountAmount <= 0) continue;

    if (!best || discountAmount > best.discountAmount) {
      best = {
        code: coupon.code,
        type: coupon.type,
        value: coupon.value,
        autoApply: true,
        discountAmount,
        finalAmount: numericTotal - discountAmount,
        assignedPersonName: coupon.assignedPersonName || undefined,
      };
    }
  }

  res.status(200).json({
    status: 'success',
    data: best,
  });
});
