import mongoose, { Schema, Document, Model } from 'mongoose';

export interface IOperation extends Document {
  operationId: string;
  booking?: mongoose.Types.ObjectId;  // legacy single-booking ref
  bookings: mongoose.Types.ObjectId[];
  departureId?: mongoose.Types.ObjectId;
  package?: mongoose.Types.ObjectId;
  enquiry?: mongoose.Types.ObjectId;  // trace back to originating lead
  customer?: {            // legacy single-customer snapshot
    name: string;
    email: string;
    phone?: string;
    pax: number;
    adults?: number;
    children?: number;
    infants?: number;
  };
  customers: {
    name: string;
    email: string;
    phone?: string;
    pax: number;
    adults?: number;
    children?: number;
    infants?: number;
  }[];
  destination: string;
  travelDates: {
    start: Date;
    end: Date;
  };
  assignedTo?: mongoose.Types.ObjectId;
  salesperson?: mongoose.Types.ObjectId;  // who made the sale (credit stays here regardless of ops assignment)
  priceUnit?: 'person' | 'couple' | 'group' | 'family';
  customPricing?: {
    flightPrice?: number;
    flightManualOverride?: boolean;
    hotelPrice?: number;
    landPrice?: number;
    visaPrice?: number;
    insurancePrice?: number;
  };
  sellingPrice: number;
  totalVendorCost: number;
  visaCost: number;
  visaPaymentStatus?: 'pending' | 'partial' | 'paid';
  visaPaidAmount?: number;
  insuranceCost: number;
  insurancePaymentStatus?: 'pending' | 'partial' | 'paid';
  insurancePaidAmount?: number;
  miscCharges: { label: string; amount: number; isVendorCost: boolean }[];
  miscTotal: number;
  grossProfit: number;
  profitPercentage: number;
  incentiveAmount?: number;
  status: 'planning' | 'booked' | 'vendor-confirmed' | 'ready-to-go' | 'in-progress' | 'completed' | 'cancelled';
  operationCategory?: 'package' | 'micro';
  microServiceTypes?: string[];
  publicToken?: string;
  microMeta?: Record<string, any>;
  voucherGenerated: boolean;
  taxInvoice?: Record<string, any>;
  paymentHistory?: {
    amount: number;
    method: string;
    transactionId: string;
    date: Date;
    status: string;
    milestone?: string;
  }[];
  advanceAllotments?: {
    flight?: number;
    hotel?: number;
    land?: number;
    visa?: number;
    insurance?: number;
    misc?: number;
  };
  notes: string;
  createdAt: Date;
  updatedAt: Date;
}

  const operationSchema = new Schema<IOperation>(
  {
    operationId: { type: String, unique: true, index: true },
    booking: { type: Schema.Types.ObjectId, ref: 'Booking', index: true },  // legacy single-booking
    bookings: [{ type: Schema.Types.ObjectId, ref: 'Booking', required: true, index: true }],
    departureId: { type: Schema.Types.ObjectId, index: true },
    package: { type: Schema.Types.ObjectId, ref: 'Package' },
    enquiry: { type: Schema.Types.ObjectId, ref: 'Enquiry' },
    customer: {            // legacy single-customer snapshot
      name: { type: String },
      email: { type: String },
      phone: { type: String },
      pax: { type: Number, default: 1 },
      adults: { type: Number },
      children: { type: Number },
      infants: { type: Number },
    },
    customers: [{
      name: { type: String, required: true },
      email: { type: String },
      phone: { type: String },
      pax: { type: Number, default: 1 },
      adults: { type: Number },
      children: { type: Number },
      infants: { type: Number },
    }],
    destination: { type: String, required: true },
    travelDates: {
      start: { type: Date },
      end: { type: Date },
    },
    assignedTo: { type: Schema.Types.ObjectId, ref: 'User' },
    salesperson: { type: Schema.Types.ObjectId, ref: 'User' },  // sale credit – never changes on ops reassign
    priceUnit: {
      type: String,
      enum: ['person', 'couple', 'group', 'family'],
    },
    customPricing: {
      flightPrice: { type: Number },
      flightManualOverride: { type: Boolean, default: false },
      hotelPrice: { type: Number },
      landPrice: { type: Number },
      visaPrice: { type: Number },
      insurancePrice: { type: Number },
    },
    sellingPrice: { type: Number, default: 0 },
    totalVendorCost: { type: Number, default: 0 },
    visaCost: { type: Number, default: 0 },
    visaPaymentStatus: { type: String, enum: ['pending', 'partial', 'paid'], default: 'pending' },
    visaPaidAmount: { type: Number, default: 0 },
    insuranceCost: { type: Number, default: 0 },
    insurancePaymentStatus: { type: String, enum: ['pending', 'partial', 'paid'], default: 'pending' },
    insurancePaidAmount: { type: Number, default: 0 },
    miscCharges: [{
      label: { type: String, default: '' },
      amount: { type: Number, default: 0 },
      isVendorCost: { type: Boolean, default: false },
    }],
    miscTotal: { type: Number, default: 0 },
    grossProfit: { type: Number, default: 0 },
    profitPercentage: { type: Number, default: 0 },
    incentiveAmount: { type: Number },
    status: {
      type: String,
      enum: ['planning', 'booked', 'vendor-confirmed', 'ready-to-go', 'in-progress', 'completed', 'cancelled'],
      default: 'planning',
    },
    operationCategory: {
      type: String,
      enum: ['package', 'micro'],
      default: 'package',
      index: true,
    },
    microServiceTypes: [{ type: String }],
    publicToken: { type: String },
    microMeta: { type: Schema.Types.Mixed },
    voucherGenerated: { type: Boolean, default: false },
    taxInvoice: { type: Schema.Types.Mixed },
    paymentHistory: [{
      amount: { type: Number, required: true },
      method: { type: String, default: '' },
      transactionId: { type: String, default: '' },
      date: { type: Date, default: Date.now },
      status: { type: String, default: 'paid' },
      milestone: { type: String, default: '' },
    }],
    advanceAllotments: {
      flight: { type: Number, default: 0 },
      hotel: { type: Number, default: 0 },
      land: { type: Number, default: 0 },
      visa: { type: Number, default: 0 },
      insurance: { type: Number, default: 0 },
      misc: { type: Number, default: 0 },
    },
    notes: { type: String, default: '' },
  },
  { timestamps: true }
);

// Auto-generate operationId (unified with Booking ID if linked)
operationSchema.pre('save', async function () {
  if (!this.isNew || this.operationId) return;

  // 1. If linked to a Booking, adopt the Booking's bookingId as the unified master ID
  const linkedBookingId = this.booking || (this.bookings && this.bookings.length > 0 ? this.bookings[0] : null);
  if (linkedBookingId) {
    const linkedBooking = await mongoose
      .model('Booking')
      .findById(linkedBookingId)
      .select('bookingId')
      .lean();
    if (linkedBooking && (linkedBooking as any).bookingId) {
      this.operationId = (linkedBooking as any).bookingId;
      return;
    }
  }

  // 2. Fallback for standalone operations without booking
  const year = new Date().getFullYear();
  const last = await mongoose
    .model<IOperation>('Operation')
    .findOne({ operationId: { $regex: `^OPS-${year}-\\d{4}$` } })
    .sort({ operationId: -1 })
    .lean();
  let counter = 1;
  if (last?.operationId) {
    const parts = last.operationId.split('-');
    if (parts.length >= 3) {
      const lastNum = parseInt(parts[2], 10);
      if (!isNaN(lastNum)) counter = lastNum + 1;
    }
  }
  let candidateId = `OPS-${year}-${String(counter).padStart(4, '0')}`;
  while (await mongoose.model('Operation').exists({ operationId: candidateId })) {
    counter++;
    candidateId = `OPS-${year}-${String(counter).padStart(4, '0')}`;
  }
  this.operationId = candidateId;
});

// Auto-calculate profit on save
operationSchema.pre('save', function () {
  this.miscTotal = (this.miscCharges || []).reduce((s, c) => s + (c.amount || 0), 0);
  const totalCost = this.totalVendorCost + (this.visaCost || 0) + (this.insuranceCost || 0) + this.miscTotal;
  this.grossProfit = this.sellingPrice - totalCost;
  this.profitPercentage = this.sellingPrice > 0
    ? Math.round((this.grossProfit / this.sellingPrice) * 100)
    : 0;
});

const Operation: Model<IOperation> = mongoose.model<IOperation>('Operation', operationSchema);
export default Operation;
