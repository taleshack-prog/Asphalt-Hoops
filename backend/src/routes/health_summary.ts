import { Router, Request, Response } from 'express';
import { timingSafeEqual, createHash } from 'crypto';
import { pool } from '../db';

const router = Router();

// ---------------------------------------------------------------------------
// Cache simples em memória (~30 s)
// ---------------------------------------------------------------------------
let cache: { ts: number; body: object } | null = null;
const CACHE_TTL = 30_000; // ms

// ---------------------------------------------------------------------------
// Comparação de token em tempo constante (evita timing attacks)
// ---------------------------------------------------------------------------
function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

// ---------------------------------------------------------------------------
// Helpers de verificação individuais
// ---------------------------------------------------------------------------
type CheckResult = { name: string; status: 'ok' | 'degraded' | 'down'; detail: string };

async function checkBanco(): Promise<CheckResult> {
  try {
    await pool.query('SELECT 1');
    return { name: 'banco', status: 'ok', detail: '' };
  } catch (e: any) {
    return { name: 'banco', status: 'down', detail: e?.message ?? 'falha no banco' };
  }
}

async function checkMigracoes(): Promise<CheckResult> {
  const tables = ['users', 'courts', 'matches', 'chat_messages', 'private_messages', 'feedback', 'password_resets'];
  try {
    const res = await pool.query(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = ANY($1)`,
      [tables]
    );
    const found = res.rows.map((r: any) => r.table_name as string);
    const missing = tables.filter(t => !found.includes(t));
    if (missing.length > 0) {
      return { name: 'migracoes', status: 'down', detail: `tabelas ausentes: ${missing.join(', ')}` };
    }
    return { name: 'migracoes', status: 'ok', detail: '' };
  } catch (e: any) {
    return { name: 'migracoes', status: 'down', detail: e?.message ?? 'erro ao verificar tabelas' };
  }
}

async function checkConfig(): Promise<CheckResult> {
  const required = ['DATABASE_URL', 'JWT_SECRET', 'ADMIN_KEY', 'ANTHROPIC_API_KEY', 'RESEND_API_KEY'];
  const missing = required.filter(k => !process.env[k]);
  if (missing.length > 0) {
    // Não revela quais estão ausentes
    return { name: 'config', status: 'down', detail: 'variáveis de ambiente obrigatórias ausentes' };
  }
  return { name: 'config', status: 'ok', detail: '' };
}

async function checkOscar(): Promise<CheckResult> {
  if (!process.env.ANTHROPIC_API_KEY) {
    return { name: 'oscar', status: 'down', detail: 'ANTHROPIC_API_KEY ausente' };
  }
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2000);
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': process.env.ANTHROPIC_API_KEY!,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 1,
        messages: [{ role: 'user', content: 'ping' }],
      }),
      signal: controller.signal,
    });
    clearTimeout(timeout);
    if (res.status === 401 || res.status === 403) {
      return { name: 'oscar', status: 'down', detail: 'chave inválida' };
    }
    return { name: 'oscar', status: 'ok', detail: '' };
  } catch (e: any) {
    if (e?.name === 'AbortError') {
      return { name: 'oscar', status: 'degraded', detail: 'timeout (>2 s)' };
    }
    return { name: 'oscar', status: 'degraded', detail: e?.message ?? 'erro ao conectar' };
  }
}

async function checkImagens(): Promise<CheckResult> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2000);
    const res = await fetch('https://res.cloudinary.com/df81p21ip/image/upload/sample.jpg', {
      method: 'HEAD',
      signal: controller.signal,
    });
    clearTimeout(timeout);
    if (res.ok || res.status === 404) {
      // 404 significa que a imagem sample não existe, mas o serviço responde
      return { name: 'imagens', status: 'ok', detail: '' };
    }
    return { name: 'imagens', status: 'degraded', detail: `cloudinary retornou ${res.status}` };
  } catch (e: any) {
    if (e?.name === 'AbortError') {
      return { name: 'imagens', status: 'degraded', detail: 'timeout (>2 s)' };
    }
    return { name: 'imagens', status: 'degraded', detail: e?.message ?? 'erro ao conectar' };
  }
}

async function checkDados(): Promise<CheckResult> {
  try {
    const res = await pool.query(`
      SELECT
        (SELECT COUNT(*) FROM users    WHERE created_at > NOW() - INTERVAL '72 hours') AS novos_usuarios,
        (SELECT COUNT(*) FROM matches  WHERE created_at > NOW() - INTERVAL '72 hours') AS novas_partidas
    `);
    const row = res.rows[0];
    const users   = parseInt(row.novos_usuarios, 10);
    const matches = parseInt(row.novas_partidas, 10);

    // Sem nenhuma atividade em 7 dias → down
    const res7 = await pool.query(`
      SELECT
        (SELECT COUNT(*) FROM users    WHERE created_at > NOW() - INTERVAL '7 days') AS u7,
        (SELECT COUNT(*) FROM matches  WHERE created_at > NOW() - INTERVAL '7 days') AS m7
    `);
    const u7 = parseInt(res7.rows[0].u7, 10);
    const m7 = parseInt(res7.rows[0].m7, 10);

    if (u7 === 0 && m7 === 0) {
      return { name: 'dados', status: 'down', detail: 'sem novos registros nos últimos 7 dias' };
    }
    if (users === 0 && matches === 0) {
      return {
        name: 'dados',
        status: 'degraded',
        detail: `sem novos registros nas últimas 72 h (últimos 7 dias: ${u7} usuários, ${m7} partidas)`,
      };
    }
    return {
      name: 'dados',
      status: 'ok',
      detail: `últimas 72 h: ${users} usuários, ${matches} partidas`,
    };
  } catch (e: any) {
    return { name: 'dados', status: 'down', detail: e?.message ?? 'erro ao consultar dados' };
  }
}

// ---------------------------------------------------------------------------
// Rota GET /summary
// ---------------------------------------------------------------------------
router.get('/summary', async (req: Request, res: Response): Promise<void> => {
  // 1. MONITOR_TOKEN ausente → 503 (fail closed)
  const token = process.env.MONITOR_TOKEN;
  if (!token) {
    res.status(503).end();
    return;
  }

  // 2. Validação do Bearer token em tempo constante
  const auth = (req.headers['authorization'] as string | undefined) ?? '';
  const provided = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!provided || !safeEqual(provided, token)) {
    res.status(401).end();
    return;
  }

  // 3. Cache
  if (cache && Date.now() - cache.ts < CACHE_TTL) {
    res.json(cache.body);
    return;
  }

  // 4. Rodar todos os checks em paralelo com timeout global de 6 s
  const TIMEOUT_MS = 2_000;

  function withTimeout<T>(fn: () => Promise<T>, name: string): Promise<CheckResult> {
    return new Promise<CheckResult>((resolve) => {
      const tid = setTimeout(() => {
        resolve({ name, status: 'degraded', detail: 'timeout global' });
      }, TIMEOUT_MS);
      fn()
        .then(r => { clearTimeout(tid); resolve(r as unknown as CheckResult); })
        .catch(e => { clearTimeout(tid); resolve({ name, status: 'down', detail: e?.message ?? 'erro' }); });
    });
  }

  const [banco, migracoes, config, oscar, imagens, dados] = await Promise.all([
    withTimeout(checkBanco,      'banco'),
    withTimeout(checkMigracoes,  'migracoes'),
    withTimeout(checkConfig,     'config'),
    withTimeout(checkOscar,      'oscar'),
    withTimeout(checkImagens,    'imagens'),
    withTimeout(checkDados,      'dados'),
  ]);

  const checks: CheckResult[] = [banco, migracoes, config, oscar, imagens, dados];

  // 5. Status geral
  const hasDown     = checks.some(c => c.status === 'down');
  const hasDegraded = checks.some(c => c.status === 'degraded');
  const overallStatus = hasDown ? 'down' : hasDegraded ? 'degraded' : 'ok';

  const details = checks
    .filter(c => c.detail)
    .map(c => `${c.name}: ${c.detail}`)
    .join('; ');

  const body = {
    app: 'Asphalt Hoops',
    status: overallStatus,
    detail: details,
    checked_at: new Date().toISOString(),
    checks,
  };

  // 6. Salvar cache
  cache = { ts: Date.now(), body };

  res.json(body);
});

export default router;
