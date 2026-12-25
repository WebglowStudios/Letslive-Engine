import mongoose, { Schema, Document, Model } from 'mongoose';
import { IVendorPaymentEntry, vendorPaymentEntrySchema } from './VendorPaymentEntry.js';

export interface IOperationAccommodation extends Document {
  operation: mongoose.Types.ObjectId;
  type: string; // hotel, motel, hostel, inn, resort, villa, apartment, homestay, etc.
  name: string; // property name
  area: string;
  roomCategory: string;
  mealPlan: string;
  checkIn?: Date;
  checkOut?: Date;
  nights: number;
  rooms: number;
  confirmationNumber: string;
  tripDay: string;
  vendorName: string;
  vendorCost: number;
  paidAmount: number;
  paymentHistory?: IVendorPaymentEntry[];
  sellingPrice: number;
  paymentStatus: 'pending' | 'paid' | 'partial';
  paymentDueDate?: Date;
  remarks: string;
  groupId?: mongoose.Types.ObjectId;
  isGroupMaster?: boolean;
  linkedBooking?: mongoose.Types.ObjectId;
  hsnSac?: string;
  qty?: number;
  qtyUnit?: string;
  gstRate?: number;
  taxMode?: 'inclusive' | 'exclusive' | 'none';
  logoUrl?: string;
  optionGroup?: string;
  details?: Record<string, any>;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IOperationAccommodation>(
  {
    operation: { type: Schema.Types.ObjectId, ref: 'Operation', required: true, index: true },
    type: { type: String, default: 'hotel' }, // flexible — no enum
    name: { type: String, default: '' },
    area: { type: String, default: '' },
    roomCategory: { type: String, default: '' },
    mealPlan: { type: String, default: 'CP' },
    checkIn: { type: Date },
    checkOut: { type: Date },
    nights: { type: Number, default: 1 },
    rooms: { type: Number, default: 1 },
    confirmationNumber: { type: String, default: '' },
    tripDay: { type: String, default: '' }, // e.g. "Day 1-3", "Day 4-7"
    vendorName: { type: String, default: '' },
    vendorCost: { type: Number, default: 0 },
    paidAmount: { type: Number, default: 0 },
    paymentHistory: { type: [vendorPaymentEntrySchema], default: [] },
    sellingPrice: { type: Number, default: 0 },
    paymentStatus: { type: String, enum: ['pending', 'paid', 'partial'], default: 'pending' },
    paymentDueDate: { type: Date },
    remarks: { type: String, default: '' },
    groupId: { type: mongoose.Schema.Types.ObjectId, ref: 'OperationAccommodation' },
    isGroupMaster: { type: Boolean, default: false },
    linkedBooking: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking' },
    hsnSac: { type: String, default: '' },
    qty: { type: Number, default: 1 },
    qtyUnit: { type: String, default: 'Night' },
    gstRate: { type: Number, default: 0 },
    taxMode: { type: String, enum: ['inclusive', 'exclusive', 'none'], default: 'none' },
    logoUrl: { type: String, default: '' },
    optionGroup: { type: String, default: '' },
    details: { type: Schema.Types.Mixed },
  },
  { timestamps: true }
);

// Auto-calculate nights
schema.pre('save', function () {
  if (this.checkIn && this.checkOut) {
    const diff = new Date(this.checkOut).getTime() - new Date(this.checkIn).getTime();
    this.nights = Math.max(1, Math.ceil(diff / (1000 * 60 * 60 * 24)));
  }
});

const OperationAccommodation: Model<IOperationAccommodation> = mongoose.model<IOperationAccommodation>('OperationAccommodation', schema);
export default OperationAccommodation;
