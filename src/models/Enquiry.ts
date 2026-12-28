import mongoose, { Schema, Document, Model } from 'mongoose';

export interface INote {
  text: string;
  by?: mongoose.Types.ObjectId;
  date: Date;
}

export interface ICallLog {
  attemptedAt: Date;
  outcome: 'answered' | 'dnp' | 'busy' | 'whatsapp-sent' | 'email-sent' | 'callback-scheduled';
  notes?: string;
  by: mongoose.Types.ObjectId;
  duration?: number; // call duration in seconds
  callbackDate?: Date;
}

export interface ITimelineEvent {
  type:
    | 'created'
    | 'acquisition'
    | 'requirements'
    | 'message'
    | 'status_change'
    | 'priority_change'
    | 'assignment'
    | 'call'
    | 'note'
    | 'follow_up'
    | 'itinerary_linked'
    | 'itinerary_delinked'
    | 'booking_link_sent'
    | 'account_created'
    | 'converted'
    | 'closed'
    | 'feedback'
    | 'system'
    | 'custom';
  title: string;
  description?: string;
  by?: mongoose.Types.ObjectId;
  byName?: string;
  date: Date;
  meta?: Record<string, any>;
}

export interface IEnquiry extends Document {
  type: 'general' | 'booking' | 'support' | 'callback' | 'group-quote' | 'group-tour';
  firstName: string;
  lastName?: string;
  email: string;
  phone: string;
  destination?: string;
  travelDate?: Date;
  message?: string;
  packageName?: string;
  package?: mongoose.Types.ObjectId;
  departureId?: mongoose.Types.ObjectId;   // Links to a specific group tour departure
  user?: mongoose.Types.ObjectId;          // Linked customer account (if created)
  status:
    | 'new'
    | 'begin'
    | 'ytc'
    | 'assigned'
    | 'responded'
    | 'dnp'
    | 'busy'
    | 'callback-scheduled'
    | 'callback-requested'
    | 'in-progress'
    | 'follow-up'
    | 'whatsapp-sent'
    | 'negotiation'
    | 'converted'
    | 'resolved'
    | 'closed';
  priority: 'low' | 'medium' | 'high' | 'urgent';
  assignedTo?: mongoose.Types.ObjectId;
  notes: INote[];
  timeline: ITimelineEvent[];
  source: 'website' | 'whatsapp' | 'phone' | 'walk-in' | 'instagram' | 'facebook' | 'google' | 'referral' | 'other';
  externalLeadId?: string;                     // External lead identifier (e.g., Meta Lead ID or CSV lead ID)
  enquiryId?: string;                          // Unique human-friendly ID (e.g. ENQ-2026-00001)
  unifiedBookingId?: string;                   // Master Unified Booking/Trip ID once converted (e.g. LLT-2026-00001)
  // ─── CRM fields ───────────────────────────────────────────────────────────
  dnpCount: number;                            // 0–6+, incremented each unanswered call attempt
  followUpDate?: Date;                         // Scheduled next contact date
  followUpNotes?: string;                      // Quick note for the follow-up
  lostReason?: string;                         // Why the lead was closed
  lostReasonOtherText?: string;                // Specific reason when 'Other' is chosen
  conversionValue?: number;                    // ₹ value when status → converted
  bookingRef?: mongoose.Types.ObjectId;        // Linked booking once converted
  travellerCount?: number;                     // Pax count
  adultCount?: number;                         // Adults count
  childCount?: number;                         // Child count
  infantCount?: number;                        // Infant count
  budget?: number;                             // Customer's stated budget
  tags: string[];                              // Free-form: 'honeymoon', 'family', etc.
  enquiryCategory?: 'package' | 'micro';       // Tour Package vs Micro Booking (flight/hotel/train/activity/cab)
  microServices?: string[];                    // Requested micro services e.g. ['flight', 'hotel']
  channel?: string;                            // Lead acquisition channel
  brand?: 'letslivetours';
  callLog: ICallLog[];                         // Per-call attempt records
  lastContactedAt?: Date;                      // Last time customer actually picked up/replied
  feedback?: {
    rating: number;
    comments?: string;
    submittedAt: Date;
  };
  // ──────────────────────────────────────────────────────────────────────────
  createdAt: Date;
  updatedAt: Date;
}

const enquirySchema = new Schema<IEnquiry>(
  {
    type: {
      type: String,
      enum: ['general', 'booking', 'support', 'callback', 'group-quote', 'group-tour'],
      default: 'general',
    },
    firstName: { type: String, required: true },
    lastName: { type: String },
    email: { type: String, required: true },
    phone: { type: String, required: true },
    destination: { type: String },
    travelDate: { type: Date },
    message: { type: String },
    packageName: { type: String },
    package: { type: Schema.Types.ObjectId, ref: 'Package' },
    departureId: { type: Schema.Types.ObjectId }, // Internal ref to package.departures._id
    user: { type: Schema.Types.ObjectId, ref: 'User' },   // linked customer account
    status: {
      type: String,
      enum: [
        'new',
        'begin',
        'ytc',
        'assigned',
        'responded',
        'dnp',
        'busy',
        'callback-scheduled',
        'callback-requested',
        'in-progress',
        'follow-up',
        'whatsapp-sent',
        'negotiation',
        'converted',
        'resolved',
        'closed',
      ],
      default: 'new',
    },
    priority: {
      type: String,
      enum: ['low', 'medium', 'high', 'urgent'],
      default: 'medium',
    },
    assignedTo: { type: Schema.Types.ObjectId, ref: 'User' },
    notes: [
      {
        text: { type: String },
        by: { type: Schema.Types.ObjectId, ref: 'User' },
        date: { type: Date, default: Date.now },
      },
    ],
    timeline: [
      {
        type: { type: String, required: true },
        title: { type: String, required: true },
        description: { type: String },
        by: { type: Schema.Types.ObjectId, ref: 'User' },
        byName: { type: String },
        date: { type: Date, default: Date.now },
        meta: { type: Schema.Types.Mixed },
      },
    ],
    enquiryId: { type: String, unique: true, sparse: true, index: true },
    unifiedBookingId: { type: String, sparse: true, index: true },
    externalLeadId: { type: String, sparse: true, index: true },
    source: {
      type: String,
      enum: ['website', 'whatsapp', 'phone', 'walk-in', 'instagram', 'facebook', 'google', 'referral', 'other'],
      default: 'website',
    },
    brand: {
      type: String,
      enum: ['letslivetours'],
      default: 'letslivetours',
      index: true,
    },

    // ─── CRM fields ─────────────────────────────────────────────────────────
    dnpCount: { type: Number, default: 0, min: 0 },
    followUpDate: { type: Date },
    followUpNotes: { type: String },
    lostReason: {
      type: String,
      enum: ['wrong-phone-number', 'wrong-phone', 'no-budget', 'went-elsewhere', 'not-responding', 'not-interested', 'timing', 'other'],
    },
    lostReasonOtherText: { type: String },
    conversionValue: { type: Number },
    bookingRef: { type: Schema.Types.ObjectId, ref: 'Booking' },
    travellerCount: { type: Number },
    adultCount: { type: Number },
    childCount: { type: Number },
    infantCount: { type: Number },
    budget: { type: Number },
    tags: [{ type: String }],
    enquiryCategory: { type: String, enum: ['package', 'micro'], default: 'package', index: true },
    microServices: [{ type: String }],
    channel: {
      type: String,
      enum: ['instagram', 'facebook', 'google', 'referral', 'repeat', 'walk-in', 'website', 'whatsapp', 'phone', 'excel_import', 'other'],
    },
    callLog: [
      {
        attemptedAt: { type: Date, default: Date.now },
        outcome: {
          type: String,
          enum: ['answered', 'dnp', 'busy', 'whatsapp-sent', 'email-sent', 'callback-scheduled'],
          required: true,
        },
        notes: { type: String },
        by: { type: Schema.Types.ObjectId, ref: 'User', required: true },
        duration: { type: Number }, // seconds
        callbackDate: { type: Date },
      },
    ],
    lastContactedAt: { type: Date },
    feedback: {
      rating: { type: Number, min: 1, max: 5 },
      comments: { type: String },
      submittedAt: { type: Date }
    }
    // ────────────────────────────────────────────────────────────────────────
  },
  { timestamps: true }
);

// CRM-specific indexes for fast queries
enquirySchema.index({ followUpDate: 1, status: 1 });
enquirySchema.index({ assignedTo: 1, status: 1 });
enquirySchema.index({ dnpCount: 1 });
enquirySchema.index({ channel: 1 });
enquirySchema.index({ createdAt: -1 });

// Auto-generate enquiryId like "ENQ-2026-00001"
export async function getNextEnquiryId(): Promise<string> {
  const year = new Date().getFullYear();
  const lastEnquiry = await mongoose
    .model<IEnquiry>('Enquiry')
    .findOne({ enquiryId: { $regex: `^ENQ-${year}-\\d{5}$` } })
    .sort({ enquiryId: -1 })
    .lean();

  let counter = 1;
  if (lastEnquiry?.enquiryId) {
    const parts = lastEnquiry.enquiryId.split('-');
    if (parts.length >= 3) {
      const lastCounter = parseInt(parts[2], 10);
      if (!isNaN(lastCounter)) {
        counter = lastCounter + 1;
      }
    }
  }

  let candidateId = `ENQ-${year}-${String(counter).padStart(5, '0')}`;
  while (await mongoose.model('Enquiry').exists({ enquiryId: candidateId })) {
    counter++;
    candidateId = `ENQ-${year}-${String(counter).padStart(5, '0')}`;
  }

  return candidateId;
}

enquirySchema.pre('save', async function (this: IEnquiry) {
  if (!this.isNew || this.enquiryId) return;
  this.enquiryId = await getNextEnquiryId();
});

const Enquiry: Model<IEnquiry> = mongoose.model<IEnquiry>('Enquiry', enquirySchema);

export default Enquiry;
