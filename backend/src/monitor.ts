/**
 * Monitor de saúde — roda a cada 5 min, envia email se status != ok
 */
import { Resend } from 'resend';

const RESEND_API_KEY = process.env.RESEND_API_KEY ?? '';
const MONITOR_TOKEN  = process.env.MONITOR_TOKEN ?? '';
const BACKEND_URL    = process.env.BACKEND_URL ?? 'https://asphalt-hoops-production.up.railway.app';
const ALERT_TO       = 'hacktechfarm@proton.me';
const ALERT_FROM     = 'Asphalt Hoops Monitor <onboarding@resend.dev>';
const INTERVAL_MS    = 5 * 60 * 1000;

let lastStatus: string | null = null;
const resend = new Resend(RESEND_API_KEY);

async function checkHealth(): Promise<void> {
  try {
    const res = await fetch(`${BACKEND_URL}/api/health/summary`, {
      headers: { Authorization: `Bearer ${MONITOR_TOKEN}` },
      signal: AbortSignal.timeout(10000),
    });
    const data = await res.json() as any;
    const status: string = data.status ?? 'unknown';
    const checks: any[] = data.checks ?? [];
    console.log(`[monitor] ${new Date().toISOString()} status=${status}`);
    if (status !== 'ok') {
      if (lastStatus !== status) await sendAlert(status, checks);
    } else if (lastStatus && lastStatus !== 'ok') {
      await sendResolved();
    }
    lastStatus = status;
  } catch (err: any) {
    console.error('[monitor] erro:', err?.message);
    if (lastStatus !== 'down') {
      await sendAlert('down', [{ name: 'monitor', status: 'down', detail: err?.message ?? 'timeout' }]);
      lastStatus = 'down';
    }
  }
}

async function sendAlert(status: string, checks: any[]): Promise<void> {
  if (!RESEND_API_KEY) return;
  const emoji = status === 'down' ? '🔴' : '🟡';
  const rows = checks.filter(c => c.status !== 'ok').map(c =>
    `<tr><td style="padding:6px 12px;border-bottom:1px solid #222">${c.name}</td>
     <td style="padding:6px 12px;border-bottom:1px solid #222;color:${c.status==='down'?'#ef4444':'#f97316'}">${c.status}</td>
     <td style="padding:6px 12px;border-bottom:1px solid #222;color:#aaa">${c.detail ?? ''}</td></tr>`
  ).join('');
  await resend.emails.send({
    from: ALERT_FROM, to: ALERT_TO,
    subject: `${emoji} Asphalt Hoops ${status.toUpperCase()} — ${new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}`,
    html: `<div style="font-family:sans-serif;background:#0a0a0a;color:#f0f0f0;padding:24px;border-radius:12px">
      <h2 style="color:${status==='down'?'#ef4444':'#f97316'};margin-top:0">${emoji} Sistema ${status.toUpperCase()}</h2>
      <table style="width:100%;border-collapse:collapse;background:#111;border-radius:8px">
        <thead><tr style="background:#1a1a1a">
          <th style="padding:8px 12px;text-align:left">Check</th>
          <th style="padding:8px 12px;text-align:left">Status</th>
          <th style="padding:8px 12px;text-align:left">Detalhe</th>
        </tr></thead><tbody>${rows}</tbody>
      </table>
      <p style="color:#666;font-size:12px;margin-top:16px">${new Date().toISOString()} · Asphalt Hoops Monitor</p>
    </div>`,
  });
  console.log('[monitor] alerta enviado');
}

async function sendResolved(): Promise<void> {
  if (!RESEND_API_KEY) return;
  await resend.emails.send({
    from: ALERT_FROM, to: ALERT_TO,
    subject: `✅ Asphalt Hoops RESOLVIDO — ${new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}`,
    html: `<div style="font-family:sans-serif;background:#0a0a0a;color:#f0f0f0;padding:24px;border-radius:12px">
      <h2 style="color:#22c55e;margin-top:0">✅ Sistema voltou ao normal</h2>
      <p style="color:#aaa">Todos os checks estão OK.</p>
      <p style="color:#666;font-size:12px">${new Date().toISOString()} · Asphalt Hoops Monitor</p>
    </div>`,
  });
  console.log('[monitor] resolução enviada');
}

export function startMonitor(): void {
  if (!MONITOR_TOKEN) { console.warn('[monitor] MONITOR_TOKEN ausente — monitor desativado'); return; }
  if (!RESEND_API_KEY) { console.warn('[monitor] RESEND_API_KEY ausente — alertas desativados'); }
  console.log('[monitor] iniciado, intervalo 5 min');
  checkHealth();
  setInterval(checkHealth, INTERVAL_MS);
}
