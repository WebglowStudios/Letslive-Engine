import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { AppError } from '../middleware/errorHandler.js';
import CoinLot from '../models/CoinLot.js';
import {
  getAdminCoinsLedger,
  getUserWalletSummary,
  issueCoinsToUser,
  processCoinLotApproval,
  runCoinExpirySweep,
  updateCoinConfig,
} from '../services/coinService.js';

// GET /api/coins/wallet (Customer / Logged-in user)
export const getMyWallet = asyncHandler(async (req: Request, res: Response) => {
  const wallet = await getUserWalletSummary(req.user!._id);
  res.status(200).json({ status: 'success', data: wallet });
});

// GET /api/coins/ledger (Staff / Finance / Admin)
export const getLedger = asyncHandler(async (_req: Request, res: Response) => {
  const ledger = await getAdminCoinsLedger();
  res.status(200).json({ status: 'success', data: ledger });
});

// GET /api/coins/user/:userId (Staff / Admin)
export const getCustomerWallet = asyncHandler(async (req: Request, res: Response) => {
  const userId = String(req.params.userId || '');
  if (!mongoose.Types.ObjectId.isValid(userId)) {
    throw new AppError('Invalid user ID', 400);
  }
  const wallet = await getUserWalletSummary(userId);
  res.status(200).json({ status: 'success', data: wallet });
});

// POST /api/coins/issue (Staff / Admin)
export const issueCoins = asyncHandler(async (req: Request, res: Response) => {
  const {
    userId,
    userEmail,
    userPhone,
    coins,
    type = 'refund_credit',
    reason,
    validityMonths,
    sourceBookingId,
    sourceOperationId,
    bookingRef,
    packageTitle,
    markSourceCancelled,
    idempotencyKey,
  } = req.body;

  const result = await issueCoinsToUser({
    userId,
    userEmail,
    userPhone,
    coins,
    type,
    reason,
    validityMonths: validityMonths === null ? null : (validityMonths ? Number(validityMonths) : undefined),
    sourceBookingId,
    sourceOperationId,
    bookingRef,
    packageTitle,
    markSourceCancelled: Boolean(markSourceCancelled),
    performedBy: {
      _id: req.user!._id as mongoose.Types.ObjectId,
      role: req.user!.role,
      firstName: req.user!.firstName,
      lastName: req.user!.lastName,
    },
    idempotencyKey,
  });

  res.status(201).json({
    status: 'success',
    message: result.pendingApproval
      ? 'Coin credit submitted to Finance Approval queue'
      : 'Let\'s Live Coins credited successfully',
    data: result,
  });
});

// POST /api/coins/approvals/:lotId (Admin / Finance)
export const approveOrRejectCoinLot = asyncHandler(async (req: Request, res: Response) => {
  const lotId = String(req.params.lotId || '');
  const { action } = req.body;
  if (!['approve', 'reject'].includes(action)) {
    throw new AppError('Invalid action. Must be approve or reject.', 400);
  }
  const lot = await processCoinLotApproval({
    lotId,
    action,
    adminUser: {
      _id: req.user!._id as mongoose.Types.ObjectId,
      firstName: req.user!.firstName,
      lastName: req.user!.lastName,
    },
  });
  res.status(200).json({ status: 'success', data: lot });
});

// PUT /api/coins/config (Admin)
export const saveCoinConfig = asyncHandler(async (req: Request, res: Response) => {
  const { defaultValidityMonths, whatsappAlertDaysBefore } = req.body;
  const cfg = await updateCoinConfig({
    defaultValidityMonths: defaultValidityMonths ? Number(defaultValidityMonths) : undefined,
    whatsappAlertDaysBefore: whatsappAlertDaysBefore ? Number(whatsappAlertDaysBefore) : undefined,
    updatedBy: req.user!._id as mongoose.Types.ObjectId,
  });
  res.status(200).json({ status: 'success', data: cfg });
});

// POST /api/coins/lots/:lotId/whatsapp-sent (Staff)
export const markLotWhatsappAlertSent = asyncHandler(async (req: Request, res: Response) => {
  const lotId = String(req.params.lotId || '');
  const updated = await CoinLot.findByIdAndUpdate(
    lotId,
    { $set: { whatsappAlertSent: true, lastAlertSentAt: new Date() } },
    { new: true }
  );
  if (!updated) throw new AppError('Coin lot not found', 404);
  res.status(200).json({ status: 'success', data: updated });
});

// POST /api/coins/sweep-expiry (Admin)
export const triggerExpirySweep = asyncHandler(async (_req: Request, res: Response) => {
  const result = await runCoinExpirySweep();
  res.status(200).json({ status: 'success', data: result });
});
