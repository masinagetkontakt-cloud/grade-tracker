import { Hono } from 'hono';

interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  GEMINI_API_KEY: string;
  ALLOWED_USER_ID: string;
  APP_URL: string;
  DEFAULT_TIMEZONE?: string;
}

type ThemeName = 'obsidian' | 'paper' | 'oled';
type AccentName = 'indigo' | 'emerald' | 'amber';
type SubjectStatus = 'safe' | 'ok' | 'hot' | 'critical' | 'empty';
type WeeklySchedule = Record<string, number>;

interface HolidayRange {
  start: string;
  end: string;
  label?: string;
}

interface UserSettings {
  user_id: string;
  semester_end: string;
  default_threshold: number;
  timezone: string;
  holidays: HolidayRange[];
  theme: ThemeName;
  accent: AccentName;
  digest_morning: boolean;
  digest_evening: boolean;
  mesh_base_url: string;
  mesh_token: string | null;
  mesh_student_id: string | null;
  mesh_profile_id: string | null;
  mesh_period_start: string;
  last_sync_at: string | null;
  last_sync_status: string | null;
  last_sync_error: string | null;
}

interface GradeRow {
  id: number;
  subject_id: number;
  value: 2 | 3 | 4 | 5;
  source: string;
  created_at: string;
}

interface SubjectWithGrades {
  id: number;
  user_id: string;
  name: string;
  threshold: number | null;
  schedule: WeeklySchedule;
  lesson_offset: number;
  dots: number;
  grades: GradeRow[];
}

interface ParsedSubjectImport {
  name: string;
  grades: number[];
  dots: number;
}

const EPS = 1e-9;
const GEMINI_MODELS = ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.8-flash-lite'];

// --- Автосоздание таблиц D1 при первом обращении ---
let schemaReady = false;
async function ensureSchema(db: D1Database): Promise<void> {
  if (schemaReady) return;
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS user_settings (
      user_id TEXT PRIMARY KEY,
      semester_end TEXT NOT NULL DEFAULT '2026-12-28',
      default_threshold REAL NOT NULL DEFAULT 4.5,
      timezone TEXT NOT NULL DEFAULT 'Asia/Yekaterinburg',
      holidays_json TEXT NOT NULL DEFAULT '[]',
      theme TEXT NOT NULL DEFAULT 'obsidian',
      accent TEXT NOT NULL DEFAULT 'indigo',
      digest_morning INTEGER NOT NULL DEFAULT 1,
      digest_evening INTEGER NOT NULL DEFAULT 1,
      mesh_base_url TEXT NOT NULL DEFAULT 'https://edu.bashkortostan.ru',
      mesh_token TEXT DEFAULT NULL,
      mesh_student_id TEXT DEFAULT NULL,
      mesh_profile_id TEXT DEFAULT NULL,
      mesh_period_start TEXT NOT NULL DEFAULT '2026-09-01',
      last_sync_at TEXT DEFAULT NULL,
      last_sync_status TEXT DEFAULT NULL,
      last_sync_error TEXT DEFAULT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS subjects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      threshold REAL DEFAULT NULL,
      schedule_json TEXT NOT NULL DEFAULT '{}',
      lesson_offset INTEGER NOT NULL DEFAULT 0,
      dots INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(user_id, name)
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS grades (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      subject_id INTEGER NOT NULL,
      value INTEGER NOT NULL CHECK(value IN (2, 3, 4, 5)),
      source TEXT NOT NULL DEFAULT 'manual',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (subject_id) REFERENCES subjects(id) ON DELETE CASCADE
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS import_drafts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'gemini',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`),
  ]);
  schemaReady = true;
}

// --- Математика и календарь ---
function getIsoWeekday(dateStr: string): number {
  const day = new Date(`${dateStr}T12:00:00Z`).getUTCDay();
  return day === 0 ? 7 : day;
}

function addDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function getLocalDateParts(tz: string, now = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
  return {
    dateStr: `${parts.year}-${parts.month}-${parts.day}`,
    hour: Number(parts.hour === '24' ? 0 : parts.hour),
  };
}

function isHoliday(dateStr: string, holidays: HolidayRange[]): boolean {
  return holidays.some((h) => dateStr >= h.start && dateStr <= (h.end || h.start));
}

function countRemainingLessons(schedule: WeeklySchedule, semesterEnd: string, holidays: HolidayRange[], tz: string) {
  const local = getLocalDateParts(tz);
  const todayStr = local.dateStr;
  const tomorrowStr = addDays(todayStr, 1);

  const todayLessons =
    todayStr <= semesterEnd && !isHoliday(todayStr, holidays)
      ? Number(schedule[String(getIsoWeekday(todayStr))] || 0)
      : 0;
  const tomorrowLessons =
    tomorrowStr <= semesterEnd && !isHoliday(tomorrowStr, holidays)
      ? Number(schedule[String(getIsoWeekday(tomorrowStr))] || 0)
      : 0;

  if (todayStr > semesterEnd) return { scheduledRemaining: 0, todayLessons: 0, tomorrowLessons: 0 };

  let cursor = local.hour >= 16 ? tomorrowStr : todayStr;
  let total = 0;
  for (let i = 0; i < 400 && cursor <= semesterEnd; i++) {
    if (!isHoliday(cursor, holidays)) {
      total += Number(schedule[String(getIsoWeekday(cursor))] || 0);
    }
    cursor = addDays(cursor, 1);
  }
  return { scheduledRemaining: total, todayLessons, tomorrowLessons };
}

function calcNeededFives(sum: number, count: number, threshold: number): number {
  if (threshold >= 5) return count === 0 ? 1 : sum === 5 * count ? 0 : 999;
  if (count === 0) return 1;
  const deficit = threshold * count - sum;
  if (deficit <= EPS) return 0;
  return Math.ceil((deficit - EPS) / (5 - threshold));
}

function calcCushion(sum: number, count: number, threshold: number, grade: number): number {
  if (count === 0 || sum / count + EPS < threshold) return 0;
  if (grade >= threshold) return 99;
  return Math.max(0, Math.floor((sum - threshold * count + EPS) / (threshold - grade)));
}

function analyzeSubject(p: {
  grades: number[];
  dots: number;
  threshold: number;
  schedule: WeeklySchedule;
  lessonOffset: number;
  semesterEnd: string;
  holidays: HolidayRange[];
  timezone: string;
}) {
  const count = p.grades.length;
  const sum = p.grades.reduce((a, b) => a + b, 0);
  const avg = count > 0 ? sum / count : null;
  const { scheduledRemaining, todayLessons, tomorrowLessons } = countRemainingLessons(
    p.schedule,
    p.semesterEnd,
    p.holidays,
    p.timezone
  );
  const remainingLessons = Math.max(0, scheduledRemaining + p.lessonOffset);
  const neededFives = count > 0 ? calcNeededFives(sum, count, p.threshold) : 1;

  let status: SubjectStatus = 'ok';
  if (count === 0) status = 'empty';
  else if (neededFives === 0 && p.dots === 0) status = 'safe';
  else if (neededFives === 0 && p.dots > 0) status = 'ok';
  else if (neededFives > remainingLessons) status = 'critical';
  else if (remainingLessons > 0 && neededFives / remainingLessons > 0.55) status = 'hot';

  const errorCosts = ([4, 3, 2] as const).map((g) => {
    const newNeeded = calcNeededFives(sum + g, count + 1, p.threshold);
    return {
      grade: g,
      neededFives: newNeeded,
      exceedsRemaining: newNeeded > Math.max(0, remainingLessons - 1),
    };
  });

  return {
    avg,
    neededFives,
    remainingLessons,
    todayLessons,
    tomorrowLessons,
    status,
    cushionFours: calcCushion(sum, count, p.threshold, 4),
    errorCosts,
  };
}

function statusPriority(s: SubjectStatus): number {
  return { critical: 0, hot: 1, ok: 2, empty: 3, safe: 4 }[s];
}

function statusLabelRu(s: SubjectStatus): string {
  return { critical: 'Критично', hot: 'Горит', ok: 'В темпе', empty: 'Нет оценок', safe: 'На 5' }[s];
}

// --- Telegram WebApp Auth ---
async function hmacSha256(keyData: ArrayBuffer | Uint8Array, msg: string): Promise<ArrayBuffer> {
  const key = await crypto.subtle.importKey('raw', keyData, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg));
}

async function verifyTelegramInitData(initData: string, env: Env): Promise<string | null> {
  if (!initData || !env.TELEGRAM_BOT_TOKEN) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');
  const checkStr = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = await hmacSha256(new TextEncoder().encode('WebAppData'), env.TELEGRAM_BOT_TOKEN);
  const hex = [...new Uint8Array(await hmacSha256(secret, checkStr))].map((b) => b.toString(16).padStart(2, '0')).join('');
  if (hex !== hash) return null;
  try {
    const user = JSON.parse(params.get('user') || '{}');
    const uid = String(user.id || '');
    if (!uid || (env.ALLOWED_USER_ID && uid !== String(env.ALLOWED_USER_ID))) return null;
    return uid;
  } catch {
    return null;
  }
}

// --- База данных ---
function safeJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

async function getOrCreateSettings(db: D1Database, userId: string, tz = 'Asia/Yekaterinburg'): Promise<UserSettings> {
  await ensureSchema(db);
  let row = await db.prepare('SELECT * FROM user_settings WHERE user_id = ?').bind(userId).first<Record<string, unknown>>();
  if (!row) {
    await db.prepare('INSERT INTO user_settings (user_id, timezone) VALUES (?, ?)').bind(userId, tz).run();
    row = await db.prepare('SELECT * FROM user_settings WHERE user_id = ?').bind(userId).first<Record<string, unknown>>();
  }
  const r = row!;
  return {
    user_id: String(r.user_id),
    semester_end: String(r.semester_end || '2026-12-28'),
    default_threshold: Number(r.default_threshold ?? 4.5),
    timezone: String(r.timezone || 'Asia/Yekaterinburg'),
    holidays: safeJson<HolidayRange[]>(r.holidays_json, []),
    theme: (r.theme as ThemeName) || 'obsidian',
    accent: (r.accent as AccentName) || 'indigo',
    digest_morning: Boolean(r.digest_morning),
    digest_evening: Boolean(r.digest_evening),
    mesh_base_url: String(r.mesh_base_url || 'https://edu.bashkortostan.ru'),
    mesh_token: (r.mesh_token as string | null) ?? null,
    mesh_student_id: (r.mesh_student_id as string | null) ?? null,
    mesh_profile_id: (r.mesh_profile_id as string | null) ?? null,
    mesh_period_start: String(r.mesh_period_start || '2026-09-01'),
    last_sync_at: (r.last_sync_at as string | null) ?? null,
    last_sync_status: (r.last_sync_status as string | null) ?? null,
    last_sync_error: (r.last_sync_error as string | null) ?? null,
  };
}

async function updateSettings(db: D1Database, userId: string, patch: Partial<UserSettings>): Promise<UserSettings> {
  const cur = await getOrCreateSettings(db, userId);
  const n = { ...cur, ...patch, user_id: userId };
  await db
    .prepare(
      `UPDATE user_settings SET
        semester_end=?, default_threshold=?, timezone=?, holidays_json=?, theme=?, accent=?,
        digest_morning=?, digest_evening=?, mesh_base_url=?, mesh_token=?, mesh_student_id=?,
        mesh_profile_id=?, mesh_period_start=?, last_sync_at=?, last_sync_status=?, last_sync_error=?,
        updated_at=datetime('now')
       WHERE user_id=?`
    )
    .bind(
      n.semester_end, n.default_threshold, n.timezone, JSON.stringify(n.holidays || []),
      n.theme, n.accent, n.digest_morning ? 1 : 0, n.digest_evening ? 1 : 0,
      n.mesh_base_url, n.mesh_token, n.mesh_student_id, n.mesh_profile_id, n.mesh_period_start,
      n.last_sync_at, n.last_sync_status, n.last_sync_error, userId
    )
    .run();
  return getOrCreateSettings(db, userId);
}

async function listSubjects(db: D1Database, userId: string): Promise<SubjectWithGrades[]> {
  await ensureSchema(db);
  const { results: subs } = await db
    .prepare('SELECT * FROM subjects WHERE user_id = ? ORDER BY name ASC')
    .bind(userId)
    .all<Record<string, unknown>>();
  if (!subs.length) return [];

  const { results: grs } = await db
    .prepare('SELECT g.* FROM grades g JOIN subjects s ON s.id = g.subject_id WHERE s.user_id = ? ORDER BY g.id ASC')
    .bind(userId)
    .all<Record<string, unknown>>();

  const bySub = new Map<number, GradeRow[]>();
  for (const g of grs) {
    const sid = Number(g.subject_id);
    const list = bySub.get(sid) || [];
    list.push({
      id: Number(g.id),
      subject_id: sid,
      value: Number(g.value) as 2 | 3 | 4 | 5,
      source: String(g.source || 'manual'),
      created_at: String(g.created_at),
    });
    bySub.set(sid, list);
  }

  return subs.map((s) => ({
    id: Number(s.id),
    user_id: String(s.user_id),
    name: String(s.name),
    threshold: s.threshold === null || s.threshold === undefined ? null : Number(s.threshold),
    schedule: safeJson<WeeklySchedule>(s.schedule_json, {}),
    lesson_offset: Number(s.lesson_offset || 0),
    dots: Number(s.dots || 0),
    grades: bySub.get(Number(s.id)) || [],
  }));
}

async function applyImport(
  db: D1Database,
  userId: string,
  items: ParsedSubjectImport[],
  mode: 'replace' | 'append',
  source: string
) {
  const existing = await listSubjects(db, userId);
  const map = new Map(existing.map((s) => [s.name.toLowerCase().trim(), s]));
  let updatedSubjects = 0;
  let addedGrades = 0;

  for (const item of items) {
    const name = item.name.trim();
    if (!name) continue;
    const valid = item.grades.filter((g) => [2, 3, 4, 5].includes(g));
    let subj = map.get(name.toLowerCase());
    let sid: number;

    if (!subj) {
      const res = await db
        .prepare('INSERT INTO subjects (user_id, name, dots) VALUES (?, ?, ?)')
        .bind(userId, name, Math.max(0, item.dots || 0))
        .run();
      sid = Number(res.meta.last_row_id);
    } else {
      sid = subj.id;
      if (mode === 'replace') {
        await db.prepare('DELETE FROM grades WHERE subject_id = ?').bind(sid).run();
        await db.prepare('UPDATE subjects SET dots = ? WHERE id = ?').bind(Math.max(0, item.dots || 0), sid).run();
      } else if (item.dots > 0) {
        await db.prepare('UPDATE subjects SET dots = dots + ? WHERE id = ?').bind(item.dots, sid).run();
      }
    }

    if (valid.length) {
      await db.batch(
        valid.map((v) => db.prepare('INSERT INTO grades (subject_id, value, source) VALUES (?, ?, ?)').bind(sid, v, source))
      );
      addedGrades += valid.length;
    }
    updatedSubjects++;
  }
  return { updatedSubjects, addedGrades };
}

// --- Gemini 3 / 4 Vision & Text Parser ---
function bufToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

async function parseWithGemini(params: {
  apiKey: string;
  existingSubjects: string[];
  image?: { buffer: ArrayBuffer; mimeType: string };
  text?: string;
}): Promise<ParsedSubjectImport[]> {
  const hint = params.existingSubjects.length
    ? `Существующие предметы (используй ровно эти названия при совпадении): ${params.existingSubjects.join(', ')}.`
    : 'Названия предметов приводи к короткому виду на русском (Алгебра, Физика и т.д.).';

  const prompt = [
    'Извлеки все школьные предметы и текущие оценки из дневника (МЭШ / Образование РБ).',
    hint,
    '1. В grades включай только целые числа 2, 3, 4, 5 по порядку.',
    '2. НЕ включай средний балл (4.67) и итоговую оценку.',
    '3. Точки ("•", ".", "Т") или незакрытые долги ("Н" с точкой) считай в поле dots (целое число).',
  ].join('\n');

  const parts: Record<string, unknown>[] = [{ text: prompt }];
  if (params.text) parts.push({ text: `Текст:\n${params.text}` });
  if (params.image) {
    parts.push({ inline_data: { mime_type: params.image.mimeType, data: bufToBase64(params.image.buffer) } });
  }

  const body = JSON.stringify({
    contents: [{ parts }],
    generationConfig: {
      temperature: 0.1,
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          subjects: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                name: { type: 'STRING' },
                grades: { type: 'ARRAY', items: { type: 'INTEGER' } },
                dots: { type: 'INTEGER' },
              },
              required: ['name', 'grades', 'dots'],
            },
          },
        },
        required: ['subjects'],
      },
    },
  });

  let lastErr = 'Gemini не ответил';
  for (const model of GEMINI_MODELS) {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(params.apiKey)}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }
    );
    if (!res.ok) {
      lastErr = `${model}: HTTP ${res.status}`;
      continue;
    }
    const data = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
    const raw = data.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!raw) continue;
    const parsed = JSON.parse(raw) as { subjects?: ParsedSubjectImport[] };
    return (parsed.subjects || [])
      .map((s) => ({
        name: String(s.name || '').trim(),
        grades: Array.isArray(s.grades) ? s.grades.map(Number).filter((g) => [2, 3, 4, 5].includes(g)) : [],
        dots: Math.max(0, Number(s.dots || 0)),
      }))
      .filter((s) => s.name.length > 0);
  }
  throw new Error(lastErr);
}

// --- МЭШ Sync ---
async function syncMeshForUser(env: Env, userId: string) {
  const s = await getOrCreateSettings(env.DB, userId, env.DEFAULT_TIMEZONE);
  if (!s.mesh_token) {
    return { ok: false, message: 'Токен МЭШ не задан в настройках.' };
  }
  const base = (s.mesh_base_url || 'https://edu.bashkortostan.ru').replace(/\/+$/, '');
  const cleanToken = s.mesh_token.replace(/^Bearer\s+/i, '').trim();
  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization: `Bearer ${cleanToken}`,
    'Auth-Token': cleanToken,
    'x-mes-subsystem': 'familyweb',
  };
  if (s.mesh_profile_id) headers['Profile-Id'] = s.mesh_profile_id;

  let studentId = s.mesh_student_id || '';
  let profileId = s.mesh_profile_id || '';
  const nowIso = new Date().toISOString();

  try {
    if (!studentId || !profileId) {
      const pRes = await fetch(`${base}/api/family/web/v1/profile`, { headers });
      if (pRes.status === 401 || pRes.status === 403) {
        throw new Error('Сессия МЭШ истекла (401/403). Обновите токен или киньте скриншот боту.');
      }
      if (pRes.ok) {
        const pj = (await pRes.json()) as { profile?: { id?: number }; children?: { id?: number }[] };
        if (!profileId && pj.profile?.id) {
          profileId = String(pj.profile.id);
          headers['Profile-Id'] = profileId;
        }
        if (!studentId && pj.children?.[0]?.id) {
          studentId = String(pj.children[0].id);
        }
      }
    }
    if (!studentId) throw new Error('Не найден student_id — укажите его вручную в настройках МЭШ.');

    const url = `${base}/api/family/web/v1/marks?student_id=${encodeURIComponent(studentId)}&from=${encodeURIComponent(
      s.mesh_period_start
    )}&to=${encodeURIComponent(s.semester_end)}`;
    const mRes = await fetch(url, { headers });
    if (mRes.status === 401 || mRes.status === 403) {
      throw new Error('Токен МЭШ устарел (401/403). Обновите токен или отправьте скриншот.');
    }
    if (!mRes.ok) throw new Error(`МЭШ вернул HTTP ${mRes.status}`);

    const raw = (await mRes.json()) as { payload?: Record<string, unknown>[] };
    const list = Array.isArray(raw.payload) ? raw.payload : [];
    const grouped = new Map<string, { grades: number[]; dots: number }>();

    for (const entry of list) {
      const name = String(entry.subject_name || (entry.subject as { name?: string } | undefined)?.name || '').trim();
      if (!name) continue;
      if (!grouped.has(name)) grouped.set(name, { grades: [], dots: 0 });
      const b = grouped.get(name)!;
      const val = Number(entry.value ?? (entry.values as { five?: number }[] | undefined)?.[0]?.five);
      if ([2, 3, 4, 5].includes(val)) b.grades.push(val);
      else if (entry.is_point || String(entry.value) === '.') b.dots++;
    }

    const items: ParsedSubjectImport[] = [...grouped.entries()].map(([name, v]) => ({
      name,
      grades: v.grades,
      dots: v.dots,
    }));
    if (!items.length) throw new Error('МЭШ вернул пустой список оценок за период.');

    const stats = await applyImport(env.DB, userId, items, 'replace', 'mesh');
    await updateSettings(env.DB, userId, {
      last_sync_at: nowIso,
      last_sync_status: 'ok',
      last_sync_error: null,
      mesh_student_id: studentId,
      mesh_profile_id: profileId || null,
    });
    return { ok: true, message: `Синхронизировано: ${stats.updatedSubjects} предм., ${stats.addedGrades} оценок.` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await updateSettings(env.DB, userId, {
      last_sync_at: nowIso,
      last_sync_status: 'error',
      last_sync_error: msg,
    });
    return { ok: false, message: msg };
  }
}

// --- Telegram Bot & Digest ---
function esc(s: string) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function tg(token: string, method: string, body: Record<string, unknown>) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return (await res.json()) as Record<string, unknown>;
}

async function buildDigest(env: Env, userId: string, mode: 'morning' | 'evening'): Promise<string | null> {
  const settings = await getOrCreateSettings(env.DB, userId, env.DEFAULT_TIMEZONE);
  const subjects = await listSubjects(env.DB, userId);
  if (!subjects.length) return null;

  const analyzed = subjects.map((s) => ({
    s,
    a: analyzeSubject({
      grades: s.grades.map((g) => g.value),
      dots: s.dots,
      threshold: s.threshold ?? settings.default_threshold,
      schedule: s.schedule,
      lessonOffset: s.lesson_offset,
      semesterEnd: settings.semester_end,
      holidays: settings.holidays,
      timezone: settings.timezone,
    }),
  }));

  const dayItems = analyzed
    .filter(({ a }) => (mode === 'morning' ? a.todayLessons > 0 : a.tomorrowLessons > 0))
    .sort((x, y) => statusPriority(x.a.status) - statusPriority(y.a.status));
  const urgent = dayItems.filter(({ a, s }) => a.status !== 'safe' || s.dots > 0);
  const globalCritical = analyzed.filter(({ a }) => a.status === 'critical' && !dayItems.some((d) => d.a === a));

  if (!dayItems.length && !globalCritical.length) return null;

  const lines = [mode === 'morning' ? '<b>Утренний брифинг · Сегодня</b>' : '<b>Вечерняя подготовка · Завтра</b>', ''];
  if (urgent.length) {
    for (const { s, a } of urgent) {
      const cnt = mode === 'morning' ? a.todayLessons : a.tomorrowLessons;
      const dotsPart = s.dots > 0 ? ` · точек: ${s.dots}` : '';
      const risk4 = a.errorCosts[0]?.exceedsRemaining ? ' (одна 4 сделает выход невозможным)' : '';
      lines.push(
        `• <b>${esc(s.name)}</b> (${cnt} ур.) — <code>${a.avg?.toFixed(2) ?? '—'}</code> · <b>${statusLabelRu(
          a.status
        )}</b>: нужно ${a.neededFives}×5 из ${a.remainingLessons} ур.${dotsPart}${risk4}`
      );
    }
  } else {
    lines.push('По всем предметам в расписании сейчас уверенная 5.');
  }

  if (globalCritical.length) {
    lines.push('', '<b>Критично по полугодию:</b>');
    for (const { s, a } of globalCritical) {
      lines.push(`• ${esc(s.name)} — <code>${a.avg?.toFixed(2) ?? '—'}</code> (нужно ${a.neededFives}×5 из ${a.remainingLessons} ур.)`);
    }
  }
  return lines.join('\n');
}

async function handleBotUpdate(env: Env, update: Record<string, unknown>) {
  await ensureSchema(env.DB);
  const appUrl = env.APP_URL || '';
  const kb = appUrl ? { inline_keyboard: [[{ text: 'Открыть трекер оценок', web_app: { url: appUrl } }]] } : undefined;

  if (update.callback_query) {
    const cq = update.callback_query as { id: string; from: { id: number }; message?: { chat: { id: number }; message_id: number }; data?: string };
    const userId = String(cq.from.id);
    if (env.ALLOWED_USER_ID && userId !== String(env.ALLOWED_USER_ID)) return;
    const [, action, draftId] = (cq.data || '').split(':');
    if (draftId && cq.message) {
      if (action === 'cancel') {
        await env.DB.prepare('DELETE FROM import_drafts WHERE id = ?').bind(draftId).run();
        await tg(env.TELEGRAM_BOT_TOKEN, 'editMessageText', {
          chat_id: cq.message.chat.id,
          message_id: cq.message.message_id,
          text: 'Импорт отменён.',
        });
      } else if (action === 'replace' || action === 'append') {
        const row = await env.DB
          .prepare('SELECT payload_json, source FROM import_drafts WHERE id = ? AND user_id = ?')
          .bind(draftId, userId)
          .first<{ payload_json: string; source: string }>();
        if (row) {
          const items = safeJson<ParsedSubjectImport[]>(row.payload_json, []);
          const stats = await applyImport(env.DB, userId, items, action, row.source);
          await env.DB.prepare('DELETE FROM import_drafts WHERE id = ?').bind(draftId).run();
          await tg(env.TELEGRAM_BOT_TOKEN, 'editMessageText', {
            chat_id: cq.message.chat.id,
            message_id: cq.message.message_id,
            parse_mode: 'HTML',
            text: `<b>Готово.</b> Обновлено предметов: ${stats.updatedSubjects}, оценок: ${stats.addedGrades}.`,
            reply_markup: kb,
          });
        }
      }
    }
    await tg(env.TELEGRAM_BOT_TOKEN, 'answerCallbackQuery', { callback_query_id: cq.id });
    return;
  }

  const msg = update.message as { chat: { id: number }; from?: { id: number }; text?: string; photo?: { file_id: string }[] } | undefined;
  if (!msg?.from) return;
  const userId = String(msg.from.id);
  const chatId = msg.chat.id;
  if (env.ALLOWED_USER_ID && userId !== String(env.ALLOWED_USER_ID)) {
    await tg(env.TELEGRAM_BOT_TOKEN, 'sendMessage', { chat_id: chatId, text: 'Бот настроен для личного использования.' });
    return;
  }

  const settings = await getOrCreateSettings(env.DB, userId, env.DEFAULT_TIMEZONE);
  const text = (msg.text || '').trim();

  if (msg.photo?.length) {
    const wait = await tg(env.TELEGRAM_BOT_TOKEN, 'sendMessage', { chat_id: chatId, text: 'Распознаю скриншот...' });
    const mid = (wait.result as { message_id?: number } | undefined)?.message_id;
    try {
      const fMeta = await tg(env.TELEGRAM_BOT_TOKEN, 'getFile', { file_id: msg.photo[msg.photo.length - 1].file_id });
      const fPath = (fMeta.result as { file_path?: string } | undefined)?.file_path;
      if (!fPath) throw new Error('Файл не получен');
      const img = await fetch(`https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${fPath}`);
      const existing = await listSubjects(env.DB, userId);
      const items = await parseWithGemini({
        apiKey: env.GEMINI_API_KEY,
        existingSubjects: existing.map((s) => s.name),
        image: { buffer: await img.arrayBuffer(), mimeType: fPath.endsWith('.png') ? 'image/png' : 'image/jpeg' },
      });
      await sendDraft(env, userId, chatId, items, mid);
    } catch (e) {
      const errText = `Ошибка: ${e instanceof Error ? e.message : String(e)}`;
      if (mid) await tg(env.TELEGRAM_BOT_TOKEN, 'editMessageText', { chat_id: chatId, message_id: mid, text: errText });
      else await tg(env.TELEGRAM_BOT_TOKEN, 'sendMessage', { chat_id: chatId, text: errText });
    }
    return;
  }

  if (!text) return;

  if (text.startsWith('/start')) {
    await tg(env.TELEGRAM_BOT_TOKEN, 'sendMessage', {
      chat_id: chatId,
      parse_mode: 'HTML',
      text: [
        '<b>Трекер оценок на полугодие</b>',
        '',
        '• Отправь <b>скриншот</b> или скопированный текст из МЭШ — Gemini распознает оценки',
        '• Быстрая запись: <code>Алгебра 5</code> или <code>Физика 5 4</code>',
        '• <code>/status</code> — сводка по всем предметам',
        '• <code>/sync</code> — синхронизация МЭШ по токену',
      ].join('\n'),
      reply_markup: kb,
    });
    return;
  }

  if (text.startsWith('/sync')) {
    const res = await syncMeshForUser(env, userId);
    await tg(env.TELEGRAM_BOT_TOKEN, 'sendMessage', {
      chat_id: chatId,
      parse_mode: 'HTML',
      text: res.ok ? `<b>МЭШ:</b> ${esc(res.message)}` : `<b>МЭШ:</b> ${esc(res.message)}`,
      reply_markup: kb,
    });
    return;
  }

  if (text.startsWith('/status')) {
    const subjects = await listSubjects(env.DB, userId);
    if (!subjects.length) {
      await tg(env.TELEGRAM_BOT_TOKEN, 'sendMessage', { chat_id: chatId, text: 'Предметов пока нет.', reply_markup: kb });
      return;
    }
    const lines = subjects
      .map((s) => ({
        s,
        a: analyzeSubject({
          grades: s.grades.map((g) => g.value),
          dots: s.dots,
          threshold: s.threshold ?? settings.default_threshold,
          schedule: s.schedule,
          lessonOffset: s.lesson_offset,
          semesterEnd: settings.semester_end,
          holidays: settings.holidays,
          timezone: settings.timezone,
        }),
      }))
      .sort((x, y) => statusPriority(x.a.status) - statusPriority(y.a.status))
      .map(
        ({ s, a }) =>
          `<b>${esc(s.name)}</b> — <code>${a.avg?.toFixed(2) ?? '—'}</code> · [${statusLabelRu(a.status)}] ${
            a.status === 'safe' ? `запас ${a.cushionFours}×4` : `нужно ${a.neededFives}×5 из ${a.remainingLessons} ур.`
          }`
      );
    await tg(env.TELEGRAM_BOT_TOKEN, 'sendMessage', {
      chat_id: chatId,
      parse_mode: 'HTML',
      text: [`<b>Сводка до ${settings.semester_end}</b>`, '', ...lines].join('\n'),
      reply_markup: kb,
    });
    return;
  }

  // Быстрый ввод: "Алгебра 5 4"
  const quick = text.match(/^(?:\/add\s+)?([А-Яа-яЁёA-Za-z0-9.\- ]+?)\s+([2345](?:[\s,]+[2345])*)$/);
  if (quick && !text.includes('\n')) {
    const name = quick[1].trim();
    const vals = quick[2].split(/[\s,]+/).map(Number).filter((v) => [2, 3, 4, 5].includes(v));
    const subjects = await listSubjects(env.DB, userId);
    let subj = subjects.find((s) => s.name.toLowerCase() === name.toLowerCase()) ||
      subjects.find((s) => s.name.toLowerCase().startsWith(name.toLowerCase()));
    let sid = subj?.id;
    const finalName = subj?.name || name;
    if (!sid) {
      const ins = await env.DB.prepare('INSERT INTO subjects (user_id, name) VALUES (?, ?)').bind(userId, name).run();
      sid = Number(ins.meta.last_row_id);
    }
    await env.DB.batch(
      vals.map((v) => env.DB.prepare('INSERT INTO grades (subject_id, value, source) VALUES (?, ?, ?)').bind(sid, v, 'manual'))
    );
    await tg(env.TELEGRAM_BOT_TOKEN, 'sendMessage', {
      chat_id: chatId,
      parse_mode: 'HTML',
      text: `<b>${esc(finalName)}</b>: добавлено <code>${vals.join(', ')}</code>`,
      reply_markup: kb,
    });
    return;
  }

  if (text.length >= 12) {
    const wait = await tg(env.TELEGRAM_BOT_TOKEN, 'sendMessage', { chat_id: chatId, text: 'Разбираю текст...' });
    const mid = (wait.result as { message_id?: number } | undefined)?.message_id;
    try {
      const existing = await listSubjects(env.DB, userId);
      const items = await parseWithGemini({
        apiKey: env.GEMINI_API_KEY,
        existingSubjects: existing.map((s) => s.name),
        text,
      });
      await sendDraft(env, userId, chatId, items, mid);
    } catch (e) {
      const errText = `Ошибка парсинга: ${e instanceof Error ? e.message : String(e)}`;
      if (mid) await tg(env.TELEGRAM_BOT_TOKEN, 'editMessageText', { chat_id: chatId, message_id: mid, text: errText });
    }
  }
}

async function sendDraft(env: Env, userId: string, chatId: number, items: ParsedSubjectImport[], editId?: number) {
  if (!items.length) {
    const t = 'Оценки не найдены. Попробуй более чёткий скриншот.';
    if (editId) await tg(env.TELEGRAM_BOT_TOKEN, 'editMessageText', { chat_id: chatId, message_id: editId, text: t });
    else await tg(env.TELEGRAM_BOT_TOKEN, 'sendMessage', { chat_id: chatId, text: t });
    return;
  }
  const draftId = crypto.randomUUID().slice(0, 12);
  await env.DB
    .prepare('INSERT INTO import_drafts (id, user_id, payload_json, source) VALUES (?, ?, ?, ?)')
    .bind(draftId, userId, JSON.stringify(items), 'gemini')
    .run();

  const text = [
    '<b>Распознано из дневника:</b>',
    '',
    ...items.map((i) => `• <b>${esc(i.name)}</b>: <code>${i.grades.join(' ') || '—'}</code>${i.dots ? ` (точек: ${i.dots})` : ''}`),
  ].join('\n');

  const reply_markup = {
    inline_keyboard: [
      [
        { text: 'Заменить полностью', callback_data: `imp:replace:${draftId}` },
        { text: 'Добавить к текущим', callback_data: `imp:append:${draftId}` },
      ],
      [{ text: 'Отмена', callback_data: `imp:cancel:${draftId}` }],
    ],
  };

  if (editId) {
    await tg(env.TELEGRAM_BOT_TOKEN, 'editMessageText', { chat_id: chatId, message_id: editId, parse_mode: 'HTML', text, reply_markup });
  } else {
    await tg(env.TELEGRAM_BOT_TOKEN, 'sendMessage', { chat_id: chatId, parse_mode: 'HTML', text, reply_markup });
  }
}

// --- Hono HTTP API ---
const app = new Hono<{ Bindings: Env; Variables: { userId: string } }>();

app.post('/webhook', async (c) => {
  const secret = c.req.header('X-Telegram-Bot-Api-Secret-Token');
  if (c.env.TELEGRAM_WEBHOOK_SECRET && secret !== c.env.TELEGRAM_WEBHOOK_SECRET) return c.text('Forbidden', 403);
  const update = (await c.req.json()) as Record<string, unknown>;
  c.executionCtx.waitUntil(handleBotUpdate(c.env, update));
  return c.json({ ok: true });
});

app.use('/api/*', async (c, next) => {
  await ensureSchema(c.env.DB);
  const uid = await verifyTelegramInitData(c.req.header('X-Telegram-Init-Data') || '', c.env);
  if (uid) {
    c.set('userId', uid);
    return next();
  }
  return c.json({ error: 'Откройте приложение через кнопку в Telegram-боте' }, 401);
});

app.get('/api/bootstrap', async (c) => {
  const userId = c.get('userId');
  const [settings, subjects] = await Promise.all([
    getOrCreateSettings(c.env.DB, userId, c.env.DEFAULT_TIMEZONE),
    listSubjects(c.env.DB, userId),
  ]);
  return c.json({ settings, subjects });
});

app.put('/api/settings', async (c) => {
  const updated = await updateSettings(c.env.DB, c.get('userId'), await c.req.json());
  return c.json({ settings: updated });
});

app.post('/api/subjects', async (c) => {
  const body = (await c.req.json()) as { name?: string };
  if (!body.name?.trim()) return c.json({ error: 'Укажите название' }, 400);
  const res = await c.env.DB
    .prepare('INSERT INTO subjects (user_id, name) VALUES (?, ?)')
    .bind(c.get('userId'), body.name.trim())
    .run();
  return c.json({ id: Number(res.meta.last_row_id) }, 201);
});

app.patch('/api/subjects/:id', async (c) => {
  const userId = c.get('userId');
  const id = Number(c.req.param('id'));
  const patch = (await c.req.json()) as Record<string, unknown>;
  const row = await c.env.DB.prepare('SELECT * FROM subjects WHERE id = ? AND user_id = ?').bind(id, userId).first<Record<string, unknown>>();
  if (!row) return c.json({ error: 'Не найдено' }, 404);

  const name = patch.name !== undefined ? String(patch.name).trim() : String(row.name);
  const threshold = patch.threshold !== undefined ? patch.threshold : row.threshold;
  const schedule = patch.schedule !== undefined ? JSON.stringify(patch.schedule) : String(row.schedule_json);
  const offset = patch.lesson_offset !== undefined ? Number(patch.lesson_offset) : Number(row.lesson_offset || 0);
  const dots = patch.dots !== undefined ? Math.max(0, Number(patch.dots)) : Number(row.dots || 0);

  await c.env.DB
    .prepare('UPDATE subjects SET name=?, threshold=?, schedule_json=?, lesson_offset=?, dots=? WHERE id=? AND user_id=?')
    .bind(name, threshold, schedule, offset, dots, id, userId)
    .run();
  return c.json({ ok: true });
});

app.delete('/api/subjects/:id', async (c) => {
  const userId = c.get('userId');
  const id = Number(c.req.param('id'));
  await c.env.DB.prepare('DELETE FROM grades WHERE subject_id = ?').bind(id).run();
  await c.env.DB.prepare('DELETE FROM subjects WHERE id = ? AND user_id = ?').bind(id, userId).run();
  return c.json({ ok: true });
});

app.post('/api/subjects/:id/grades', async (c) => {
  const userId = c.get('userId');
  const subjectId = Number(c.req.param('id'));
  const { value } = (await c.req.json()) as { value: number };
  const exists = await c.env.DB.prepare('SELECT id FROM subjects WHERE id = ? AND user_id = ?').bind(subjectId, userId).first();
  if (!exists) return c.json({ error: 'Предмет не найден' }, 404);
  const res = await c.env.DB
    .prepare('INSERT INTO grades (subject_id, value, source) VALUES (?, ?, ?)')
    .bind(subjectId, Number(value), 'manual')
    .run();
  return c.json({ id: Number(res.meta.last_row_id) }, 201);
});

app.post('/api/subjects/:id/commit-sandbox', async (c) => {
  const userId = c.get('userId');
  const subjectId = Number(c.req.param('id'));
  const body = (await c.req.json()) as {
    added: number[];
    replacements: { gradeId: number; newValue: number }[];
    deletions: number[];
  };
  for (const gid of body.deletions || []) {
    await c.env.DB.prepare('DELETE FROM grades WHERE id = ? AND subject_id IN (SELECT id FROM subjects WHERE user_id = ?)').bind(gid, userId).run();
  }
  for (const rep of body.replacements || []) {
    await c.env.DB
      .prepare('UPDATE grades SET value = ? WHERE id = ? AND subject_id IN (SELECT id FROM subjects WHERE user_id = ?)')
      .bind(rep.newValue, rep.gradeId, userId)
      .run();
  }
  for (const val of body.added || []) {
    await c.env.DB.prepare('INSERT INTO grades (subject_id, value, source) VALUES (?, ?, ?)').bind(subjectId, val, 'manual').run();
  }
  return c.json({ ok: true });
});

app.delete('/api/grades/:id', async (c) => {
  const id = Number(c.req.param('id'));
  await c.env.DB
    .prepare('DELETE FROM grades WHERE id = ? AND subject_id IN (SELECT id FROM subjects WHERE user_id = ?)')
    .bind(id, c.get('userId'))
    .run();
  return c.json({ ok: true });
});

app.post('/api/sync/mesh', async (c) => {
  const res = await syncMeshForUser(c.env, c.get('userId'));
  return c.json(res, res.ok ? 200 : 422);
});

app.post('/api/digest/test', async (c) => {
  const userId = c.get('userId');
  const { mode } = (await c.req.json().catch(() => ({}))) as { mode?: 'morning' | 'evening' };
  const text = await buildDigest(c.env, userId, mode === 'morning' ? 'morning' : 'evening');
  if (!text) return c.json({ ok: false, message: 'На выбранный день нет уроков в расписании.' });
  await tg(c.env.TELEGRAM_BOT_TOKEN, 'sendMessage', { chat_id: userId, parse_mode: 'HTML', text });
  return c.json({ ok: true, message: 'Дайджест отправлен в Telegram.' });
});

app.post('/api/backup/import', async (c) => {
  const userId = c.get('userId');
  const body = (await c.req.json()) as {
    settings?: Partial<UserSettings>;
    subjects?: { name: string; grades: number[]; dots?: number; schedule?: WeeklySchedule; threshold?: number | null }[];
  };
  if (body.settings) await updateSettings(c.env.DB, userId, body.settings);
  if (Array.isArray(body.subjects)) {
    await applyImport(
      c.env.DB,
      userId,
      body.subjects.map((s) => ({ name: s.name, grades: s.grades || [], dots: s.dots || 0 })),
      'replace',
      'manual'
    );
    const cur = await listSubjects(c.env.DB, userId);
    for (const src of body.subjects) {
      const t = cur.find((x) => x.name.toLowerCase() === src.name.trim().toLowerCase());
      if (t) {
        await c.env.DB
          .prepare('UPDATE subjects SET schedule_json = ?, threshold = ? WHERE id = ?')
          .bind(JSON.stringify(src.schedule || {}), src.threshold ?? null, t.id)
          .run();
      }
    }
  }
  return c.json({ ok: true });
});

app.all('*', (c) => c.env.ASSETS.fetch(c.req.raw));

export default {
  fetch: app.fetch,
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(
      (async () => {
        await ensureSchema(env.DB);
        const mode = controller.cron === '30 2 * * *' ? 'morning' : 'evening';
        const { results } = await env.DB
          .prepare('SELECT user_id, digest_morning, digest_evening, mesh_token FROM user_settings')
          .all<Record<string, unknown>>();
        for (const u of results) {
          if (mode === 'morning' && !u.digest_morning) continue;
          if (mode === 'evening' && !u.digest_evening) continue;
          const uid = String(u.user_id);
          if (u.mesh_token) await syncMeshForUser(env, uid).catch(() => null);
          const text = await buildDigest(env, uid, mode);
          if (text) await tg(env.TELEGRAM_BOT_TOKEN, 'sendMessage', { chat_id: uid, parse_mode: 'HTML', text });
        }
      })()
    );
  },
};
