import { Router } from 'express';
import {
  createOrder,
  verifyPayment,
  getPaymentConfig,
  generatePaymentLink,
  generateBookingPayLink,
  getPublicBookingPaymentDetails,
  createPublicBookingOrder,
  verifyPublicBookingPayment,
} from '../controllers/paymentController.js';
import { protect, optionalProtect, staffOnly } from '../middleware/auth.js';

const router = Router();

// Public — frontend fetches this before showing the booking form
router.get('/config/:packageId', getPaymentConfig);

// Protected — requires login
router.post('/create-order', protect, createOrder);
router.post('/verify', protect, verifyPayment);

// Admin / Staff only
router.post('/create-link', protect, generatePaymentLink);
router.post('/booking-link/:bookingId', protect, staffOnly, generateBookingPayLink);

// Public token-verified — staff fills booking info, client reviews summary & pays
router.get('/public-booking/:bookingId/details', getPublicBookingPaymentDetails);
router.post('/public-booking/:bookingId/create-order', optionalProtect, createPublicBookingOrder);
router.post('/public-booking/:bookingId/verify', verifyPublicBookingPayment);

export default router;
