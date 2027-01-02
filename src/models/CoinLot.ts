import mongoose, { Schema, Document, Model } from 'mongoose';

export type CoinLotType = 'refund_credit' | 'manual_credit' | 'promo_credit';
export type CoinLotStatus = 'active' | 'depleted' | 'expired' | 'pending_approval' | 'rejected';

export interface ICoinLot extends Document {
  user: mongoose.Types.ObjectId;
  initialCoins: number;
  remainingCoins: number;
  rupeeValue: number;
  type: CoinLotType;
  sourceBooking?: mongoose.Types.ObjectId;
  sourceOperation?: mongoose.Types.ObjectId;
  bookingRef?: string;
  packageTitle?: string;
  reason: string;
  validityMonths?: number | null;
  expiresAt?: Date | null;
  status: CoinLotStatus;
  financeStatus: 'approved' | 'pending_approval' | 'rejected';
  markSourceCancelled?: boolean;
  cashRetainedAmount: number;
  expiryAlertsSent: number[];
  whatsappAlertSent: boolean;
  lastAlertSentAt?: Date;
  issuedBy?: mongoose.Types.ObjectId;
  approvedBy?: mongoose.Types.ObjectId;
  idempotencyKey?: string;
  createdAt: Date;
  updatedAt: Date;
}

const coinLotSchema = new Schema<ICoinLot>(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    initialCoins: { type: Number, required: true, min: 1 },
    remainingCoins: { type: Number, required: true, min: 0 },
    rupeeValue: { type: Number, required: true, min: 1 },
    type: {
      type: String,
      enum: ['refund_credit', 'manual_credit', 'promo_credit'],
      default: 'refund_credit',
    },
    sourceBooking: { type: Schema.Types.ObjectId, ref: 'Booking', index: true },
    sourceOperation: { type: Schema.Types.ObjectId, ref: 'Operation', index: true },
    bookingRef: { type: String, default: '' },
    packageTitle: { type: String, default: '' },
    reason: { type: String, required: true, trim: true },
    validityMonths: { type: Number, default: 18 },
    expiresAt: { type: Date, default: null, index: true },
    status: {
      type: String,
      enum: ['active', 'depleted', 'expired', 'pending_approval', 'rejected'],
      default: 'active',
      index: true,
    },
    financeStatus: {
      type: String,
      enum: ['approved', 'pending_approval', 'rejected'],
      default: 'approved',
      index: true,
    },
    markSourceCancelled: { type: Boolean, default: false },
    cashRetainedAmount: { type: Number, default: 0 },
    expiryAlertsSent: [{ type: Number }],
    whatsappAlertSent: { type: Boolean, default: false },
    lastAlertSentAt: { type: Date },
    issuedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    approvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    idempotencyKey: { type: String, unique: true, sparse: true },
  },
  { timestamps: true }
);

coinLotSchema.index({ user: 1, status: 1, expiresAt: 1 });

const CoinLot: Model<ICoinLot> = mongoose.model<ICoinLot>('CoinLot', coinLotSchema);
export default CoinLot;
