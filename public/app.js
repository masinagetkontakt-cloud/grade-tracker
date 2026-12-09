const tg = window.Telegram?.WebApp;
if (tg) {
  tg.ready();
  tg.expand();
}

const EPS = 1e-9;
const DAYS_RU = [
  ['1', 'Пн'],
  ['2', 'Вт'],
  ['3', 'Ср'],
  ['4', 'Чт'],
  ['5', 'Пт'],
  ['6', 'Сб'],
];

const state = {
  view: 'dashboard', // 'dashboard' | 'detail' | 'settings'
  filter: 'all',     // 'all' | 'urgent' | 'today' | 'dots'
  selectedSubjectId: null,
  settings: null,
  subjects: [],
  syncing: false,
  showAddModal: false,
  padMode: 'sandbox', // 'sandbox' | 'write'
  simAdded: [],       // number[]
  simReplaced: {},    // { [gradeId]: newValue }
  simDeleted: new Set(),
  selectedGradeId: null,
};

function haptic(type = 'light') {
  try {
    if (!tg?.HapticFeedback) return;
    if (type === 'success' || type === 'warning' || type === 'error') {
      tg.HapticFeedback.notificationOccurred(type);
    } else if (type === 'selection') {
      tg.HapticFeedback.selectionChanged();
    } else {
      tg.HapticFeedback.impactOccurred(type);
    }
  } catch {}
}

let toastTimer = null;
function showToast(msg) {
  const root = document.getElementById('toast-root');
  root.innerHTML = `<div class="toast">${escapeHtml(msg)}</div>`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    root.innerHTML = '';
  }, 2400);
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function api(path, options = {}) {
  const headers = {
    'Content-Type': 'application/json',
    'X-Telegram-Init-Data': tg?.initData || '',
    ...(options.headers || {}),
  };
  const res = await fetch(path, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || data.message || `HTTP ${res.status}`);
  }
  return data;
}

function applyTheme(theme, accent) {
  document.documentElement.dataset.theme = theme || 'obsidian';
  document.documentElement.dataset.accent = accent || 'indigo';
  localStorage.setItem('gt_theme', theme || 'obsidian');
  localStorage.setItem('gt_accent', accent || 'indigo');
  if (tg?.setHeaderColor) {
    const bgMap = { obsidian: '#0d0f12', paper: '#f7f7f5', oled: '#000000' };
    try {
      tg.setHeaderColor(bgMap[theme] || '#0d0f12');
      tg.setBackgroundColor(bgMap[theme] || '#0d0f12');
    } catch {}
  }
}

applyTheme(localStorage.getItem('gt_theme') || 'obsidian', localStorage.getItem('gt_accent') || 'indigo');

function getIsoWeekday(dateStr) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  const day = d.getUTCDay();
  return day === 0 ? 7 : day;
}

function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function getLocalDateParts(tz) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz || 'Asia/Yekaterinburg',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const p = Object.fromEntries(fmt.formatToParts(new Date()).map((x) => [x.type, x.value]));
  return {
    dateStr: `${p.year}-${p.month}-${p.day}`,
    hour: Number(p.hour === '24' ? 0 : p.hour),
  };
}

function isHoliday(dateStr, holidays) {
  for (const h of holidays || []) {
    if (dateStr >= h.start && dateStr <= (h.end || h.start)) return true;
  }
  return false;
}

function calcNeededFives(sum, count, threshold) {
  if (threshold >= 5) return count === 0 ? 1 : sum === 5 * count ? 0 : 999;
  if (count === 0) return 1;
  const deficit = threshold * count - sum;
  if (deficit <= EPS) return 0;
  return Math.ceil((deficit - EPS) / (5 - threshold));
}

function calcCushion(sum, count, threshold, grade) {
  if (count === 0 || sum / count + EPS < threshold) return 0;
  if (grade >= threshold) return 99;
  return Math.max(0, Math.floor((sum - threshold * count + EPS) / (threshold - grade)));
}

function analyzeSubjectClient(subject, gradeValuesOverride = null) {
  const s = state.settings;
  const grades = gradeValuesOverride ?? subject.grades.map((g) => g.value);
  const threshold = subject.threshold ?? s.default_threshold ?? 4.5;
  const count = grades.length;
  const sum = grades.reduce((a, b) => a + b, 0);
  const avg = count > 0 ? sum / count : null;

  const local = getLocalDateParts(s.timezone);
  const todayStr = local.dateStr;
  const tomorrowStr = addDays(todayStr, 1);
  const schedule = subject.schedule || {};

  const todayLessons =
    todayStr <= s.semester_end && !isHoliday(todayStr, s.holidays)
      ? Number(schedule[String(getIsoWeekday(todayStr))] || 0)
      : 0;

  let cursor = local.hour >= 16 ? tomorrowStr : todayStr;
  let scheduledRemaining = 0;
  let guard = 0;
  while (cursor <= s.semester_end && guard < 400) {
    if (!isHoliday(cursor, s.holidays)) {
      scheduledRemaining += Number(schedule[String(getIsoWeekday(cursor))] || 0);
    }
    cursor = addDays(cursor, 1);
    guard++;
  }

  const remainingLessons = Math.max(0, scheduledRemaining + (subject.lesson_offset || 0));
  const neededFives = count > 0 ? calcNeededFives(sum, count, threshold) : 1;

  let status = 'ok';
  if (count === 0) status = 'empty';
  else if (neededFives === 0 && subject.dots === 0) status = 'safe';
  else if (neededFives === 0 && subject.dots > 0) status = 'ok';
  else if (neededFives > remainingLessons) status = 'critical';
  else if (remainingLessons > 0 && neededFives / remainingLessons > 0.55) status = 'hot';

  const errorCosts = [4, 3, 2].map((g) => {
    const newNeeded = calcNeededFives(sum + g, count + 1, threshold);
    const baseNeeded = count > 0 ? neededFives : 0;
    return {
      grade: g,
      newAvg: (sum + g) / (count + 1),
      neededFives: newNeeded,
      deltaFives: newNeeded - baseNeeded,
      exceedsRemaining: newNeeded > Math.max(0, remainingLessons - 1),
    };
  });

  const fixScenarios = [];
  for (const fromGrade of [2, 3, 4]) {
    const avail = grades.filter((g) => g === fromGrade).length;
    if (avail > 0) {
      const newSum = sum - fromGrade + 5;
      const newNeeded = calcNeededFives(newSum, count, threshold);
      fixScenarios.push({
        fromGrade,
        avail,
        newAvg: newSum / count,
        neededFives: newNeeded,
        savedFives: Math.max(0, neededFives - newNeeded),
      });
    }
  }

  const minFixes = [];
  if (status === 'critical' && count > 0) {
    let simSum = sum;
    const low = grades.filter((g) => g < 5).sort((a, b) => a - b);
    const map = new Map();
    for (const g of low) {
      if (calcNeededFives(simSum, count, threshold) <= remainingLessons) break;
      simSum = simSum - g + 5;
      map.set(g, (map.get(g) || 0) + 1);
    }
    for (const [grade, c] of map.entries()) minFixes.push({ grade, count: c });
  }

  const dots = subject.dots || 0;
  const dotsWorstAvg = count + dots > 0 ? (sum + dots * 2) / (count + dots) : null;
  const dotsWorstNeeded = calcNeededFives(sum + dots * 2, count + dots, threshold);
  const dotsBestAvg = count + dots > 0 ? (sum + dots * 5) / (count + dots) : null;
  const dotsBestNeeded = calcNeededFives(sum + dots * 5, count + dots, threshold);

  return {
    avg,
    threshold,
    neededFives,
    scheduledRemaining,
    remainingLessons,
    todayLessons,
    status,
    cushionFours: calcCushion(sum, count, threshold, 4),
    cushionThrees: calcCushion(sum, count, threshold, 3),
    errorCosts,
    fixScenarios,
    minFixes,
    dotsWorstAvg,
    dotsWorstNeeded,
    dotsBestAvg,
    dotsBestNeeded,
  };
}

function daysUntilSemesterEnd() {
  const local = getLocalDateParts(state.settings.timezone);
  const a = new Date(`${local.dateStr}T12:00:00Z`);
  const b = new Date(`${state.settings.semester_end}T12:00:00Z`);
  return Math.max(0, Math.round((b - a) / 86400000));
}

function statusMeta(status) {
  return {
    critical: { label: 'Критично', prio: 0, cls: 'status-critical', fill: 'fill-critical' },
    hot: { label: 'Горит', prio: 1, cls: 'status-hot', fill: 'fill-hot' },
    ok: { label: 'В темпе', prio: 2, cls: 'status-ok', fill: 'fill-ok' },
    empty: { label: 'Пусто', prio: 3, cls: 'status-empty', fill: 'fill-empty' },
    safe: { label: 'На 5', prio: 4, cls: 'status-safe', fill: 'fill-safe' },
  }[status];
}

function hasSandboxChanges() {
  return (
    state.simAdded.length > 0 ||
    Object.keys(state.simReplaced).length > 0 ||
    state.simDeleted.size > 0
  );
}

function resetSandbox() {
  state.simAdded = [];
  state.simReplaced = {};
  state.simDeleted = new Set();
  state.selectedGradeId = null;
}

function getSandboxGrades(subject) {
  const result = [];
  for (const g of subject.grades) {
    if (state.simDeleted.has(g.id)) continue;
    result.push(state.simReplaced[g.id] ?? g.value);
  }
  return result.concat(state.simAdded);
}

const ICONS = {
  sync: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>`,
  settings: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>`,
  back: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg>`,
  plus: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>`,
  trash: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/></svg>`,
};

function render() {
  const root = document.getElementById('app');
  if (!state.settings) return;

  if (state.view === 'dashboard') {
    root.innerHTML = renderDashboard() + (state.showAddModal ? renderAddSubjectModal() : '');
  } else if (state.view === 'detail') {
    root.innerHTML = renderDetail();
  } else if (state.view === 'settings') {
    root.innerHTML = renderSettings();
  }
  bindEvents();
}

function renderDashboard() {
  const enriched = state.subjects.map((s) => ({ s, a: analyzeSubjectClient(s) }));
  const safeCount = enriched.filter((x) => x.a.status === 'safe').length;
  const hotCount = enriched.filter((x) => x.a.status === 'hot' || x.a.status === 'critical').length;
  const dotsTotal = state.subjects.reduce((acc, s) => acc + (s.dots || 0), 0);
  const daysLeft = daysUntilSemesterEnd();

  let list = enriched.slice().sort((x, y) => {
    const dp = statusMeta(x.a.status).prio - statusMeta(y.a.status).prio;
    return dp !== 0 ? dp : x.s.name.localeCompare(y.s.name, 'ru');
  });

  if (state.filter === 'urgent') {
    list = list.filter((x) => x.a.status === 'critical' || x.a.status === 'hot');
  } else if (state.filter === 'today') {
    list = list.filter((x) => x.a.todayLessons > 0);
  } else if (state.filter === 'dots') {
    list = list.filter((x) => x.s.dots > 0);
  }

  const cardsHtml = list.length
    ? list
        .map(({ s, a }) => {
          const m = statusMeta(a.status);
          const pct = a.avg !== null ? Math.max(0, Math.min(100, ((a.avg - 2) / 3) * 100)) : 0;
          const tickPct = Math.max(0, Math.min(100, ((a.threshold - 2) / 3) * 100));
          const summaryLine =
            a.status === 'safe'
              ? `Запас: ${a.cushionFours}×4 · осталось ${a.remainingLessons} ур.`
              : a.status === 'empty'
              ? `Нет оценок · осталось ${a.remainingLessons} ур.`
              : a.neededFives === 0
              ? `Балл на 5 · закрой точки (${s.dots})`
              : `Нужно ${a.neededFives}×5 из ${a.remainingLessons} ур.`;

          return `
            <div class="subject-card" data-open-subject="${s.id}">
              <div class="subject-head">
                <div class="subject-name-wrap">
                  ${a.todayLessons > 0 ? `<span class="today-dot" title="Урок сегодня"></span>` : ''}
                  <span class="subject-name">${escapeHtml(s.name)}</span>
                </div>
                <div class="subject-right">
                  <span class="subject-avg tabular">${a.avg !== null ? a.avg.toFixed(2) : '—'}</span>
                  <span class="status-badge ${m.cls}">${m.label}</span>
                </div>
              </div>
              <div class="progress-track">
                <div class="progress-fill ${m.fill}" style="width:${pct}%"></div>
                <div class="threshold-tick" style="left:${tickPct}%"></div>
              </div>
              <div class="subject-foot">
                <span class="tabular">${summaryLine}</span>
                <div class="subject-foot-right">
                  ${s.dots > 0 ? `<span class="dot-pill tabular">Точек: ${s.dots}</span>` : ''}
                  <button class="quick-five tabular" data-quick-five="${s.id}">+5</button>
                </div>
              </div>
            </div>`;
        })
        .join('')
    : `<div class="empty-state">
         <div style="margin-bottom:8px;font-weight:550;color:var(--text)">Список пуст</div>
         <div style="font-size:12.5px;margin-bottom:14px">Добавь предмет вручную или отправь скриншот оценок из МЭШ прямо в чат бота.</div>
         <button class="btn primary" data-action="open-add">${ICONS.plus} Добавить предмет</button>
       </div>`;

  return `
    <header class="topbar">
      <div class="topbar-title-group">
        <h1 class="topbar-title">Оценки</h1>
        <span class="topbar-sub tabular">до ${state.settings.semester_end} · осталось ${daysLeft} дн.</span>
      </div>
      <div class="topbar-actions">
        <button class="icon-btn ${state.syncing ? 'spinning' : ''}" data-action="sync-mesh" title="Синхронизировать МЭШ">
          ${ICONS.sync}
        </button>
        <button class="icon-btn" data-action="open-settings" title="Настройки">
          ${ICONS.settings}
        </button>
      </div>
    </header>

    <section class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">На пять</div>
        <div class="kpi-value tabular ${safeCount === state.subjects.length && state.subjects.length ? 'good' : ''}">
          ${safeCount} / ${state.subjects.length}
        </div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Горят</div>
        <div class="kpi-value tabular ${hotCount > 0 ? 'danger' : ''}">${hotCount}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Точки</div>
        <div class="kpi-value tabular ${dotsTotal > 0 ? 'warn' : ''}">${dotsTotal}</div>
      </div>
    </section>

    <div class="filter-row">
      <div class="pills">
        ${[
          ['all', 'Все'],
          ['urgent', 'Срочно'],
          ['today', 'Сегодня'],
          ['dots', 'Точки'],
        ]
          .map(
            ([k, lbl]) =>
              `<button class="pill ${state.filter === k ? 'active' : ''}" data-filter="${k}">${lbl}</button>`
          )
          .join('')}
      </div>
      <button class="btn" data-action="open-add">${ICONS.plus} Предмет</button>
    </div>

    <div class="subject-list">${cardsHtml}</div>
  `;
}

function renderDetail() {
  const subject = state.subjects.find((s) => s.id === state.selectedSubjectId);
  if (!subject) {
    state.view = 'dashboard';
    return renderDashboard();
  }

  const baseA = analyzeSubjectClient(subject);
  const inSim = hasSandboxChanges();
  const simGrades = getSandboxGrades(subject);
  const a = inSim ? analyzeSubjectClient(subject, simGrades) : baseA;
  const m = statusMeta(a.status);
  const pct = a.avg !== null ? Math.max(0, Math.min(100, ((a.avg - 2) / 3) * 100)) : 0;
  const tickPct = Math.max(0, Math.min(100, ((a.threshold - 2) / 3) * 100));

  const mainVerdict =
    a.status === 'empty'
      ? `Оценок пока нет. Впереди ${a.remainingLessons} ур.`
      : a.neededFives === 0
      ? `Выходит 5. Запас прочности: до ${a.cushionFours} четв. или ${a.cushionThrees} троек.`
      : a.status === 'critical'
      ? `Нужно ${a.neededFives}×5, но осталось всего ${a.remainingLessons} ур. — без исправлений не вытянуть.`
      : `Нужно получить <b>${a.neededFives}×5</b> на <b>${a.remainingLessons}</b> оставшихся уроках (${Math.round(
          (a.neededFives / Math.max(1, a.remainingLessons)) * 100
        )}% уроков).`;

  const existingChips = subject.grades
    .map((g) => {
      const isDel = state.simDeleted.has(g.id);
      const repVal = state.simReplaced[g.id];
      const dispVal = repVal ?? g.value;
      const cls = [
        'grade-chip',
        'tabular',
        `g-${dispVal}`,
        isDel ? 'sim-deleted' : '',
        repVal ? 'sim-replaced' : '',
        state.selectedGradeId === g.id ? 'selected' : '',
      ].join(' ');
      const label = repVal ? `${g.value}→${repVal}` : String(g.value);
      return `<button class="${cls}" data-grade-id="${g.id}">${label}</button>`;
    })
    .join('');

  const simAddedChips = state.simAdded
    .map(
      (v, idx) =>
        `<button class="grade-chip tabular g-${v} sim-added" data-remove-sim-idx="${idx}" title="Убрать из симуляции">+${v}</button>`
    )
    .join('');

  const selectedGrade = subject.grades.find((g) => g.id === state.selectedGradeId);
  const chipActionBar = selectedGrade
    ? `<div class="chip-actions">
        ${
          selectedGrade.value < 5
            ? `<button class="btn" data-sim-replace="${selectedGrade.id}" data-val="5">Симул. → 5</button>`
            : ''
        }
        ${
          state.simDeleted.has(selectedGrade.id) || state.simReplaced[selectedGrade.id]
            ? `<button class="btn ghost" data-sim-restore="${selectedGrade.id}">Вернуть</button>`
            : `<button class="btn" data-sim-delete="${selectedGrade.id}">Симул. убрать</button>`
        }
        <button class="btn danger" data-real-delete-grade="${selectedGrade.id}">Удалить из базы</button>
      </div>`
    : '';

  const errorRows = a.errorCosts
    .map(
      (ec) => `
      <tr>
        <td>Если получить <b>${ec.grade}</b></td>
        <td class="num tabular">${ec.newAvg.toFixed(2)}</td>
        <td class="num tabular">
          <b>${ec.neededFives}×5</b>
          ${ec.deltaFives > 0 ? `<span style="color:var(--text-muted)"> (+${ec.deltaFives})</span>` : ''}
        </td>
        <td class="num">${ec.exceedsRemaining ? `<span class="tag-risk">Критично</span>` : `<span style="color:var(--text-dim)">ок</span>`}</td>
      </tr>`
    )
    .join('');

  const fixRows = a.fixScenarios
    .map(
      (fx) => `
      <tr>
        <td><b>${fx.fromGrade} → 5</b> <span style="color:var(--text-dim)">(есть ${fx.avail})</span></td>
        <td class="num tabular">${fx.newAvg.toFixed(2)}</td>
        <td class="num tabular">останется <b>${fx.neededFives}×5</b></td>
        <td class="num tabular" style="color:var(--safe)">${fx.savedFives > 0 ? `−${fx.savedFives}` : '0'}</td>
      </tr>`
    )
    .join('');

  const minFixBanner =
    a.status === 'critical' && a.minFixes.length > 0
      ? `<div style="margin-top:8px;padding:8px 10px;border-radius:8px;background:var(--critical-bg);color:var(--critical);font-size:12px;">
          Минимум для возврата в график: исправить ${a.minFixes
            .map((x) => `${x.count}×«${x.grade}» на «5»`)
            .join(' и ')}.
        </div>`
      : '';

  return `
    <header class="topbar">
      <div style="display:flex;align-items:center;gap:10px;min-width:0">
        <button class="icon-btn" data-action="go-back">${ICONS.back}</button>
        <div class="topbar-title-group">
          <h1 class="topbar-title">${escapeHtml(subject.name)}</h1>
          <span class="topbar-sub tabular">Порог на 5: ${a.threshold.toFixed(2)}</span>
        </div>
      </div>
      <button class="icon-btn" data-action="delete-subject" title="Удалить предмет">
        ${ICONS.trash}
      </button>
    </header>

    <section class="section-card ${inSim ? 'sandbox-active' : ''}">
      <div class="hero-metrics">
        <div class="hero-avg tabular">
          ${inSim && baseA.avg !== null ? `<span class="old-avg">${baseA.avg.toFixed(2)}</span>` : ''}
          <span>${a.avg !== null ? a.avg.toFixed(2) : '—'}</span>
        </div>
        <span class="status-badge ${m.cls}">${inSim ? `Симуляция · ${m.label}` : m.label}</span>
      </div>

      <div class="progress-track">
        <div class="progress-fill ${m.fill}" style="width:${pct}%"></div>
        <div class="threshold-tick" style="left:${tickPct}%"></div>
      </div>

      <div style="font-size:13px;margin-bottom:10px" class="tabular">${mainVerdict}</div>

      <div class="lessons-bar">
        <span class="tabular" style="color:var(--text-muted)">
          Осталось уроков: <b style="color:var(--text)">${a.remainingLessons}</b>
          ${subject.lesson_offset !== 0 ? `(сдвиг ${subject.lesson_offset > 0 ? '+' : ''}${subject.lesson_offset})` : ''}
        </span>
        <div class="stepper">
          <button class="step-btn" data-lesson-delta="-1" title="Урока не было">−1 ур.</button>
          <button class="step-btn" data-lesson-delta="1" title="Дополнительный урок">+1 ур.</button>
        </div>
      </div>
    </section>

    <section class="section-card ${inSim ? 'sandbox-active' : ''}">
      <div class="section-title">
        <span>Оценки (${simGrades.length})</span>
        <div class="segmented">
          <button class="seg-btn ${state.padMode === 'sandbox' ? 'active' : ''}" data-pad-mode="sandbox">Песочница</button>
          <button class="seg-btn ${state.padMode === 'write' ? 'active' : ''}" data-pad-mode="write">В базу</button>
        </div>
      </div>

      <div class="grade-tape">
        ${existingChips || '<span style="font-size:12px;color:var(--text-dim)">Нажми оценку ниже, чтобы добавить</span>'}
        ${simAddedChips}
      </div>

      ${chipActionBar}

      <div class="grade-pad">
        ${[5, 4, 3, 2]
          .map(
            (v) =>
              `<button class="pad-btn tabular p-${v}" data-pad-grade="${v}">${
                state.padMode === 'sandbox' ? `+${v} (сим)` : `+${v}`
              }</button>`
          )
          .join('')}
      </div>

      ${
        inSim
          ? `<div class="sandbox-banner">
              <button class="btn ghost" data-action="reset-sandbox">Сбросить симуляцию</button>
              <button class="btn primary" data-action="commit-sandbox">Сохранить в базу</button>
            </div>`
          : ''
      }

      <div class="lessons-bar" style="margin-top:10px">
        <div>
          <div style="font-weight:550">Точки / незакрытые «Н»</div>
          ${
            subject.dots > 0
              ? `<div style="font-size:11.5px;color:var(--text-muted)" class="tabular">
                  Если станут 2: ${a.dotsWorstAvg?.toFixed(2)} (${a.dotsWorstNeeded}×5) · На 5: ${a.dotsBestAvg?.toFixed(2)} (${a.dotsBestNeeded}×5)
                </div>`
              : `<div style="font-size:11.5px;color:var(--text-dim)">Незакрытых долгов нет</div>`
          }
        </div>
        <div class="stepper">
          <button class="step-btn" data-dot-delta="-1">−</button>
          <span class="tabular" style="min-width:22px;text-align:center;font-weight:650">${subject.dots}</span>
          <button class="step-btn" data-dot-delta="1">+</button>
        </div>
      </div>
    </section>

    <section class="section-card">
      <div class="section-title"><span>Цена ошибки на следующем уроке</span></div>
      <table class="data-table">
        <thead>
          <tr>
            <th>Сценарий</th>
            <th class="num">Средний</th>
            <th class="num">Нужно 5</th>
            <th class="num">Риск</th>
          </tr>
        </thead>
        <tbody>${errorRows}</tbody>
      </table>
    </section>

    ${
      a.fixScenarios.length > 0
        ? `<section class="section-card">
            <div class="section-title"><span>Калькулятор «Исправить оценку»</span></div>
            <table class="data-table">
              <thead>
                <tr>
                  <th>Замена</th>
                  <th class="num">Средний</th>
                  <th class="num">Новый план</th>
                  <th class="num">Выигрыш</th>
                </tr>
              </thead>
              <tbody>${fixRows}</tbody>
            </table>
            ${minFixBanner}
          </section>`
        : ''
    }

    <section class="section-card">
      <div class="section-title">
        <span>Расписание (уроков в день)</span>
        <span class="tabular" style="font-weight:500">тап: 0→1→2→3</span>
      </div>
      <div class="weekday-grid">
        ${DAYS_RU.map(([key, label]) => {
          const cnt = Number(subject.schedule?.[key] || 0);
          return `
            <button class="day-cell ${cnt > 0 ? 'active' : ''}" data-day-toggle="${key}">
              <span class="day-label">${label}</span>
              <span class="day-count tabular">${cnt}</span>
            </button>`;
        }).join('')}
      </div>
      <div class="row-2" style="margin-top:12px">
        <div class="field" style="margin:0">
          <label class="field-label">Свой порог на 5</label>
          <input class="input tabular" id="subj-threshold" type="number" step="0.05" min="4.0" max="4.95"
            placeholder="${state.settings.default_threshold.toFixed(2)}"
            value="${subject.threshold ?? ''}" />
        </div>
        <div class="field" style="margin:0;display:flex;align-items:flex-end">
          <button class="btn" style="width:100%" data-action="save-subj-threshold">Применить порог</button>
        </div>
      </div>
    </section>
  `;
}

function renderSettings() {
  const s = state.settings;
  const holidaysHtml = (s.holidays || []).length
    ? s.holidays
        .map(
          (h, idx) => `
          <div class="holiday-item">
            <span class="tabular">${h.start}${h.end && h.end !== h.start ? ` — ${h.end}` : ''}${
              h.label ? ` · ${escapeHtml(h.label)}` : ''
            }</span>
            <button class="btn ghost" style="padding:3px 8px;font-size:11px" data-remove-holiday="${idx}">Удалить</button>
          </div>`
        )
        .join('')
    : `<div style="font-size:12px;color:var(--text-dim);margin-bottom:8px">Выходные/каникулы не добавлены.</div>`;

  return `
    <header class="topbar">
      <div style="display:flex;align-items:center;gap:10px">
        <button class="icon-btn" data-action="go-back">${ICONS.back}</button>
        <h1 class="topbar-title">Настройки</h1>
      </div>
    </header>

    <section class="section-card">
      <div class="section-title"><span>Оформление</span></div>
      <div class="field">
        <span class="field-label">Тема интерфейса</span>
        <div class="swatches">
          ${[
            ['obsidian', 'Obsidian'],
            ['paper', 'Paper Light'],
            ['oled', 'OLED Black'],
          ]
            .map(
              ([id, lbl]) =>
                `<button class="swatch ${s.theme === id ? 'active' : ''}" data-set-theme="${id}">${lbl}</button>`
            )
            .join('')}
        </div>
      </div>
      <div class="field">
        <span class="field-label">Акцентный цвет</span>
        <div class="swatches">
          ${[
            ['indigo', 'Indigo', '#6366f1'],
            ['emerald', 'Emerald', '#10b981'],
            ['amber', 'Amber', '#f59e0b'],
          ]
            .map(
              ([id, lbl, hex]) => `
              <button class="swatch ${s.accent === id ? 'active' : ''}" data-set-accent="${id}">
                <span class="swatch-dot" style="background:${hex}"></span>${lbl}
              </button>`
            )
            .join('')}
        </div>
      </div>
    </section>

    <section class="section-card">
      <div class="section-title"><span>Полугодие и оценивание</span></div>
      <div class="row-2">
        <div class="field">
          <label class="field-label">Конец полугодия</label>
          <input class="input tabular" id="set-sem-end" type="date" value="${s.semester_end}" />
        </div>
        <div class="field">
          <label class="field-label">Порог на «5»</label>
          <input class="input tabular" id="set-threshold" type="number" step="0.05" min="4.0" max="4.95" value="${s.default_threshold}" />
        </div>
      </div>
      <button class="btn primary" style="width:100%" data-action="save-period">Сохранить период</button>
    </section>

    <section class="section-card">
      <div class="section-title"><span>Каникулы и праздники</span></div>
      ${holidaysHtml}
      <div class="row-2" style="margin-top:8px">
        <div class="field">
          <label class="field-label">С даты</label>
          <input class="input tabular" id="hol-start" type="date" />
        </div>
        <div class="field">
          <label class="field-label">По дату</label>
          <input class="input tabular" id="hol-end" type="date" />
        </div>
      </div>
      <div class="field">
        <input class="input" id="hol-label" type="text" placeholder="Название (например, Осенние каникулы)" />
      </div>
      <button class="btn" style="width:100%" data-action="add-holiday">Добавить период</button>
    </section>

    <section class="section-card">
      <div class="section-title"><span>Дайджесты в Telegram (UTC+5)</span></div>
      <div class="toggle-row">
        <div>
          <div style="font-weight:550">Вечерняя подготовка (18:00)</div>
          <div style="font-size:11.5px;color:var(--text-muted)">Предметы на завтра, где критически нужна 5</div>
        </div>
        <button class="switch ${s.digest_evening ? 'on' : ''}" data-toggle-digest="digest_evening"></button>
      </div>
      <div class="toggle-row">
        <div>
          <div style="font-weight:550">Утренний брифинг (07:30)</div>
          <div style="font-size:11.5px;color:var(--text-muted)">Короткий чеклист перед школой</div>
        </div>
        <button class="switch ${s.digest_morning ? 'on' : ''}" data-toggle-digest="digest_morning"></button>
      </div>
      <div class="row-2" style="margin-top:10px">
        <button class="btn ghost" data-test-digest="evening">Тест 18:00</button>
        <button class="btn ghost" data-test-digest="morning">Тест 07:30</button>
      </div>
    </section>

    <section class="section-card">
      <div class="section-title"><span>Синхронизация МЭШ (Башкортостан)</span></div>
      <div class="field">
        <label class="field-label">Base URL</label>
        <input class="input" id="mesh-url" value="${escapeHtml(s.mesh_base_url)}" />
      </div>
      <div class="field">
        <label class="field-label">Bearer / Auth-Token</label>
        <input class="input" id="mesh-token" type="password" placeholder="Вставьте токен из DevTools" value="${escapeHtml(s.mesh_token || '')}" />
      </div>
      <div class="row-2">
        <div class="field">
          <label class="field-label">Student ID (опц.)</label>
          <input class="input tabular" id="mesh-student" placeholder="авто" value="${escapeHtml(s.mesh_student_id || '')}" />
        </div>
        <div class="field">
          <label class="field-label">Начало полугодия</label>
          <input class="input tabular" id="mesh-start" type="date" value="${s.mesh_period_start}" />
        </div>
      </div>
      ${
        s.last_sync_at
          ? `<div style="font-size:11.5px;color:${
              s.last_sync_status === 'ok' ? 'var(--safe)' : 'var(--critical)'
            };margin-bottom:10px">
              Последний sync: ${new Date(s.last_sync_at).toLocaleString('ru-RU')} — ${
              s.last_sync_status === 'ok' ? 'успешно' : escapeHtml(s.last_sync_error || 'ошибка')
            }
            </div>`
          : ''
      }
      <div class="row-2">
        <button class="btn" data-action="save-mesh">Сохранить</button>
        <button class="btn primary" data-action="sync-mesh">Синхронизировать</button>
      </div>
    </section>

    <section class="section-card">
      <div class="section-title"><span>Резервная копия</span></div>
      <div class="row-2">
        <button class="btn ghost" data-action="export-backup">Скопировать JSON</button>
        <button class="btn ghost" data-action="import-backup">Восстановить JSON</button>
      </div>
    </section>
  `;
}

function renderAddSubjectModal() {
  return `
    <div class="modal-backdrop" data-action="close-modal">
      <div class="modal-sheet" onclick="event.stopPropagation()">
        <div class="section-title"><span>Новый предмет</span></div>
        <div class="field">
          <label class="field-label">Название</label>
          <input class="input" id="new-subj-name" placeholder="Например: Алгебра" autofocus />
        </div>
        <div class="row-2" style="margin-top:12px">
          <button class="btn ghost" data-action="close-modal">Отмена</button>
          <button class="btn primary" data-action="confirm-add-subject">Создать</button>
        </div>
      </div>
    </div>
  `;
}

function bindEvents() {
  document.querySelectorAll('[data-filter]').forEach((el) => {
    el.onclick = () => {
      haptic('selection');
      state.filter = el.dataset.filter;
      render();
    };
  });

  document.querySelectorAll('[data-open-subject]').forEach((el) => {
    el.onclick = (e) => {
      if (e.target.closest('[data-quick-five]')) return;
      haptic('light');
      state.selectedSubjectId = Number(el.dataset.openSubject);
      resetSandbox();
      state.view = 'detail';
      render();
      window.scrollTo(0, 0);
    };
  });

  document.querySelectorAll('[data-quick-five]').forEach((el) => {
    el.onclick = async (e) => {
      e.stopPropagation();
      haptic('light');
      const id = Number(el.dataset.quickFive);
      try {
        await api(`/api/subjects/${id}/grades`, { method: 'POST', body: JSON.stringify({ value: 5 }) });
        await refreshState();
        showToast('+5 записано');
      } catch (err) {
        showToast(err.message);
      }
    };
  });

  document.querySelectorAll('[data-action]').forEach((el) => {
    el.onclick = async () => {
      const act = el.dataset.action;
      if (act === 'open-settings') {
        haptic('light');
        state.view = 'settings';
        render();
        window.scrollTo(0, 0);
      } else if (act === 'go-back') {
        haptic('light');
        state.view = 'dashboard';
        resetSandbox();
        render();
      } else if (act === 'open-add') {
        haptic('light');
        state.showAddModal = true;
        render();
        setTimeout(() => document.getElementById('new-subj-name')?.focus(), 50);
      } else if (act === 'close-modal') {
        state.showAddModal = false;
        render();
      } else if (act === 'confirm-add-subject') {
        const name = document.getElementById('new-subj-name')?.value?.trim();
        if (!name) return showToast('Введите название');
        try {
          const res = await api('/api/subjects', { method: 'POST', body: JSON.stringify({ name }) });
          state.showAddModal = false;
          await refreshState();
          state.selectedSubjectId = res.id;
          state.view = 'detail';
          haptic('success');
          render();
        } catch (err) {
          showToast(err.message);
        }
      } else if (act === 'delete-subject') {
        const subj = state.subjects.find((s) => s.id === state.selectedSubjectId);
        if (!subj || !confirm(`Удалить предмет «${subj.name}» и все его оценки?`)) return;
        await api(`/api/subjects/${subj.id}`, { method: 'DELETE' });
        state.view = 'dashboard';
        await refreshState();
        haptic('warning');
        showToast('Предмет удалён');
      } else if (act === 'reset-sandbox') {
        haptic('light');
        resetSandbox();
        render();
      } else if (act === 'commit-sandbox') {
        try {
          await api(`/api/subjects/${state.selectedSubjectId}/commit-sandbox`, {
            method: 'POST',
            body: JSON.stringify({
              added: state.simAdded,
              replacements: Object.entries(state.simReplaced).map(([gradeId, newValue]) => ({
                gradeId: Number(gradeId),
                newValue,
              })),
              deletions: [...state.simDeleted],
            }),
          });
          resetSandbox();
          await refreshState();
          haptic('success');
          showToast('Изменения сохранены');
        } catch (err) {
          showToast(err.message);
        }
      } else if (act === 'save-subj-threshold') {
        const raw = document.getElementById('subj-threshold')?.value?.trim();
        const val = raw === '' ? null : Number(raw);
        await api(`/api/subjects/${state.selectedSubjectId}`, {
          method: 'PATCH',
          body: JSON.stringify({ threshold: val }),
        });
        await refreshState();
        haptic('success');
        showToast('Порог обновлён');
      } else if (act === 'save-period') {
        const semester_end = document.getElementById('set-sem-end').value;
        const default_threshold = Number(document.getElementById('set-threshold').value || 4.5);
        await saveSettingsPatch({ semester_end, default_threshold });
        showToast('Настройки периода сохранены');
      } else if (act === 'add-holiday') {
        const start = document.getElementById('hol-start').value;
        const end = document.getElementById('hol-end').value || start;
        const label = document.getElementById('hol-label').value.trim();
        if (!start) return showToast('Выберите дату начала');
        const holidays = [...(state.settings.holidays || []), { start, end, label }];
        await saveSettingsPatch({ holidays });
        showToast('Каникулы добавлены');
      } else if (act === 'save-mesh') {
        await saveSettingsPatch({
          mesh_base_url: document.getElementById('mesh-url').value.trim(),
          mesh_token: document.getElementById('mesh-token').value.trim() || null,
          mesh_student_id: document.getElementById('mesh-student').value.trim() || null,
          mesh_period_start: document.getElementById('mesh-start').value,
        });
        showToast('Параметры МЭШ сохранены');
      } else if (act === 'sync-mesh') {
        if (state.syncing) return;
        state.syncing = true;
        render();
        try {
          const res = await api('/api/sync/mesh', { method: 'POST' });
          haptic('success');
          showToast(res.message);
        } catch (err) {
          haptic('error');
          showToast(err.message);
        } finally {
          state.syncing = false;
          await refreshState();
        }
      } else if (act === 'export-backup') {
        const dump = JSON.stringify(
          {
            settings: {
              semester_end: state.settings.semester_end,
              default_threshold: state.settings.default_threshold,
              holidays: state.settings.holidays,
            },
            subjects: state.subjects.map((s) => ({
              name: s.name,
              threshold: s.threshold,
              schedule: s.schedule,
              dots: s.dots,
              grades: s.grades.map((g) => g.value),
            })),
          },
          null,
          2
        );
        await navigator.clipboard?.writeText(dump).catch(() => null);
        showToast('JSON скопирован в буфер');
      } else if (act === 'import-backup') {
        const raw = prompt('Вставьте JSON резервной копии:');
        if (!raw) return;
        try {
          const parsed = JSON.parse(raw);
          await api('/api/backup/import', { method: 'POST', body: JSON.stringify(parsed) });
          await refreshState();
          haptic('success');
          showToast('Данные восстановлены');
        } catch (err) {
          showToast(`Ошибка JSON: ${err.message}`);
        }
      }
    };
  });

  document.querySelectorAll('[data-pad-mode]').forEach((el) => {
    el.onclick = () => {
      haptic('selection');
      state.padMode = el.dataset.padMode;
      render();
    };
  });

  document.querySelectorAll('[data-pad-grade]').forEach((el) => {
    el.onclick = async () => {
      const val = Number(el.dataset.padGrade);
      haptic('light');
      if (state.padMode === 'sandbox') {
        state.simAdded.push(val);
        render();
      } else {
        await api(`/api/subjects/${state.selectedSubjectId}/grades`, {
          method: 'POST',
          body: JSON.stringify({ value: val }),
        });
        await refreshState();
      }
    };
  });

  document.querySelectorAll('[data-grade-id]').forEach((el) => {
    el.onclick = () => {
      haptic('selection');
      const id = Number(el.dataset.gradeId);
      state.selectedGradeId = state.selectedGradeId === id ? null : id;
      render();
    };
  });

  document.querySelectorAll('[data-remove-sim-idx]').forEach((el) => {
    el.onclick = () => {
      haptic('light');
      state.simAdded.splice(Number(el.dataset.removeSimIdx), 1);
      render();
    };
  });

  document.querySelectorAll('[data-sim-replace]').forEach((el) => {
    el.onclick = () => {
      haptic('light');
      const id = Number(el.dataset.simReplace);
      state.simDeleted.delete(id);
      state.simReplaced[id] = Number(el.dataset.val);
      state.selectedGradeId = null;
      render();
    };
  });

  document.querySelectorAll('[data-sim-delete]').forEach((el) => {
    el.onclick = () => {
      haptic('light');
      const id = Number(el.dataset.simDelete);
      delete state.simReplaced[id];
      state.simDeleted.add(id);
      state.selectedGradeId = null;
      render();
    };
  });

  document.querySelectorAll('[data-sim-restore]').forEach((el) => {
    el.onclick = () => {
      haptic('light');
      const id = Number(el.dataset.simRestore);
      delete state.simReplaced[id];
      state.simDeleted.delete(id);
      state.selectedGradeId = null;
      render();
    };
  });

  document.querySelectorAll('[data-real-delete-grade]').forEach((el) => {
    el.onclick = async () => {
      haptic('warning');
      const id = Number(el.dataset.realDeleteGrade);
      await api(`/api/grades/${id}`, { method: 'DELETE' });
      state.selectedGradeId = null;
      await refreshState();
      showToast('Оценка удалена');
    };
  });

  document.querySelectorAll('[data-lesson-delta]').forEach((el) => {
    el.onclick = async () => {
      haptic('light');
      const subj = state.subjects.find((s) => s.id === state.selectedSubjectId);
      const next = (subj.lesson_offset || 0) + Number(el.dataset.lessonDelta);
      await api(`/api/subjects/${subj.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ lesson_offset: next }),
      });
      await refreshState();
    };
  });

  document.querySelectorAll('[data-dot-delta]').forEach((el) => {
    el.onclick = async () => {
      haptic('light');
      const subj = state.subjects.find((s) => s.id === state.selectedSubjectId);
      const next = Math.max(0, (subj.dots || 0) + Number(el.dataset.dotDelta));
      await api(`/api/subjects/${subj.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ dots: next }),
      });
      await refreshState();
    };
  });

  document.querySelectorAll('[data-day-toggle]').forEach((el) => {
    el.onclick = async () => {
      haptic('selection');
      const subj = state.subjects.find((s) => s.id === state.selectedSubjectId);
      const day = el.dataset.dayToggle;
      const cur = Number(subj.schedule?.[day] || 0);
      const nextSchedule = { ...(subj.schedule || {}), [day]: (cur + 1) % 4 };
      if (nextSchedule[day] === 0) delete nextSchedule[day];
      await api(`/api/subjects/${subj.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ schedule: nextSchedule }),
      });
      await refreshState();
    };
  });

  document.querySelectorAll('[data-set-theme]').forEach((el) => {
    el.onclick = async () => {
      haptic('selection');
      const theme = el.dataset.setTheme;
      applyTheme(theme, state.settings.accent);
      await saveSettingsPatch({ theme });
    };
  });

  document.querySelectorAll('[data-set-accent]').forEach((el) => {
    el.onclick = async () => {
      haptic('selection');
      const accent = el.dataset.setAccent;
      applyTheme(state.settings.theme, accent);
      await saveSettingsPatch({ accent });
    };
  });

  document.querySelectorAll('[data-toggle-digest]').forEach((el) => {
    el.onclick = async () => {
      haptic('selection');
      const key = el.dataset.toggleDigest;
      await saveSettingsPatch({ [key]: !state.settings[key] });
    };
  });

  document.querySelectorAll('[data-test-digest]').forEach((el) => {
    el.onclick = async () => {
      haptic('light');
      try {
        const res = await api('/api/digest/test', {
          method: 'POST',
          body: JSON.stringify({ mode: el.dataset.testDigest }),
        });
        showToast(res.message);
      } catch (err) {
        showToast(err.message);
      }
    };
  });

  document.querySelectorAll('[data-remove-holiday]').forEach((el) => {
    el.onclick = async () => {
      const idx = Number(el.dataset.removeHoliday);
      const holidays = (state.settings.holidays || []).filter((_, i) => i !== idx);
      await saveSettingsPatch({ holidays });
      showToast('Удалено');
    };
  });
}

async function saveSettingsPatch(patch) {
  const res = await api('/api/settings', { method: 'PUT', body: JSON.stringify(patch) });
  state.settings = res.settings;
  render();
}

async function refreshState() {
  const data = await api('/api/bootstrap');
  state.settings = data.settings;
  state.subjects = data.subjects;
  applyTheme(state.settings.theme, state.settings.accent);
  render();
}

refreshState().catch((err) => {
  document.getElementById('app').innerHTML = `
    <div class="empty-state" style="margin-top:20vh">
      <div style="font-weight:600;color:var(--text);margin-bottom:6px">Не удалось загрузить приложение</div>
      <div style="font-size:12px">${escapeHtml(err.message)}</div>
    </div>`;
});
