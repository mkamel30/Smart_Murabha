import { Router, Request, Response } from 'express';
import prisma from '../lib/prisma.js';
import securityConfigService, { SecurityConfigError } from '../services/securityConfigService.js';
import { adminTickets, authorizeRequest, isLoopback } from '../services/adminTicketService.js';

const router = Router();

// Failed TOTP guesses are budgeted inside authorizeRequest (shared with the email routes).

// Revealing the per-install secret is recovery for the machine's owner, so LAN clients never get it.
router.get('/mfa-secret', (req: Request, res: Response) => {
  if (!isLoopback(req.ip)) {
    return res.status(403).json({ error: 'متاح من الجهاز المحلي فقط' });
  }
  try {
    res.json({ secret: securityConfigService.getConfig().mfaSecret });
  } catch (error) {
    if (error instanceof SecurityConfigError) {
      return res.status(500).json({ error: error.message });
    }
    throw error;
  }
});

router.post('/database/reset', async (req: Request, res: Response) => {
  try {
    // The app has no user accounts, so the code proves possession of this machine's secret.
    // A code from any client is accepted (installed clients may reset from a LAN browser), and a
    // ticket issued by /api/email/otp/verify is accepted for the client that earned it.
    const auth = authorizeRequest(req, { requireLoopback: false });
    if (!auth.ok) {
      if (auth.status === 429 && auth.retryAfterMs) {
        res.set('Retry-After', String(Math.ceil(auth.retryAfterMs / 1000)));
      }
      return res.status(auth.status).json({ error: auth.error });
    }

    // Perform database reset (Wipe sensitive data but keep structure)
    console.log('MFA verified. Resetting database...');

    try {
      // Delete in strict dependency order
      console.log('Clearing Payments...');
      await prisma.payment.deleteMany();

      console.log('Clearing Installments...');
      await prisma.installment.deleteMany();

      console.log('Clearing Sales...');
      await prisma.machineSale.deleteMany();

      console.log('Clearing Follow-ups...');
      await prisma.followUp.deleteMany();

      console.log('Clearing Customers...');
      await prisma.customer.deleteMany();

      adminTickets.revokeAll();
      console.log('Database reset complete.');
      res.json({ message: 'تم تصفير قاعدة البيانات بنجاح' });
    } catch (dbError: any) {
      console.error('Database deletion failed:', dbError);
      throw dbError;
    }
  } catch (error: any) {
    if (error instanceof SecurityConfigError) {
      console.error('MFA config unreadable:', error.hint);
      res.status(500).json({ error: error.message });
      return;
    }
    console.error('Reset failed:', error);
    res.status(500).json({
      error: 'فشل في تصفير قاعدة البيانات',
      details: error?.message
    });
  }
});

export default router;
