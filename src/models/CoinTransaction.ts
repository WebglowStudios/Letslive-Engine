import mongoose, { Schema, Document, Model } from 'mongoose';

export type CoinTransactionType =
  | 'refund_credit'
  | 'manual_credit'
  | 'promo_credit'
  | 'checkout_split'
  | 'checkout_full'
  | 'expiry_debit'
  | 'admin_adjustment';

export interface ICoinTransaction extends Document {
  transactionId: string;
  user: mongoose.Types.ObjectId;
  lot?: mongoose.Types.ObjectId;
  lotAllocations?: {
    lot: mongoose.Types.ObjectId;
    coins: number;
    expiresAt?: Date | null;
  }[];
  direction: 'credit' | 'debit';
  type: CoinTransactionType;
  coins: number; // positive for credit, negative for debit
  rupeeValue: number; // positive magnitude (1 Coin = ₹1)
  balanceAfter: number;
  cashRetainedDelta: number;
  pgFeeSavedDelta: number;
  targetType?: 'booking' | 'operation' | 'customer_payment';
  booking?: mongoose.Types.ObjectId;
  operation?: mongoose.Types.ObjectId;
  customerPayment?: mongoose.Types.ObjectId;
  bookingRef?: string;
  packageTitle?: string;
  gatewayOrderId?: string;
  gatewayPaymentId?: string;
  reason: string;
  performedBy?: mongoose.Types.ObjectId;
  status: 'completed' | 'pending_approval' | 'rejected' | 'expired';
  idempotencyKey?: string;
  createdAt: Date;
  updatedAt: Date;
}

const coinTransactionSchema = new Schema<ICoinTransaction>(
  {
    transactionId: { type: String, required: true, unique: true, index: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    lot: { type: Schema.Types.ObjectId, ref: 'CoinLot' },
    lotAllocations: [
      {
        lot: { type: Schema.Types.ObjectId, ref: 'CoinLot', required: true },
        coins: { type: Number, required: true },
        expiresAt: { type: Date, default: null },
      },
    ],
    direction: { type: String, enum: ['credit', 'debit'], required: true },
    type: {
      type: String,
      enum: [
        'refund_credit',
        'manual_credit',
        'promo_credit',
        'checkout_split',
        'checkout_full',
        'expiry_debit',
        'admin_adjustment',
      ],
      required: true,
    },
    coins: { type: Number, required: true },
    rupeeValue: { type: Number, required: true, min: 0 },
    balanceAfter: { type: Number, required: true, min: 0 },
    cashRetainedDelta: { type: Number, default: 0 },
    pgFeeSavedDelta: { type: Number, default: 0 },
    targetType: { type: String, enum: ['booking', 'operation', 'customer_payment'] },
    booking: { type: Schema.Types.ObjectId, ref: 'Booking', index: true },
    operation: { type: Schema.Types.ObjectId, ref: 'Operation', index: true },
    customerPayment: { type: Schema.Types.ObjectId, ref: 'CustomerPayment' },
    bookingRef: { type: String, default: '' },
    packageTitle: { type: String, default: '' },
    gatewayOrderId: { type: String, default: '' },
    gatewayPaymentId: { type: String, default: '' },
    reason: { type: String, default: '' },
    performedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    status: {
      type: String,
      enum: ['completed', 'pending_approval', 'rejected', 'expired'],
      default: 'completed',
      index: true,
    },
    idempotencyKey: { type: String, unique: true, sparse: true },
  },
  { timestamps: true }
);

coinTransactionSchema.index({ user: 1, createdAt: -1 });

const CoinTransaction: Model<ICoinTransaction> = mongoose.model<ICoinTransaction>(
  'CoinTransaction',
  coinTransactionSchema
);
export default CoinTransaction;
