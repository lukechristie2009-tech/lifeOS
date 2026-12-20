// LifeOS Apple Watch backend. Called from iOS Shortcuts with header x-lifeos-token.
// The token lives in the lifeos_watch_config table, never in this repo.
import { createClient } from 'npm:@supabase/supabase-js@2';

const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
let cfg: Record<string, string> | null = null;
async function getCfg() {
  if (cfg) return cfg;
  const { data } = await sb.from('lifeos_watch_config').select('k,v');
  cfg = Object.fromEntries((data ?? []).map((r: any) => [r.k, r.v]));
  return cfg!;
}
const txt = (s: string, status = 200) => new Response(s, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
const json = (o: unknown) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
function today() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
const num = (x: unknown) => { if (x === null || x === undefined || x === '') return null; const n = parseFloat(String(x).replace(/[^0-9.\-]/g, '')); return isNaN(n) ? null : n; };
// strip the ✅/⬜/🔁 marker and a leading time like "06:00" that the list adds, then compare letters/numbers only
const clean = (s: string) => s.replace(/^\s*(✅|⬜|🔁)?\s*(\d{1,2}:\d{2})?\s*/u, '');
const norm = (s: string) => clean(s).toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();

// date helpers matching the app's nextRepeatDate
const addDays = (d: string, n: number) => { const t = new Date(d + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const addMonths = (d: string, n: number) => { const t = new Date(d + 'T12:00:00Z'); t.setUTCMonth(t.getUTCMonth() + n); return t.toISOString().slice(0, 10); };
const dow = (d: string) => new Date(d + 'T12:00:00Z').getUTCDay();
function nextRepeat(d: string, rp: any): string {
  switch (rp?.type) {
    case 'daily': return addDays(d, 1);
    case 'weekdays': { let x = addDays(d, 1); while ([0, 6].includes(dow(x))) x = addDays(x, 1); return x; }
    case 'weekly': return addDays(d, 7);
    case 'days': { const days = (rp.days || []).map(Number); if (!days.length) return addDays(d, 1); let x = addDays(d, 1), g = 0; while (!days.includes(dow(x)) && g++ < 14) x = addDays(x, 1); return x; }
    case 'every': { const n = Math.max(1, parseInt(rp.every, 10) || 1); if (rp.unit === 'month') return addMonths(d, n); return addDays(d, rp.unit === 'week' ? n * 7 : n); }
  }
  return addDays(d, 1);
}

async function getRow(uid: string, key: string) {
  const { data } = await sb.from('lifeos_rows').select('value,rev,deleted').eq('user_id', uid).eq('key', key).maybeSingle();
  return data && !data.deleted ? data : null;
}
async function putRow(uid: string, key: string, value: unknown, rev: number) {
  const { error } = await sb.from('lifeos_rows').upsert({ user_id: uid, key, value, rev, deleted: false, device: 'watch', updated_at: new Date().toISOString() }, { onConflict: 'user_id,key' });
  if (error) throw error;
}

type Item = { src: 'routine' | 'today' | 'reminder'; key: string; id: string; title: string; label: string; done: boolean };

async function routineItems(uid: string, d: string): Promise<Item[]> {
  const lo = (await getRow(uid, 'listOnly'))?.value as any;
  const c = lo?.v;
  if (c && ((c.on && (!c.from || c.from <= d)) || (Array.isArray(c.ranges) && c.ranges.some((r: any) => r && r.from <= d && d <= r.to)))) return [];
  const a = await getRow(uid, 'activeLifeFocusId');
  const fid = (a?.value as any)?.v;
  if (!fid) return [];
  const key = `lifeFocuses#${fid}`;
  const row = await getRow(uid, key);
  const day = ((row?.value as any)?.v?.days ?? []).find((x: any) => x.date === d);
  const items = [...(day?.items ?? [])].sort((x: any, y: any) => (x.time || '').localeCompare(y.time || '') || (x.order ?? 0) - (y.order ?? 0));
  return items.map((i: any) => ({ src: 'routine', key, id: i.id, title: i.title, done: !!i.done, label: `${i.done ? '✅' : '⬜'} ${i.time ? i.time + ' ' : ''}${i.title}` }));
}
async function todayItems(uid: string, d: string): Promise<Item[]> {
  const key = `todaysLists#${d}`;
  const row = await getRow(uid, key);
  const items = [...((row?.value as any)?.v?.items ?? [])].filter((i: any) => i.kind !== 'heading').sort((x: any, y: any) => (x.order ?? 0) - (y.order ?? 0));
  return items.map((i: any) => ({ src: 'today', key, id: i.id, title: i.title, done: !!i.done, label: `${i.done ? '✅' : '⬜'} ${i.title}` }));
}
async function reminderItems(uid: string, d: string): Promise<Item[]> {
  const { data } = await sb.from('lifeos_rows').select('key,value').eq('user_id', uid).eq('deleted', false).like('key', 'reminders#%');
  const out: Item[] = [];
  for (const r of data ?? []) {
    const v = (r.value as any)?.v;
    if (!v || !v.id || !v.title) continue;
    const doneToday = v.repeat && v.lastCompletedDate === d;
    if (v.done && !doneToday) continue;
    if (!doneToday && !(v.date && v.date <= d)) continue;
    const done = !!doneToday;
    out.push({ src: 'reminder', key: r.key, id: v.id, title: v.title, done, label: `${done ? '✅' : '⬜'} ${v.repeat ? '🔁 ' : ''}${v.time ? v.time + ' ' : ''}${v.title}` });
  }
  out.sort((x, y) => Number(x.done) - Number(y.done));
  return out;
}
async function itemsFor(uid: string, what: string, d: string) {
  const w = what.toLowerCase();
  if (w.startsWith('rout')) return routineItems(uid, d);
  if (w.startsWith('today') || w.startsWith('list')) return todayItems(uid, d);
  if (w.startsWith('remind')) return reminderItems(uid, d);
  return [...await routineItems(uid, d), ...await todayItems(uid, d), ...await reminderItems(uid, d)];
}

async function tick(uid: string, it: Item, d: string) {
  const row = await getRow(uid, it.key);
  const val = row!.value as any;
  if (it.src === 'routine') {
    const day = val.v.days.find((x: any) => x.date === d);
    day.items = day.items.map((i: any) => i.id !== it.id ? i : {
      ...i, done: true,
      ...(Array.isArray(i.subChecklist) ? { subChecklist: i.subChecklist.map((s: any) => ({ ...s, done: true })) } : {}),
    });
  } else if (it.src === 'today') {
    val.v.items = val.v.items.map((i: any) => i.id === it.id ? { ...i, done: true } : i);
  } else {
    const r = val.v;
    if (r.repeat) {
      let next = nextRepeat(r.date || d, r.repeat), g = 0;
      while (next <= d && g++ < 800) next = nextRepeat(next, r.repeat);
      r.date = next; r.done = false; r.repeatCompletions = (r.repeatCompletions || 0) + 1; r.lastCompletedDate = d;
    } else r.done = true;
  }
  await putRow(uid, it.key, val, (row!.rev ?? 1) + 1);
}

Deno.serve(async (req) => {
  try {
    const c = await getCfg();
    const url = new URL(req.url);
    const token = req.headers.get('x-lifeos-token') ?? url.searchParams.get('t');
    if (!token || token !== c.token) return txt('Unauthorised', 401);
    const uid = c.user_id;
    const d = today();
    const action = url.searchParams.get('action') ?? 'next';
    let body: any = {};
    if (req.method === 'POST') { try { body = await req.json(); } catch { body = {}; } }

    // full list (done + not done) for viewing and picking
    if (action === 'open' || action === 'view' || action === 'list') {
      const what = String(url.searchParams.get('what') ?? body.what ?? 'all');
      let items = await itemsFor(uid, what, d);
      if (action === 'list') items = items.filter((i) => !i.done);
      const left = items.filter((i) => !i.done).length;
      const titles = items.map((i) => i.label);
      if (!titles.length) titles.push('Nothing here today ✅');
      return json({ titles, left, text: titles.join('\n') });
    }
    if (action === 'next') {
      const items = (await itemsFor(uid, 'all', d)).filter((i) => !i.done);
      if (!items.length) return txt('All done for today ✅');
      return txt(`Next: ${clean(items[0].label)}` + (items.length > 1 ? ` (+${items.length - 1} more)` : ''));
    }
    if (action === 'tick') {
      const raw = String(body.title ?? url.searchParams.get('title') ?? '');
      if (/^\s*✅/u.test(raw)) return txt('Already done ✅');
      if (raw.startsWith('Nothing here')) return txt('Nothing to tick ✅');
      const want = norm(raw);
      if (!want) return txt('No item given', 400);
      const what = String(url.searchParams.get('what') ?? body.what ?? 'all');
      const items = (await itemsFor(uid, what, d)).filter((i) => !i.done);
      const hit = items.find((i) => norm(i.title) === want) ?? items.find((i) => norm(i.title).includes(want) || want.includes(norm(i.title)));
      if (!hit) return txt(`Couldn't find "${clean(raw)}" in today's open items`);
      await tick(uid, hit, d);
      const left = items.length - 1;
      return txt(`Ticked: ${hit.title}` + (left ? ` · ${left} left` : ' · all done ✅'));
    }
    if (action === 'add') {
      const title = String(body.title ?? url.searchParams.get('title') ?? '').trim();
      if (!title) return txt('Nothing to add', 400);
      const key = `todaysLists#${d}`;
      const row = await getRow(uid, key);
      const val: any = row?.value ?? { v: { date: d, items: [], insertRoutine: null } };
      const items = val.v.items ?? [];
      const order = items.reduce((m: number, i: any) => Math.max(m, i.order ?? 0), -1) + 1;
      items.push({ id: 'w' + crypto.randomUUID().replace(/-/g, '').slice(0, 8), done: false, kind: 'task', note: '', order, title });
      val.v.items = items;
      await putRow(uid, key, val, (row?.rev ?? 0) + 1);
      if (!row) {
        const ord = await getRow(uid, 'todaysLists#~order');
        if (ord) { const ov: any = ord.value; if (!ov.v.includes(d)) { ov.v.push(d); await putRow(uid, 'todaysLists#~order', ov, (ord.rev ?? 1) + 1); } }
      }
      return txt(`Added to Today: ${title}`);
    }
    if (action === 'health') {
      const date = /^\d{4}-\d{2}-\d{2}$/.test(String(body.date ?? '')) ? body.date : d;
      const rec = {
        user_id: uid, date,
        steps: num(body.steps) === null ? null : Math.round(num(body.steps)!),
        sleep_hours: num(body.sleep_hours), active_kcal: num(body.active_kcal),
        resting_hr: num(body.resting_hr), workout_minutes: num(body.workout_minutes),
        raw: body, updated_at: new Date().toISOString(),
      };
      const { error } = await sb.from('lifeos_health').upsert(rec, { onConflict: 'user_id,date' });
      if (error) throw error;
      return txt(`Health logged for ${date}`);
    }
    return txt('Unknown action', 400);
  } catch (e) {
    return txt('Error: ' + ((e as Error).message ?? String(e)), 500);
  }
});
