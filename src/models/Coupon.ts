import mongoose, { Schema, Document, Model } from 'mongoose';

export interface ICoupon extends Document {
  code: string;
  type: 'percentage' | 'fixed';
  value: number;
  validPackages?: mongoose.Types.ObjectId[];
  minOrderValue?: number;
  maxDiscount?: number;
  validFrom: Date;
  validUntil: Date;
  usageLimit?: number;
  usedCount: number;
  autoApply?: boolean;
  isActive: boolean;
  approvalStatus: 'approved' | 'pending_approval' | 'rejected';
  assignedToUser?: mongoose.Types.ObjectId;
  assignedToEmail?: string;
  assignedPersonName?: string;
  requestedBy?: mongoose.Types.ObjectId;
  approvedBy?: mongoose.Types.ObjectId;
  approvedAt?: Date;
  rejectionReason?: string;
  createdAt: Date;
  updatedAt: Date;
}

const couponSchema = new Schema<ICoupon>(
  {
    code: { type: String, required: true, unique: true, uppercase: true, trim: true },
    type: { type: String, enum: ['percentage', 'fixed'], required: true },
    value: { type: Number, required: true, min: 0 },
    validPackages: [{ type: Schema.Types.ObjectId, ref: 'Package' }],
    minOrderValue: { type: Number, min: 0 },
    maxDiscount: { type: Number, min: 0 },
    validFrom: { type: Date, required: true },
    validUntil: { type: Date, required: true },
    usageLimit: { type: Number, min: 1 },
    usedCount: { type: Number, default: 0 },
    autoApply: { type: Boolean, default: false, index: true },
    isActive: { type: Boolean, default: true },
    approvalStatus: {
      type: String,
      enum: ['approved', 'pending_approval', 'rejected'],
      default: 'approved',
      index: true,
    },
    assignedToUser: { type: Schema.Types.ObjectId, ref: 'User', index: true },
    assignedToEmail: { type: String, trim: true, lowercase: true },
    assignedPersonName: { type: String, trim: true },
    requestedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    approvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    approvedAt: { type: Date },
    rejectionReason: { type: String },
  },
  { timestamps: true }
);

// Index for efficient lookups during validation
couponSchema.index({ validUntil: 1, isActive: 1 });

const Coupon: Model<ICoupon> = mongoose.model<ICoupon>('Coupon', couponSchema);

export default Coupon;
