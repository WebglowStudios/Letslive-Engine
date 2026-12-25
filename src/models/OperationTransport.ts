import mongoose, { Schema, Document, Model } from 'mongoose';
import { IVendorPaymentEntry, vendorPaymentEntrySchema } from './VendorPaymentEntry.js';

// ─── Leg sub-schema ───────────────────────────────────────────────────────────
export interface ITransferLeg {
  from: string;
  to: string;
  date?: Date;
  tripDay: string;       // e.g. "Day 1", "Arrival", "Day 3-4"
  vehicleType: string;   // free text: Car, SUV, Bus, Flight, Train, Ferry, etc.
  notes: string;         // leg-specific notes
  pnr?: string;
  airline?: string;      // Airline, Railway, or Bus Operator name e.g. "IndiGo", "HK Buslines"
  flightNumber?: string; // Flight, Train, or Bus service number e.g. "6E-1054", "Sleeper AC"
  departureTime?: string;
  arrivalTime?: string;
  driverName?: string;
  driverContact?: string;
  vehicleNumber?: string;
  duration?: string;
  ticketUrl?: string;
}

// ─── Parent document interface ────────────────────────────────────────────────
export interface IOperationTransport extends Document {
  operation: mongoose.Types.ObjectId;
  type: string;            // 'flight' | 'train' | 'bus' | 'road' | 'ferry' | 'cruise' | 'other'
  title: string;           // e.g. "Airport Transfer - Day 1" (auto-filled from itinerary)
  airline?: string;
  flightNumber?: string;
  pnr?: string;
  ticketUrl?: string;
  vendorName: string;      // e.g. "Ravi Travels" (filled manually by ops team)
  vendorContact: string;
  vendorEmail: string;
  vendorCost: number;
  paidAmount: number;
  paymentHistory?: IVendorPaymentEntry[];
  sellingPrice: number;
  paymentStatus: 'pending' | 'paid' | 'partial';
  paymentDueDate?: Date;
  isUrgent: boolean;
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
  referenceCode?: string;
  serviceDate?: Date;
  details?: Record<string, any>;
  legs: ITransferLeg[];
  createdAt: Date;
  updatedAt: Date;
}

// ─── Leg sub-schema definition ────────────────────────────────────────────────
const legSchema = new Schema<ITransferLeg>(
  {
    from:        { type: String, default: '' },
    to:          { type: String, default: '' },
    date:        { type: Date },
    tripDay:     { type: String, default: '' },
    vehicleType: { type: String, default: '' },
    notes:       { type: String, default: '' },
    pnr:         { type: String, default: '' },
    airline:     { type: String, default: '' },
    flightNumber:{ type: String, default: '' },
    departureTime:{ type: String, default: '' },
    arrivalTime: { type: String, default: '' },
    driverName:  { type: String, default: '' },
    driverContact:{ type: String, default: '' },
    vehicleNumber:{ type: String, default: '' },
    duration:    { type: String, default: '' },
    ticketUrl:   { type: String, default: '' },
  },
  { _id: true }
);

// ─── Parent schema definition ─────────────────────────────────────────────────
const schema = new Schema<IOperationTransport>(
  {
    operation:     { type: Schema.Types.ObjectId, ref: 'Operation', required: true, index: true },
    type:          { type: String, default: 'other' },
    title:         { type: String, default: '' },
    airline:       { type: String, default: '' },
    flightNumber:  { type: String, default: '' },
    pnr:           { type: String, default: '' },
    ticketUrl:     { type: String, default: '' },
    vendorName:    { type: String, default: '' },
    vendorContact: { type: String, default: '' },
    vendorEmail:   { type: String, default: '' },
    vendorCost:    { type: Number, default: 0 },
    paidAmount:    { type: Number, default: 0 },
    paymentHistory:{ type: [vendorPaymentEntrySchema], default: [] },
    sellingPrice:  { type: Number, default: 0 },
    paymentStatus: { type: String, enum: ['pending', 'paid', 'partial'], default: 'pending' },
    paymentDueDate: { type: Date },
    isUrgent:      { type: Boolean, default: false },
    remarks:       { type: String, default: '' },
    groupId:       { type: mongoose.Schema.Types.ObjectId, ref: 'OperationTransport' },
    isGroupMaster: { type: Boolean, default: false },
    linkedBooking: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking' },
    hsnSac:        { type: String, default: '' },
    qty:           { type: Number, default: 1 },
    qtyUnit:       { type: String, default: 'Pax' },
    gstRate:       { type: Number, default: 0 },
    taxMode:       { type: String, enum: ['inclusive', 'exclusive', 'none'], default: 'none' },
    logoUrl:       { type: String, default: '' },
    optionGroup:   { type: String, default: '' },
    referenceCode: { type: String, default: '' },
    serviceDate:   { type: Date },
    details:       { type: Schema.Types.Mixed },
    // Use direct array notation for sub-document arrays in Mongoose TS
    legs:          { type: [legSchema], default: [] },
  },
  { timestamps: true }
);

// ─── Auto-set urgent flag ─────────────────────────────────────────────────────
// Explicitly type `this` so TS resolves the document fields correctly
schema.pre<IOperationTransport>('save', function () {
  if (this.paymentDueDate && this.paymentStatus !== 'paid') {
    const hoursUntilDue = (new Date(this.paymentDueDate).getTime() - Date.now()) / (1000 * 60 * 60);
    this.isUrgent = hoursUntilDue <= 48;
  } else {
    this.isUrgent = false;
  }
});

const OperationTransport: Model<IOperationTransport> = mongoose.model<IOperationTransport>('OperationTransport', schema);
export default OperationTransport;
