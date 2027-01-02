import express from 'express';
import {
  createCoupon,
  getCoupons,
  getCoupon,
  updateCoupon,
  deleteCoupon,
  validateCoupon,
  getBestAutoApplyCoupon,
} from '../controllers/couponController.js';
import { adminOnly, optionalProtect, protect, staffOnly } from '../middleware/auth.js';

const router = express.Router();

// Public / logged-in route for checkout validation & auto-apply lookup
router.post('/validate', optionalProtect, validateCoupon);
router.post('/auto-apply', optionalProtect, getBestAutoApplyCoupon);

// Staff+ can view & request discount codes (<= 10% self-approved; > 10% requires Accounts/Admin approval)
router.use(protect);

router
  .route('/')
  .get(staffOnly, getCoupons)
  .post(staffOnly, createCoupon);

router
  .route('/:id')
  .get(staffOnly, getCoupon)
  .put(adminOnly, updateCoupon)
  .delete(adminOnly, deleteCoupon);

export default router;
