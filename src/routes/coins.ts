import { Router } from 'express';
import { adminOnly, protect, staffOnly } from '../middleware/auth.js';
import {
  approveOrRejectCoinLot,
  getCustomerWallet,
  getLedger,
  getMyWallet,
  issueCoins,
  markLotWhatsappAlertSent,
  saveCoinConfig,
  triggerExpirySweep,
} from '../controllers/coinController.js';

const router = Router();

// Customer & logged-in user routes
router.get('/wallet', protect, getMyWallet);

// Staff & Finance routes
router.get('/ledger', protect, staffOnly, getLedger);
router.get('/user/:userId', protect, staffOnly, getCustomerWallet);
router.post('/issue', protect, staffOnly, issueCoins);
router.post('/lots/:lotId/whatsapp-sent', protect, staffOnly, markLotWhatsappAlertSent);

// Admin / Finance approval & configuration routes
router.post('/approvals/:lotId', protect, adminOnly, approveOrRejectCoinLot);
router.put('/config', protect, adminOnly, saveCoinConfig);
router.post('/sweep-expiry', protect, adminOnly, triggerExpirySweep);

export default router;
