import { Request, Response } from 'express';
import mongoose from 'mongoose';
import slugify from 'slugify';
import Package from '../models/Package.js';
import Destination from '../models/Destination.js';
import Enquiry from '../models/Enquiry.js';
import ApprovalRequest from '../models/ApprovalRequest.js';
import MediaImage from '../models/MediaImage.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { AppError } from '../middleware/errorHandler.js';
import { logActivity } from '../utils/logActivity.js';
import { cascadePackageDateUpdate } from '../utils/dateSync.js';
import { buildGroupBookingSummary } from '../utils/customBookingHelper.js';

// @desc    Get all packages with filtering, search, sort, pagination
// @route   GET /api/packages
export const getPackages = asyncHandler(async (req: Request, res: Response) => {
  const {
    destination,
    category,
    badge,
    search,
    minPrice,
    maxPrice,
    sort,
    page = '1',
    limit = '12',
    admin,
    approvalStatus,
    isActive,
    isFeatured,
    isGroupTour,
  } = req.query;

  const query: Record<string, unknown> = {};

  // For admin dashboard: show all packages (including inactive)
  // For public: only show active, non-custom packages
  if (!admin) {
    query.isActive = true;
    query.isCustom = { $ne: true };
    query.approvalStatus = { $nin: ['pending', 'rejected'] };
  } else {
    // Admin still excludes custom itineraries (they have their own page)
    query.isCustom = { $ne: true };
    if (approvalStatus) query.approvalStatus = approvalStatus;
    if (isActive !== undefined) query.isActive = isActive === 'true';
    if (isFeatured !== undefined) query.isFeatured = isFeatured === 'true';
    if (isGroupTour !== undefined) query.isGroupTour = isGroupTour === 'true';
  }

  if (destination) {
    if (String(destination).match(/^[0-9a-fA-F]{24}$/)) {
      query.destination = destination;
    } else {
      const destDoc = await Destination.findOne({ slug: String(destination) });
      if (destDoc) query.destination = destDoc._id;
    }
  }

  if (category) {
    query.category = category;
  }

  if (badge) {
    query.badge = badge;
  }

  if (search) {
    const searchRegex = new RegExp(search as string, 'i');
    const matchingDests = await Destination.find({
      $or: [{ name: searchRegex }, { region: searchRegex }, { country: searchRegex }]
    }).select('_id');
    const destIds = matchingDests.map((d) => d._id);

    query.$or = [
      { name: searchRegex },
      { description: searchRegex },
      { shortDescription: searchRegex },
      { customDestinationText: searchRegex },
      { category: searchRegex },
      { badge: searchRegex },
      { destination: { $in: destIds } },
    ];
  }

  if (minPrice || maxPrice) {
    query.price = {};
    if (minPrice) (query.price as Record<string, unknown>).$gte = Number(minPrice);
    if (maxPrice) (query.price as Record<string, unknown>).$lte = Number(maxPrice);
  }

  // Sort options
  let sortOption: Record<string, 1 | -1> = { createdAt: -1 };
  if (sort) {
    switch (sort) {
      case 'price':
        sortOption = { price: 1 };
        break;
      case '-price':
        sortOption = { price: -1 };
        break;
      case 'rating':
        sortOption = { rating: 1 };
        break;
      case '-rating':
        sortOption = { rating: -1 };
        break;
      case 'newest':
        sortOption = { createdAt: -1 };
        break;
    }
  }

  const pageNum = parseInt(page as string, 10) || 1;
  const limitNum = parseInt(limit as string, 10) || 12;
  const skip = (pageNum - 1) * limitNum;

  const [packages, total] = await Promise.all([
    Package.find(query)
      .populate('destination', 'name slug')
      .sort(sortOption)
      .skip(skip)
      .limit(limitNum),
    Package.countDocuments(query),
  ]);

  res.status(200).json({
    status: 'success',
    results: packages.length,
    total,
    page: pageNum,
    pages: Math.ceil(total / limitNum),
    data: packages,
  });
});

// @desc    Get featured packages
// @route   GET /api/packages/featured
export const getFeaturedPackages = asyncHandler(async (_req: Request, res: Response) => {
  const packages = await Package.find({ isFeatured: true, isActive: true, isCustom: { $ne: true }, approvalStatus: { $nin: ['pending', 'rejected'] } })
    .populate('destination', 'name slug')
    .limit(8);

  res.status(200).json({
    status: 'success',
    results: packages.length,
    data: packages,
  });
});

// @desc    Get single package by slug or ID
// @route   GET /api/packages/:slug
export const getPackageBySlug = asyncHandler(async (req: Request, res: Response) => {
  const param = req.params.slug as string;

  // Try by slug first, then by _id
  let pkg = await Package.findOne({ slug: param })
    .populate('destination', 'name slug country region whyTravelersLoveUs')
    .populate('createdBy', 'firstName lastName email')
    .populate({
      path: 'enquiryId',
      select: 'assignedTo',
      populate: { path: 'assignedTo', select: 'firstName lastName email' },
    });

  if (!pkg && param.match(/^[0-9a-fA-F]{24}$/)) {
    pkg = await Package.findById(param)
      .populate('destination', 'name slug country region whyTravelersLoveUs')
      .populate('createdBy', 'firstName lastName email')
      .populate({
        path: 'enquiryId',
        select: 'assignedTo',
        populate: { path: 'assignedTo', select: 'firstName lastName email' },
      });
  }

  if (!pkg) {
    throw new AppError('Package not found', 404);
  }

  const allImageUrls = [
    pkg.heroImage,
    ...(pkg.images || []),
    ...(pkg.destinationImages || []),
    ...(pkg.stayImages || []),
    ...(pkg.activityImages || []),
    ...(pkg.itinerary?.flatMap((d: any) => d.images || []) || []),
  ].filter(Boolean) as string[];

  const mediaDocs = await MediaImage.find({ url: { $in: allImageUrls } }).lean();
  const imageMap: Record<string, string> = {};

  if (pkg.imageMap) {
    if (pkg.imageMap instanceof Map) {
      pkg.imageMap.forEach((v: string, k: string) => { imageMap[k] = v; });
    } else if (typeof pkg.imageMap === 'object') {
      Object.assign(imageMap, pkg.imageMap);
    }
  }

  for (const doc of mediaDocs) {
    if (doc.url && doc.name && doc.name.trim()) {
      imageMap[doc.url] = doc.name.trim();
    }
  }

  const pkgObj = pkg.toObject();
  pkgObj.imageMap = imageMap;

  // Resolve handler/preparedBy name from enquiry assignment or creator
  let handlerName = '';
  const enquiryAssigned = (pkgObj.enquiryId as any)?.assignedTo;
  if (enquiryAssigned) {
    handlerName = `${enquiryAssigned.firstName || ''} ${enquiryAssigned.lastName || ''}`.trim() || enquiryAssigned.name || '';
  } else if (pkgObj.createdBy) {
    const creator = pkgObj.createdBy as any;
    handlerName = `${creator.firstName || ''} ${creator.lastName || ''}`.trim() || creator.name || '';
  }
  if (handlerName) {
    pkgObj.preparedBy = handlerName;
  }

  if (pkg.isCustom) {
    (pkgObj as any).groupBookingSummary = await buildGroupBookingSummary(pkg as any);
  }

  res.status(200).json({
    status: 'success',
    data: pkgObj,
  });
});

// @desc    Get packages by destination slug
// @route   GET /api/packages/destination/:destSlug
export const getPackagesByDestination = asyncHandler(async (req: Request, res: Response) => {
  const { category, sort } = req.query;

  const destination = await Destination.findOne({ slug: req.params.destSlug });

  if (!destination) {
    throw new AppError('Destination not found', 404);
  }

  const query: Record<string, unknown> = {
    destination: destination._id,
    isActive: true,
    approvalStatus: { $nin: ['pending', 'rejected'] },
    // Custom itineraries only appear if explicitly enabled
    $or: [
      { isCustom: { $ne: true } },
      { isCustom: true, showOnDestination: true },
    ],
  };

  if (category) {
    query.category = category;
  }

  let sortOption: Record<string, 1 | -1> = { createdAt: -1 };
  if (sort) {
    switch (sort) {
      case 'price':
        sortOption = { price: 1 };
        break;
      case '-price':
        sortOption = { price: -1 };
        break;
      case 'rating':
        sortOption = { rating: 1 };
        break;
      case '-rating':
        sortOption = { rating: -1 };
        break;
    }
  }

  const packages = await Package.find(query)
    .populate('destination', 'name slug')
    .sort(sortOption);

  res.status(200).json({
    status: 'success',
    results: packages.length,
    data: packages,
  });
});

// @desc    Create a package
// @route   POST /api/packages
export const createPackage = asyncHandler(async (req: Request, res: Response) => {
  const canDirectChange = req.user?.role === 'admin' || req.user?.role === 'manager';

  if (!canDirectChange && !req.body.isCustom) {
    await ApprovalRequest.create({
      entityType: 'Package',
      action: 'create',
      payload: req.body,
      requestedBy: req.user?._id,
    });
    return res.status(202).json({
      status: 'success',
      approvalRequired: true,
      message: 'Package creation submitted for approval',
    });
  }

  if (canDirectChange) {
    // Admins/managers can publish directly
    req.body.approvalStatus = req.body.approvalStatus || 'approved';
  } else if (req.body.isCustom) {
    // Custom itineraries created by staff start as pending — admin must approve before going live
    req.body.approvalStatus = 'pending';
    // Never show on destination page until explicitly approved by admin
    req.body.showOnDestination = false;
  }

  if (req.body.isCustom && req.user) {
    req.body.createdBy = req.user._id;
  }
  // Strip empty destination to avoid ObjectId cast error
  if (!req.body.destination) {
    delete req.body.destination;
  }
  const pkg = await Package.create(req.body);

  if (pkg.destination) {
    await Destination.findByIdAndUpdate(pkg.destination, { $inc: { packageCount: 1 } });
  }

  if (pkg.enquiryId) {
    const creatorName = req.user ? `${req.user.firstName} ${req.user.lastName || ''}`.trim() : 'Staff';
    await Enquiry.findByIdAndUpdate(pkg.enquiryId, {
      package: pkg._id,
      packageName: pkg.name,
      $push: {
        timeline: {
          type: 'itinerary_linked',
          title: `Custom itinerary created: ${pkg.name}`,
          description: `Custom proposal created by ${creatorName}${pkg.price ? ` • ₹${pkg.price.toLocaleString('en-IN')}` : ''}`,
          by: req.user?._id,
          byName: creatorName,
          date: new Date(),
          meta: { packageId: pkg._id, slug: pkg.slug, name: pkg.name, price: pkg.price },
        },
      },
    });
  }

  await logActivity({
    req,
    action: 'create',
    entity: 'package',
    entityId: String(pkg._id),
    entityName: pkg.name,
    description: `Created package "${pkg.name}"`,
  });

  res.status(201).json({ status: 'success', data: pkg });
});

// @desc    Update a package
// @route   PUT /api/packages/:id
export const updatePackage = asyncHandler(async (req: Request, res: Response) => {
  const pkgCheck = await Package.findById(req.params.id);
  if (!pkgCheck) {
    throw new AppError('Package not found', 404);
  }

  const canDirectChange = req.user?.role === 'admin' || req.user?.role === 'manager';
  const isLiveApproved = pkgCheck.approvalStatus === 'approved' && pkgCheck.isActive === true;
  const isCustomItinerary = pkgCheck.isCustom || Boolean(pkgCheck.enquiryId);

  // If a non-admin is trying to push a custom itinerary onto the destination page, require approval
  if (!canDirectChange && isCustomItinerary && req.body.showOnDestination === true && !pkgCheck.showOnDestination) {
    await ApprovalRequest.create({
      entityType: 'Package',
      entityId: req.params.id as any,
      action: 'update',
      payload: { showOnDestination: true },
      requestedBy: req.user?._id,
    });
    return res.status(202).json({
      status: 'success',
      approvalRequired: true,
      message: 'Request submitted for admin approval before showing on destination page',
    });
  }

  if (!canDirectChange && isLiveApproved && !isCustomItinerary) {
    await ApprovalRequest.create({
      entityType: 'Package',
      entityId: req.params.id as any,
      action: 'update',
      payload: req.body,
      requestedBy: req.user?._id,
    });
    return res.status(202).json({
      status: 'success',
      approvalRequired: true,
      message: 'Package update submitted for approval',
    });
  }

  // Handle destination and customDestinationText updates
  const updateData = { ...req.body };
  const unsetData: Record<string, any> = {};

  if ('destination' in req.body) {
    if (!req.body.destination) {
      delete updateData.destination;
      unsetData.destination = 1;
    }
  }

  // Handle clearing optional cost & bifurcation fields when left blank or null
  const costFields = [
    'hotelPrice',
    'activityPrice',
    'transferPrice',
    'activityAndTransportPrice',
    'extraMealsPrice',
    'visaPrice',
    'flightPrice',
    'trainPrice',
    'cruisePrice',
    'landCost',
    'originalPrice',
    'discount',
  ];

  for (const field of costFields) {
    if (field in req.body) {
      const val = req.body[field];
      if (val === null || val === undefined || val === '' || (typeof val === 'number' && val <= 0)) {
        delete updateData[field];
        unsetData[field] = 1;
      }
    }
  }

  // If activityAndTransportPrice is being updated, clean legacy separate activityPrice & transferPrice
  if ('activityAndTransportPrice' in req.body) {
    delete updateData.activityPrice;
    delete updateData.transferPrice;
    unsetData.activityPrice = 1;
    unsetData.transferPrice = 1;
  }

  // If custom itinerary name is updated, regenerate slug if name changed
  if (isCustomItinerary && req.body.name && req.body.name.trim() !== pkgCheck.name) {
    const baseSlugFn = ((slugify as any).default || slugify);
    const baseSlug = baseSlugFn(req.body.name.trim(), { lower: true, strict: true }) || 'itinerary';
    const randomSuffix = Math.random().toString(36).slice(2, 7);
    updateData.slug = `${baseSlug}-${Date.now().toString(36)}-${randomSuffix}`;
  }

  const mongoUpdate: Record<string, any> = { $set: updateData };
  if (Object.keys(unsetData).length > 0) {
    mongoUpdate.$unset = unsetData;
  }

  const oldStartDate = pkgCheck.travelDates?.startDate;
  const oldEndDate = pkgCheck.travelDates?.endDate;

  const pkg = await Package.findByIdAndUpdate(req.params.id, mongoUpdate, {
    new: true,
    runValidators: true,
  });

  if (!pkg) {
    throw new AppError('Package not found', 404);
  }

  if (isCustomItinerary && req.body.travelDates) {
    await cascadePackageDateUpdate({
      pkg,
      oldStartDate,
      oldEndDate,
      userId: req.user?._id as any,
    });
  }

  // If this package is linked to an enquiry and name was updated, keep enquiry.packageName in sync
  if (pkg.enquiryId && req.body.name) {
    const enquiryUpdate: Record<string, any> = {
      package: pkg._id,
      packageName: pkg.name,
    };
    if (req.body.customDestinationText) {
      enquiryUpdate.destination = req.body.customDestinationText.trim();
    } else if (req.body.destination) {
      const destDoc = await Destination.findById(req.body.destination).select('name');
      if (destDoc?.name) {
        enquiryUpdate.destination = destDoc.name;
      }
    }
    await Enquiry.findByIdAndUpdate(pkg.enquiryId, enquiryUpdate);
  }

  // Detect approval status change
  const action = req.body.approvalStatus ? 'approve' : 'update';
  const description = req.body.approvalStatus
    ? `Changed package "${pkg.name}" approval to ${req.body.approvalStatus}`
    : `Updated package "${pkg.name}"`;

  await logActivity({
    req,
    action,
    entity: 'package',
    entityId: String(pkg._id),
    entityName: pkg.name,
    description,
    meta: req.body.approvalStatus ? { approvalStatus: req.body.approvalStatus } : undefined,
  });

  res.status(200).json({ status: 'success', data: pkg });
});

// @desc    Delete a package
// @route   DELETE /api/packages/:id
export const deletePackage = asyncHandler(async (req: Request, res: Response) => {
  const pkgCheck = await Package.findById(req.params.id);
  if (!pkgCheck) {
    throw new AppError('Package not found', 404);
  }

  const canDirectChange = req.user?.role === 'admin' || req.user?.role === 'manager';
  const isLiveApproved = pkgCheck.approvalStatus === 'approved' && pkgCheck.isActive === true;

  if (!canDirectChange && isLiveApproved && !pkgCheck.isCustom) {
    await ApprovalRequest.create({
      entityType: 'Package',
      entityId: req.params.id as any,
      action: 'delete',
      payload: {},
      requestedBy: req.user?._id,
    });
    return res.status(202).json({
      status: 'success',
      approvalRequired: true,
      message: 'Package deletion submitted for approval',
    });
  }

  const pkg = await Package.findByIdAndDelete(req.params.id);

  if (!pkg) {
    throw new AppError('Package not found', 404);
  }

  if (pkg.destination) {
    await Destination.findByIdAndUpdate(pkg.destination, { $inc: { packageCount: -1 } });
  }

  await logActivity({
    req,
    action: 'delete',
    entity: 'package',
    entityId: String(pkg._id),
    entityName: pkg.name,
    description: `Deleted package "${pkg.name}"`,
  });

  res.status(204).json({ status: 'success', data: null });
});

// @desc    Delink a custom itinerary from its enquiry
// @route   POST /api/packages/:id/delink
export const delinkPackage = asyncHandler(async (req: Request, res: Response) => {
  const pkg = await Package.findById(req.params.id);
  if (!pkg) {
    throw new AppError('Package not found', 404);
  }

  const enquiryId = pkg.enquiryId;
  if (!enquiryId) {
    return res.status(400).json({ status: 'fail', message: 'Package is not linked to any enquiry' });
  }

  // 1. Remove link from package
  pkg.enquiryId = undefined;
  await pkg.save();

  // 2. Remove link from Enquiry if it points to this package and roll over to remaining latest package
  const enquiry: any = await Enquiry.findById(enquiryId);
  if (enquiry) {
    if (String(enquiry.package) === String(pkg._id)) {
      const nextLatest = await Package.findOne({ enquiryId, _id: { $ne: pkg._id } }).sort({ createdAt: -1 });
      if (nextLatest) {
        enquiry.package = nextLatest._id;
        enquiry.packageName = nextLatest.name;
      } else {
        enquiry.package = undefined;
        enquiry.packageName = undefined;
      }
    }
    const staffName = req.user ? `${req.user.firstName} ${req.user.lastName || ''}`.trim() : 'Staff';
    enquiry.timeline = enquiry.timeline || [];
    enquiry.timeline.push({
      type: 'itinerary_delinked',
      title: `Itinerary delinked: ${pkg.name}`,
      description: `Package unlinked by ${staffName}`,
      by: req.user?._id,
      byName: staffName,
      date: new Date(),
      meta: { packageId: pkg._id, name: pkg.name },
    });
    await enquiry.save();
  }

  res.status(200).json({
    status: 'success',
    message: 'Package successfully delinked from enquiry'
  });
});
