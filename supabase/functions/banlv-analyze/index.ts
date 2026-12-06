// 伴侣日记 · 规律分析
//
// 手机把自己的记录发过来（记录本来就在手机上，有些可能还没上传过），这里：
// 1. 用代码算统计：前一天做了某件事 → 第二天思维 / 心情平均分和其它日子比差多少。
//    数数交给代码，AI 只负责把统计表读成人话，避免它自己"数错"或说得太肯定。
// 2. 把统计表和最近的备注交给 OpenAI，要求谨慎措辞，没有明显规律就直说。
// 3. 结果存进 banlv_analyses（发码助手里能看），再返回给手机。
//
// 部署：Supabase 项目 mjsgcvuyousczqexxszs，需要 secret OPENAI_API_KEY。
// SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 由平台自动提供。
// verify_jwt 关闭：网页用的是 publishable key（不是 JWT）；这里自己校验参数并限次。

const OPENAI_API_KEY = Deno.env.get('OPENAI_API_KEY') ?? '';
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
// 先用便宜的 luna；它出错再退回 gpt-4o-mini
const MODELS = ['gpt-5.6-luna', 'gpt-4o-mini'];
const MIN_DAYS = 7;
// 防刷：同一部手机一天最多分析 3 次（正常使用一天一次就够）
const DAILY_LIMIT = 3;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

const MIND: Record<string, number> = { sharp: 5, normal: 4, bitslow: 3, slow: 2, confused: 1 };
const MOOD: Record<string, number> = { happy: 5, calm: 4, so: 3, low: 2, irritable: 2, anxious: 1 };
const SLEEP_ZH: Record<string, string> = { good: '睡得好', so: '睡眠一般', bad: '睡得不好' };
const EXMIN_ZH: Record<string, string> = { lt30: '运动半小时内', '30-60': '运动半小时到1小时', gt60: '运动1小时以上' };
const MIND_ZH: Record<string, string> = { sharp: '很清楚', normal: '正常', bitslow: '有点慢', slow: '很慢', confused: '糊涂' };
const MOOD_ZH: Record<string, string> = { happy: '开心', calm: '平静', so: '一般', low: '低落', irritable: '烦躁', anxious: '焦虑' };

type Rec = {
  date: string; mind?: string; mood?: string; sleep?: string; exMin?: string; weather?: string;
  activity?: string[]; exercise?: string[]; food?: string[]; meds?: string[]; note?: string;
};

const avg = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
const r1 = (x: number) => Math.round(x * 100) / 100;
function prevKey(k: string) {
  const [y, m, d] = k.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d - 1));
  return t.toISOString().slice(0, 10);
}
// 一天里的"因素"：前一天的这些 → 看第二天的状态
function factors(r: Rec): string[] {
  const f: string[] = [];
  for (const [g, zh] of [['activity', '活动'], ['exercise', '运动'], ['food', '饮食'], ['meds', '药']] as const)
    for (const x of r[g] ?? []) f.push(`${zh}:${x}`);
  // 睡眠记的是"昨晚"，只和当天比（见下面），不算前一天的因素
  if (r.exMin && EXMIN_ZH[r.exMin]) f.push(EXMIN_ZH[r.exMin]);
  if ((r.exercise ?? []).length === 0) f.push('没有运动');
  return f;
}

function computeStats(recs: Rec[]) {
  const by: Record<string, Rec> = {};
  for (const r of recs) by[r.date] = r;
  const days = recs.filter((r) => MIND[r.mind ?? ''] != null).sort((a, b) => (a.date < b.date ? -1 : 1));
  const mindAll = days.map((r) => MIND[r.mind!]);
  const moodAll = days.filter((r) => MOOD[r.mood ?? ''] != null).map((r) => MOOD[r.mood!]);

  // 有"前一天记录"的日子才能比较
  const pairs = days.map((r) => ({ r, p: by[prevKey(r.date)] })).filter((x) => x.p);
  const all = new Set<string>();
  pairs.forEach(({ p }) => factors(p).forEach((f) => all.add(f)));
  // 睡眠是"昨晚"，记在当天，所以当天的睡眠也单独比一下
  const findings: { factor: string; when: string; withN: number; withoutN: number; mindDiff: number; moodDiff: number | null }[] = [];
  for (const f of all) {
    const w = pairs.filter(({ p }) => factors(p).includes(f)), wo = pairs.filter(({ p }) => !factors(p).includes(f));
    if (w.length < 2 || wo.length < 2) continue; // 太少没法比
    const md = avg(w.map(({ r }) => MIND[r.mind!])) - avg(wo.map(({ r }) => MIND[r.mind!]));
    const mw = w.filter(({ r }) => MOOD[r.mood ?? ''] != null), mwo = wo.filter(({ r }) => MOOD[r.mood ?? ''] != null);
    const mo = mw.length >= 2 && mwo.length >= 2 ? avg(mw.map(({ r }) => MOOD[r.mood!])) - avg(mwo.map(({ r }) => MOOD[r.mood!])) : null;
    findings.push({ factor: f, when: '前一天', withN: w.length, withoutN: wo.length, mindDiff: r1(md), moodDiff: mo == null ? null : r1(mo) });
  }
  for (const s of ['good', 'bad']) {
    const w = days.filter((r) => r.sleep === s), wo = days.filter((r) => r.sleep && r.sleep !== s);
    if (w.length < 2 || wo.length < 2) continue;
    findings.push({ factor: SLEEP_ZH[s], when: '当天（昨晚的睡眠）', withN: w.length, withoutN: wo.length,
      mindDiff: r1(avg(w.map((r) => MIND[r.mind!])) - avg(wo.map((r) => MIND[r.mind!]))), moodDiff: null });
  }
  findings.sort((a, b) => Math.abs(b.mindDiff) - Math.abs(a.mindDiff));

  const half = Math.floor(days.length / 2);
  return {
    days: days.length,
    from: days[0]?.date, to: days[days.length - 1]?.date,
    mindAvg: r1(avg(mindAll)), moodAvg: moodAll.length ? r1(avg(moodAll)) : null,
    trend: half >= 3 ? { firstHalf: r1(avg(mindAll.slice(0, half))), secondHalf: r1(avg(mindAll.slice(half))) } : null,
    mindCounts: Object.fromEntries(Object.keys(MIND).map((k) => [MIND_ZH[k], days.filter((r) => r.mind === k).length])),
    findings: findings.slice(0, 15),
    recent: days.slice(-14).map((r) => ({
      date: r.date, mind: MIND_ZH[r.mind!], mood: MOOD_ZH[r.mood ?? ''] ?? null,
      note: (r.note ?? '').slice(0, 200) || undefined,
    })),
  };
}

const SYSTEM = `你在帮一位照顾家人的用户看日记里的规律。日记每天记录 TA 的活动、运动、饮食、吃的药和保健品、睡眠，以及当天的心情和"思维状态"（1=糊涂 2=很慢 3=有点慢 4=正常 5=很清楚）。
你拿到的是程序已经算好的统计：某个因素出现的第二天（或当天），思维分平均比其它日子高或低多少（mindDiff，正数=更好），以及各有几天（withN / withoutN）。不要自己重新数数，只根据这些数字说话。

要求：
- 用简体中文，语气温和、像朋友，简洁。
- 只说"可能有关"，不说因果，不下诊断，不提任何疾病名称。
- 只有差别明显（|mindDiff| 大约 ≥ 0.5）且两边都至少有 3 天时，才算"值得留意"；差别小或天数少就不要写成发现。
- 如果没有明显规律，就直接说暂时没有看出明显规律，不要硬凑。
- 可以参考备注里的具体情况，但不要复述隐私细节。
- 建议最多 2 条，具体、容易做到；没有就留空。

只输出 JSON：{"summary": "一两句话的总体情况", "patterns": [{"title": "很短的标题", "detail": "一句话说明，带上大概天数"}], "suggestions": ["..."], "noClearPattern": true 或 false}`;

async function askOpenAI(stats: unknown) {
  let lastErr = '';
  for (const model of MODELS) {
    const isReasoning = model.startsWith('gpt-5');
    const body: Record<string, unknown> = {
      model,
      messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: JSON.stringify(stats) }],
      response_format: { type: 'json_object' },
    };
    // 推理型模型：不能设 temperature，用 max_completion_tokens（推理 token 也算在里面，所以给宽一点）
    if (isReasoning) body.max_completion_tokens = 3000; else { body.max_tokens = 900; body.temperature = 0.3; }
    try {
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST', headers: { Authorization: `Bearer ${OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const j = await res.json();
      if (!res.ok) { lastErr = j?.error?.message ?? `HTTP ${res.status}`; continue; }
      const txt = j.choices?.[0]?.message?.content;
      if (!txt) { lastErr = 'empty'; continue; }
      const out = JSON.parse(txt);
      return {
        model,
        result: {
          summary: String(out.summary ?? '').slice(0, 400),
          patterns: (Array.isArray(out.patterns) ? out.patterns : []).slice(0, 5)
            .map((p: { title?: string; detail?: string }) => ({ title: String(p.title ?? '').slice(0, 40), detail: String(p.detail ?? '').slice(0, 200) })),
          suggestions: (Array.isArray(out.suggestions) ? out.suggestions : []).slice(0, 2).map((s: unknown) => String(s).slice(0, 160)),
          noClearPattern: !!out.noClearPattern,
        },
      };
    } catch (e) { lastErr = String(e); }
  }
  throw new Error(lastErr || 'openai failed');
}

async function db(path: string, init: RequestInit = {}) {
  return fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'method' }, 405);
  try {
    const { device, records } = await req.json();
    if (typeof device !== 'string' || device.length < 8 || device.length > 64) return json({ error: 'bad device' }, 400);
    if (!Array.isArray(records) || records.length > 400) return json({ error: 'bad records' }, 400);
    const recs: Rec[] = records.filter((r: Rec) => r && /^\d{4}-\d\d-\d\d$/.test(r.date ?? '')).slice(-120);

    const stats = computeStats(recs);
    if (stats.days < MIN_DAYS) return json({ error: 'not enough', days: stats.days, need: MIN_DAYS }, 200);
    if (!OPENAI_API_KEY) return json({ error: 'no key' }, 503);

    const since = new Date(Date.now() - 864e5).toISOString();
    const cnt = await db(`banlv_analyses?select=id&device_id=eq.${encodeURIComponent(device)}&created_at=gt.${since}`, { headers: { Prefer: 'count=exact', Range: '0-0' } });
    const total = Number((cnt.headers.get('content-range') ?? '*/0').split('/')[1] || 0);
    if (total >= DAILY_LIMIT) return json({ error: 'limit' }, 429);

    const { model, result } = await askOpenAI(stats);
    const row = { device_id: device, days: stats.days, stats, result, model };
    const ins = await db('banlv_analyses', { method: 'POST', headers: { Prefer: 'return=representation' }, body: JSON.stringify(row) });
    const saved = ins.ok ? (await ins.json())[0] : null;
    return json({ created_at: saved?.created_at ?? new Date().toISOString(), days: stats.days, result });
  } catch (e) {
    console.error(e);
    return json({ error: 'failed' }, 500);
  }
});
