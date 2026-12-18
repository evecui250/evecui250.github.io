// 伴侣日记 · 规律分析
//
// 手机把自己的记录发过来（记录本来就在手机上，有些可能还没上传过），这里分三块：
// - 本周：以总结和比较为主（和之前一个月比，点出特别好 / 特别差的日子和前一天发生了什么）。
//   这周内部也算一份对比；如果已经有很明显的苗头（尤其是刚开始只有 7 天记录时），可以提，但要说明天数少。
// - 近三个月：找规律。两种都比：
//   当天：同一天做的事、吃的东西和药，以及睡眠、天气、温度 ↔ 当天的思维 / 心情（记录是当天晚上写的，
//         当天的影响最直接；但也可能是状态好才做了这些事，所以只能说"一起出现"）；
//   前一天：前一天做的事、吃的东西和药 → 第二天的思维 / 心情。数数交给代码，AI 只负责把统计表读成人话，避免它自己"数错"或说得太肯定。
// - 一年：至少有 4 个月的记录才做，只看按月的起伏和季节。
// 结果存进 banlv_analyses（发码助手里能看），再返回给手机。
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
const EXMIN_ZH: Record<string, string> = { lt30: '运动半小时内', '30-60': '运动30-60分钟', gt60: '运动1小时以上' };
const MIND_ZH: Record<string, string> = { sharp: '很清楚', normal: '正常', bitslow: '有点慢', slow: '很慢', confused: '糊涂' };
const MOOD_ZH: Record<string, string> = { happy: '开心', calm: '平静', so: '一般', low: '低落', irritable: '烦躁', anxious: '焦虑' };
// 天气归成三类，天数才够比
const WX_GROUP: Record<string, string> = { '晴': '晴天', '多云': '晴天', '阴': '阴天', '雾': '阴天', '小雨': '雨雪天', '大雨': '雨雪天', '雷雨': '雨雪天', '雪': '雨雪天' };

type Rec = {
  date: string; mind?: string; mood?: string; sleep?: string; exMin?: string; weather?: string; temp?: string;
  activity?: string[]; exercise?: string[]; food?: string[]; meds?: string[]; issues?: string[]; note?: string;
  myMood?: string; // 记录人（家属）自己当天的心情，选填
};
// 记录人心情只分两档，天数才够比：好（开心 / 平静）和不太好（一般 / 低落 / 烦躁 / 焦虑）
const CARER_GOOD = new Set(['happy', 'calm']);
const carerFactor = (r: Rec): string[] => (r.myMood && MOOD_ZH[r.myMood] ? [CARER_GOOD.has(r.myMood) ? '记录人心情好' : '记录人心情不太好'] : []);
function carerSummary(days: Rec[]) {
  const rec = days.filter((r) => r.myMood && MOOD_ZH[r.myMood]);
  // 两个人心情同一天都好 / 都不好的比例（只看同一天，分不出谁影响谁）
  const both = rec.filter((r) => MOOD[r.mood ?? ''] != null);
  const same = both.filter((r) => (MOOD[r.myMood!] >= 4) === (MOOD[r.mood!] >= 4)).length;
  return {
    recordedDays: rec.length,
    moodAvg: r2(avg(rec.map((r) => MOOD[r.myMood!]))),
    lowDays: rec.filter((r) => !CARER_GOOD.has(r.myMood!)).length,
    sameDirectionRate: both.length ? r2(same / both.length) : null,
  };
}
// 今天的小状况（说错词、烦躁放弃……）是结果，不是原因。
// 只有勾了东西的日子才算"记了"（"今天没有"也算记了）；空着的日子不知道有没有，不计入。
const NONE = '今天没有';
const issuesRecorded = (r: Rec) => (r.issues ?? []).length > 0;
const issuesOf = (r: Rec) => (r.issues ?? []).filter((x) => x !== NONE);
type IssueFinding = { factor: string; when: string; withN: number; withoutN: number; issueRateWith: number; issueRateWithout: number };
// 有这个因素的日子里，出现小状况的比例 vs 没有的日子
function compareIssues(rows: { r: Rec; fs: string[] }[], when: string): IssueFinding[] {
  const rec = rows.filter(({ r }) => issuesRecorded(r));
  const all = new Set<string>(); rec.forEach(({ fs }) => fs.forEach((f) => all.add(f)));
  const rate = (xs: typeof rec) => xs.filter(({ r }) => issuesOf(r).length > 0).length / xs.length;
  const out: IssueFinding[] = [];
  for (const f of all) {
    const w = rec.filter(({ fs }) => fs.includes(f)), wo = rec.filter(({ fs }) => !fs.includes(f));
    if (w.length < 2 || wo.length < 2) continue;
    out.push({ factor: f, when, withN: w.length, withoutN: wo.length, issueRateWith: r2(rate(w))!, issueRateWithout: r2(rate(wo))! });
  }
  return out.sort((a, b) => Math.abs(b.issueRateWith - b.issueRateWithout) - Math.abs(a.issueRateWith - a.issueRateWithout));
}
function issueSummary(days: Rec[]) {
  const rec = days.filter(issuesRecorded);
  const counts: Record<string, number> = {};
  rec.forEach((r) => issuesOf(r).forEach((x) => { counts[x] = (counts[x] ?? 0) + 1; }));
  return { recordedDays: rec.length, daysWithIssues: rec.filter((r) => issuesOf(r).length > 0).length, counts };
}
type Finding = { factor: string; when: string; withN: number; withoutN: number; mindDiff: number; moodDiff: number | null };

const avg = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
const r2 = (x: number) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : null);
const dayNum = (k: string) => { const [y, m, d] = k.split('-').map(Number); return Date.UTC(y, m - 1, d) / 864e5; };
const keyOf = (n: number) => new Date(n * 864e5).toISOString().slice(0, 10);
const prevKey = (k: string) => keyOf(dayNum(k) - 1);

// 温度：记录里可能是 "8°C" 或 "3~10°C"，取平均，分三档
function tempBand(t?: string): string | null {
  const nums = (t ?? '').match(/-?\d+(\.\d+)?/g)?.map(Number) ?? [];
  if (!nums.length) return null;
  const v = avg(nums);
  return v < 5 ? '冷（5°C 以下）' : v > 25 ? '热（25°C 以上）' : '温和（5~25°C）';
}
// 前一天的"因素" → 看第二天的状态
function prevFactors(r: Rec): string[] {
  const f: string[] = [];
  for (const [g, zh] of [['activity', '活动'], ['exercise', '运动'], ['food', '饮食'], ['meds', '药']] as const)
    for (const x of r[g] ?? []) f.push(`${zh}:${x}`);
  if (r.exMin && EXMIN_ZH[r.exMin]) f.push(EXMIN_ZH[r.exMin]);
  if ((r.exercise ?? []).length === 0) f.push('没有运动');
  if ((r.activity ?? []).length === 0) f.push('没有活动');
  return f;
}
// 当天的"因素"：睡眠记的是昨晚，天气、温度是当天
function sameDayFactors(r: Rec): string[] {
  const f: string[] = [];
  if (r.sleep && SLEEP_ZH[r.sleep]) f.push(SLEEP_ZH[r.sleep]);
  if (r.weather && WX_GROUP[r.weather]) f.push(WX_GROUP[r.weather]);
  const tb = tempBand(r.temp); if (tb) f.push(tb);
  return f;
}
function compare(rows: { r: Rec; fs: string[] }[], when: string): Finding[] {
  const all = new Set<string>(); rows.forEach(({ fs }) => fs.forEach((f) => all.add(f)));
  const out: Finding[] = [];
  for (const f of all) {
    const w = rows.filter(({ fs }) => fs.includes(f)), wo = rows.filter(({ fs }) => !fs.includes(f));
    if (w.length < 2 || wo.length < 2) continue; // 太少没法比
    const md = avg(w.map(({ r }) => MIND[r.mind!])) - avg(wo.map(({ r }) => MIND[r.mind!]));
    const mw = w.filter(({ r }) => MOOD[r.mood ?? ''] != null), mwo = wo.filter(({ r }) => MOOD[r.mood ?? ''] != null);
    const mo = mw.length >= 2 && mwo.length >= 2 ? avg(mw.map(({ r }) => MOOD[r.mood!])) - avg(mwo.map(({ r }) => MOOD[r.mood!])) : NaN;
    out.push({ factor: f, when, withN: w.length, withoutN: wo.length, mindDiff: r2(md)!, moodDiff: r2(mo) });
  }
  return out.sort((a, b) => Math.abs(b.mindDiff) - Math.abs(a.mindDiff));
}
// 某段日子的对比：当天做的事 / 吃的 / 药 + 当天的睡眠、天气、温度；以及前一天做的事 / 吃的 / 药
function findingsFor(days: Rec[], by: Record<string, Rec>): Finding[] {
  const pairs = days.map((r) => ({ r, p: by[prevKey(r.date)] })).filter((x) => x.p);
  return [
    ...compare(days.map((r) => ({ r, fs: [...prevFactors(r), ...sameDayFactors(r), ...carerFactor(r)] })), '当天'),
    ...compare(pairs.map(({ r, p }) => ({ r, fs: prevFactors(p!) })), '前一天'),
  ].sort((a, b) => Math.abs(b.mindDiff) - Math.abs(a.mindDiff));
}
const summaryOf = (days: Rec[]) => ({
  days: days.length,
  issues: issueSummary(days),
  carer: carerSummary(days),
  mindAvg: r2(avg(days.map((r) => MIND[r.mind!]))),
  moodAvg: r2(avg(days.filter((r) => MOOD[r.mood ?? ''] != null).map((r) => MOOD[r.mood!]))),
});

function computeStats(recs: Rec[]) {
  const by: Record<string, Rec> = {};
  for (const r of recs) by[r.date] = r;
  const days = recs.filter((r) => MIND[r.mind ?? ''] != null).sort((a, b) => (a.date < b.date ? -1 : 1));
  if (!days.length) return { days: 0, week: null, long: null, year: null };
  const last = dayNum(days[days.length - 1].date);
  const within = (n: number, from = 0) => days.filter((r) => { const d = last - dayNum(r.date); return d >= from && d < n; });

  // ---- 本周：最近 7 天 vs 之前 30 天；这周内部的对比也给一份（门槛低，只作"苗头"）
  const wk = within(7), base = within(37, 7);
  const week = wk.length >= 3 ? {
    thisWeek: summaryOf(wk),
    before: base.length >= 3 ? summaryOf(base) : null,
    findings: findingsFor(wk, by).filter((f) => Math.abs(f.mindDiff) >= 1).slice(0, 6),
    days: wk.map((r) => {
      const p = by[prevKey(r.date)];
      return {
        date: r.date, mind: MIND_ZH[r.mind!], mood: MOOD_ZH[r.mood ?? ''] ?? null,
        sleep: r.sleep ? SLEEP_ZH[r.sleep] : null, weather: r.weather ?? null, temp: r.temp ?? null,
        issues: issuesRecorded(r) ? issuesOf(r) : null,
        carerMood: r.myMood ? MOOD_ZH[r.myMood] ?? null : null,
        prevDay: p ? { activity: p.activity ?? [], exercise: p.exercise ?? [], food: p.food ?? [], meds: p.meds ?? [] } : null,
        note: (r.note ?? '').slice(0, 200) || undefined,
      };
    }),
  } : null;

  // ---- 近三个月：找规律
  const q = within(90);
  const long = {
    ...summaryOf(q), from: q[0]?.date, to: q[q.length - 1]?.date,
    mindCounts: Object.fromEntries(Object.keys(MIND).map((k) => [MIND_ZH[k], q.filter((r) => r.mind === k).length])),
    findings: findingsFor(q, by).slice(0, 24),
    issueFindings: (() => {
      const pairs = q.map((r) => ({ r, p: by[prevKey(r.date)] })).filter((x) => x.p);
      return [
        ...compareIssues(q.map((r) => ({ r, fs: [...prevFactors(r), ...sameDayFactors(r)] })), '当天'),
        ...compareIssues(pairs.map(({ r, p }) => ({ r, fs: prevFactors(p!) })), '前一天'),
      ].slice(0, 12);
    })(),
    recentNotes: q.slice(-14).filter((r) => r.note).map((r) => ({ date: r.date, mind: MIND_ZH[r.mind!], note: r.note!.slice(0, 200) })),
  };

  // ---- 一年：按月，至少 4 个月有记录
  const yr = within(366), months: Record<string, Rec[]> = {};
  yr.forEach((r) => { (months[r.date.slice(0, 7)] ??= []).push(r); });
  const year = Object.keys(months).length >= 4 ? {
    months: Object.entries(months).sort().map(([m, rs]) => ({ month: m, ...summaryOf(rs) })),
    weather: compare(yr.map((r) => ({ r, fs: sameDayFactors(r).filter((f) => !f.startsWith('睡')) })), '当天'),
  } : null;

  return { days: days.length, week, long, year };
}

const SYSTEM = `你在帮一位照顾家人的用户看日记。日记每天记录 TA 的活动、运动、饮食、药和保健品、睡眠、天气和温度，以及当天的心情和"思维状态"（思维 1=糊涂 2=很慢 3=有点慢 4=正常 5=很清楚；心情 1=焦虑 … 5=开心）。
你拿到的是程序已经算好的统计，分三块。不要自己重新数数，只根据这些数字和备注说话。
findings 里 mindDiff 是"有这个因素"的日子思维分平均比其它日子高多少（正数=更好），withN / withoutN 是各有几天；when=当天 表示同一天做的事、吃的东西、吃的药，以及当天的睡眠、天气、温度（记录是当天晚上写的）；when=前一天 表示前一天做的事、吃的、吃的药，看第二天。
issues 是"今天的小状况"（比如说错词、重复问同一件事、烦躁放弃），recordedDays 是记了小状况的天数（"今天没有"也算记了），daysWithIssues 是出现过小状况的天数，counts 是每一项出现几天。week.days 里每天的 issues 为 null 表示那天没记，不要当成没有。issueFindings 是"有这个因素的日子里出现小状况的比例"（issueRateWith）和"没有这个因素的日子里的比例"（issueRateWithout）。比例差 ≥ 0.3 且两边都至少 3 天才算值得留意。
小状况要具体说出是哪一类、几天，和之前比是多了还是少了；如果记了小状况的天数很少，就说"小状况记得还不多"。
carer 是记录人（家属）自己的心情：recordedDays 记了几天，moodAvg 平均分，lowDays 心情不太好的天数，sameDirectionRate 是两个人同一天心情同好或同不好的比例。findings 里的"记录人心情好 / 记录人心情不太好"表示记录人那天的心情和 TA 的思维、心情一起比。
说这部分时要注意两点：一是同一天的心情只能说"一起变化"，分不出谁影响谁；二是 TA 的思维和心情是记录人打的分，记录人自己心情差时可能会把 TA 也看得差一些，如果 TA 的"差日子"多半落在记录人心情不好的日子，要温和地提一下这种可能。
如果本周记录人有 3 天或以上心情不太好，在 week.summary 最后加一句温和的关心（比如"这几天你也辛苦了，记得给自己留点时间"），不说教、不给压力。记录人心情记得少就不提。
当天的关系只能说"同一天一起出现"，也可能是状态好的日子才去做了这些事，措辞里要体现这一点；前一天的关系更接近"可能有影响"。同一个因素当天和前一天都明显时，可以一起说。

week（本周，最近 7 天；可能为 null）：以总结和比较为主。说这周整体怎么样，和之前一个月（before）比是好了、差了还是差不多（平均分差 0.3 以内算差不多；before 为 null 就说这是刚开始记录的第一周）；点出特别好或特别差的一两天，以及那天前一天做了什么、备注里提到什么。
如果 week.findings 里有很明显的差别（|mindDiff| ≥ 1 且两边都至少 2 天），可以作为"这周看到的苗头"写进 week.patterns，并在 detail 里说明只有几天、还要多记几天看看；没有就留空数组。

long（近三个月）：找规律。只有 |mindDiff| 大约 ≥ 0.5 且两边都至少 3 天，才算值得留意的规律；没有就说暂时没看出明显规律，不要硬凑。如果 long 的天数和 week 差不多（刚开始记录），long 可以简短说"记录还不多，规律要过几周再看"，不要重复本周的内容。建议最多 2 条，具体、容易做到。

year（一年，按月；可能为 null）：只说长期趋势和季节变化，比如哪几个月偏好或偏差、冷热或天气有没有差别。

要求：简体中文，语气温和、像朋友，简洁；只说"可能有关"，不说因果，不下诊断，不提任何疾病名称；不复述备注里的隐私细节。

安全规则（必须遵守）：
- 绝不建议开始、停止、增减或更换任何药物或保健品，不给任何剂量、次数、品牌。规律里出现药或保健品时，只描述观察到的现象，并加一句"用药上的任何调整请先问医生"。
- 不推荐偏方、断食、极端饮食、高强度或有危险的运动；建议只限日常、低风险的事，比如规律作息、白天多晒太阳、和人聊天、陪着散步、一起做喜欢的事。
- 不评价医生的治疗，不说某样东西"能治""能改善病情"。
- 如果备注里提到摔倒、走失或找不到路、突然比平时糊涂很多、不吃不喝、受伤、胸痛、呼吸困难、说想伤害自己或别人，在对应部分的 summary 里温和地建议尽快联系医生；情况紧急时拨打当地急救电话。
- 不要给照顾者增加负担或自责，语气支持、不评判。

只输出 JSON：
{"week": {"summary": "两三句话", "compare": "better" | "worse" | "same" | "first", "patterns": [{"title": "很短的标题", "detail": "一句话"}]} 或 null,
 "long": {"summary": "一两句话", "patterns": [{"title": "很短的标题", "detail": "一句话，带上大概天数"}], "suggestions": ["..."], "noClearPattern": true 或 false},
 "year": {"summary": "两三句话"} 或 null}
输入里 week 为 null 时输出 week 为 null；year 为 null 时输出 year 为 null。`;

// AI 写完以后再查一遍（提示词之外的第二道保险）：
// - 任何关于"调整用药"的说法都换成统一的一句话
// - 不出现疾病名称
const MED_WORD = /(药|保健品|银杏|姜黄|鱼油|维生素|卵磷脂|辅酶|益生菌|补充剂)/;
const MED_ACTION = /(停用|停掉|停药|停服|减药|减量|减少.{0,6}(药|服用|剂量)|加量|增加.{0,6}(药|服用|剂量|用量)|加大|换药|换成|改用|开始服用|开始吃|多吃|少吃|不用再?吃|别再?吃|继续吃|坚持吃|剂量|毫克|mg|每天\s*\d|一天\s*\d|\d\s*(粒|片|次))/i;
const DISEASE = /(阿尔茨海默|阿兹海默|老年痴呆|痴呆|失智|认知障碍|认知症|帕金森|dementia|alzheimer)/gi;
const MED_SAFE = '用药上的任何调整，请先和医生商量。';
function safeText(t: string): string {
  let x = t.replace(DISEASE, '这方面的情况');
  if (MED_WORD.test(x) && MED_ACTION.test(x)) x = MED_SAFE;
  return x;
}
const str = (x: unknown, n: number) => safeText(String(x ?? '')).slice(0, n);
// deno-lint-ignore no-explicit-any
const pats = (a: any) => (Array.isArray(a) ? a : []).slice(0, 4).map((p: any) => ({ title: str(p?.title, 40), detail: str(p?.detail, 200) }));
// deno-lint-ignore no-explicit-any
function clean(out: Record<string, any>, stats: { week: unknown; year: unknown }) {
  const L = out.long ?? {};
  return {
    week: stats.week && out.week ? {
      summary: str(out.week.summary, 400),
      compare: ['better', 'worse', 'same', 'first'].includes(out.week.compare) ? out.week.compare : null,
      patterns: pats(out.week.patterns),
    } : null,
    long: {
      summary: str(L.summary, 400),
      patterns: pats(L.patterns),
      // 被换成统一提醒的建议只留一条，避免重复
      suggestions: [...new Set((Array.isArray(L.suggestions) ? L.suggestions : []).slice(0, 2).map((s: unknown) => str(s, 160)))],
      noClearPattern: !!L.noClearPattern,
    },
    year: stats.year && out.year ? { summary: str(out.year.summary, 400) } : null,
  };
}

async function askOpenAI(stats: { week: unknown; long: unknown; year: unknown }) {
  let lastErr = '';
  for (const model of MODELS) {
    const isReasoning = model.startsWith('gpt-5');
    const body: Record<string, unknown> = {
      model,
      messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: JSON.stringify({ week: stats.week, long: stats.long, year: stats.year }) }],
      response_format: { type: 'json_object' },
    };
    // 推理型模型：不能设 temperature，用 max_completion_tokens（推理 token 也算在里面，所以给宽一点）
    if (isReasoning) body.max_completion_tokens = 4000; else { body.max_tokens = 1400; body.temperature = 0.3; }
    try {
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST', headers: { Authorization: `Bearer ${OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const j = await res.json();
      if (!res.ok) { lastErr = j?.error?.message ?? `HTTP ${res.status}`; console.error(model, lastErr); continue; }
      const txt = j.choices?.[0]?.message?.content;
      if (!txt) { lastErr = 'empty'; continue; }
      return { model, result: clean(JSON.parse(txt), stats) };
    } catch (e) { lastErr = String(e); console.error(model, lastErr); }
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
    const recs: Rec[] = records.filter((r: Rec) => r && /^\d{4}-\d\d-\d\d$/.test(r.date ?? ''));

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

export { computeStats };
