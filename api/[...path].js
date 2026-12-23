import { app, ready } from '../server.js';

export default async function handler(req, res) {
  try {
    await ready;
    return app(req, res);
  } catch (error) {
    console.error('Vercel API initialization failed:', error?.message || error);
    return res.status(503).json({ error: 'الخدمة غير جاهزة حالياً. حاول مرة أخرى.' });
  }
}
