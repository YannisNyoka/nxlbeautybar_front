import { useState, useEffect, useCallback } from 'react';
import './Dashboard.css';
import './BookingPage.css';
import { useAuth } from './AuthContext';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { authFetch, API_BASE_URL } from './lib/api';

const DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DEFAULT_DAY_HOURS = { open: '07:00', close: '18:00', closed: false };

const decimalToFloat = (value) => {
  if (value == null) return 0;
  if (typeof value === 'object' && '$numberDecimal' in value) return parseFloat(value.$numberDecimal);
  const num = Number(value);
  return isNaN(num) ? 0 : num;
};

function generateTimeSlots(start = '07:00', end = '18:00', step = 30) {
  const slots = []; let [h, m] = start.split(':').map(Number);
  const [eh, em] = end.split(':').map(Number);
  while (h < eh || (h === eh && m < em)) {
    slots.push(`${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}`);
    m += step; if (m >= 60) { h++; m -= 60; }
  }
  return slots;
}

// Every 30-min slot a booking of `minutes` starting at `start` would occupy (mirrors generateSlotRange on the server).
function slotRange(start, minutes, step = 30) {
  const out = []; let [h, m] = start.split(':').map(Number);
  for (let i = 0, n = Math.max(1, Math.ceil(minutes / step)); i < n; i++) {
    out.push(`${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}`);
    m += step; if (m >= 60) { h++; m -= 60; }
  }
  return out;
}

const toMinutes = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
const fromMinutes = (v) => `${String(Math.floor(v / 60)).padStart(2,'0')}:${String(v % 60).padStart(2,'0')}`;

function pad2(n) { return String(n).padStart(2,'0'); }
function todayISO() { const d = new Date(); return `${d.getFullYear()}-${pad2(d.getMonth()+1)}-${pad2(d.getDate())}`; }
function addDays(iso, n) { const d = new Date(iso + 'T00:00:00'); d.setDate(d.getDate() + n); return `${d.getFullYear()}-${pad2(d.getMonth()+1)}-${pad2(d.getDate())}`; }
function getDayKey(iso) { return DAY_KEYS[new Date(iso + 'T00:00:00').getDay()]; }
function isOffPeakSlot(time) { if (!time) return false; const [h] = time.split(':').map(Number); return h < 9 || h >= 17; }
// December only: bookings starting before 07:00 (06:00/06:30) carry a R100 surcharge; other off-peak slots stay R50.
function offPeakSurcharge(dateISO, time) {
  if (!isOffPeakSlot(time)) return 0;
  const [h] = time.split(':').map(Number);
  return dateISO?.slice(5, 7) === '12' && h < 7 ? 100 : 50;
}
function formatDateTime(dateISO, time) {
  if (!dateISO || !time) return '';
  const d = new Date(dateISO + 'T00:00:00');
  return `${d.toLocaleDateString('en-ZA', { day:'numeric', month:'long', year:'numeric' })}, ${time}`;
}

// ─── Token-aware fetch helper ─────────────────────────────────────────────────
// Retries once via refresh token on 401/403; redirects to /login if the
// session still can't be established.
async function apiFetch(url, options = {}) {
  const res = await authFetch(url, options);
  if (res.status === 401 || res.status === 403) {
    localStorage.removeItem('token');
    localStorage.removeItem('refreshToken');
    window.location.href = '/login';
    return null; // prevent further processing
  }
  return res;
}

const STEP_LABELS = ['Services', 'Staff', 'Date & Time', 'Details', 'Review'];

// The in-progress booking is saved to sessionStorage so a page refresh doesn't
// throw the customer back to step 1. sessionStorage is per browser tab and is
// cleared when the tab closes; the draft is also cleared once the booking is created.
const DRAFT_KEY = 'nxl-booking-draft';
function loadDraft() {
  try {
    const d = JSON.parse(sessionStorage.getItem(DRAFT_KEY) || '{}');
    const earliest = addDays(todayISO(), 1);
    if (d.selectedDate && d.selectedDate < earliest) { // saved date is now in the past
      d.selectedDate = earliest; d.selectedTime = '';
      if (d.step > 2) d.step = 2;
    }
    if (d.viewMonth && d.viewMonth < earliest.slice(0, 7) + '-01') d.viewMonth = earliest.slice(0, 7) + '-01';
    return d;
  } catch { return {}; }
}

function Dashboard() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const apiBase = API_BASE_URL;

  const [draft] = useState(loadDraft); // read once on page load

  // The current step lives in the URL (?step=1…5) so the browser Back/Forward
  // buttons move between booking steps and a step can be linked to directly.
  // Internally steps are 0-based; the URL shows 1-based to match the labels.
  const [searchParams, setSearchParams] = useSearchParams();
  const urlStep = parseInt(searchParams.get('step'), 10);
  const step = urlStep >= 1 && urlStep <= STEP_LABELS.length ? urlStep - 1 : 0;
  // Moving forward/back pushes a history entry; corrections (e.g. bouncing back
  // to an incomplete step) pass { replace: true } so they don't clutter history.
  const setStep = useCallback((next, { replace = false } = {}) => {
    const n = typeof next === 'function' ? next(step) : next;
    if (n === step) return;
    setSearchParams(prev => { const p = new URLSearchParams(prev); p.set('step', String(n + 1)); return p; }, { replace });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, [step, setSearchParams]);

  // Plain /dashboard (no ?step) resumes a saved draft's step, as before.
  useEffect(() => {
    if (!searchParams.get('step') && draft.step) setStep(draft.step, { replace: true });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const [services,    setServices]   = useState([]);
  const [staff,       setStaff]      = useState([]);
  const [takenSlots,  setTakenSlots] = useState([]);
  const [weeklyHours, setWeeklyHours] = useState(null); // from /salon-settings — real open/close + closed days
  const [monthlyHours, setMonthlyHours] = useState({});  // per-month open/close overrides: { 'YYYY-MM': { open, close } }
  const [loading,     setLoading]    = useState(true);
  const [servicesError, setServicesError] = useState('');
  const [submitting,  setSubmitting] = useState(false);
  const [error,       setError]      = useState('');

  // Step 0 — service selection
  const [selectedServices, setSelectedServices] = useState(draft.selectedServices || []);
  const [filterCat,        setFilterCat]        = useState(draft.filterCat || 'all');

  // Step 1 — staff
  const [selectedStaff, setSelectedStaff] = useState(draft.selectedStaff || '');

  // Step 2 — date/time
  const [selectedDate,  setSelectedDate]  = useState(draft.selectedDate || addDays(todayISO(), 1));
  const [viewMonth, setViewMonth] = useState(draft.viewMonth || addDays(todayISO(), 1).slice(0, 7) + '-01'); // first day of the month being viewed
  const [selectedTime,  setSelectedTime]  = useState(draft.selectedTime || '');

  // Step 3 — details
  const [notes, setNotes] = useState(draft.notes || '');

  // Step 4 — review
  const [contactNumber, setContactNumber] = useState(draft.contactNumber || '');
  const [phoneError,    setPhoneError]    = useState('');

  useEffect(() => {
    async function loadInitialData() {
      try {
        const [svcRes, empRes, settingsRes] = await Promise.all([
          apiFetch(`${apiBase}/services`),
          apiFetch(`${apiBase}/employees`),
          fetch(`${apiBase}/salon-settings`).then(r => r.json()).catch(() => ({ data: null })),
        ]);
        setWeeklyHours(settingsRes.data?.weeklyHours || null);
        setMonthlyHours(settingsRes.data?.monthlyHours || {});

        if (svcRes) {
          const svcResult = await svcRes.json();
          if (svcRes.ok && svcResult.success && Array.isArray(svcResult.data)) {
            setServices(svcResult.data
              .filter(s => s.isActive !== false)
              .map(s => ({ _id: s._id, name: s.name, durationMinutes: s.durationMinutes, price: decimalToFloat(s.price), category: s.category || '' })));
          } else {
            setServicesError('Could not load services from the server.');
          }
        }
        if (empRes) {
          const empResult = await empRes.json();
          if (empRes.ok && empResult.success && Array.isArray(empResult.data)) {
            setStaff(empResult.data.filter(e => e.isActive !== false));
          }
        }
      } finally {
        setLoading(false);
      }
    }
    loadInitialData();
  }, [apiBase]);

  // Save the in-progress booking on every change so a refresh resumes where the customer was.
  useEffect(() => {
    try {
      sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ step, selectedServices, filterCat, selectedStaff, selectedDate, viewMonth, selectedTime, notes, contactNumber }));
    } catch { /* storage full/blocked — just don't persist */ }
  }, [step, selectedServices, filterCat, selectedStaff, selectedDate, viewMonth, selectedTime, notes, contactNumber]);

  // Whenever the step changes (Next/Back buttons, browser Back/Forward, a typed or
  // shared ?step= link, or a restored draft), make sure every earlier step is
  // complete; if not, send the customer back to the first incomplete one. Also
  // drops services or staff that no longer exist.
  useEffect(() => {
    if (loading) return;
    const validSvc = selectedServices.filter(id => services.some(s => s._id === id));
    if (validSvc.length !== selectedServices.length) setSelectedServices(validSvc);
    const staffOk = selectedStaff === 'any' || staff.some(s => s._id === selectedStaff);
    if (selectedStaff && !staffOk) setSelectedStaff('');
    let target = step;
    if (target > 0 && !validSvc.length) target = 0;
    else if (target > 1 && !(selectedStaff && staffOk)) target = 1;
    else if (target > 2 && !(selectedDate && selectedTime)) target = 2;
    if (target !== step) setStep(target, { replace: true });
  }, [loading, step]); // eslint-disable-line react-hooks/exhaustive-deps

  // Taken/blocked slots for the chosen date + staff. Fetched when they change,
  // then kept fresh while the customer is on the time step (polling + when the
  // tab regains focus), so a slot another client just booked disappears from
  // the list instead of only failing at payment.
  const loadTakenSlots = useCallback(() => {
    if (!selectedDate || !selectedStaff) return Promise.resolve();
    return fetch(`${apiBase}/availability/slots?date=${selectedDate}&employeeId=${selectedStaff}&_=${Date.now()}`, { cache: 'no-store' })
      .then(r => r.json())
      .then(d => setTakenSlots(d.data || []))
      .catch(() => {});
  }, [apiBase, selectedDate, selectedStaff]);

  useEffect(() => { loadTakenSlots(); }, [loadTakenSlots]);

  useEffect(() => {
    if (step !== 2) return;
    const id = setInterval(loadTakenSlots, 20000);
    const onVisible = () => { if (document.visibilityState === 'visible') loadTakenSlots(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', loadTakenSlots);
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', onVisible); window.removeEventListener('focus', loadTakenSlots); };
  }, [step, loadTakenSlots]);

  const handleLogout = () => { try { localStorage.removeItem('token'); localStorage.removeItem('refreshToken'); sessionStorage.removeItem(DRAFT_KEY); } catch {} logout(); navigate('/login'); };

  // Category values in the database are inconsistently cased/spaced
  // ("Manicure", "manicure", "Manicure " all exist as separate stored
  // strings) — group and filter by a normalized key so those don't show
  // up as duplicate pills, without rewriting the underlying data.
  const normalizeCat = (c) => c?.trim().toLowerCase() || '';
  const categories = ['all', ...new Set(services.map(s => normalizeCat(s.category)).filter(Boolean))];
  const filteredServices = filterCat === 'all' ? services : services.filter(s => normalizeCat(s.category) === filterCat);
  const selectedSvcObjs  = selectedServices.map(id => services.find(s => s._id === id)).filter(Boolean);
  const totalDuration    = selectedSvcObjs.reduce((sum, s) => sum + (s.durationMinutes || 0), 0);
  const servicesTotal    = selectedSvcObjs.reduce((sum, s) => sum + parseFloat(s.price || 0), 0);
  const surcharge        = offPeakSurcharge(selectedDate, selectedTime);
  const totalPrice       = servicesTotal + surcharge; // what the customer is charged (server recalculates)

  // Real operating hours from /salon-settings, not a hardcoded guess.
  // Mirrors getHoursForDate on the server: admin month override, then the
  // built-in December hours (06:00–20:00), then the normal weekly hours.
  const getHoursForDate = (iso) => {
    const hours = (weeklyHours && weeklyHours[getDayKey(iso)]) || DEFAULT_DAY_HOURS;
    if (hours.closed) return hours;
    const override = monthlyHours[iso.slice(0, 7)];
    if (override) return { ...hours, open: override.open, close: override.close };
    return iso.slice(5, 7) === '12' ? { ...hours, open: '06:00', close: '20:00' } : hours;
  };
  const isDayClosed = (iso) => getHoursForDate(iso).closed;
  const daySlots = selectedDate ? generateTimeSlots(getHoursForDate(selectedDate).open, getHoursForDate(selectedDate).close) : [];

  // Two different things:
  //  - a slot is TAKEN if someone else holds it → greyed out, can't be clicked.
  //  - a free slot may still not FIT the customer's booking (a 60-min service at
  //    06:30 would run into a 07:00 booking). Those stay looking free; clicking one
  //    explains why it doesn't fit, so free time never looks booked.
  const isSlotTaken = (slot) => takenSlots.includes(slot);
  const fitProblem = (slot) => {
    const range = slotRange(slot, totalDuration || 30);
    const end = fromMinutes(toMinutes(slot) + (totalDuration || 30));
    const clash = range.find(s => takenSlots.includes(s));
    if (clash) return `A ${totalDuration}-minute booking starting at ${slot} would run into another booking at ${clash} (it would end at ${end}). Please choose an earlier start time or another day.`;
    if (range.some(s => !daySlots.includes(s))) return `A ${totalDuration}-minute booking starting at ${slot} would end at ${end}, after closing time (${getHoursForDate(selectedDate).close}). Please choose an earlier start time.`;
    return '';
  };
  const isSlotUnavailable = (slot) => isSlotTaken(slot) || !!fitProblem(slot);
  const selectedRange = selectedTime ? slotRange(selectedTime, totalDuration || 30) : [];
  const selectedEnd = selectedTime ? fromMinutes(toMinutes(selectedTime) + (totalDuration || 30)) : '';

  // If a refresh shows the chosen time is no longer available, drop the selection.
  useEffect(() => {
    if (selectedTime && daySlots.length && isSlotUnavailable(selectedTime)) {
      setSelectedTime('');
      setError('That time was just taken — please pick another.');
    }
  }, [takenSlots, totalDuration]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggleService = (id) => {
    setSelectedServices(prev => prev.includes(id) ? prev.filter(s => s !== id) : [...prev, id]);
  };

  // Date picker is paged by calendar month: only dates belonging to the viewed
  // month are shown (starting from tomorrow in the current month).
  const earliestDate = addDays(todayISO(), 1);
  const earliestMonth = earliestDate.slice(0, 7) + '-01';
  const monthDates = (() => {
    const [y, m] = viewMonth.split('-').map(Number);
    const daysInMonth = new Date(y, m, 0).getDate();
    return Array.from({ length: daysInMonth }, (_, i) => `${y}-${pad2(m)}-${pad2(i + 1)}`)
      .filter(iso => iso >= earliestDate);
  })();
  const shiftMonth = (delta) => {
    const [y, m] = viewMonth.split('-').map(Number);
    const d = new Date(y, m - 1 + delta, 1);
    const next = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-01`;
    if (next < earliestMonth) return;
    setViewMonth(next);
    // A date picked in another month is no longer visible — clear it so the
    // time slots below never belong to a date the customer can't see.
    if (selectedDate && !selectedDate.startsWith(next.slice(0, 7))) { setSelectedDate(''); setSelectedTime(''); }
  };
  const goToPrevDates = () => shiftMonth(-1);
  const goToNextDates = () => shiftMonth(1);

  const validateContactNumber = () => {
    const digits = contactNumber.replace(/\D/g, '');
    if (!contactNumber.trim() || digits.length < 9) { setPhoneError('Valid phone number required'); return false; }
    setPhoneError(''); return true;
  };

  const handleContinueToPayment = async () => {
    if (!validateContactNumber()) return;
    setSubmitting(true); setError('');
    try {
      const res = await authFetch(`${apiBase}/appointments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          date: selectedDate, time: selectedTime,
          employeeId: selectedStaff, serviceIds: selectedServices,
          userName: `${user?.firstName || ''} ${user?.lastName || ''}`.trim(),
          contactNumber, notes,
          totalPrice, totalDuration,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        const msg = data.error || 'Booking failed. Please try again.';
        setError(msg.toLowerCase().includes('overlap') || msg.toLowerCase().includes('unavailable')
          ? 'This time slot is no longer available. Please go back and pick another time.'
          : msg);
        return;
      }
      const appointmentId = data.data?._id || data.data?.id;
      try { sessionStorage.removeItem(DRAFT_KEY); } catch {} // booking created — start fresh next time
      const selectedEmployeeName = staff.find(s => s._id === selectedStaff)?.name || 'Any Available';
      navigate('/payment', {
        state: {
          appointmentId,
          name: `${user?.firstName || ''} ${user?.lastName || ''}`.trim(),
          dateTime: formatDateTime(selectedDate, selectedTime),
          appointmentDate: selectedDate, appointmentTime: selectedTime,
          selectedServices: selectedSvcObjs.map(s => s.name),
          selectedEmployee: selectedEmployeeName,
          totalPrice, totalDuration, contactNumber,
        },
      });
    } catch { setError('Network error. Please check your connection.'); }
    finally { setSubmitting(false); }
  };

  // Re-verify the chosen slot with the server right before moving on, so a slot
  // taken in the last few seconds is caught here, not at payment.
  const handleContinueToDetails = async () => {
    setError('');
    try {
      const res = await apiFetch(`${apiBase}/appointments/check-availability`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date: selectedDate, time: selectedTime, employeeId: selectedStaff === 'any' ? undefined : selectedStaff, serviceIds: selectedServices }),
      });
      const data = res ? await res.json() : null;
      if (data && data.success && data.available === false) {
        setSelectedTime('');
        await loadTakenSlots();
        setError(data.message || 'That time is no longer available — please pick another.');
        return;
      }
    } catch { /* network hiccup: the server re-checks when the booking is created */ }
    setStep(3);
  };

  const canProceed0 = selectedServices.length > 0;
  const canProceed1 = !!selectedStaff;
  const canProceed2 = selectedDate && selectedTime;
  const fullyBooked  = selectedDate && !isDayClosed(selectedDate) && daySlots.length > 0 && daySlots.every(isSlotUnavailable);

  return (
    <div className="dashboard-container">
      <div className="dashboard-header">
        <div className="header-left"><h1>NXL Beauty Bar</h1></div>
        <div className="header-right">
          <Link to="/profile" className="user-info">
            <span className="user-icon">👤</span>
            <span className="user-name">{user?.firstName}</span>
          </Link>
        </div>
      </div>

      {loading ? (
        <div className="bp-root bp-loading" style={{ minHeight: '300px' }}>
          <div className="bp-spinner" />
          <p>Loading…</p>
        </div>
      ) : (
        <div className="bp-inner" style={{ padding: 0 }}>
          <div className="welcome-section">
            <h2>Welcome back!</h2>
            <p>Book your appointment in a few simple steps — choose a service, pick your date and time. See you soon!</p>
          </div>

          {/* Step indicator */}
          <div className="bp-steps">
            {STEP_LABELS.map((label, i) => (
              <div key={i} className={`bp-step ${i === step ? 'current' : i < step ? 'done' : ''}`}>
                <div className="bp-step-dot">{i < step ? '✓' : i + 1}</div>
                <span className="bp-step-label">{label}</span>
                {i < STEP_LABELS.length - 1 && <div className="bp-step-connector" />}
              </div>
            ))}
          </div>

          {/* ── STEP 0: Services ───────────────────────────────────────── */}
          {step === 0 && (
            <div className="bp-section">
              <h2 className="bp-section-title">Choose Your Services</h2>
              {servicesError && <div className="bp-error-msg">{servicesError}</div>}

              <div className="bp-cat-filter">
                {categories.map(cat => (
                  <button key={cat} className={`bp-cat-btn ${filterCat === cat ? 'active' : ''}`}
                    onClick={() => setFilterCat(cat)}>
                    {cat === 'all' ? 'All' : cat.charAt(0).toUpperCase() + cat.slice(1)}
                  </button>
                ))}
              </div>

              <div className="bp-services-grid">
                {filteredServices.map(svc => {
                  const selected = selectedServices.includes(svc._id);
                  return (
                    <div key={svc._id} className={`bp-service-card ${selected ? 'selected' : ''}`}
                      onClick={() => toggleService(svc._id)}>
                      <div className="bp-svc-check">{selected ? '✓' : ''}</div>
                      <div className="bp-svc-info">
                        <p className="bp-svc-name">{svc.name}</p>
                        <p className="bp-svc-meta">{svc.durationMinutes} min · <strong>R{parseFloat(svc.price).toFixed(2)}</strong></p>
                      </div>
                    </div>
                  );
                })}
                {!filteredServices.length && <p className="bp-empty">No services available in this category.</p>}
              </div>

              {canProceed0 && (
                <div className="bp-selection-bar">
                  <div>
                    <p className="bp-sel-label">{selectedServices.length} service{selectedServices.length > 1 ? 's' : ''} selected</p>
                    <p className="bp-sel-meta">{totalDuration} min · R{servicesTotal.toFixed(2)}</p>
                  </div>
                  <button className="bp-btn-gold" onClick={() => setStep(1)}>Next: Choose Staff →</button>
                </div>
              )}
            </div>
          )}

          {/* ── STEP 1: Staff ──────────────────────────────────────────── */}
          {step === 1 && (
            <div className="bp-section">
              <h2 className="bp-section-title">Choose Your Staff</h2>

              <div className="bp-staff-grid">
                {staff.map(emp => (
                  <div key={emp._id} className={`bp-staff-card ${selectedStaff === emp._id ? 'selected' : ''}`}
                    onClick={() => setSelectedStaff(emp._id)}>
                    <div className="bp-staff-avatar">{emp.name?.[0] || '💅'}</div>
                    <p className="bp-staff-name">{emp.name}</p>
                    {emp.role && <p className="bp-staff-role">{emp.role}</p>}
                  </div>
                ))}
                <div className={`bp-staff-card ${selectedStaff === 'any' ? 'selected' : ''}`}
                  onClick={() => setSelectedStaff('any')}>
                  <div className="bp-staff-avatar" style={{background:'#f1f5f9',color:'#64748b'}}>🎲</div>
                  <p className="bp-staff-name">Any Available</p>
                </div>
                {!staff.length && <p className="bp-empty">No stylists available.</p>}
              </div>

              <div className="bp-nav-row">
                <button className="bp-btn-outline" onClick={() => setStep(0)}>← Back</button>
                {canProceed1 && (
                  <button className="bp-btn-gold" onClick={() => setStep(2)}>Next: Date & Time →</button>
                )}
              </div>
            </div>
          )}

          {/* ── STEP 2: Date & Time ────────────────────────────────────── */}
          {step === 2 && (
            <div className="bp-section">
              <h2 className="bp-section-title">Pick a Date & Time</h2>

              <div className="bp-date-nav-row">
                <h3 className="bp-subsection" style={{ margin: 0 }}>Select Date</h3>
                <div className="bp-date-nav-controls">
                  <button type="button" className="bp-date-nav-btn" onClick={goToPrevDates}
                    disabled={viewMonth <= earliestMonth}>
                    ‹ Prev
                  </button>
                  <span className="bp-date-nav-label">
                    {new Date(viewMonth + 'T00:00:00').toLocaleDateString('en-ZA', { month: 'long', year: 'numeric' })}
                  </span>
                  <button type="button" className="bp-date-nav-btn" onClick={goToNextDates}>
                    Next ›
                  </button>
                </div>
              </div>
              <div className="bp-date-scroll">
                {monthDates.map(iso => {
                  const d    = new Date(iso + 'T00:00:00');
                  const day  = d.toLocaleDateString('en-ZA', { weekday: 'short' });
                  const date = d.getDate();
                  const isSelected = iso === selectedDate;
                  const closed = isDayClosed(iso);
                  return (
                    <button key={iso} disabled={closed}
                      className={`bp-date-btn ${isSelected ? 'selected' : ''} ${closed ? 'disabled' : ''}`}
                      onClick={() => { setSelectedDate(iso); setSelectedTime(''); }}>
                      <span className="bp-date-day">{day}</span>
                      <span className="bp-date-num">{date}</span>
                    </button>
                  );
                })}
              </div>

              {selectedDate && (
                <>
                  <h3 className="bp-subsection">Select Time</h3>
                  {isDayClosed(selectedDate) ? (
                    <p className="bp-empty">We're closed on this day — please pick another date.</p>
                  ) : fullyBooked ? (
                    <p className="bp-empty">This date is fully booked — please pick another date.</p>
                  ) : (
                    <div className="bp-slots-grid">
                      {daySlots.map(slot => {
                        const taken = isSlotTaken(slot);
                        const isStart = selectedTime === slot;
                        const inRange = !isStart && selectedRange.includes(slot); // rest of the chosen booking
                        return (
                          <button key={slot} disabled={taken}
                            className={`bp-slot ${isStart ? 'selected' : ''} ${inRange ? 'in-range' : ''} ${taken ? 'taken' : ''}`}
                            onClick={() => {
                              if (taken) return;
                              const problem = fitProblem(slot);
                              if (problem) { setError(problem); return; }
                              setSelectedTime(slot); setError('');
                            }}>
                            {slot}
                          </button>
                        );
                      })}
                    </div>
                  )}
                  {selectedTime && totalDuration > 30 && (
                    <p style={{ margin: '0.75rem 0 0', fontSize: '0.85rem', color: '#6b3528', fontWeight: 600 }}>
                      Your {totalDuration}-minute appointment: {selectedTime} – {selectedEnd}
                    </p>
                  )}
                  {!selectedTime && totalDuration > 30 && !isDayClosed(selectedDate) && !fullyBooked && (
                    <p style={{ margin: '0.75rem 0 0', fontSize: '0.78rem', color: '#9e7060' }}>
                      Times are start times — your {totalDuration}-minute appointment will run on from the time you pick.
                    </p>
                  )}
                  {error && <div className="bp-error-msg">{error}</div>}
                </>
              )}

              {selectedTime && isOffPeakSlot(selectedTime) && (
                <div className="bp-offpeak-note">
                  {offPeakSurcharge(selectedDate, selectedTime) === 100
                    ? '⚠️ Early slot — a R100 surcharge is added to your total for bookings starting before 07:00.'
                    : '⚠️ Early/late slot — a R50 surcharge is added to your total for bookings before 09:00 or after 17:00.'}
                </div>
              )}

              <div className="bp-nav-row">
                <button className="bp-btn-outline" onClick={() => setStep(1)}>← Back</button>
                {canProceed2 && (
                  <button className="bp-btn-gold" onClick={handleContinueToDetails}>Next: Your Details →</button>
                )}
              </div>
            </div>
          )}

          {/* ── STEP 3: Details ────────────────────────────────────────── */}
          {step === 3 && (
            <div className="bp-section">
              <h2 className="bp-section-title">Your Details</h2>

              <p className="bp-logged-in-note">✅ Booking as <strong>{user?.firstName} {user?.lastName}</strong> ({user?.email})</p>

              <div className="bp-form-grid">
                <div className="bp-field bp-field-full">
                  <label>Special Requests (optional)</label>
                  <textarea value={notes} onChange={e => setNotes(e.target.value)} placeholder="Any notes for the technician…" rows={3} />
                </div>
              </div>

              <div className="bp-nav-row">
                <button className="bp-btn-outline" onClick={() => setStep(2)}>← Back</button>
                <button className="bp-btn-gold" onClick={() => setStep(4)}>Next: Review →</button>
              </div>
            </div>
          )}

          {/* ── STEP 4: Review ─────────────────────────────────────────── */}
          {step === 4 && (
            <div className="bp-section">
              <h2 className="bp-section-title">Review Your Booking</h2>

              <div className="bp-confirm-card">
                <div className="bp-confirm-row"><span>📅 Date</span><strong>{selectedDate}</strong></div>
                <div className="bp-confirm-row"><span>🕐 Time</span><strong>{selectedTime}</strong></div>
                <div className="bp-confirm-row"><span>👩‍💼 Staff</span><strong>{staff.find(s => s._id === selectedStaff)?.name || 'Any Available'}</strong></div>
                <div className="bp-confirm-divider" />
                {selectedSvcObjs.map(svc => (
                  <div key={svc._id} className="bp-confirm-row">
                    <span>{svc.name}</span>
                    <strong>R{parseFloat(svc.price).toFixed(2)}</strong>
                  </div>
                ))}
                {surcharge > 0 && (
                  <div className="bp-confirm-row">
                    <span>Early/late slot surcharge</span>
                    <strong>R{surcharge.toFixed(2)}</strong>
                  </div>
                )}
                <div className="bp-confirm-divider" />
                <div className="bp-confirm-row bp-confirm-total">
                  <span>Total</span>
                  <strong>R{totalPrice.toFixed(2)}</strong>
                </div>
                {selectedTime && isOffPeakSlot(selectedTime) && (
                  <div className="bp-offpeak-note">
                    {offPeakSurcharge(selectedDate, selectedTime) === 100
                      ? '⚠️ Early slot — a R100 surcharge is added to your total for bookings starting before 07:00.'
                      : '⚠️ Early/late slot — a R50 surcharge is added to your total for bookings before 09:00 or after 17:00.'}
                  </div>
                )}
                <p className="bp-confirm-deposit">
                  A deposit is required to confirm your booking. Final price and deposit are confirmed at checkout.
                </p>
              </div>

              <div className="bp-form-grid">
                <div className="bp-field bp-field-full">
                  <label>Contact Number *</label>
                  <input type="tel" value={contactNumber} onChange={e => setContactNumber(e.target.value)} placeholder="e.g. 071 234 5678" />
                  {phoneError && <span className="bp-err">{phoneError}</span>}
                </div>
              </div>

              {error && <div className="bp-error-msg">{error}</div>}

              <div className="bp-nav-row">
                <button className="bp-btn-outline" onClick={() => setStep(3)}>← Back</button>
                <button className="bp-btn-gold" onClick={handleContinueToPayment} disabled={submitting}>
                  {submitting ? 'Processing…' : 'Continue to Payment →'}
                </button>
              </div>
              <p className="bp-terms">By continuing you agree to our cancellation policy. A non-refundable deposit is required to secure your appointment.</p>
            </div>
          )}
        </div>
      )}

      <div className="dashboard-navigation">
        <button onClick={handleLogout} className="logout-button">Sign Out</button>
        {user?.role === 'admin' && (
          <button onClick={() => navigate('/admin-dashboard')} style={{ background: 'linear-gradient(135deg, #4f46e5, #7c3aed)', color: '#fff', border: 'none', borderRadius: '8px', padding: '0.55rem 1.1rem', fontWeight: 700, fontSize: '0.85rem', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: '0.4rem', boxShadow: '0 2px 8px rgba(79,70,229,0.35)' }}>🛠 Admin Panel</button>
        )}
        <Link to="/" className="back-home-link">← Back to Home</Link>
      </div>
    </div>
  );
}

export default Dashboard;
