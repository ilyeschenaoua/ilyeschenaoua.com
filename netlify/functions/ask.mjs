// Server side of the "Ask about Elyas" chat. The page sends the conversation here,
// this function adds the rules and facts and asks Claude, then returns the answer.
// The API key lives only in Netlify's environment variables (ANTHROPIC_API_KEY), never in the page.
import Anthropic from '@anthropic-ai/sdk';
import '../../askdata.js'; // sets globalThis.ASK, the same facts the page uses

const { RULES } = globalThis.ASK;
const MODEL = 'claude-haiku-5-5'; // the cheapest current Claude model, plenty for short answers
const PER_HOUR = 20;              // questions one visitor can ask per hour
const ALLOWED = /^https:\/\/((www\.)?ilyeschenaoua\.com|([a-z0-9-]+--)?ilyes-saad\.netlify\.app)$|^http:\/\/localhost(:\d+)?$/;

const client = new Anthropic({ maxRetries: 1, timeout: 25000 });
const seen = new Map(); // visitor ip -> times of recent questions (kept while this server copy stays warm)

const reply = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
});

function tooMany(ip) {
  const now = Date.now(), recent = (seen.get(ip) || []).filter(t => now - t < 3600e3);
  if (recent.length >= PER_HOUR) return true;
  recent.push(now); seen.set(ip, recent);
  if (seen.size > 5000) seen.clear();
  return false;
}

export default async (req, context) => {
  if (req.method !== 'POST') return reply({ error: 'method' }, 405);
  const origin = req.headers.get('origin');
  if (origin && !ALLOWED.test(origin)) return reply({ error: 'origin' }, 403);
  if (!process.env.ANTHROPIC_API_KEY) return reply({ error: 'off' }, 503);
  if (tooMany(context.ip || 'unknown')) return reply({ error: 'limit' }, 429);

  let body;
  try { body = await req.json(); } catch { return reply({ error: 'bad' }, 400); }
  // keep only the last 10 plain text turns, each cut to a sane length
  const messages = (Array.isArray(body && body.messages) ? body.messages : [])
    .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .slice(-10)
    .map(m => ({ role: m.role, content: m.content.slice(0, 1500) }));
  while (messages.length && messages[0].role !== 'user') messages.shift();
  if (!messages.length || messages[messages.length - 1].role !== 'user') return reply({ error: 'bad' }, 400);

  try {
    const res = await client.messages.create({
      model: MODEL,
      max_tokens: 700,
      thinking: { type: 'disabled' },   // short factual answers, no need to think first
      output_config: { effort: 'low' },
      // the rules and facts are identical on every call, so Claude caches them and they cost less
      system: [{ type: 'text', text: RULES, cache_control: { type: 'ephemeral' } }],
      messages
    });
    if (res.stop_reason === 'refusal') return reply({ error: 'refused' });
    const text = res.content.filter(b => b.type === 'text').map(b => b.text).join('').trim();
    return text ? reply({ text }) : reply({ error: 'empty' }, 502);
  } catch (e) {
    if (e instanceof Anthropic.RateLimitError) return reply({ error: 'busy' }, 429);
    console.error('ask failed', e && e.status, e && e.message);
    return reply({ error: 'upstream' }, 502); // includes an empty credit balance or a bad key
  }
};

export const config = { path: '/api/ask' };
