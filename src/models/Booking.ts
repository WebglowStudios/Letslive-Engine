import mongoose, { Schema, Document, Model } from 'mongoose';

export interface IPaymentRecord {
  amount: number;
  method: string;
  transactionId: string;
  date: Date;
  status: string;
  payerName?: string;
  payerEmail?: string;
}

export interface IPendingJoiner {
  token: string;
  user: mongoose.Types.ObjectId;
  intent?: 'pay-balance' | 'add-traveller';
  forTravellerName?: string;
  primaryTraveller: {
    firstName: string;
    lastName: string;
    email: string;
    phone?: string;
    panCard?: string;
    passportNumber?: string;
    passportExpiry?: Date;
    issuingCountry?: string;
    dob?: Date;
    gender?: string;
    age?: number;
  };
  travellers: { adults: number; children: number; infants: number };
  travellersDetails: { name: string; age?: number; dob?: Date; gender?: string; phone?: string; type: 'adult' | 'child' | 'infant'; passportNumber?: string; passportExpiry?: Date; issuingCountry?: string }[];
  contactPhone?: string;
  contactEmail?: string;
  specialRequests?: string;
  totalAmountDelta?: number;
  createdAt: Date;
}

export interface ISelectedHotelOption {
  stayIndex: number;
  stayName?: string;
  selectedOptionId?: string;
  hotelName: string;
  roomType?: string;
  rating?: string;
  priceDifferenceApplied: number;
}

export interface IBooking extends Document {
  bookingId: string;
  user: mongoose.Types.ObjectId;
  package: mongoose.Types.ObjectId;
  destination?: mongoose.Types.ObjectId;
  enquiry?: mongoose.Types.ObjectId;
  departureId?: mongoose.Types.ObjectId;
  travelDate: Date;
  returnDate?: Date;
  travellers: { adults: number; children: number; infants: number };
  travellersDetails: { name: string; age?: number; dob?: Date; gender?: string; phone?: string; type: 'adult' | 'child' | 'infant'; passportNumber?: string; passportExpiry?: Date; issuingCountry?: string }[];
  primaryTraveller: {
    firstName: string;
    lastName: string;
    email: string;
    phone?: string;
    panCard?: string;
    passportNumber?: string;
    passportExpiry?: Date;
    issuingCountry?: string;
    dob?: Date;
    gender?: string;
    age?: number;
  };
  totalAmount: number;
  paidAmount: number;
  couponCode?: string;
  discountAmount?: number;
  paymentStatus: 'pending' | 'partial' | 'paid' | 'refunded';
  paymentFinanceStatus: 'none' | 'pending_approval' | 'approved' | 'rejected';
  financeDetails?: { paidAmount?: number; mode: string; transactionId: string; remarks: string; requestedBy?: mongoose.Types.ObjectId };
  bookingStatus: 'pending' | 'confirmed' | 'staff-confirmed' | 'vendor-confirmed' | 'ready-to-go' | 'in-progress' | 'completed' | 'cancelled' | 'eliminated';
  cancellationRequest?: {
    status: 'none' | 'otp_pending' | 'awaiting_approval' | 'approved' | 'rejected';
    reason: string;
    requestedBy?: mongoose.Types.ObjectId;
    requestedAt?: Date;
    otpCodeHash?: string;
    otpExpiresAt?: Date;
    otpVerifiedAt?: Date;
    otpAttempts?: number;
    refundBasePackageAmount?: number;
    flightExcludedAmount?: number;
    deductionPercentApplied?: number;
    calculatedRefundAmount?: number;
    issueAsCoins?: boolean;
    coinValidityMonths?: number | null;
    markEliminated?: boolean;
    approvedBy?: mongoose.Types.ObjectId;
    approvedAt?: Date;
    rejectionReason?: string;
  };
  bookingSource: 'online' | 'admin_manual';
  brand?: 'letslivetours';
  specialRequests?: string;
  contactPhone?: string;
  contactEmail?: string;
  paymentHistory: IPaymentRecord[];
  dateChangeHistory?: { oldDate: Date; newDate: Date; reason: string; changedBy: mongoose.Types.ObjectId; changedAt: Date }[];
  cancellationReason?: string;
  cancelledAt?: Date;
  selectedHotelOptions?: ISelectedHotelOption[];
  hotelUpgradeTotal?: number;
  taxInvoice?: Record<string, any>;
  paymentLinkToken?: string;
  paymentLinkAmount?: number;
  paymentLinkCreatedAt?: Date;
  pendingJoiners?: IPendingJoiner[];
  createdAt: Date;
  updatedAt: Date;
}

const bookingSchema = new Schema<IBooking>(
  {
    bookingId: { type: String, unique: true, index: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    package: { type: Schema.Types.ObjectId, ref: 'Package', required: true, index: true },
    destination: { type: Schema.Types.ObjectId, ref: 'Destination' },
    enquiry: { type: Schema.Types.ObjectId, ref: 'Enquiry' },
    departureId: { type: Schema.Types.ObjectId },
    travelDate: { type: Date, required: true },
    returnDate: { type: Date },
    travellers: {
      adults: { type: Number, default: 1 },
      children: { type: Number, default: 0 },
      infants: { type: Number, default: 0 },
    },
    travellersDetails: [
      {
        name: { type: String },
        age: { type: Number },
        dob: { type: Date },
        gender: { type: String },
        phone: { type: String },
        type: { type: String, enum: ['adult', 'child', 'infant'], default: 'adult' },
        passportNumber: { type: String },
        passportExpiry: { type: Date },
        issuingCountry: { type: String },
      },
    ],
    primaryTraveller: {
      firstName: { type: String },
      lastName: { type: String },
      email: { type: String },
      phone: { type: String },
      panCard: { type: String },
      passportNumber: { type: String },
      passportExpiry: { type: Date },
      issuingCountry: { type: String },
      dob: { type: Date },
      gender: { type: String },
      age: { type: Number },
    },
    totalAmount: { type: Number, required: true },
    paidAmount: { type: Number, default: 0 },
    couponCode: { type: String },
    discountAmount: { type: Number, default: 0 },
    paymentStatus: {
      type: String,
      enum: ['pending', 'partial', 'paid', 'refunded'],
      default: 'pending',
    },
    paymentFinanceStatus: {
      type: String,
      enum: ['none', 'pending_approval', 'approved', 'rejected'],
      default: 'none',
    },
    financeDetails: {
      paidAmount: { type: Number },
      mode: { type: String },
      transactionId: { type: String },
      remarks: { type: String },
      requestedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    },
    bookingStatus: {
      type: String,
      enum: ['pending', 'confirmed', 'staff-confirmed', 'vendor-confirmed', 'ready-to-go', 'in-progress', 'completed', 'cancelled', 'eliminated'],
      default: 'pending',
    },
    cancellationRequest: {
      status: {
        type: String,
        enum: ['none', 'otp_pending', 'awaiting_approval', 'approved', 'rejected'],
        default: 'none',
      },
      reason: { type: String, default: '' },
      requestedBy: { type: Schema.Types.ObjectId, ref: 'User' },
      requestedAt: { type: Date },
      otpCodeHash: { type: String },
      otpExpiresAt: { type: Date },
      otpVerifiedAt: { type: Date },
      otpAttempts: { type: Number, default: 0 },
      refundBasePackageAmount: { type: Number, default: 0 },
      flightExcludedAmount: { type: Number, default: 0 },
      deductionPercentApplied: { type: Number, default: 0 },
      calculatedRefundAmount: { type: Number, default: 0 },
      issueAsCoins: { type: Boolean, default: true },
      coinValidityMonths: { type: Number, default: 18 },
      markEliminated: { type: Boolean, default: true },
      approvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
      approvedAt: { type: Date },
      rejectionReason: { type: String, default: '' },
    },
    specialRequests: { type: String },
    bookingSource: {
      type: String,
      enum: ['online', 'admin_manual'],
      default: 'online',
    },
    brand: {
      type: String,
      enum: ['letslivetours'],
      default: 'letslivetours',
      index: true,
    },
    contactPhone: { type: String },
    contactEmail: { type: String },
    paymentHistory: [
      {
        amount: { type: Number },
        method: { type: String },
        transactionId: { type: String },
        date: { type: Date },
        status: { type: String },
        payerName: { type: String },
        payerEmail: { type: String },
      },
    ],
    dateChangeHistory: [
      {
        oldDate: { type: Date },
        newDate: { type: Date },
        reason: { type: String },
        changedBy: { type: Schema.Types.ObjectId, ref: 'User' },
        changedAt: { type: Date },
      },
    ],
    cancellationReason: { type: String },
    cancelledAt: { type: Date },
    selectedHotelOptions: [
      {
        stayIndex: { type: Number },
        stayName: { type: String },
        selectedOptionId: { type: String },
        hotelName: { type: String },
        roomType: { type: String },
        rating: { type: String },
        priceDifferenceApplied: { type: Number, default: 0 },
      },
    ],
    hotelUpgradeTotal: { type: Number, default: 0 },
    taxInvoice: { type: Schema.Types.Mixed },
    paymentLinkToken: { type: String },
    paymentLinkAmount: { type: Number },
    paymentLinkCreatedAt: { type: Date },
    pendingJoiners: [
      {
        token: { type: String, required: true },
        user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
        intent: { type: String, enum: ['pay-balance', 'add-traveller'], default: 'add-traveller' },
        forTravellerName: { type: String },
        primaryTraveller: { type: Schema.Types.Mixed },
        travellers: {
          adults: { type: Number, default: 1 },
          children: { type: Number, default: 0 },
          infants: { type: Number, default: 0 },
        },
        travellersDetails: [{ type: Schema.Types.Mixed }],
        contactPhone: { type: String },
        contactEmail: { type: String },
        specialRequests: { type: String },
        totalAmountDelta: { type: Number, default: 0 },
        createdAt: { type: Date, default: Date.now },
      },
    ],
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
      transform(_doc, ret: Record<string, unknown>) {
        // Expose bookingStatus as 'status' for frontend compatibility
        ret.status = ret.bookingStatus;
        return ret;
      },
    },
    toObject: {
      virtuals: true,
      transform(_doc, ret: Record<string, unknown>) {
        ret.status = ret.bookingStatus;
        return ret;
      },
    },
  }
);

// Auto-generate bookingId like "LLT-2026-00001" or "TTZ-2026-00001"
export async function getNextBookingId(brand?: string): Promise<string> {
  const year = new Date().getFullYear();
  const prefix = 'LLT';
  const lastBooking = await mongoose
    .model<IBooking>('Booking')
    .findOne({ bookingId: { $regex: `^${prefix}-${year}-\\d{5}$` } })
    .sort({ bookingId: -1 })
    .lean();

  let counter = 1;
  if (lastBooking?.bookingId) {
    const parts = lastBooking.bookingId.split('-');
    if (parts.length >= 3) {
      const lastCounter = parseInt(parts[2], 10);
      if (!isNaN(lastCounter)) {
        counter = lastCounter + 1;
      }
    }
  }

  let candidateId = `${prefix}-${year}-${String(counter).padStart(5, '0')}`;
  while (await mongoose.model('Booking').exists({ bookingId: candidateId })) {
    counter++;
    candidateId = `${prefix}-${year}-${String(counter).padStart(5, '0')}`;
  }

  return candidateId;
}

bookingSchema.pre('save', async function (this: IBooking) {
  if (!this.isNew || this.bookingId) return;
  this.bookingId = await getNextBookingId(this.brand);
});

const Booking: Model<IBooking> = mongoose.model<IBooking>('Booking', bookingSchema);

export default Booking;
