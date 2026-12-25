import mongoose, { Schema } from 'mongoose';

export interface IVendorPaymentEntry {
  _id?: mongoose.Types.ObjectId;
  amount: number;
  paidAt: Date;
  mode?: string;
  note?: string;
}

export const vendorPaymentEntrySchema = new Schema<IVendorPaymentEntry>(
  {
    amount: { type: Number, required: true, min: 0 },
    paidAt: { type: Date, default: Date.now },
    mode: { type: String, default: '' },
    note: { type: String, default: '' },
  },
  { _id: true }
);
