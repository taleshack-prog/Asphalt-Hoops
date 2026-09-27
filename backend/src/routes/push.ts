import { Router, Response } from 'express';
import webpush from 'web-push';
import { pool } from '../db';
import { authMiddleware, AuthRequest } from '../middleware/auth';

const router = Router();

webpush.setVapidDetails(
  'mailto:hacktechfarm@proton.me',
  process.env.VAPID_PUBLIC_KEY!,
  process.env.VAPID_PRIVATE_KEY!
);

router.post('/subscribe', authMiddleware, async (req: AuthRequest, res: Response): Promise<void> => {
  const { subscription } = req.body;
  if (!subscription?.endpoint) { res.status(400).json({ error: 'subscription invalida' }); return; }
  try {
    await pool.query(
      `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (endpoint) DO UPDATE SET user_id=$1, p256dh=$3, auth=$4`,
      [req.userId, subscription.endpoint, subscription.keys.p256dh, subscription.keys.auth]
    );
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Erro ao salvar subscription' }); }
});

router.delete('/subscribe', authMiddleware, async (req: AuthRequest, res: Response): Promise<void> => {
  const { endpoint } = req.body;
  try {
    await pool.query('DELETE FROM push_subscriptions WHERE endpoint=$1', [endpoint]);
    res.json({ ok: true });
  } catch { res.status(500).json({ error: 'Erro' }); }
});

router.get('/vapid-public-key', (_req, res: Response) => {
  res.json({ key: process.env.VAPID_PUBLIC_KEY });
});

export default router;

export async function sendPushToAll(payload: object, excludeUserId?: number): Promise<void> {
  try {
    const result = await pool.query(
      excludeUserId
        ? 'SELECT * FROM push_subscriptions WHERE user_id != $1'
        : 'SELECT * FROM push_subscriptions',
      excludeUserId ? [excludeUserId] : []
    );
    const json = JSON.stringify(payload);
    await Promise.allSettled(result.rows.map(row =>
      webpush.sendNotification(
        { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } },
        json
      ).catch(async (err: any) => {
        if (err.statusCode === 410 || err.statusCode === 404) {
          await pool.query('DELETE FROM push_subscriptions WHERE endpoint=$1', [row.endpoint]);
        }
      })
    ));
  } catch (e) { console.error('[push] erro ao enviar:', e); }
}
