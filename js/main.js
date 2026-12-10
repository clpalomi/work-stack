import { sessionEndingAt } from './session-time.js';
import { openWeeklyStats } from './stats.js';
import { renderWeeklySummary } from './weekly.js';
// js/main.js
import {
  supabase,
  getSessionUser,
  fetchAllForUser,
  signInWithGoogle,
  signOut,
  insertLog,
  updateLogEntry,
  deleteLogEntry
} from './client.js';

import {
  els,
  setSignedOutUI,
  setSignedInUI,
  setLoading,
  setEmpty,
  renderRows,
  renderProjects,
  showProjects,
  showProject,
  toISO,        // expects dd/mm/yyyy -> yyyy-mm-dd
  todayISO,     // returns yyyy-mm-dd (today)
  isoToDMY,     // yyyy-mm-dd -> dd/mm/yyyy
  initDatePicker
} from './ui.js';

import { OAUTH_REDIRECT_TO } from './config.js';

// ---------------- Utilities ----------------
const on = (el, evt, fn) => el && el.addEventListener(evt, fn);

let CACHE_ROWS = [];
let SELECTED_DAY = null;
let SHOW_NOTES = false;
const AUTH_REDIRECT_TO = getAuthRedirectUrl();
let CALENDAR_YEAR = new Date().getFullYear();
let CALENDAR_OPEN = false;
let EDITING_ID = null;
let SESSION_ENDED_AT = null;
let REFRESHING = null;
let currentUserId = null;
const ROW_CACHE_TTL_MS = 5 * 60 * 1000;
const ROW_CACHE_PREFIX = 'workstack:rows:v3:';

function resetEntryDialog() {
  EDITING_ID = null;
  clearSessionEnd();
  const title = els.entryDialog?.querySelector('h3');
  if (title) title.textContent = 'Add work log';
  if (els.save) els.save.textContent = 'Save';
  if (els.cancel) els.cancel.textContent = 'Cancel';
  if (els.deleteEntry) els.deleteEntry.hidden = true;
  const projectField = document.getElementById('projectField');
  if (projectField) projectField.hidden = false;
  els.entryDialog?.removeAttribute('data-project-locked');
}

function setDefaultEntryDate() {
  if (!els.date) return;
  els.date.value = els.date.type === 'date' ? todayISO() : isoToDMY(todayISO());
}

// Robust date reading: supports native <input type="date"> and dd/mm/yyyy text
function readISODateFromInput(inputEl) {
  if (!inputEl) return '';
  const v = String(inputEl.value || '').trim();

  // Native date input gives ISO already (yyyy-mm-dd)
  if (inputEl.type === 'date' && /^\d{4}-\d{2}-\d{2}$/.test(v)) {
    return v;
  }

  // Otherwise expect dd/mm/yyyy (but accept dd-mm-yyyy, dd.mm.yyyy)
  const m = v.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})$/);
  if (m) return toISO(`${m[1].padStart(2,'0')}/${m[2].padStart(2,'0')}/${m[3]}`);

  return '';
}

// ---------------- Auth state -> UI ----------------
async function refreshUI({ force = false } = {}) {
  if (REFRESHING) {
    await REFRESHING;
    return force ? refreshUI({ force }) : null;
  }
  REFRESHING = (async () => {
    const user = await getSessionUser();
    const userId = user?.id ?? null;
    if (userId !== currentUserId || !userId) {
      currentUserId = userId;
      CACHE_ROWS = [];
      SELECTED_DAY = null;
      document.getElementById('weeklySummary').replaceChildren();
      document.getElementById('weeklySummary').hidden = true;
      document.getElementById('statsDialog').close();
      document.getElementById('statsContent').replaceChildren();
      els.entryDialog?.close();
      if (CALENDAR_OPEN) closeCalendar();
      setSignedOutUI();
    }
    if (!userId) {
      setEmpty('Sign in to load your log…');
      return;
    }
    setSignedInUI(user.email);

    const cachedRows = readRowsCache(userId);
    if (cachedRows && !force) paintRows(cachedRows);
    else setLoading();

    try {
      const data = await fetchAllForUser(userId);
      if ((await getSessionUser())?.id !== userId) return;
      writeRowsCache(userId, data);
      paintRows(data);
    } catch (err) {
      console.error(err);
      if ((await getSessionUser())?.id !== userId) return;
      if (cachedRows) {
        paintRows(cachedRows);
      } else {
        document.getElementById('weeklySummary').hidden = true;
        setEmpty('Could not load your log. Please try again.');
      }
    }
  })();
  try {
    await REFRESHING;
  } finally {
    REFRESHING = null;
  }
}

function paintRows(rows) {
  CACHE_ROWS = rows || [];
  renderWeeklySummary(CACHE_ROWS, SELECTED_DAY, selectWeekDay);
  if (!CACHE_ROWS.length) {
    setEmpty('No entries yet. Start your first session!');
    return;
  }
  renderFilteredRows();
  renderProjects(CACHE_ROWS);
  if (CALENDAR_OPEN) renderCalendar(CACHE_ROWS, CALENDAR_YEAR);
}


function selectWeekDay(date) {
  SELECTED_DAY = date;
  renderWeeklySummary(CACHE_ROWS, SELECTED_DAY, selectWeekDay);
  renderFilteredRows();
  renderProjects(CACHE_ROWS);
}

function renderFilteredRows() {
  const rows = SELECTED_DAY ? CACHE_ROWS.filter(row => String(row.date).slice(0, 10) === SELECTED_DAY) : CACHE_ROWS;
  renderRows(rows, SHOW_NOTES, {
    onEdit: openEditDialog,
    onProject: openProjectFromTable,
    historyKey: SELECTED_DAY,
    emptyMessage: 'No entries for this day.'
  });
}

function openProjectFromTable(projectName) {
  showProject(CACHE_ROWS, projectName);
}

function rowsCacheKey(userId) {
  return `${ROW_CACHE_PREFIX}${userId}`;
}

function readRowsCache(userId) {
  try {
    const raw = sessionStorage.getItem(rowsCacheKey(userId));
    if (!raw) return null;
    const cached = JSON.parse(raw);
    if (!cached || !Array.isArray(cached.rows)) return null;
    if (Date.now() - Number(cached.savedAt || 0) > ROW_CACHE_TTL_MS) return null;
    return cached.rows;
  } catch {
    return null;
  }
}

function writeRowsCache(userId, rows) {
  try {
    sessionStorage.setItem(rowsCacheKey(userId), JSON.stringify({ savedAt: Date.now(), rows: rows || [] }));
  } catch {
    // Ignore storage quota/private-mode errors; the live fetch already succeeded.
  }
}

function clearRowsCache(userId) {
  if (!userId) return;
  try {
    sessionStorage.removeItem(rowsCacheKey(userId));
  } catch {
    // Ignore storage errors.
  }
}

window.addEventListener('load', refreshUI);

// Keep UI in sync with auth changes
supabase.auth.onAuthStateChange((evt, session) => {
  if (evt === 'SIGNED_IN' || evt === 'SIGNED_OUT') {
    setTimeout(() => refreshUI({ force: (session?.user?.id ?? null) !== currentUserId }), 0);
  }
});

// ---------------- Toolbar ----------------
on(els.btnAdd, 'click', () => {
  resetEntryDialog();
  els.entryForm?.reset?.();
  
  const allProjects = getRecentProjects(CACHE_ROWS);
  populateProjectSuggestions(allProjects, 5);

  // Pre-fill today's date
  setDefaultEntryDate();
  
  if (els.task) els.task.value = 'working';
  refreshTaskSuggestions(els.project?.value || '');
  
  els.entryDialog?.showModal?.();
  els.project?.focus?.();
});

on(els.projectsWrap, 'add-project-entry', (event) => {
  const project = String(event.detail?.project || '').trim();
  if (!project) return;

  resetEntryDialog();
  els.entryForm?.reset?.();
  if (els.project) els.project.value = project;
  const projectField = document.getElementById('projectField');
  if (projectField) projectField.hidden = true;
  els.entryDialog?.setAttribute('data-project-locked', 'true');
  const title = els.entryDialog?.querySelector('h3');
  if (title) title.textContent = `Add to ${project}`;
  setDefaultEntryDate();
  if (els.task) els.task.value = 'working';
  refreshTaskSuggestions(project);
  els.entryDialog?.showModal?.();
  els.task?.focus?.();
});

on(els.chkNotes, 'change', () => {
  SHOW_NOTES = !!els.chkNotes.checked;
  renderFilteredRows();
});

on(els.btnDownloadCsv, 'click', () => downloadCSV(CACHE_ROWS));
on(els.btnCalendar, 'click', () => {
  if (CALENDAR_OPEN) {
    closeCalendar();
    return;
  }
  CALENDAR_OPEN = true;
  CALENDAR_YEAR = new Date().getFullYear();
  openCalendar();
  renderCalendar(CACHE_ROWS, CALENDAR_YEAR);
});
on(els.btnDownloadXlsx, 'click', () => downloadXLSX(CACHE_ROWS));

// ---------------- Date picker (optional) ----------------
// If ui.js exposes a Flatpickr initializer, attach it (no-op if not included)
if (els.date && els.date.type !== 'date') {
  try { initDatePicker(els.date); } catch { /* ignore if not loaded */ }
}

function clearSessionEnd() {
  SESSION_ENDED_AT = null;
  document.getElementById('sessionTimeHint').textContent = 'Optional · enter a start time, or use Now after entering Minutes.';
}

function updateStartFromEnd() {
  if (!SESSION_ENDED_AT) return;
  const hint = document.getElementById('sessionTimeHint');
  const endLabel = SESSION_ENDED_AT.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  try {
    const { dateISO, startTime } = sessionEndingAt(SESSION_ENDED_AT, Number(els.minutes.value));
    els.date.value = els.date.type === 'date' ? dateISO : isoToDMY(dateISO);
    document.getElementById('startTime').value = startTime;
    hint.textContent = `Ended at ${endLabel} · start calculated from Minutes.`;
  } catch {
    document.getElementById('startTime').value = '';
    hint.textContent = `Ended at ${endLabel} · enter 1–1440 whole minutes to calculate the start.`;
  }
}

// Now means the session ended at this click, rather than when the form is saved.
on(els.dateToday, 'click', () => {
  SESSION_ENDED_AT = new Date();
  setDefaultEntryDate();
  updateStartFromEnd();
});
on(els.minutes, 'input', updateStartFromEnd);
on(document.getElementById('startTime'), 'input', clearSessionEnd);
on(els.date, 'input', clearSessionEnd);

on(els.project, 'change', () => {
  refreshTaskSuggestions(els.project?.value || '');
  if (els.task && !String(els.task.value || '').trim()) {
    els.task.value = 'working';
  }
});

on(els.task, 'keydown', (e) => {
  if (e.key !== 'Tab' || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return;
  const tasks = getTasksForProject(els.project?.value || '');
  const current = String(els.task?.value || '').trim().toLowerCase();
  const match = tasks.find((task) => task.toLowerCase().startsWith(current || ''));
  if (!match || match.toLowerCase() === current) return;
  e.preventDefault();
  els.task.value = match;
});

const calendarPanel = document.getElementById('calendarPanel');
const calendarGrid = document.getElementById('calendarGrid');
const calendarLegend = document.getElementById('calendarLegend');
const calendarYearLabel = document.getElementById('calendarYearLabel');
const calendarPrevYear = document.getElementById('calendarPrevYear');
const calendarNextYear = document.getElementById('calendarNextYear');
const calendarClose = document.getElementById('calendarClose');

on(calendarClose, 'click', closeCalendar);
on(calendarPrevYear, 'click', () => {
  CALENDAR_YEAR -= 1;
  renderCalendar(CACHE_ROWS, CALENDAR_YEAR);
});
on(calendarNextYear, 'click', () => {
  CALENDAR_YEAR += 1;
  renderCalendar(CACHE_ROWS, CALENDAR_YEAR);
});


// ---------------- Form submit (single source of truth) ----------------
on(els.entryForm, 'submit', async (e) => {
  e.preventDefault();

  try {
    const task    = (els.task?.value || '').trim();
    const project = (els.project?.value || '').trim();
    const minutes = Number((els.minutes?.value || '').trim());
    const notes   = (els.fNotes?.value || '').trim();
    const startTime = document.getElementById('startTime').value;
    if ((startTime || SESSION_ENDED_AT) && minutes > 1440) {
      alert('Timed entries can last up to 24 hours. Split longer work into separate entries.');
      return;
    }

    const dateISO = readISODateFromInput(els.date);

    // Debug (comment out if noisy)
    // console.log('[submit]', { task, project, minutes, dateISO });

    if (!task || !project || !Number.isFinite(minutes) || minutes < 1 || !dateISO) {
      alert('Please fill Task, Project, Minutes, and a valid Date (dd/mm/yyyy).');
      return;
    }

    // IMPORTANT: insertLog expects { ... , dateISO }
    if (EDITING_ID) {
      await updateLogEntry(EDITING_ID, { task, project, minutes, dateISO, notes, startTime });
    } else {
      await insertLog({ task, project, minutes, dateISO, notes, startTime });
    }

    els.entryDialog?.close?.();
    clearRowsCache((await getSessionUser())?.id);
    await refreshUI({ force: true });
    resetEntryDialog();

    // Clear fields for next use
    if (els.task) els.task.value = '';
    if (els.project) els.project.value = '';
    if (els.minutes) els.minutes.value = '';
    if (els.date) els.date.value = '';
    if (els.fNotes) els.fNotes.value = '';

  } catch (err) {
    console.error(err);
    alert(String(err.message || '').includes('start_time')
      ? 'Enable task times first: add the start_time column using the SQL in supabase/task-times.sql.'
      : 'Failed to save. Please check your input and that you are signed in.');
  }
});

// Save button simply submits the form
on(els.save, 'click', () => {
  if (els.entryForm?.requestSubmit) els.entryForm.requestSubmit();
  else els.entryForm?.dispatchEvent?.(new Event('submit', { cancelable: true, bubbles: true }));
});

// Cancel button clears / closes
on(els.cancel, 'click', () => {
  els.entryForm?.reset?.();
  els.entryDialog?.close?.();
  resetEntryDialog();
});

on(els.deleteEntry, 'click', async () => {
  if (!EDITING_ID) return;
  if (!confirm('Delete this entry? This cannot be undone.')) return;

  try {
    await deleteLogEntry(EDITING_ID);
    els.entryDialog?.close?.();
    clearRowsCache((await getSessionUser())?.id);
    await refreshUI({ force: true });
    resetEntryDialog();
  } catch (err) {
    console.error(err);
    alert('Failed to delete this entry. Please try again.');
  }
});

// ---------------- Downloads ----------------
function downloadCSV(rows) {
  if (!rows?.length) { alert('No data to download.'); return; }
  const header = ['Task','Project','Minutes','Date','Notes'];
  const esc = s => `"${String(s ?? '').replace(/"/g,'""')}"`;
  const csv = [
    header.join(','),
    ...rows.map(r => [
      esc(r.task),
      esc(r.project),
      Number(r.minutes) || 0,
      r.date ? isoToDMY(r.date) : '',
      esc(r.notes || '')
    ].join(','))
  ].join('\r\n');

  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'work_log.csv';
  a.click();
  URL.revokeObjectURL(url);
}

function downloadXLSX(rows) {
  if (!rows?.length) { alert('No data to download.'); return; }
  if (!window.XLSX) { alert('XLSX library not loaded.'); return; }
  const data = rows.map(r => ({
    Task: r.task ?? '',
    Project: r.project ?? '',
    Minutes: Number(r.minutes) || 0,
    Date: r.date ? isoToDMY(r.date) : '',
    Notes: r.notes ?? ''
  }));
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(data);
  XLSX.utils.book_append_sheet(wb, ws, 'Work Log');
  XLSX.writeFile(wb, 'work_log.xlsx');
}

function openCalendar() {
  if (!calendarPanel) return;
  calendarPanel.hidden = false;
}

function closeCalendar() {
  CALENDAR_OPEN = false;
  if (!calendarPanel) return;
  calendarPanel.hidden = true;
}

function renderCalendar(rows, year) {
  if (!calendarGrid || !calendarYearLabel) return;
  calendarYearLabel.textContent = `Calendar ${year}`;
  const minutesByDate = new Map();

  for (const row of (rows || [])) {
    if (!row?.date || !String(row.date).startsWith(`${year}-`)) continue;
    const key = String(row.date).slice(0, 10);
    minutesByDate.set(key, (minutesByDate.get(key) || 0) + (Number(row.minutes) || 0));
  }

  let maxMinutes = 0;
  for (const mins of minutesByDate.values()) maxMinutes = Math.max(maxMinutes, mins);

  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const today = new Date();
  const isCurrentYear = today.getFullYear() === year;

  calendarGrid.innerHTML = monthNames.map((name, monthIdx) => {
    const daysInMonth = new Date(year, monthIdx + 1, 0).getDate();
    const cells = Array.from({ length: 31 }, (_, i) => {
      const day = i + 1;
      if (day > daysInMonth) return '<div class="day-cell is-empty"></div>';
      const iso = `${year}-${String(monthIdx + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      const mins = minutesByDate.get(iso) || 0;
      const level = calcLevel(mins, maxMinutes);
      return `<div class="day-cell" data-level="${level}" title="${iso}: ${mins} min"></div>`;
    }).join('');

    return `<div class="month-col" ${isCurrentYear && monthIdx === today.getMonth() ? 'id="calendarCurrentMonth"' : ''}>
      <div class="month-name">${name}</div>
      ${cells}
    </div>`;
  }).join('');

  if (calendarLegend) {
    calendarLegend.innerHTML = `
      <span>Less</span>
      <span class="legend-box day-cell" data-level="0"></span>
      <span class="legend-box day-cell" data-level="1"></span>
      <span class="legend-box day-cell" data-level="2"></span>
      <span class="legend-box day-cell" data-level="3"></span>
      <span class="legend-box day-cell" data-level="4"></span>
      <span>More</span>
    `;
  }

  if (isCurrentYear) {
    document.getElementById('calendarCurrentMonth')?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
  }
}

function calcLevel(minutes, maxMinutes) {
  if (!minutes || !maxMinutes) return 0;
  const ratio = minutes / maxMinutes;
  if (ratio <= 0.25) return 1;
  if (ratio <= 0.5) return 2;
  if (ratio <= 0.75) return 3;
  return 4;
}

function getRecentProjects(rows) {
  if (!rows?.length) return [];
  const latestByProject = new Map();
  rows.forEach((row, index) => {
    const project = String(row.project || '').trim();
    if (!project) return;
    const key = project.toLowerCase();
    const timestamp = Date.parse(String(row.date || '').slice(0, 10)) || 0;
    const current = latestByProject.get(key);
    if (!current || timestamp > current.timestamp || (timestamp === current.timestamp && index < current.index)) {
      latestByProject.set(key, { project, timestamp, index });
    }
  });
  return Array.from(latestByProject.values())
    .sort((a, b) => (b.timestamp - a.timestamp) || (a.index - b.index) || a.project.localeCompare(b.project))
    .map(({ project }) => project);
}

function populateProjectSuggestions(projects, quickPickLimit = 5) {
  const datalist = document.getElementById('projectSuggestions');
  const quickPicks = document.getElementById('projectQuickPicks');
  if (!datalist) return;
  datalist.innerHTML = projects.map((project) => `<option value="${escapeHtml(project)}"></option>`).join('');

  if (!quickPicks) return;
  const recentProjects = projects.slice(0, quickPickLimit);
  if (!recentProjects.length) {
    quickPicks.innerHTML = '<div class="quick-picks-empty">No recent projects yet.</div>';
    return;
  }

  quickPicks.innerHTML = recentProjects.map((project) =>
    `<button type="button" data-project="${escapeHtml(project)}">${escapeHtml(project)}</button>`
  ).join('');

  quickPicks.querySelectorAll('button[data-project]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (els.project) {
        els.project.value = btn.dataset.project || '';
        els.project.dispatchEvent(new Event('input', { bubbles: true }));
        els.project.dispatchEvent(new Event('change', { bubbles: true }));
      }
      if (els.task && !String(els.task.value || '').trim()) {
        els.task.value = 'working';
      }
    });
  });
}

function getTasksForProject(projectName) {
  const key = String(projectName || '').trim().toLowerCase();
  if (!key) return [];
  const seen = new Set();
  const tasks = [];
  for (const row of CACHE_ROWS) {
    if (String(row.project || '').trim().toLowerCase() !== key) continue;
    const task = String(row.task || '').trim();
    if (!task) continue;
    const normalized = task.toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    tasks.push(task);
  }
  return tasks;
}

function refreshTaskSuggestions(projectName) {
  const datalist = document.getElementById('taskSuggestions');
  if (!datalist) return;
  const tasks = getTasksForProject(projectName);
  datalist.innerHTML = tasks.map((task) => `<option value="${escapeHtml(task)}"></option>`).join('');
}

function openEditDialog(row) {
  if (!row) return;
  clearSessionEnd();
  EDITING_ID = row.id;
  if (els.project) els.project.value = row.project || '';
  if (els.task) els.task.value = row.task || '';
  if (els.minutes) els.minutes.value = Number(row.minutes) || '';
  document.getElementById('startTime').value = (row.start_time || '').slice(0, 5);
  if (els.fNotes) els.fNotes.value = row.notes || '';
  if (els.date) {
    if (els.date.type === 'date') els.date.value = row.date || '';
    else els.date.value = isoToDMY(row.date || '');
  }
  refreshTaskSuggestions(row.project || '');
  const title = els.entryDialog?.querySelector('h3');
  if (title) title.textContent = 'Edit work log';
  if (els.save) els.save.textContent = 'Save changes';
  if (els.cancel) els.cancel.textContent = 'Discard';
  if (els.deleteEntry) els.deleteEntry.hidden = false;
  els.entryDialog?.showModal?.();
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, c => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[c]));
}


// ---------------- Menu & About ----------------
// Support both patterns: a single #menu-login toggle, or #menu-signin and #menu-signout
const menuBtn       = document.getElementById('menu-btn');
const menu          = document.getElementById('menu');
const menuBackdrop  = document.getElementById('menu-backdrop');
const menuMy        = document.getElementById('menu-my');
const menuProjects  = document.getElementById('menu-projects');
const menuAbout     = document.getElementById('menu-about');
const about         = document.getElementById('about');
const aboutBackdrop = document.getElementById('about-backdrop');
const aboutClose    = document.getElementById('about-close');

const menuLogin  = document.getElementById('menu-login');   // optional: single toggle
const menuSignin = document.getElementById('menu-signin');  // optional: separate
const menuSignout= document.getElementById('menu-signout'); // optional: separate

function openMenu() {
  if (!menu || !menuBtn || !menuBackdrop) return;
  menu.setAttribute('aria-hidden', 'false');
  menuBtn.setAttribute('aria-expanded', 'true');
  menuBackdrop.hidden = false;
}
function closeMenu() {
  if (!menu || !menuBtn || !menuBackdrop) return;
  menu.setAttribute('aria-hidden', 'true');
  menuBtn.setAttribute('aria-expanded', 'false');
  menuBackdrop.hidden = true;
}
function toggleMenu() {
  if (!menu) return;
  const isHidden = menu.getAttribute('aria-hidden') !== 'false';
  isHidden ? openMenu() : closeMenu();
}

on(menuBtn, 'click', toggleMenu);
on(menuBackdrop, 'click', closeMenu);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeMenu();
    closeAbout();
  }
});

on(menuMy, 'click', () => {
  document.getElementById('log-title')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  closeMenu();
});

on(document.getElementById('menu-stats'), 'click', () => {
  closeMenu();
  openWeeklyStats();
});

on(menuProjects, 'click', () => {
  showProjects(CACHE_ROWS);
  closeMenu();
});

// Single toggle button
on(menuLogin, 'click', async () => {
  const user = await getSessionUser();
  menuLogin.disabled = true;
  try {
    if (user) {
      clearRowsCache(user?.id);
      await signOut();
    } else {
      sessionStorage.setItem('post_auth_redirect', location.href);
      await signInWithGoogle(AUTH_REDIRECT_TO);
    }
  } catch (e) {
    console.error(e);
    alert('Authentication failed. Confirm keys and redirect URLs in Supabase.');
  } finally {
    menuLogin.disabled = false;
    closeMenu();
  }
});

// Separate buttons (if present)
on(menuSignin, 'click', async () => {
  menuSignin.disabled = true;
  try {
    sessionStorage.setItem('post_auth_redirect', location.href);
    await signInWithGoogle(AUTH_REDIRECT_TO);
  } catch (e) {
    console.error(e);
    alert('Authentication failed. Confirm keys and redirect URLs in Supabase.');
  } finally {
    menuSignin.disabled = false;
    closeMenu();
  }
});

function getAuthRedirectUrl() {
  if (typeof window !== 'undefined' && window.location) {
    return new URL('./callback.html', window.location.href).href;
  }
  return OAUTH_REDIRECT_TO;
}


on(menuSignout, 'click', async () => {
  menuSignout.disabled = true;
  try {
    const user = await getSessionUser();
    clearRowsCache(user?.id);
    await signOut();
    sessionStorage.removeItem('post_auth_redirect');
  } catch (e) {
    console.error(e);
    alert('Sign out failed.');
  } finally {
    menuSignout.disabled = false;
    closeMenu();
  }
});

// About modal
function openAbout(){
  if (!about || !aboutBackdrop) return;
  about.setAttribute('aria-hidden','false');
  aboutBackdrop.hidden = false;
}
function closeAbout(){
  if (!about || !aboutBackdrop) return;
  about.setAttribute('aria-hidden','true');
  aboutBackdrop.hidden = true;
}
on(menuAbout, 'click', () => { openAbout(); closeMenu(); });
on(aboutBackdrop, 'click', closeAbout);
on(aboutClose, 'click', closeAbout);
