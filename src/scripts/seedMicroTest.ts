import dotenv from 'dotenv';
dotenv.config();

import crypto from 'crypto';
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import User from '../models/User.js';
import Enquiry from '../models/Enquiry.js';
import Operation from '../models/Operation.js';
import OperationTransport from '../models/OperationTransport.js';
import OperationAccommodation from '../models/OperationAccommodation.js';
import OperationActivity from '../models/OperationActivity.js';
import CustomerPayment from '../models/CustomerPayment.js';
import VendorPayment from '../models/VendorPayment.js';

const SEED_TAG = 'micro-test-seed';

async function getNextMicroId(): Promise<string> {
  const year = new Date().getFullYear();
  const existing = await Operation.find({
    operationId: { $regex: `^MB-${year}-\\d{4,}$` },
  })
    .select('operationId')
    .lean();

  let maxNum = 106;
  for (const doc of existing) {
    const parts = String(doc.operationId || '').split('-');
    const num = parseInt(parts[2] || '', 10);
    if (!isNaN(num) && num > maxNum) maxNum = num;
  }

  let nextNum = maxNum + 1;
  let candidate = `MB-${year}-${String(nextNum).padStart(4, '0')}`;
  while (await Operation.exists({ operationId: candidate })) {
    nextNum++;
    candidate = `MB-${year}-${String(nextNum).padStart(4, '0')}`;
  }
  return candidate;
}

async function cleanupSeeds() {
  const seededOps = await Operation.find({ 'microMeta.seedTag': SEED_TAG }).select('_id operationId').lean();
  const opIds = seededOps.map((o) => o._id);

  if (opIds.length > 0) {
    await Promise.all([
      OperationTransport.deleteMany({ operation: { $in: opIds } }),
      OperationAccommodation.deleteMany({ operation: { $in: opIds } }),
      OperationActivity.deleteMany({ operation: { $in: opIds } }),
      CustomerPayment.deleteMany({ operation: { $in: opIds } }),
      VendorPayment.deleteMany({ operation: { $in: opIds } }),
      Operation.deleteMany({ _id: { $in: opIds } }),
    ]);
  }

  const enqRes = await Enquiry.deleteMany({ externalLeadId: { $regex: `^${SEED_TAG}-` } });
  console.log(`✓ Cleaned up ${opIds.length} seeded Micro Operations and ${enqRes.deletedCount} seeded Micro Enquiries.`);
}

async function seedMicroTestData() {
  await mongoose.connect(process.env.OVERRIDE_MONGODB_URI || env.MONGODB_URI);
  console.log('Connected to MongoDB:', mongoose.connection.name, '@', mongoose.connection.host);

  if (process.argv.includes('--verify')) {
    const enqs = await Enquiry.find({ enquiryCategory: 'micro' })
      .sort({ createdAt: -1 })
      .limit(10)
      .select('enquiryId firstName lastName enquiryCategory microServices status assignedTo externalLeadId createdAt')
      .lean();
    const ops = await Operation.find({ operationCategory: 'micro' })
      .sort({ createdAt: -1 })
      .limit(10)
      .select('operationId operationCategory microServiceTypes status destination sellingPrice assignedTo salesperson createdAt')
      .lean();
    console.log('Micro Enquiries count:', enqs.length, enqs);
    console.log('Micro Operations count:', ops.length, ops);
    await mongoose.disconnect();
    return;
  }

  if (process.argv.includes('--cleanup')) {
    await cleanupSeeds();
    await mongoose.disconnect();
    return;
  }

  // Idempotent clean replace for our seed tag so re-running is safe
  const existingOps = await Operation.countDocuments({ 'microMeta.seedTag': SEED_TAG });
  const existingEnqs = await Enquiry.countDocuments({ externalLeadId: { $regex: `^${SEED_TAG}-` } });
  if (existingOps > 0 || existingEnqs > 0) {
    console.log('Existing test micro seeds found — refreshing them cleanly...');
    await cleanupSeeds();
  }

  // Assign everything strictly to Sushil Kumar so existing staff incentives stay untouched
  const sushilUser =
    (await User.findOne({ firstName: /sushil/i, isActive: true }).lean()) ||
    (await User.findOne({ firstName: /sushil/i }).lean()) ||
    (await User.findOne({ email: /skorpion334450/i }).lean()) ||
    (await User.findOne({ role: 'admin', isActive: true }).lean());
  const salesRep = sushilUser;
  const opsRep = sushilUser;
  console.log('Assigning all dummy records to:', sushilUser ? `${sushilUser.firstName} ${sushilUser.lastName || ''}` : 'None');

  const clientWebBase = (process.env.CLIENT_URL || 'https://letslivetours.com').replace(/\/$/, '');
  const now = new Date();
  const inDays = (d: number) => new Date(now.getTime() + d * 24 * 60 * 60 * 1000);
  const isoDay = (d: number) => inDays(d).toISOString().split('T')[0];

  // ── 1. SEED MICRO ENQUIRIES ───────────────────────────────────────────────
  const enq1 = await Enquiry.create({
    externalLeadId: `${SEED_TAG}-ENQ-1`,
    type: 'booking',
    enquiryCategory: 'micro',
    microServices: ['flight'],
    firstName: 'Dummy',
    lastName: 'Flight User',
    email: 'dummy.flight@example.com',
    phone: '+91 98201 11001',
    destination: 'Hanoi, Vietnam',
    packageName: 'Mumbai ↔ Hanoi Return Flight Quote (4 Pax)',
    travelDate: inDays(18),
    adultCount: 4,
    childCount: 0,
    travellerCount: 4,
    budget: 145000,
    status: 'whatsapp-sent',
    priority: 'high',
    channel: 'whatsapp',
    source: 'whatsapp',
    assignedTo: salesRep?._id,
    tags: ['micro-test', 'flight-options'],
    message: 'Need morning VietJet vs Air India options from Mumbai with 20kg+ check-in baggage.',
    timeline: [
      {
        type: 'created',
        title: 'Micro Flight Lead Created (Seed)',
        description: '4 Adults Mumbai → Hanoi return flight enquiry',
        date: now,
        by: salesRep?._id,
        byName: salesRep ? `${salesRep.firstName} ${salesRep.lastName}` : 'System',
      },
    ],
  });

  const enq2 = await Enquiry.create({
    externalLeadId: `${SEED_TAG}-ENQ-2`,
    type: 'booking',
    enquiryCategory: 'micro',
    microServices: ['hotel'],
    firstName: 'Dummy',
    lastName: 'Hotel User',
    email: 'dummy.hotel@example.com',
    phone: '+91 98202 22002',
    destination: 'Dubai Marina, UAE',
    packageName: 'Dubai 4N Luxury Hotel Comparison',
    travelDate: inDays(12),
    adultCount: 2,
    childCount: 0,
    travellerCount: 2,
    budget: 68000,
    status: 'in-progress',
    priority: 'medium',
    channel: 'phone',
    source: 'phone',
    assignedTo: salesRep?._id,
    tags: ['micro-test', 'hotel-options'],
    message: 'Compare JW Marriott Marquis vs Atlantis The Palm with daily breakfast.',
  });

  const enq3 = await Enquiry.create({
    externalLeadId: `${SEED_TAG}-ENQ-3`,
    type: 'booking',
    enquiryCategory: 'micro',
    microServices: ['train', 'activity', 'cab'],
    firstName: 'Dummy',
    lastName: 'Combo User',
    email: 'dummy.combo@example.com',
    phone: '+91 98203 33003',
    destination: 'North Goa',
    packageName: 'Goa Express Train + Water Sports + Airport Cab Combo',
    travelDate: inDays(5),
    adultCount: 3,
    childCount: 0,
    travellerCount: 3,
    budget: 42000,
    status: 'converted',
    priority: 'urgent',
    channel: 'instagram',
    source: 'instagram',
    assignedTo: salesRep?._id,
    conversionValue: 41500,
    tags: ['micro-test', 'combo'],
    message: 'Confirmed Executive Chair train + Grand Island scuba + Innova airport pickup.',
  });

  const enq4 = await Enquiry.create({
    externalLeadId: `${SEED_TAG}-ENQ-4`,
    type: 'general',
    enquiryCategory: 'micro',
    microServices: ['activity', 'cab'],
    firstName: 'Dummy',
    lastName: 'Activity User',
    email: 'dummy.activity@example.com',
    phone: '+91 98204 44004',
    destination: 'Havelock, Andaman',
    packageName: 'Makruzz Ferry + Elephant Beach Sea Walk',
    travelDate: inDays(22),
    adultCount: 2,
    childCount: 0,
    travellerCount: 2,
    budget: 25000,
    status: 'new',
    priority: 'medium',
    channel: 'website',
    source: 'website',
    assignedTo: salesRep?._id,
    tags: ['micro-test', 'ready-to-quote'],
    message: 'Please send quote for Port Blair to Havelock morning ferry and water activities.',
  });

  // ── 2. OP 1: FLIGHT QUOTATION PROPOSAL (Option 1 vs Option 2 + Media + Policies) ──
  const mbId1 = await getNextMicroId();
  const tok1 = crypto.randomBytes(16).toString('hex');
  const op1 = await Operation.create({
    operationId: mbId1,
    operationCategory: 'micro',
    microServiceTypes: ['flight'],
    publicToken: tok1,
    enquiry: enq1._id,
    priceUnit: 'group',
    customer: { name: 'Dummy Flight User', email: enq1.email, phone: enq1.phone, pax: 4, adults: 4, children: 0 },
    customers: [{ name: 'Dummy Flight User', email: enq1.email, phone: enq1.phone, pax: 4, adults: 4, children: 0 }],
    destination: 'Hanoi, Vietnam',
    travelDates: { start: inDays(18), end: inDays(24) },
    salesperson: salesRep?._id,
    assignedTo: opsRep?._id,
    sellingPrice: 142000,
    totalVendorCost: 0,
    grossProfit: 142000,
    profitPercentage: 100,
    status: 'planning',
    notes: 'Flight fare valid for 24 hours. Seats subject to live airline inventory.',
    microMeta: {
      seedTag: SEED_TAG,
      title: 'Mumbai ↔ Hanoi Return Flight Proposal (Option 1 vs Option 2)',
      bookingMode: 'quote',
      isQuote: true,
      placeOfSupply: 'Maharashtra (27)',
      invoiceNumber: `INV-${mbId1.replace('MB-', '')}`,
      invoiceDate: isoDay(0),
      heroImage: 'https://images.unsplash.com/photo-1436491865332-7a61a109cc05?w=1200&fm=jpg&q=80',
      galleryImages: [
        'https://images.unsplash.com/photo-1555921015-5532091f6026?w=800&fm=jpg&q=80',
        'https://images.unsplash.com/photo-1528127269322-539801943592?w=800&fm=jpg&q=80',
      ],
      highlights: [
        'Choice of non-stop VietJet or full-service Air India / Vietnam Airlines',
        'Guaranteed 30 Kgs check-in baggage + 7 Kgs cabin allowance on Option 2',
      ],
      inclusions: ['Return economy airfare for 4 adults', 'Airport taxes & fuel surcharges'],
      exclusions: ['Seat selection charges (unless specified)', 'Vietnam e-visa fee'],
      policies: ['Airfares are dynamic until PNR issuance', 'Non-refundable promotional fare class'],
      travellers: [
        { id: 'T-1', name: 'Dummy Flight User', type: 'adult', age: 34, phone: enq1.phone },
        { id: 'T-2', name: 'Dummy Guest 2', type: 'adult', age: 31 },
        { id: 'T-3', name: 'Dummy Guest 3', type: 'adult', age: 62 },
        { id: 'T-4', name: 'Dummy Guest 4', type: 'adult', age: 58 },
      ],
    },
  });

  await OperationTransport.create([
    {
      operation: op1._id,
      type: 'flight',
      title: 'VietJet Air VJ 884 · Mumbai → Hanoi',
      airline: 'VietJet Air',
      flightNumber: 'VJ 884',
      sellingPrice: 64000,
      vendorCost: 0,
      paymentStatus: 'pending',
      serviceDate: inDays(18),
      hsnSac: '996425',
      qty: 4,
      qtyUnit: 'Pax',
      gstRate: 5,
      taxMode: 'inclusive',
      optionGroup: 'Option 1 (Recommended)',
      details: {
        airline: 'VietJet Air',
        flightNumber: 'VJ 884',
        from: 'Mumbai (BOM T2)',
        to: 'Hanoi (HAN T2)',
        departure: '11:55 PM',
        arrival: '06:30 AM',
        schedule: '11:55 PM → 06:30 AM',
        stops: 'Non Stop',
        duration: '5h 05m',
        cabinBaggage: '7 Kgs',
        checkinBaggage: '20 Kgs',
        baggage: '7 Kgs Cabin + 20 Kgs Check-in',
        cabinClass: 'Economy',
        fareRule: 'Saver Non-Refundable',
        points: ['Non-stop overnight flight', 'Includes 20kg check-in bag per passenger'],
      },
      legs: [{ from: 'Mumbai (BOM T2)', to: 'Hanoi (HAN T2)', date: inDays(18), tripDay: 'Day 1', vehicleType: 'Flight', airline: 'VietJet Air', flightNumber: 'VJ 884', departureTime: '11:55 PM', arrivalTime: '06:30 AM' }],
    },
    {
      operation: op1._id,
      type: 'flight',
      title: 'Air India AI 388 · Mumbai → Hanoi (via Delhi)',
      airline: 'Air India',
      flightNumber: 'AI 388',
      sellingPrice: 78000,
      vendorCost: 0,
      paymentStatus: 'pending',
      serviceDate: inDays(18),
      hsnSac: '996425',
      qty: 4,
      qtyUnit: 'Pax',
      gstRate: 5,
      taxMode: 'inclusive',
      optionGroup: 'Option 2 (Alternative)',
      details: {
        airline: 'Air India',
        flightNumber: 'AI 388',
        from: 'Mumbai (BOM T2)',
        to: 'Hanoi (HAN T2)',
        departure: '09:15 AM',
        arrival: '07:45 PM',
        schedule: '09:15 AM → 07:45 PM',
        stops: '1 Stop',
        layover: '2h 15m Layover at Delhi (DEL T3)',
        cabinBaggage: '7 Kgs',
        checkinBaggage: '30 Kgs',
        baggage: '7 Kgs Cabin + 30 Kgs Check-in',
        cabinClass: 'Economy Flex',
        fareRule: 'Complimentary Meal & 30kg Bag',
        points: ['Hot meals included onboard both sectors', '30kg luggage allowance + free seat choice'],
      },
      legs: [{ from: 'Mumbai (BOM T2)', to: 'Hanoi (HAN T2)', date: inDays(18), tripDay: 'Day 1', vehicleType: 'Flight', airline: 'Air India', flightNumber: 'AI 388', departureTime: '09:15 AM', arrivalTime: '07:45 PM' }],
    },
  ]);

  const cp1 = await CustomerPayment.create({
    operation: op1._id,
    milestone: 'Full Service Quote Payment',
    category: 'flight',
    amount: 142000,
    paidAmount: 0,
    status: 'upcoming',
    dueDate: inDays(2),
  });
  cp1.paymentLink = `${clientWebBase}/pay-installment/${cp1._id}`;
  cp1.paymentLinkEnabled = true;
  await cp1.save();

  await Enquiry.findByIdAndUpdate(enq1._id, { unifiedBookingId: mbId1 });

  // ── 3. OP 2: HOTEL BOOKING WITH DYNAMIC HOTEL OPTIONS + IMAGES + PARTIAL PAY ──
  const mbId2 = await getNextMicroId();
  const tok2 = crypto.randomBytes(16).toString('hex');
  const op2 = await Operation.create({
    operationId: mbId2,
    operationCategory: 'micro',
    microServiceTypes: ['hotel'],
    publicToken: tok2,
    enquiry: enq2._id,
    priceUnit: 'group',
    customer: { name: 'Dummy Hotel User', email: enq2.email, phone: enq2.phone, pax: 2, adults: 2, children: 0 },
    customers: [{ name: 'Dummy Hotel User', email: enq2.email, phone: enq2.phone, pax: 2, adults: 2, children: 0 }],
    destination: 'Dubai Marina, UAE',
    travelDates: { start: inDays(12), end: inDays(16) },
    salesperson: salesRep?._id,
    assignedTo: opsRep?._id,
    sellingPrice: 68000,
    totalVendorCost: 54000,
    grossProfit: 14000,
    profitPercentage: 21,
    status: 'booked',
    notes: 'High-floor Marina view requested for anniversary stay.',
    microMeta: {
      seedTag: SEED_TAG,
      title: 'JW Marriott Marquis Dubai · 4N Luxury Stay',
      bookingMode: 'booking',
      isQuote: false,
      placeOfSupply: 'Maharashtra (27)',
      invoiceNumber: `INV-${mbId2.replace('MB-', '')}`,
      invoiceDate: isoDay(0),
      heroImage: 'https://images.unsplash.com/photo-1582719478250-c89cae4dc85b?w=1200&fm=jpg&q=80',
      galleryImages: [
        'https://images.unsplash.com/photo-1512453979798-5ea266f8880c?w=800&fm=jpg&q=80',
        'https://images.unsplash.com/photo-1566073771259-6a8506099945?w=800&fm=jpg&q=80',
      ],
      highlights: ['5-Star twin-tower luxury in Business Bay', 'Complimentary shuttle to Dubai Mall & JBR Beach'],
      inclusions: ['4 Nights stay in Deluxe King Room', 'Daily international buffet breakfast (CP)'],
      exclusions: ['Dubai Tourism Dirham AED 20/night payable at check-in'],
      travellers: [
        { id: 'T-1', name: 'Dummy Hotel User', type: 'adult', age: 29, phone: enq2.phone },
        { id: 'T-2', name: 'Dummy Hotel Guest 2', type: 'adult', age: 31 },
      ],
    },
  });

  await OperationAccommodation.create({
    operation: op2._id,
    type: 'hotel',
    name: 'JW Marriott Marquis Hotel Dubai',
    area: 'Business Bay, Dubai',
    roomCategory: '1x Deluxe Marina King Room',
    mealPlan: 'CP (Daily Breakfast)',
    checkIn: inDays(12),
    checkOut: inDays(16),
    nights: 4,
    rooms: 1,
    confirmationNumber: 'JWM-99412-DXB',
    tripDay: 'Day 1-5',
    vendorName: 'Test Hotel Contracting Dubai',
    vendorCost: 54000,
    paidAmount: 25000,
    sellingPrice: 68000,
    paymentStatus: 'partial',
    hsnSac: '996311',
    qty: 1,
    qtyUnit: 'Room',
    gstRate: 5,
    taxMode: 'inclusive',
    details: {
      hotelName: 'JW Marriott Marquis Hotel Dubai',
      city: 'Business Bay, Dubai',
      rating: '5-Star',
      nights: '4',
      checkIn: isoDay(12),
      checkOut: isoDay(16),
      mealPlan: 'CP (Daily Breakfast)',
      confirmationNo: 'JWM-99412-DXB',
      roomCategories: [{ roomType: 'Deluxe Marina King Room', rooms: 1 }],
      remark: 'Complimentary late check-out till 2:00 PM subject to availability + anniversary cake.',
      showRemarkToCustomer: true,
      hasOptions: true,
      options: [
        { optionId: 'opt-1', isDefault: true, name: 'JW Marriott Marquis Dubai', rating: '5-Star', roomType: 'Deluxe King Room', priceDifference: 0, remark: 'Base Included (Daily Breakfast)' },
        { optionId: 'opt-2', isDefault: false, name: 'Atlantis, The Palm', rating: '5-Star Luxury', roomType: 'Ocean King Room', priceDifference: 35000, remark: 'Includes Aquaventure Waterpark & Lost Chambers' },
      ],
      images: [
        'https://images.unsplash.com/photo-1566073771259-6a8506099945?w=800&fm=jpg&q=80',
        'https://images.unsplash.com/photo-1590490360182-c33d57733427?w=800&fm=jpg&q=80',
      ],
    },
  });

  await CustomerPayment.create({
    operation: op2._id,
    milestone: 'Booking Advance (Paid)',
    category: 'hotel',
    amount: 30000,
    paidAmount: 30000,
    paidDate: now,
    status: 'paid',
    financeStatus: 'approved',
    paymentMode: 'razorpay',
    transactionId: 'pay_test_seed_hotel_30k',
    dueDate: now,
  });

  const cp2b = await CustomerPayment.create({
    operation: op2._id,
    milestone: 'Balance Before Check-In',
    category: 'hotel',
    amount: 38000,
    paidAmount: 0,
    status: 'upcoming',
    dueDate: inDays(7),
  });
  cp2b.paymentLink = `${clientWebBase}/pay-installment/${cp2b._id}`;
  cp2b.paymentLinkEnabled = true;
  await cp2b.save();

  await Enquiry.findByIdAndUpdate(enq2._id, { unifiedBookingId: mbId2 });

  // ── 4. OP 3: MIX & MATCH COMBO (TRAIN + ACTIVITY PHOTOS/POINTS + TRANSFER LEGS + PENDING APPROVAL) ──
  const mbId3 = await getNextMicroId();
  const tok3 = crypto.randomBytes(16).toString('hex');
  const op3 = await Operation.create({
    operationId: mbId3,
    operationCategory: 'micro',
    microServiceTypes: ['train', 'activity', 'cab'],
    publicToken: tok3,
    enquiry: enq3._id,
    priceUnit: 'group',
    customer: { name: 'Dummy Combo User', email: enq3.email, phone: enq3.phone, pax: 3, adults: 3, children: 0 },
    customers: [{ name: 'Dummy Combo User', email: enq3.email, phone: enq3.phone, pax: 3, adults: 3, children: 0 }],
    destination: 'North Goa',
    travelDates: { start: inDays(5), end: inDays(8) },
    salesperson: salesRep?._id,
    assignedTo: opsRep?._id,
    sellingPrice: 41500,
    totalVendorCost: 32500,
    grossProfit: 9000,
    profitPercentage: 22,
    status: 'in-progress',
    notes: 'Station pickup driver details shared 12h prior to arrival at Madgaon.',
    microMeta: {
      seedTag: SEED_TAG,
      title: 'Goa Festive Combo · Vande Bharat + Grand Island Scuba + Innova',
      bookingMode: 'booking',
      isQuote: false,
      placeOfSupply: 'Maharashtra (27)',
      invoiceNumber: `INV-${mbId3.replace('MB-', '')}`,
      invoiceDate: isoDay(0),
      heroImage: 'https://images.unsplash.com/photo-1512343879784-a960bf40e7f2?w=1200&fm=jpg&q=80',
      galleryImages: [
        'https://images.unsplash.com/photo-1507525428034-b723cf961d3e?w=800&fm=jpg&q=80',
        'https://images.unsplash.com/photo-1544551763-46a013bb70d5?w=800&fm=jpg&q=80',
      ],
      inclusions: ['3 Executive Chair train tickets', 'Grand Island scuba diving & boat lunch', 'Private Innova Crysta airport/station transfers'],
      travellers: [
        { id: 'T-1', name: 'Dummy Combo User', type: 'adult', age: 28, phone: enq3.phone },
        { id: 'T-2', name: 'Dummy Combo Guest 2', type: 'adult', age: 29 },
        { id: 'T-3', name: 'Dummy Combo Guest 3', type: 'adult', age: 27 },
      ],
    },
  });

  await OperationTransport.create([
    {
      operation: op3._id,
      type: 'train',
      title: '22229 CSMT–Madgaon Vande Bharat Exp',
      airline: '22229 Vande Bharat Exp',
      flightNumber: 'Coach E1 · Seats 14, 15, 16',
      pnr: '241-8890123',
      referenceCode: '241-8890123',
      vendorName: 'Test IRCTC Rail Desk',
      vendorCost: 13500,
      paidAmount: 13500,
      sellingPrice: 16500,
      paymentStatus: 'paid',
      serviceDate: inDays(5),
      hsnSac: '996411',
      qty: 3,
      qtyUnit: 'Pax',
      gstRate: 5,
      taxMode: 'inclusive',
      details: {
        trainNameNo: '22229 CSMT–Madgaon Vande Bharat Exp',
        pnr: '241-8890123',
        from: 'Mumbai CSMT',
        to: 'Madgaon Jn (MAO)',
        departure: '05:25 AM',
        arrival: '01:10 PM',
        schedule: '05:25 AM → 01:10 PM',
        travelClass: 'Executive Chair (EC)',
        coachBerth: 'Coach E1 · Seats 14, 15, 16',
        points: ['Breakfast & high-tea served onboard'],
      },
      legs: [{ from: 'Mumbai CSMT', to: 'Madgaon Jn (MAO)', date: inDays(5), tripDay: 'Day 1', vehicleType: 'Train', airline: '22229 Vande Bharat Exp', pnr: '241-8890123', departureTime: '05:25 AM', arrivalTime: '01:10 PM' }],
    },
    {
      operation: op3._id,
      type: 'road',
      title: 'Goa Station Pickup & North Goa Sightseeing Cab',
      pnr: 'GOA-CAB-441',
      referenceCode: 'GOA-CAB-441',
      vendorName: 'Test Goa Coastal Fleet',
      vendorCost: 9000,
      paidAmount: 0,
      sellingPrice: 12000,
      paymentStatus: 'pending',
      serviceDate: inDays(5),
      hsnSac: '996601',
      qty: 1,
      qtyUnit: 'Vehicle',
      gstRate: 5,
      taxMode: 'inclusive',
      details: {
        title: 'Private Innova Crysta · Station Transfers & Aguada Tour',
        transportMode: 'Private Transfer',
        vehicleType: 'Innova Crysta',
        legs: [
          { from: 'Madgaon Station', to: 'Calangute Resort', stops: ['Old Goa Basilica', 'Dona Paula'], transferType: 'Private Transfer', vehicleType: 'Innova Crysta' },
          { from: 'Calangute Resort', to: 'Fort Aguada & Chapora', stops: ['Baga Lane', 'Vagator Sunset Point'], transferType: 'Private Transfer', vehicleType: 'Innova Crysta' },
        ],
        detailPoints: ['Driver: Mahesh Naik (+91 98221 55432)', 'AC vehicle with fuel, tolls & state permit included'],
        images: ['https://images.unsplash.com/photo-1549317661-bd82d8ce072f?w=800&fm=jpg&q=80'],
      },
      legs: [{ from: 'Madgaon Station', to: 'Calangute Resort', date: inDays(5), tripDay: 'Day 1', vehicleType: 'Innova Crysta', driverName: 'Mahesh Naik', driverContact: '+91 98221 55432', vehicleNumber: 'GA-07-T-4412' }],
    },
  ]);

  await OperationActivity.create({
    operation: op3._id,
    title: 'Grand Island Scuba Diving & Longtail Boat Trip',
    description: 'Guided scuba session + underwater GoPro video + BBQ boat lunch',
    date: inDays(6),
    duration: '08:30 AM – 03:30 PM',
    tripDay: 'Day 2',
    vendorName: 'Test Goa Watersports',
    vendorCost: 10000,
    paidAmount: 0,
    sellingPrice: 13000,
    paymentStatus: 'pending',
    referenceCode: 'SCUBA-GOA-312',
    hsnSac: '998552',
    qty: 3,
    qtyUnit: 'Pax',
    gstRate: 5,
    taxMode: 'inclusive',
    details: {
      activityName: 'Grand Island Scuba Diving & Watersports',
      venue: 'Coco Beach Jetty, Nerul',
      date: isoDay(6),
      timeSlot: '08:30 AM – 03:30 PM',
      ticketCode: 'SCUBA-GOA-312',
      activityItems: [
        {
          title: 'PADI Intro Scuba Dive at Grand Island',
          description: '25 min underwater guided dive with free GoPro video reel',
          image: 'https://images.unsplash.com/photo-1544551763-46a013bb70d5?w=800&fm=jpg&q=80',
        },
        {
          title: 'Dolphin Sightseeing & Island BBQ Lunch',
          description: 'Longtail boat cruise past Aguada & buffet lunch on beach',
          image: 'https://images.unsplash.com/photo-1507525428034-b723cf961d3e?w=800&fm=jpg&q=80',
        },
      ],
      inclusionsList: ['All scuba gear & instructor briefing', 'GoPro underwater video', 'Chilled beverages & buffet lunch'],
    },
  });

  await CustomerPayment.create({
    operation: op3._id,
    milestone: 'Full Combo Payment (UPI Pending Finance)',
    category: 'all',
    amount: 41500,
    paidAmount: 0,
    status: 'upcoming',
    financeStatus: 'pending_approval',
    requestedBy: salesRep?._id,
    financeDetails: {
      paidAmount: 41500,
      mode: 'UPI / QR',
      transactionId: 'UTR-TEST-667890',
      remarks: 'Test Seed — approve in Finance Approvals tab',
      requestedBy: salesRep?._id,
    },
    dueDate: now,
  });

  await Enquiry.findByIdAndUpdate(enq3._id, { unifiedBookingId: mbId3 });

  // ── 5. OP 4: COMPLETED ANDAMAN FERRY + WATER ACTIVITY ─────────────────────
  const mbId4 = await getNextMicroId();
  const tok4 = crypto.randomBytes(16).toString('hex');
  const op4 = await Operation.create({
    operationId: mbId4,
    operationCategory: 'micro',
    microServiceTypes: ['cab', 'activity'],
    publicToken: tok4,
    priceUnit: 'group',
    customer: { name: 'Dummy Ferry User', email: 'dummy.ferry@example.com', phone: '+91 98205 55005', pax: 2, adults: 2, children: 0 },
    customers: [{ name: 'Dummy Ferry User', email: 'dummy.ferry@example.com', phone: '+91 98205 55005', pax: 2, adults: 2, children: 0 }],
    destination: 'Havelock Island, Andaman',
    travelDates: { start: inDays(-5), end: inDays(-2) },
    salesperson: salesRep?._id,
    assignedTo: opsRep?._id,
    sellingPrice: 24000,
    totalVendorCost: 18200,
    grossProfit: 5800,
    profitPercentage: 24,
    status: 'completed',
    microMeta: {
      seedTag: SEED_TAG,
      title: 'Andaman Makruzz Ferry + Elephant Beach Sea Walk',
      bookingMode: 'booking',
      isQuote: false,
      placeOfSupply: 'Maharashtra (27)',
      invoiceNumber: `INV-${mbId4.replace('MB-', '')}`,
      invoiceDate: isoDay(-6),
      heroImage: 'https://images.unsplash.com/photo-1514282401047-d79a71a590e8?w=1200&fm=jpg&q=80',
      galleryImages: [
        'https://images.unsplash.com/photo-1507525428034-b723cf961d3e?w=800&fm=jpg&q=80',
        'https://images.unsplash.com/photo-1544551763-46a013bb70d5?w=800&fm=jpg&q=80',
      ],
      travellers: [
        { id: 'T-1', name: 'Dummy Ferry User', type: 'adult', age: 35, phone: '+91 98205 55005' },
        { id: 'T-2', name: 'Dummy Ferry Guest 2', type: 'adult', age: 33 },
      ],
    },
  });

  await OperationTransport.create({
    operation: op4._id,
    type: 'ferry',
    title: 'Makruzz Pearl Ferry · Port Blair → Havelock → Neil',
    airline: 'Makruzz Cruise',
    pnr: 'MKZ-77412-AND',
    referenceCode: 'MKZ-77412-AND',
    vendorName: 'Test Andaman Cruise Desk',
    vendorCost: 10200,
    paidAmount: 10200,
    sellingPrice: 13500,
    paymentStatus: 'paid',
    serviceDate: inDays(-5),
    hsnSac: '996415',
    qty: 2,
    qtyUnit: 'Pax',
    gstRate: 5,
    taxMode: 'inclusive',
    details: {
      title: 'Makruzz Premium Cruise · Island Hopping',
      transportMode: 'Ferry / Speed Boat',
      vehicleType: 'Makruzz Pearl Catamaran',
      legs: [
        { from: 'Haddo Jetty (Port Blair)', to: 'Havelock Jetty', stops: [], transferType: 'Ferry / Cruise', vehicleType: 'Makruzz Deluxe Class' },
        { from: 'Havelock Jetty', to: 'Neil Island Jetty', stops: [], transferType: 'Ferry / Cruise', vehicleType: 'Makruzz Deluxe Class' },
      ],
      detailPoints: ['Deck P14, P15 confirmed', 'Report 45 mins prior at Haddo Jetty'],
      images: ['https://images.unsplash.com/photo-1544551763-46a013bb70d5?w=800&fm=jpg&q=80'],
    },
    legs: [{ from: 'Haddo Jetty (Port Blair)', to: 'Havelock Jetty', date: inDays(-5), tripDay: 'Day 1', vehicleType: 'Makruzz Ferry', pnr: 'MKZ-77412-AND', departureTime: '08:00 AM', arrivalTime: '09:30 AM' }],
  });

  await OperationActivity.create({
    operation: op4._id,
    title: 'Elephant Beach Sea Walk & Snorkeling Pass',
    description: 'Boat shuttle from Havelock Jetty + guided Sea Walk helmet dive',
    date: inDays(-4),
    duration: '09:00 AM – 01:00 PM',
    tripDay: 'Day 2',
    vendorName: 'Test Andaman Dive Centre',
    vendorCost: 8000,
    paidAmount: 8000,
    sellingPrice: 10500,
    paymentStatus: 'paid',
    referenceCode: 'ELP-SEA-209',
    hsnSac: '998552',
    qty: 2,
    qtyUnit: 'Pax',
    gstRate: 5,
    taxMode: 'inclusive',
    details: {
      activityName: 'Elephant Beach Sea Walk & Snorkeling',
      venue: 'Elephant Beach Jetty, Havelock',
      date: isoDay(-4),
      timeSlot: '09:00 AM – 01:00 PM',
      ticketCode: 'ELP-SEA-209',
      activityItems: [
        {
          title: 'Elephant Beach Guided Sea Walk',
          description: 'Undersea coral walk with underwater photography included',
          image: 'https://images.unsplash.com/photo-1544551763-46a013bb70d5?w=800&fm=jpg&q=80',
        },
        {
          title: 'Radhanagar & Elephant Beach Reef Snorkeling',
          description: 'Gear & instructor assistance included at Havelock jetty',
          image: 'https://images.unsplash.com/photo-1514282401047-d79a71a590e8?w=800&fm=jpg&q=80',
        },
      ],
      inclusionsList: ['Speed boat transfer', 'Sea walk photos included', 'Life jackets & locker'],
      images: ['https://images.unsplash.com/photo-1507525428034-b723cf961d3e?w=800&fm=jpg&q=80'],
    },
  });

  await CustomerPayment.create({
    operation: op4._id,
    milestone: 'Full Payment',
    category: 'all',
    amount: 24000,
    paidAmount: 24000,
    paidDate: inDays(-6),
    status: 'paid',
    financeStatus: 'approved',
    paymentMode: 'razorpay',
    transactionId: 'pay_test_seed_ferry_24k',
    dueDate: inDays(-6),
  });

  console.log('\n✅ Seeded 4 Dummy Micro Enquiries & 4 Dummy Micro Operations cleanly!');
  console.log(`   - ${enq1.enquiryId}: Dummy Flight User (Flight Quote -> ${mbId1})`);
  console.log(`   - ${enq2.enquiryId}: Dummy Hotel User (Hotel Options + Partial Pay -> ${mbId2})`);
  console.log(`   - ${enq3.enquiryId}: Dummy Combo User (Train + Activity + Transfer Combo + Pending Finance -> ${mbId3})`);
  console.log(`   - ${enq4.enquiryId}: Dummy Activity User (Unquoted Micro Lead — test "+ Create Micro" button)`);
  console.log(`   - ${mbId4}: Dummy Ferry User (Completed Ferry + Activity)`);
  console.log('\n   Public Quote Links:');
  console.log(`   - ${clientWebBase}/micro-booking/${op1._id}?token=${tok1}`);
  console.log(`   - ${clientWebBase}/micro-booking/${op2._id}?token=${tok2}`);
  console.log('\n   Run with --cleanup anytime to remove ONLY these test records.');

  await mongoose.disconnect();
}

seedMicroTestData().catch((err) => {
  console.error('❌ Seed failed:', err);
  process.exit(1);
});
