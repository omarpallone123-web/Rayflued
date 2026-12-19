import 'dotenv/config';
import express from 'express';
import { readFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
  console.error('Missing SUPABASE_URL or SUPABASE_ANON_KEY (see .env)');
  process.exit(1);
}

const INDEX_HTML = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
const ID_RE = /^[a-f0-9]{32}$/;
const MAX_BYTES = 1048576;
const clientOpts = { auth: { persistSession: false, autoRefreshToken: false } };

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '2mb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  next();
});

/* ---------- helpers ---------- */
const anon = () => createClient(SUPABASE_URL, SUPABASE_ANON_KEY, clientOpts);

// Verifies the JWT server-side, checks admin status, and returns a client that
// runs AS the user, so Row Level Security applies to every query.
async function requireAdmin(req, res) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  if (!token) { res.status(401).json({ error: 'Not signed in' }); return false; }
  const db = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { ...clientOpts, global: { headers: { Authorization: `Bearer ${token}` } } });
  const { data, error } = await db.auth.getUser(token);
  if (error || !data?.user) { res.status(401).json({ error: 'Session expired. Sign in again.' }); return false; }
  const { data: isAdmin, error: e2 } = await db.rpc('vault_is_admin');
  if (e2 || isAdmin !== true) { res.status(403).json({ error: 'This account is not the vault administrator.' }); return false; }
  req.db = db;
  return true;
}
const admin = (fn) => async (req, res, next) => {
  try {
    if (await requireAdmin(req, res)) await fn(req, res);
  } catch (e) { next(e); }
};

function baseUrl(req) {
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  let proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0];
  if (/^(localhost|127\.|192\.168\.|10\.)/.test(host || '')) proto = 'http';
  return `${proto}://${host}`;
}
function decorate(req, row) {
  const url = `${baseUrl(req)}/s/${row.script_id}`;
  return { ...row, url, loadstring: `loadstring(game:HttpGet("${url}"))()` };
}
const cleanName = (n) => String(n ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 80);

/* ---------- pages ---------- */
app.get('/', (req, res) => res.type('html').send(INDEX_HTML));

app.get('/api/config', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  // The anon/publishable key is meant to be public. RLS + server checks protect the data.
  res.json({ supabaseUrl: SUPABASE_URL, supabaseAnonKey: SUPABASE_ANON_KEY });
});

/* ---------- admin API ---------- */
app.get('/api/list', admin(async (req, res) => {
  const { data, error, count } = await req.db
    .from('vault_scripts')
    .select('script_id,name,size_bytes,created_at,updated_at', { count: 'exact' })
    .order('created_at', { ascending: false });
  if (error) throw new Error(error.message);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ total: count ?? data.length, scripts: data.map((r) => decorate(req, r)) });
}));

// Editor fetch (admin only, JSON)
app.get('/api/get', admin(async (req, res) => {
  const id = String(req.query.id || '');
  if (!ID_RE.test(id)) return res.status(400).json({ error: 'Invalid script ID.' });
  const { data, error } = await req.db.from('vault_scripts')
    .select('script_id,name,content,size_bytes,created_at,updated_at').eq('script_id', id).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return res.status(404).json({ error: 'Script not found.' });
  res.setHeader('Cache-Control', 'no-store');
  res.json(data);
}));

async function saveScript(req, res) {
  const isUpdate = req.method === 'PUT';
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const name = cleanName(body.name);
  const content = typeof body.content === 'string' ? body.content : null;
  if (!name) return res.status(400).json({ error: 'Script name is required.' });
  if (content === null || !content.trim()) return res.status(400).json({ error: 'Script is empty.' });
  const size = Buffer.byteLength(content, 'utf8');
  if (size > MAX_BYTES) return res.status(413).json({ error: 'Script is larger than 1 MB.' });
  const cols = 'script_id,name,size_bytes,created_at,updated_at';
  let q;
  if (isUpdate) {
    const id = String(body.script_id || '');
    if (!ID_RE.test(id)) return res.status(400).json({ error: 'Invalid script ID.' });
    q = req.db.from('vault_scripts').update({ name, content, size_bytes: size }).eq('script_id', id).select(cols).maybeSingle();
  } else {
    q = req.db.from('vault_scripts').insert({ name, content, size_bytes: size }).select(cols).single();
  }
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  if (!data) return res.status(404).json({ error: 'Script not found.' });
  res.status(isUpdate ? 200 : 201).json(decorate(req, data));
}
app.post('/api/upload', admin(saveScript));
app.put('/api/upload', admin(saveScript));

app.delete('/api/delete', admin(async (req, res) => {
  const id = String(req.body?.script_id || req.query.id || '');
  if (!ID_RE.test(id)) return res.status(400).json({ error: 'Invalid script ID.' });
  const { data, error } = await req.db.from('vault_scripts').delete().eq('script_id', id).select('script_id');
  if (error) throw new Error(error.message);
  if (!data?.length) return res.status(404).json({ error: 'Script not found.' });
  res.json({ deleted: id });
}));

/* ---------- loader (what Roblox's game:HttpGet calls) ---------- */
// HttpGet cannot send a login, so this works like a private link: only an exact,
// unguessable 32-char ID returns anything, and nothing can be listed anonymously.
// A normal browser tab sends these headers; Roblox/executors do not.
const isBrowser = (req) =>
  req.headers['sec-fetch-dest'] === 'document' ||
  req.headers['sec-fetch-mode'] === 'navigate' ||
  String(req.headers.accept || '').includes('text/html');

app.get('/s/:id', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Vary', 'Accept, Sec-Fetch-Mode, Sec-Fetch-Dest');
  if (isBrowser(req)) return res.redirect(302, '/');
  res.type('text/plain; charset=utf-8');
  const id = String(req.params.id || '');
  if (!ID_RE.test(id)) return res.status(404).send('-- not found');
  try {
    const { data, error } = await anon().rpc('vault_get_script_content', { p_script_id: id });
    if (error) throw new Error(error.message);
    if (typeof data !== 'string') return res.status(404).send('-- not found');
    res.send(data);
  } catch (e) {
    console.error(e);
    res.status(500).send('-- server error');
  }
});

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: err?.message || 'Server error' });
});

// Local / any Node host: listen. On Vercel the exported app is used instead.
if (!process.env.VERCEL) {
  const port = process.env.PORT || 3000;
  app.listen(port, () => console.log(`Vault Script running on http://localhost:${port}`));
}
export default app;
