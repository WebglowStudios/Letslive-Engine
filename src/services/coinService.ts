import crypto from 'crypto';
import mongoose from 'mongoose';
import CoinLot, { CoinLotType, ICoinLot } from '../models/CoinLot.js';
import CoinTransaction from '../models/CoinTransaction.js';
import CoinConfig from '../models/CoinConfig.js';
import User from '../models/User.js';
import Booking from '../models/Booking.js';
import Operation from '../models/Operation.js';
import CustomerPayment from '../models/CustomerPayment.js';
import { AppError } from '../middleware/errorHandler.js';
import { sendEmail } from './emailService.js';

function addMonthsDate(months: number): Date {
  const d = new Date();
  d.setMonth(d.getMonth() + months);
  return d;
}

function makeTxnCode(prefix = 'COIN'): string {
  return `${prefix}-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
}

export async function getCoinConfig() {
  let cfg = await CoinConfig.findOne({ key: 'global' });
  if (!cfg) {
    cfg = await CoinConfig.create({
      key: 'global',
      defaultValidityMonths: 18,
      whatsappAlertDaysBefore: 30,
    });
  }
  return cfg;
}

export async function updateCoinConfig(params: {
  defaultValidityMonths?: number;
  whatsappAlertDaysBefore?: number;
  updatedBy?: mongoose.Types.ObjectId;
}) {
  const update: Record<string, any> = {};
  if (params.defaultValidityMonths && [12, 18, 24].includes(params.defaultValidityMonths)) {
    update.defaultValidityMonths = params.defaultValidityMonths;
  }
  if (params.whatsappAlertDaysBefore && [7, 15, 30].includes(params.whatsappAlertDaysBefore)) {
    update.whatsappAlertDaysBefore = params.whatsappAlertDaysBefore;
  }
  if (params.updatedBy) update.updatedBy = params.updatedBy;

  return CoinConfig.findOneAndUpdate(
    { key: 'global' },
    { $set: update, $setOnInsert: { key: 'global' } },
    { upsert: true, new: true }
  );
}

/**
 * Computes active non-expired balance for a user directly from active FIFO lots.
 */
export async function computeActiveBalance(userId: mongoose.Types.ObjectId | string): Promise<number> {
  const now = new Date();
  const lots = await CoinLot.find({
    user: userId,
    status: 'active',
    financeStatus: 'approved',
    remainingCoins: { $gt: 0 },
    $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
  })
    .select('remainingCoins')
    .lean();

  return lots.reduce((sum, lot) => sum + (Number(lot.remainingCoins) || 0), 0);
}

/**
 * Expires any overdue active CoinLots for a user (or globally if userId is omitted)
 * and logs immutable expiry_debit ledger entries idempotently.
 */
export async function expireDueCoinLots(userId?: mongoose.Types.ObjectId | string): Promise<{ expiredCount: number; expiredCoins: number }> {
  const now = new Date();
  const filter: Record<string, any> = {
    status: 'active',
    financeStatus: 'approved',
    remainingCoins: { $gt: 0 },
    expiresAt: { $ne: null, $lte: now },
  };
  if (userId) filter.user = userId;

  const dueLots = await CoinLot.find(filter).sort({ expiresAt: 1 });
  let expiredCount = 0;
  let expiredCoins = 0;

  for (const lot of dueLots) {
    const claimed = await CoinLot.findOneAndUpdate(
      { _id: lot._id, status: 'active', remainingCoins: { $gt: 0 } },
      { $set: { status: 'expired', remainingCoins: 0 } },
      { new: false }
    );
    if (!claimed || claimed.remainingCoins <= 0) continue;

    const forfeited = claimed.remainingCoins;
    const balanceAfter = await computeActiveBalance(claimed.user);
    const idemKey = `expire:${String(claimed._id)}`;

    await CoinTransaction.findOneAndUpdate(
      { idempotencyKey: idemKey },
      {
        $setOnInsert: {
          transactionId: makeTxnCode('CEXP'),
          user: claimed.user,
          lot: claimed._id,
          lotAllocations: [{ lot: claimed._id, coins: forfeited, expiresAt: claimed.expiresAt }],
          direction: 'debit',
          type: 'expiry_debit',
          coins: -forfeited,
          rupeeValue: forfeited,
          balanceAfter,
          cashRetainedDelta: 0,
          pgFeeSavedDelta: 0,
          booking: claimed.sourceBooking,
          operation: claimed.sourceOperation,
          bookingRef: claimed.bookingRef || '',
          packageTitle: claimed.packageTitle || '',
          reason: `Expired after ${claimed.validityMonths || 18} months validity (${claimed.bookingRef || 'Wallet Lot'})`,
          status: 'completed',
          idempotencyKey: idemKey,
        },
      },
      { upsert: true, new: true }
    );

    expiredCount += 1;
    expiredCoins += forfeited;
  }

  return { expiredCount, expiredCoins };
}

/**
 * Sends WhatsApp webhook notification if env.WHATSAPP_EXPIRY_WEBHOOK_URL is configured,
 * and returns a clean pre-filled wa.me link for admin 1-click messaging.
 */
export function buildExpiryAlertMessage(params: {
  userName: string;
  expiringCoins: number;
  expiresAt: Date;
  daysLeft: number;
}): string {
  const expStr = params.expiresAt.toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
  return `Hi ${params.userName || 'Traveller'}, your ₹${params.expiringCoins.toLocaleString('en-IN')} Let's Live Coins credit expires on ${expStr} (${params.daysLeft} day${params.daysLeft === 1 ? '' : 's'} left). Rebook your next trip on letslivetours.com to apply your coins instantly at checkout!`;
}

export async function dispatchCoinEmailAlert(params: {
  to: string;
  userName: string;
  subject: string;
  headline: string;
  bodyHtml: string;
}) {
  if (!params.to) return;
  const html = `
    <div style="font-family: 'Helvetica Neue', Arial, sans-serif; max-width: 600px; margin: 0 auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden;">
      <div style="background: linear-gradient(135deg, #004d5e 0%, #00aecc 100%); padding: 24px 28px; color: #ffffff;">
        <p style="margin: 0; font-size: 11px; letter-spacing: 2px; text-transform: uppercase; opacity: 0.85;">Let's Live Coins Wallet</p>
        <h2 style="margin: 6px 0 0; font-size: 20px;">${params.headline}</h2>
      </div>
      <div style="padding: 24px 28px; color: #1e293b; font-size: 14px; line-height: 1.6;">
        ${params.bodyHtml}
        <div style="margin-top: 24px;">
          <a href="${process.env.FRONTEND_URL || 'https://www.letslivetours.com'}/dashboard/wallet" style="display: inline-block; padding: 12px 24px; background: #00aecc; color: #ffffff; font-weight: 700; text-decoration: none; border-radius: 8px;">View My Coins Wallet</a>
        </div>
      </div>
      <div style="padding: 14px 28px; background: #f8fafc; color: #64748b; font-size: 12px; border-top: 1px solid #e2e8f0;">
        1 Let's Live Coin = ₹1 · Need help? Call +91 77700 88299 or reply to this email.
      </div>
    </div>
  `;
  await sendEmail({ to: params.to, subject: params.subject, html }).catch((err) =>
    console.error('[Coins Email] Failed:', err)
  );
}

/**
 * Resolves a customer User either by explicit userId or email/phone lookup.
 * Allows Refund-to-Coins even for Operations/Micro-Bookings created for guests with an account email/phone.
 */
export async function resolveCoinTargetUser(input: {
  userId?: string;
  email?: string;
  phone?: string;
}) {
  if (input.userId && mongoose.Types.ObjectId.isValid(input.userId)) {
    const byId = await User.findById(input.userId).select('firstName lastName email phone role');
    if (byId) return byId;
  }
  if (input.email && input.email.trim()) {
    const byEmail = await User.findOne({ email: input.email.trim().toLowerCase() }).select('firstName lastName email phone role');
    if (byEmail) return byEmail;
  }
  if (input.phone && input.phone.trim()) {
    const digits = input.phone.replace(/\D/g, '').slice(-10);
    if (digits.length >= 10) {
      const byPhone = await User.findOne({ phone: { $regex: `${digits}$` } }).select('firstName lastName email phone role');
      if (byPhone) return byPhone;
    }
  }
  return null;
}

/**
 * Applies optional cancellation/refunded-to-coins update on the source Booking and/or Operation.
 */
async function syncSourceCancellationToCoins(params: {
  sourceBookingId?: mongoose.Types.ObjectId | string;
  sourceOperationId?: mongoose.Types.ObjectId | string;
  coins: number;
  reason: string;
}) {
  if (params.sourceBookingId) {
    await Booking.findByIdAndUpdate(params.sourceBookingId, {
      $set: {
        bookingStatus: 'cancelled',
        paymentStatus: 'refunded',
        cancellationReason: `Refunded via ${params.coins.toLocaleString('en-IN')} Let's Live Coins: ${params.reason}`,
        cancelledAt: new Date(),
      },
    }).catch((err) => console.error('[Coins] Failed updating source Booking:', err));
    await CustomerPayment.updateMany(
      { booking: params.sourceBookingId, status: { $in: ['upcoming', 'overdue'] } },
      { $set: { status: 'cancelled' } }
    ).catch((err) => console.error('[Coins] Failed cancelling Booking installments:', err));
  }
  if (params.sourceOperationId) {
    await Operation.findByIdAndUpdate(params.sourceOperationId, {
      $set: { status: 'cancelled' },
    }).catch((err) => console.error('[Coins] Failed updating source Operation:', err));
    await CustomerPayment.updateMany(
      { operation: params.sourceOperationId, status: { $in: ['upcoming', 'overdue'] } },
      { $set: { status: 'cancelled' } }
    ).catch((err) => console.error('[Coins] Failed cancelling Operation installments:', err));
  }
}

export interface IssueCoinsInput {
  userId?: string;
  userEmail?: string;
  userPhone?: string;
  coins: number;
  type: CoinLotType;
  reason: string;
  validityMonths?: number | null;
  sourceBookingId?: string;
  sourceOperationId?: string;
  bookingRef?: string;
  packageTitle?: string;
  markSourceCancelled?: boolean;
  performedBy: { _id: mongoose.Types.ObjectId; role: string; firstName?: string; lastName?: string };
  idempotencyKey?: string;
}

export async function issueCoinsToUser(input: IssueCoinsInput) {
  const coins = Math.round(Number(input.coins) || 0);
  if (coins <= 0) {
    throw new AppError('Coin amount must be greater than zero', 400);
  }
  if (!input.reason || !input.reason.trim()) {
    throw new AppError('A reason is required when issuing Let\'s Live Coins', 400);
  }

  const targetUser = await resolveCoinTargetUser({
    userId: input.userId,
    email: input.userEmail,
    phone: input.userPhone,
  });

  if (!targetUser) {
    throw new AppError('Customer account not found. Please ensure the customer has a registered LetsLive account.', 404);
  }

  if (input.idempotencyKey) {
    const existingLot = await CoinLot.findOne({ idempotencyKey: input.idempotencyKey });
    if (existingLot) {
      const wallet = await getUserWalletSummary(targetUser._id);
      return { lot: existingLot, pendingApproval: existingLot.financeStatus === 'pending_approval', wallet };
    }
  }

  const cfg = await getCoinConfig();
  let validityMonths: number | null = cfg.defaultValidityMonths;
  if (input.validityMonths === null) {
    validityMonths = null;
  } else if (input.validityMonths !== undefined) {
    const parsedValidity = Math.round(Number(input.validityMonths));
    if (isNaN(parsedValidity) || parsedValidity < 1 || parsedValidity > 120) {
      throw new AppError('Validity months must be between 1 and 120 months', 400);
    }
    validityMonths = parsedValidity;
  }
  const expiresAt = validityMonths ? addMonthsDate(validityMonths) : null;

  // Role check (Decision A3): Admin credits immediately; non-admin staff routes to Finance Approval queue
  const isDirectAdmin = input.performedBy.role === 'admin';
  const lotStatus = isDirectAdmin ? 'active' : 'pending_approval';
  const financeStatus = isDirectAdmin ? 'approved' : 'pending_approval';
  const cashRetainedAmount = input.type === 'refund_credit' ? coins : 0;

  const lot = await CoinLot.create({
    user: targetUser._id,
    initialCoins: coins,
    remainingCoins: coins,
    rupeeValue: coins,
    type: input.type,
    sourceBooking: input.sourceBookingId || undefined,
    sourceOperation: input.sourceOperationId || undefined,
    bookingRef: input.bookingRef || '',
    packageTitle: input.packageTitle || '',
    reason: input.reason.trim(),
    validityMonths,
    expiresAt,
    status: lotStatus,
    financeStatus,
    markSourceCancelled: Boolean(input.markSourceCancelled),
    cashRetainedAmount,
    issuedBy: input.performedBy._id,
    approvedBy: isDirectAdmin ? input.performedBy._id : undefined,
    idempotencyKey: input.idempotencyKey || undefined,
  });

  const activeBal = await computeActiveBalance(targetUser._id);
  const tx = await CoinTransaction.create({
    transactionId: makeTxnCode('COIN'),
    user: targetUser._id,
    lot: lot._id,
    lotAllocations: [{ lot: lot._id, coins, expiresAt }],
    direction: 'credit',
    type: input.type,
    coins,
    rupeeValue: coins,
    balanceAfter: activeBal,
    cashRetainedDelta: cashRetainedAmount,
    pgFeeSavedDelta: 0,
    targetType: input.sourceBookingId ? 'booking' : (input.sourceOperationId ? 'operation' : undefined),
    booking: input.sourceBookingId || undefined,
    operation: input.sourceOperationId || undefined,
    bookingRef: input.bookingRef || '',
    packageTitle: input.packageTitle || '',
    reason: input.reason.trim(),
    performedBy: input.performedBy._id,
    status: isDirectAdmin ? 'completed' : 'pending_approval',
    idempotencyKey: input.idempotencyKey ? `tx:${input.idempotencyKey}` : undefined,
  });

  if (isDirectAdmin && input.markSourceCancelled) {
    await syncSourceCancellationToCoins({
      sourceBookingId: input.sourceBookingId,
      sourceOperationId: input.sourceOperationId,
      coins,
      reason: input.reason.trim(),
    });
  }

  if (isDirectAdmin && targetUser.email) {
    const expLabel = expiresAt
      ? new Date(expiresAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })
      : 'No Expiry';
    await dispatchCoinEmailAlert({
      to: targetUser.email,
      userName: targetUser.firstName || 'Traveller',
      subject: `₹${coins.toLocaleString('en-IN')} Let's Live Coins Credited to Your Wallet`,
      headline: `₹${coins.toLocaleString('en-IN')} Let's Live Coins Credited!`,
      bodyHtml: `
        <p>Hi ${targetUser.firstName || 'Traveller'},</p>
        <p>We have credited <strong>${coins.toLocaleString('en-IN')} Let's Live Coins (₹${coins.toLocaleString('en-IN')})</strong> to your wallet.</p>
        <p><strong>Reason:</strong> ${input.reason.trim()}</p>
        ${input.bookingRef ? `<p><strong>Booking Ref:</strong> ${input.bookingRef}</p>` : ''}
        <p><strong>Valid Until:</strong> ${expLabel}</p>
        <p>You can apply these coins at checkout for split-payment or 100% coin payment on any upcoming package or micro-booking.</p>
      `,
    });
  }

  const wallet = await getUserWalletSummary(targetUser._id);
  return { lot, transaction: tx, pendingApproval: !isDirectAdmin, wallet };
}

/**
 * Finance Queue Approval / Rejection for staff-initiated Coin Credits.
 */
export async function processCoinLotApproval(params: {
  lotId: string;
  action: 'approve' | 'reject';
  adminUser: { _id: mongoose.Types.ObjectId; firstName?: string; lastName?: string };
}) {
  const lot = await CoinLot.findById(params.lotId);
  if (!lot) throw new AppError('Coin credit request not found', 404);
  if (lot.financeStatus !== 'pending_approval') {
    throw new AppError('This coin credit request has already been processed', 400);
  }

  if (params.action === 'approve') {
    lot.financeStatus = 'approved';
    lot.status = 'active';
    lot.approvedBy = params.adminUser._id;
    await lot.save();

    const activeBal = await computeActiveBalance(lot.user);
    await CoinTransaction.updateMany(
      { lot: lot._id, status: 'pending_approval' },
      { $set: { status: 'completed', balanceAfter: activeBal } }
    );

    if (lot.markSourceCancelled) {
      await syncSourceCancellationToCoins({
        sourceBookingId: lot.sourceBooking,
        sourceOperationId: lot.sourceOperation,
        coins: lot.initialCoins,
        reason: lot.reason,
      });
    }

    const targetUser = await User.findById(lot.user).select('email firstName');
    if (targetUser?.email) {
      const expLabel = lot.expiresAt
        ? new Date(lot.expiresAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })
        : 'No Expiry';
      await dispatchCoinEmailAlert({
        to: targetUser.email,
        userName: targetUser.firstName || 'Traveller',
        subject: `₹${lot.initialCoins.toLocaleString('en-IN')} Let's Live Coins Approved & Active`,
        headline: `Your Let's Live Coins Are Ready!`,
        bodyHtml: `
          <p>Hi ${targetUser.firstName || 'Traveller'},</p>
          <p>Finance has approved your credit of <strong>${lot.initialCoins.toLocaleString('en-IN')} Let's Live Coins (₹${lot.initialCoins.toLocaleString('en-IN')})</strong>.</p>
          <p><strong>Valid Until:</strong> ${expLabel}</p>
        `,
      });
    }
  } else {
    lot.financeStatus = 'rejected';
    lot.status = 'rejected';
    lot.remainingCoins = 0;
    lot.approvedBy = params.adminUser._id;
    await lot.save();

    await CoinTransaction.updateMany(
      { lot: lot._id, status: 'pending_approval' },
      { $set: { status: 'rejected' } }
    );
  }

  return lot;
}

export interface RedeemCoinsInput {
  userId: mongoose.Types.ObjectId | string;
  requestedCoins: number;
  targetType: 'booking' | 'operation' | 'customer_payment';
  bookingId?: mongoose.Types.ObjectId | string;
  operationId?: mongoose.Types.ObjectId | string;
  customerPaymentId?: mongoose.Types.ObjectId | string;
  bookingRef?: string;
  packageTitle?: string;
  gatewayOrderId?: string;
  gatewayPaymentId?: string;
  checkoutKind: 'checkout_split' | 'checkout_full';
  reason: string;
  performedById?: mongoose.Types.ObjectId | string;
  idempotencyKey: string;
}

/**
 * Atomically & idempotently debits active FIFO CoinLots (earliest expiry first).
 * Never throws away already-captured Razorpay cash on minor concurrent wallet shifts:
 * returns actual redeemedCoins (<= requestedCoins) so callers can verify exact split math.
 */
export async function redeemCoinsAtomically(input: RedeemCoinsInput): Promise<{
  alreadyProcessed: boolean;
  redeemedCoins: number;
  transaction: any;
  balanceAfter: number;
}> {
  const existing = await CoinTransaction.findOne({ idempotencyKey: input.idempotencyKey });
  if (existing) {
    return {
      alreadyProcessed: true,
      redeemedCoins: existing.status === 'completed' ? existing.rupeeValue : 0,
      transaction: existing,
      balanceAfter: existing.balanceAfter,
    };
  }

  const target = Math.max(0, Math.round(Number(input.requestedCoins) || 0));
  if (target <= 0) {
    const balanceAfter = await computeActiveBalance(input.userId);
    return { alreadyProcessed: false, redeemedCoins: 0, transaction: null, balanceAfter };
  }

  // Acquire unique idempotency lock in MongoDB BEFORE mutating any CoinLot balances
  const lockTxnCode = makeTxnCode('CBUY');
  let lockTx: any;
  try {
    lockTx = await CoinTransaction.create({
      transactionId: lockTxnCode,
      user: input.userId,
      lotAllocations: [],
      direction: 'debit',
      type: input.checkoutKind,
      coins: 0,
      rupeeValue: 0,
      balanceAfter: 0,
      cashRetainedDelta: 0,
      pgFeeSavedDelta: 0,
      targetType: input.targetType,
      booking: input.bookingId || undefined,
      operation: input.operationId || undefined,
      customerPayment: input.customerPaymentId || undefined,
      bookingRef: input.bookingRef || '',
      packageTitle: input.packageTitle || '',
      gatewayOrderId: input.gatewayOrderId || '',
      gatewayPaymentId: input.gatewayPaymentId || '',
      reason: input.reason,
      performedBy: input.performedById || input.userId,
      status: 'pending_approval',
      idempotencyKey: input.idempotencyKey,
    });
  } catch (err: any) {
    if (err?.code === 11000) {
      const winner = await CoinTransaction.findOne({ idempotencyKey: input.idempotencyKey });
      return {
        alreadyProcessed: true,
        redeemedCoins: winner?.status === 'completed' ? (winner.rupeeValue || 0) : 0,
        transaction: winner,
        balanceAfter: winner?.balanceAfter ?? (await computeActiveBalance(input.userId)),
      };
    }
    throw err;
  }

  let remainingToDeduct = target;
  let deductedTotal = 0;
  const allocations: { lot: mongoose.Types.ObjectId; coins: number; expiresAt?: Date | null }[] = [];
  const appliedLotRollbacks: { lotId: mongoose.Types.ObjectId; coins: number; prevStatus: string }[] = [];

  try {
    // Ensure overdue coins cannot be spent
    await expireDueCoinLots(input.userId);

    const now = new Date();
    const activeLots = await CoinLot.find({
      user: input.userId,
      status: 'active',
      financeStatus: 'approved',
      remainingCoins: { $gt: 0 },
      $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
    }).sort({ expiresAt: 1, createdAt: 1 });

    // Put non-expiring lots (expiresAt: null) AFTER expiring lots so expiring coins are spent first (FIFO)
    const sortedLots: ICoinLot[] = [
      ...activeLots.filter((l) => l.expiresAt != null),
      ...activeLots.filter((l) => l.expiresAt == null),
    ];

    for (const lot of sortedLots) {
      if (remainingToDeduct <= 0) break;

      for (let attempt = 0; attempt < 3; attempt++) {
        const fresh = await CoinLot.findOne({
          _id: lot._id,
          status: 'active',
          financeStatus: 'approved',
          remainingCoins: { $gt: 0 },
        }).lean();
        if (!fresh || fresh.remainingCoins <= 0) break;

        const deduct = Math.min(fresh.remainingCoins, remainingToDeduct);
        const nextRemaining = fresh.remainingCoins - deduct;
        const updated = await CoinLot.findOneAndUpdate(
          {
            _id: fresh._id,
            status: 'active',
            remainingCoins: fresh.remainingCoins,
          },
          {
            $set: {
              remainingCoins: nextRemaining,
              status: nextRemaining <= 0 ? 'depleted' : 'active',
            },
          },
          { new: true }
        );

        if (updated) {
          deductedTotal += deduct;
          remainingToDeduct -= deduct;
          appliedLotRollbacks.push({
            lotId: updated._id as mongoose.Types.ObjectId,
            coins: deduct,
            prevStatus: fresh.status,
          });
          allocations.push({
            lot: updated._id as mongoose.Types.ObjectId,
            coins: deduct,
            expiresAt: updated.expiresAt ?? null,
          });
          break;
        }
      }
    }

    const balanceAfter = await computeActiveBalance(input.userId);
    if (deductedTotal <= 0) {
      await CoinTransaction.deleteOne({ _id: lockTx._id }).catch(() => {});
      return { alreadyProcessed: false, redeemedCoins: 0, transaction: null, balanceAfter };
    }

    const tx = await CoinTransaction.findByIdAndUpdate(
      lockTx._id,
      {
        $set: {
          lotAllocations: allocations,
          coins: -deductedTotal,
          rupeeValue: deductedTotal,
          balanceAfter,
          pgFeeSavedDelta: Math.round(deductedTotal * 0.02),
          status: 'completed',
        },
      },
      { new: true }
    );

    return {
      alreadyProcessed: false,
      redeemedCoins: deductedTotal,
      transaction: tx,
      balanceAfter,
    };
  } catch (err) {
    for (const rb of appliedLotRollbacks) {
      await CoinLot.updateOne(
        { _id: rb.lotId },
        { $inc: { remainingCoins: rb.coins }, $set: { status: rb.prevStatus } }
      ).catch(() => {});
    }
    await CoinTransaction.deleteOne({ _id: lockTx._id, status: 'pending_approval', coins: 0 }).catch(() => {});
    throw err;
  }
}

/**
 * Customer-facing Wallet Dashboard summary.
 */
export async function getUserWalletSummary(userId: mongoose.Types.ObjectId | string) {
  await expireDueCoinLots(userId);
  const cfg = await getCoinConfig();
  const alertWindowDays = cfg.whatsappAlertDaysBefore || 30;
  const now = new Date();
  const soonCutoff = new Date(now.getTime() + alertWindowDays * 24 * 60 * 60 * 1000);
  const userObjId = typeof userId === 'string' ? new mongoose.Types.ObjectId(userId) : userId;

  const [lots, transactions, pendingLots, lifetimeTotals] = await Promise.all([
    CoinLot.find({
      user: userId,
      status: 'active',
      financeStatus: 'approved',
      remainingCoins: { $gt: 0 },
    })
      .sort({ expiresAt: 1, createdAt: 1 })
      .lean(),
    CoinTransaction.find({ user: userId })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean(),
    CoinLot.find({
      user: userId,
      financeStatus: 'pending_approval',
    })
      .sort({ createdAt: -1 })
      .lean(),
    CoinTransaction.aggregate([
      { $match: { user: userObjId, status: 'completed' } },
      {
        $group: {
          _id: null,
          totalEarned: {
            $sum: {
              $cond: [{ $eq: ['$direction', 'credit'] }, { $ifNull: ['$rupeeValue', 0] }, 0],
            },
          },
          totalRedeemed: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ['$direction', 'debit'] },
                    { $in: ['$type', ['checkout_split', 'checkout_full']] },
                  ],
                },
                { $ifNull: ['$rupeeValue', 0] },
                0,
              ],
            },
          },
        },
      },
    ]),
  ]);

  let balance = 0;
  let expiringSoonCoins = 0;
  let nextExpiryDate: Date | null = null;

  for (const lot of lots) {
    const rem = Number(lot.remainingCoins) || 0;
    balance += rem;
    if (lot.expiresAt) {
      const exp = new Date(lot.expiresAt);
      if (!nextExpiryDate || exp < nextExpiryDate) nextExpiryDate = exp;
      if (exp <= soonCutoff) expiringSoonCoins += rem;
    }
  }

  const totalEarned = lifetimeTotals[0]?.totalEarned || 0;
  const totalRedeemed = lifetimeTotals[0]?.totalRedeemed || 0;

  return {
    balance,
    rupeeValue: balance,
    totalEarned,
    totalRedeemed,
    expiringSoonCoins,
    nextExpiryDate,
    alertWindowDays,
    activeLots: lots,
    pendingLots,
    transactions,
  };
}

/**
 * Admin Wallet Ledger & Expiring Queue.
 */
export async function getAdminCoinsLedger() {
  await expireDueCoinLots();
  const cfg = await getCoinConfig();
  const alertWindowDays = cfg.whatsappAlertDaysBefore || 30;
  const now = new Date();
  const soonCutoff = new Date(now.getTime() + alertWindowDays * 24 * 60 * 60 * 1000);

  const [allLots, transactions, usersWithActivity] = await Promise.all([
    CoinLot.find()
      .populate('user', 'firstName lastName email phone')
      .populate('issuedBy', 'firstName lastName')
      .populate('approvedBy', 'firstName lastName')
      .sort({ createdAt: -1 })
      .lean(),
    CoinTransaction.find()
      .populate('user', 'firstName lastName email phone')
      .populate('performedBy', 'firstName lastName')
      .sort({ createdAt: -1 })
      .limit(200)
      .lean(),
    User.find({ role: { $in: ['user', 'guest'] } })
      .select('firstName lastName email phone')
      .sort({ createdAt: -1 })
      .limit(300)
      .lean(),
  ]);

  let totalIssued = 0;
  let totalCashRetained = 0;
  let circulatingLiability = 0;
  let totalExpired = 0;
  let expiringSoonCoins = 0;

  const perUserMap = new Map<
    string,
    {
      userId: string;
      userName: string;
      userEmail: string;
      userPhone: string;
      balance: number;
      totalCredited: number;
      totalRedeemed: number;
      pendingApprovalCoins: number;
      nextExpiryAt: Date | null;
      expiringSoonCoins: number;
    }
  >();

  for (const u of usersWithActivity as any[]) {
    const uid = String(u._id);
    perUserMap.set(uid, {
      userId: uid,
      userName: `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.email,
      userEmail: u.email,
      userPhone: u.phone || '',
      balance: 0,
      totalCredited: 0,
      totalRedeemed: 0,
      pendingApprovalCoins: 0,
      nextExpiryAt: null,
      expiringSoonCoins: 0,
    });
  }

  const expiringLots: any[] = [];
  const pendingApprovalLots: any[] = [];

  for (const lot of allLots as any[]) {
    const u = lot.user;
    const uid = String(u?._id || lot.user);
    if (!perUserMap.has(uid)) {
      perUserMap.set(uid, {
        userId: uid,
        userName: u ? `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.email : 'Unknown User',
        userEmail: u?.email || '',
        userPhone: u?.phone || '',
        balance: 0,
        totalCredited: 0,
        totalRedeemed: 0,
        pendingApprovalCoins: 0,
        nextExpiryAt: null,
        expiringSoonCoins: 0,
      });
    }
    const walletRow = perUserMap.get(uid)!;

    if (lot.financeStatus === 'pending_approval') {
      walletRow.pendingApprovalCoins += Number(lot.initialCoins) || 0;
      pendingApprovalLots.push(lot);
      continue;
    }
    if (lot.financeStatus === 'rejected') continue;

    totalIssued += Number(lot.initialCoins) || 0;
    totalCashRetained += Number(lot.cashRetainedAmount) || 0;
    walletRow.totalCredited += Number(lot.initialCoins) || 0;

    if (lot.status === 'expired') {
      // original expired balance was initial minus already-spent (captured in expiry txn)
      totalExpired += 0;
    }

    if (lot.status === 'active' && (lot.remainingCoins || 0) > 0) {
      const rem = Number(lot.remainingCoins) || 0;
      circulatingLiability += rem;
      walletRow.balance += rem;
      if (lot.expiresAt) {
        const exp = new Date(lot.expiresAt);
        if (!walletRow.nextExpiryAt || exp < walletRow.nextExpiryAt) {
          walletRow.nextExpiryAt = exp;
        }
        if (exp <= soonCutoff) {
          expiringSoonCoins += rem;
          walletRow.expiringSoonCoins += rem;
          const daysLeft = Math.max(0, Math.ceil((exp.getTime() - now.getTime()) / (24 * 60 * 60 * 1000)));
          expiringLots.push({
            ...lot,
            daysLeft,
            suggestedWhatsappMessage: buildExpiryAlertMessage({
              userName: walletRow.userName,
              expiringCoins: rem,
              expiresAt: exp,
              daysLeft,
            }),
          });
        }
      }
    }
  }

  // Aggregate totals across ALL completed transactions (not truncated to the 200 latest display rows)
  const [globalAgg, perUserRedeemedAgg] = await Promise.all([
    CoinTransaction.aggregate([
      { $match: { status: 'completed' } },
      {
        $group: {
          _id: null,
          totalRedeemed: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ['$direction', 'debit'] },
                    { $in: ['$type', ['checkout_split', 'checkout_full']] },
                  ],
                },
                { $ifNull: ['$rupeeValue', 0] },
                0,
              ],
            },
          },
          totalPgFeesSaved: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ['$direction', 'debit'] },
                    { $in: ['$type', ['checkout_split', 'checkout_full']] },
                  ],
                },
                { $ifNull: ['$pgFeeSavedDelta', 0] },
                0,
              ],
            },
          },
          totalExpiredTx: {
            $sum: {
              $cond: [{ $eq: ['$type', 'expiry_debit'] }, { $ifNull: ['$rupeeValue', 0] }, 0],
            },
          },
        },
      },
    ]),
    CoinTransaction.aggregate([
      {
        $match: {
          status: 'completed',
          direction: 'debit',
          type: { $in: ['checkout_split', 'checkout_full'] },
        },
      },
      {
        $group: {
          _id: '$user',
          redeemed: { $sum: { $ifNull: ['$rupeeValue', 0] } },
        },
      },
    ]),
  ]);

  const totalRedeemed = Number(globalAgg[0]?.totalRedeemed) || 0;
  const totalPgFeesSaved = Number(globalAgg[0]?.totalPgFeesSaved) || 0;
  totalExpired += Number(globalAgg[0]?.totalExpiredTx) || 0;

  for (const row of perUserRedeemedAgg) {
    const uid = String(row._id);
    const walletRow = perUserMap.get(uid);
    if (walletRow) walletRow.totalRedeemed = Number(row.redeemed) || 0;
  }

  const customerWallets = Array.from(perUserMap.values()).sort(
    (a, b) => b.balance - a.balance || b.totalCredited - a.totalCredited
  );

  return {
    config: cfg,
    metrics: {
      totalIssued,
      totalRedeemed,
      totalExpired,
      circulatingLiability,
      totalCashRetained,
      totalPgFeesSaved,
      expiringSoonCoins,
      activeWalletHolders: customerWallets.filter((w) => w.balance > 0).length,
      pendingApprovalsCount: pendingApprovalLots.length,
    },
    customerWallets,
    expiringLots: expiringLots.sort((a, b) => a.daysLeft - b.daysLeft),
    pendingApprovalLots,
    transactions,
  };
}

/**
 * Daily cron & manual expiry sweep:
 *  1) Expires past-due CoinLots
 *  2) Dispatches automated Email + optional WhatsApp webhook alerts for lots inside lead window
 */
export async function runCoinExpirySweep(): Promise<{
  expiredCount: number;
  expiredCoins: number;
  alertsSent: number;
}> {
  const { expiredCount, expiredCoins } = await expireDueCoinLots();
  const cfg = await getCoinConfig();
  const leadDays = cfg.whatsappAlertDaysBefore || 30;
  const now = new Date();
  const windowEnd = new Date(now.getTime() + leadDays * 24 * 60 * 60 * 1000);

  const soonLots = await CoinLot.find({
    status: 'active',
    financeStatus: 'approved',
    remainingCoins: { $gt: 0 },
    expiresAt: { $ne: null, $gt: now, $lte: windowEnd },
    expiryAlertsSent: { $ne: leadDays },
  }).populate('user', 'firstName lastName email phone');

  let alertsSent = 0;
  const webhookUrl = process.env.WHATSAPP_EXPIRY_WEBHOOK_URL || '';

  for (const lot of soonLots) {
    const usr = lot.user as any;
    if (!usr || !lot.expiresAt) continue;

    const exp = new Date(lot.expiresAt);
    const daysLeft = Math.max(1, Math.ceil((exp.getTime() - now.getTime()) / (24 * 60 * 60 * 1000)));
    const userName = `${usr.firstName || ''} ${usr.lastName || ''}`.trim() || 'Traveller';
    const message = buildExpiryAlertMessage({
      userName,
      expiringCoins: lot.remainingCoins,
      expiresAt: exp,
      daysLeft,
    });

    if (usr.email) {
      await dispatchCoinEmailAlert({
        to: usr.email,
        userName: usr.firstName || 'Traveller',
        subject: `Reminder: ₹${lot.remainingCoins.toLocaleString('en-IN')} Let's Live Coins expiring in ${daysLeft} days`,
        headline: `Your Let's Live Coins Expire in ${daysLeft} Days`,
        bodyHtml: `
          <p>Hi ${usr.firstName || 'Traveller'},</p>
          <p>${message}</p>
        `,
      });
    }

    let sentWhatsappViaWebhook = false;
    if (webhookUrl && usr.phone) {
      try {
        const resp = await fetch(webhookUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(process.env.WHATSAPP_EXPIRY_WEBHOOK_SECRET
              ? { 'x-webhook-secret': process.env.WHATSAPP_EXPIRY_WEBHOOK_SECRET }
              : {}),
          },
          body: JSON.stringify({
            event: 'coins.expiring_soon',
            phone: usr.phone,
            email: usr.email,
            userName,
            expiringCoins: lot.remainingCoins,
            expiresAt: exp.toISOString(),
            daysLeft,
            bookingRef: lot.bookingRef,
            message,
          }),
        });
        if (resp.ok) sentWhatsappViaWebhook = true;
      } catch (err) {
        console.error('[Coins WhatsApp Webhook] Failed:', err);
      }
    }

    await CoinLot.updateOne(
      { _id: lot._id },
      {
        $addToSet: { expiryAlertsSent: leadDays },
        $set: {
          lastAlertSentAt: new Date(),
          ...(sentWhatsappViaWebhook ? { whatsappAlertSent: true } : {}),
        },
      }
    );
    alertsSent += 1;
  }

  return { expiredCount, expiredCoins, alertsSent };
}
