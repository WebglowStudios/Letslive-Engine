import { Router } from 'express';
import {
  createBooking,
  createManualBooking,
  getUserBookings,
  getBookingById,
  cancelBooking,
  getAllBookings,
  updateBookingStatus,
  updateBookingDates,
  updateBookingPassengers,
  updateBookingPrimaryTraveller,
  updateBookingHotelOptions,
  updateBookingTaxInvoice,
  getBookingVoucherData,
  initiateBookingCancellation,
  verifyBookingCancellationOtp,
} from '../controllers/bookingController.js';
import { protect, optionalProtect, requirePermission, managerOnly, staffOnly } from '../middleware/auth.js';

const router = Router();

router.post('/', optionalProtect, createBooking);
router.post('/manual', protect, staffOnly, createManualBooking);
router.get('/', protect, getUserBookings);
router.get('/all', protect, requirePermission('bookings.view'), getAllBookings);
router.get('/:id/voucher-data', protect, getBookingVoucherData);
router.get('/:id', protect, getBookingById);
router.put('/:id/cancel', protect, cancelBooking);
router.post('/:id/cancellation/initiate', protect, staffOnly, initiateBookingCancellation);
router.post('/:id/cancellation/verify-otp', protect, staffOnly, verifyBookingCancellationOtp);
router.put('/:id/status', protect, requirePermission('bookings.update'), updateBookingStatus);
router.put('/:id/dates', protect, managerOnly, updateBookingDates);
router.put('/:id/passengers', protect, requirePermission('bookings.update'), updateBookingPassengers);
router.put('/:id/primary-traveller', protect, requirePermission('bookings.update'), updateBookingPrimaryTraveller);
router.put('/:id/hotel-options', protect, requirePermission('bookings.update'), updateBookingHotelOptions);
router.put('/:id/tax-invoice', protect, requirePermission('bookings.update'), updateBookingTaxInvoice);

export default router;
