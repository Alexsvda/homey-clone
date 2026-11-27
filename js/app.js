import {
  signUp, logIn, logOut, getSession, onAuthChange,
  listMembers, memberLogIn, addMember as authAddMember, switchMember,
  renameHousehold, changeHouseholdPassword, renameMember, changeMemberPassword,
} from "./auth.js";
import { supabase } from "./supabase-client.js";

(() => {
  "use strict";

  const WEEKDAY_LABELS = ["Dom", "Lun", "Mar", "Mié", "Jue", "Vie", "Sáb"];
  const STORAGE_KEY = "homey-state-v2";
  const PALETTE = ["#9C3D80", "#4FB8D9", "#E08A52", "#79B88A", "#E8B65A", "#5D84B5"];

  function uid() { return Math.random().toString(36).slice(2, 10) + Date.now().toString(36); }
  function newTaskId() { return (crypto.randomUUID ? crypto.randomUUID() : uid()); }
  function todayKey() { const d = new Date(); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; }
  function todayWeekday() { return new Date().getDay(); }
  function formatMoney(cents) { return "$" + (cents / 100).toFixed(2); }
  function formatPackPrice(units) { return units == null ? "Gratis" : "$" + units.toLocaleString("es-CL"); }

  function initials(name) {
    const parts = name.trim().split(/\s+/);
    if (parts.length === 1) return parts[0][0].toUpperCase();
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }

  // ---- Dates & scheduling (recurrence / due date / availability) ----
  function isoFromDate(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; }
  function todayISO() { return isoFromDate(new Date()); }
  function dateFromISO(iso) { const [y, m, d] = iso.split("-").map(Number); return new Date(y, m - 1, d); }

  function formatTime12h(hhmm) {
    if (!hhmm) return "";
    const [h, m] = hhmm.split(":").map(Number);
    const period = h >= 12 ? "pm" : "am";
    const h12 = ((h + 11) % 12) + 1;
    return m === 0 ? `${h12}${period}` : `${h12}:${String(m).padStart(2, "0")}${period}`;
  }

  function formatDateHuman(iso) {
    if (!iso) return "Sin fecha";
    const today = todayISO();
    const tomorrow = (() => { const d = dateFromISO(today); d.setDate(d.getDate() + 1); return isoFromDate(d); })();
    if (iso === today) return "Hoy";
    if (iso === tomorrow) return "Mañana";
    return dateFromISO(iso).toLocaleDateString("es-CL", { day: "numeric", month: "long" });
  }

  // Whether `item` (a trabajo or responsabilidad) is due today, per its recurrence.
  function isDueToday(item) {
    const weekday = todayWeekday();
    switch (item.recurrenceType) {
      case "daily": return true;
      case "monthly":
        return !!item.dueDate && dateFromISO(item.dueDate).getDate() === new Date().getDate();
      case "none": {
        if (!item.dueDate) return true;
        const today = dateFromISO(todayISO()).getTime();
        const due = dateFromISO(item.dueDate).getTime();
        if (item.availability === "caducidad") return today === due;
        if (item.availability === "tarde") return today >= due;
        return today <= due; // "pronto"
      }
      case "weekly":
      default:
        return !!(item.days && item.days[weekday]);
    }
  }

  function scheduleText(item) {
    switch (item.recurrenceType) {
      case "daily": return "Todos los días" + (item.dueTime ? ` a las ${formatTime12h(item.dueTime)}` : "");
      case "monthly": return item.dueDate ? `Mensual (día ${dateFromISO(item.dueDate).getDate()})` : "Mensual";
      case "none": return `Una vez: ${formatDateHuman(item.dueDate)}`;
      case "weekly":
      default: {
        if (!item.days || item.days.every(d => !d)) return "Sin programar";
        if (item.days.every(Boolean)) return "Todos los días";
        return WEEKDAY_LABELS.filter((_, i) => item.days[i]).join(", ");
      }
    }
  }

  function recurrenceSummaryText(item) {
    const timePart = item.dueTime ? ` @ ${formatTime12h(item.dueTime)}` : "";
    switch (item.recurrenceType) {
      case "daily": return `Diario${timePart}`;
      case "monthly": return `Mensual${timePart}`;
      case "none": return `Una vez${timePart}`;
      case "weekly":
      default:
        if (!item.days || item.days.every(Boolean)) return `Diario${timePart}`;
        return `Semanal: ${WEEKDAY_LABELS.filter((_, i) => item.days[i]).join(", ")}${timePart}`;
    }
  }

  function nextDueLabel(item) {
    if (item.recurrenceType === "daily") {
      if (!item.dueTime) return "Hoy";
      const now = new Date();
      const [h, m] = item.dueTime.split(":").map(Number);
      const todayAt = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m);
      return now <= todayAt ? "Hoy" : "Mañana";
    }
    if (item.recurrenceType === "weekly" && item.days) {
      for (let i = 0; i < 7; i++) {
        const idx = (todayWeekday() + i) % 7;
        if (item.days[idx]) return i === 0 ? "Hoy" : i === 1 ? "Mañana" : WEEKDAY_LABELS[idx];
      }
      return "Sin programar";
    }
    return formatDateHuman(item.dueDate);
  }

  function joinNames(names) {
    if (names.length === 0) return "";
    if (names.length === 1) return names[0];
    return names.slice(0, -1).join(", ") + " y " + names[names.length - 1];
  }

  // Each entry matches keywords in a task's title to one of our own mascot
  // illustrations, reused from the welcome/onboarding art so task cards
  // show a matching character instead of a generic icon.
  const JOB_ICONS = [
    { keys: ["plato", "cocina", "lavar los platos"], img: "assets/img/mascot_rabbit_dishes.svg" },
    { keys: ["piso", "suelo", "aspirar", "barrer", "trapear", "alfombra"], img: "assets/img/mascot_rabbit_vacuum.svg" },
    { keys: ["ventana", "vidrio"], img: "assets/img/mascot_fox_window.svg" },
    { keys: ["jardín", "jardin", "planta", "césped", "cesped", "hojas", "patio"], img: "assets/img/mascot_beaver_rake.svg" },
    { keys: ["baño", "bano", "ducha", "tina"], img: "assets/img/mascot_beaver_bucket.svg" },
    { keys: ["juguete", "habitación", "habitacion", "pieza"], img: "assets/img/mascot_fox_toychest.svg" },
    { keys: ["ordenar", "guardar", "caja", "clóset", "closet"], img: "assets/img/mascot_fox_crate.svg" },
    { keys: ["regalo", "navidad", "navideñ"], img: "assets/img/mascot_gorilla_gift.svg" },
    { keys: ["mochila", "escuela", "tarea escolar", "colegio"], img: "assets/img/mascot_bear_backpack.svg" },
    { keys: ["basura", "reciclaje", "auto", "carro"], img: "assets/img/mascot_gorilla.svg" },
    { keys: ["perro", "mascota", "gato", "cama", "ropa", "lavandería", "lavanderia"], img: "assets/img/mascot_beaver_hero.svg" },
  ];
  const DEFAULT_JOB_MASCOT = "assets/img/mascot_bear_wave.svg";
  function mascotFor(title) {
    const t = title.toLowerCase();
    for (const entry of JOB_ICONS) if (entry.keys.some(k => t.includes(k)) && entry.img) return entry.img;
    return null;
  }

  /** Thumbnail style+contents for a job/responsabilidad card: its own photo
   * when set, else a matching mascot illustration, else a plain emoji. */
  function thumbMarkup(item, color) {
    if (item.imageDataUrl) {
      return { style: `background-image:url('${item.imageDataUrl}');background-size:cover;background-position:center;`, inner: "" };
    }
    const mascot = mascotFor(item.title) || DEFAULT_JOB_MASCOT;
    return { style: `background:${color}`, inner: `<img src="${mascot}" class="job-thumb-mascot" alt="">` };
  }

  // ---- Task packs (pre-made bundles of jobs) ----
  function buildSpringPack() {
    const rooms = ["Sala de estar", "Cocina", "Baño", "Dormitorio principal", "Dormitorio de los niños",
      "Pasillo", "Patio", "Garaje", "Oficina", "Comedor", "Lavandería", "Balcón", "Entrada"];
    const verbs = ["Sacudir el polvo", "Limpiar las ventanas", "Pasar la aspiradora", "Ordenar", "Limpiar las superficies"];
    const tasks = [];
    rooms.forEach(room => verbs.forEach(verb => tasks.push({ title: `${verb} - ${room}`, priceCents: 400 })));
    return tasks;
  }
  function buildNamedPack(titles, priceCents) {
    return titles.map(t => ({ title: t, priceCents }));
  }
  function buildCountedPack(prefix, count, priceCents) {
    return Array.from({ length: count }, (_, i) => ({ title: `${prefix} ${i + 1}`, priceCents }));
  }

  const PACKS = [
    {
      id: "pack-spring", title: "Limpieza de primavera", color: "var(--pack-green)", img: "assets/img/mascot_fox_window.svg",
      priceUnits: 3400,
      description: "Una colección de 65 tareas para la limpieza de primavera. Cada tarea tiene su propia ilustración y descripción con instrucciones. Todas las tareas apropiadas para niños tienen un ícono de niño en la esquina superior izquierda, para que se pueda ver fácilmente qué tareas pueden ser delegadas a los niños. Además, las habitaciones se distinguen por colores. Todo lo que tenéis que hacer es asignar tareas a los miembros de familia y juntos os podéis enfrentar a la limpieza de primavera.",
      tasks: buildSpringPack(),
    },
    {
      id: "pack-kitchen", title: "Cocina", color: "var(--pack-mauve)", img: "assets/img/mascot_rabbit_dishes.svg",
      priceUnits: null,
      description: "Una colección de diez tareas personalizables para hacer brillar tu cocina.",
      tasks: buildNamedPack(["Lavar los platos", "Secar los platos", "Limpiar el mesón", "Barrer el piso de la cocina", "Sacar la basura",
        "Limpiar la estufa", "Limpiar el refrigerador por fuera", "Ordenar la alacena", "Limpiar el microondas",
        "Poner la mesa", "Guardar los abarrotes"], 500),
    },
    {
      id: "pack-summer", title: "Tareas de verano", color: "var(--pack-gold)", img: "assets/img/mascot_beaver_rake.svg",
      priceUnits: 1400,
      description: "Una colección de 15 tareas para mantener la casa y el jardín a punto durante el verano.",
      tasks: buildNamedPack(["Regar las plantas", "Rastrillar las hojas", "Cortar el césped", "Lavar el auto", "Limpiar la piscina inflable",
        "Guardar los juguetes del patio", "Limpiar la parrilla", "Barrer el patio", "Llenar los bebederos de agua",
        "Recoger la basura del jardín", "Limpiar las sillas de exterior", "Organizar la bodega",
        "Lavar las ventanas exteriores", "Podar arbustos pequeños", "Limpiar la entrada de autos"], 600),
    },
    {
      id: "pack-floor", title: "Suelo", color: "var(--pack-orange)", img: "assets/img/mascot_rabbit_vacuum.svg",
      priceUnits: null,
      description: "Cuatro tareas rápidas para mantener los suelos de la casa limpios.",
      tasks: buildNamedPack(["Pasar la aspiradora", "Barrer", "Trapear", "Sacudir las alfombras"], 500),
    },
    {
      id: "pack-bathroom", title: "Baño", color: "var(--pack-teal)", img: "assets/img/mascot_beaver_bucket.svg",
      priceUnits: null,
      description: "Ocho tareas para mantener el baño impecable, de la ducha al espejo.",
      tasks: buildNamedPack(["Limpiar el inodoro", "Limpiar el lavamanos", "Limpiar la ducha o tina", "Limpiar el espejo",
        "Barrer el piso del baño", "Trapear el piso del baño", "Cambiar las toallas", "Reponer el papel higiénico"], 500),
    },
    {
      id: "pack-school-days", title: "Días lectivos", color: "var(--pack-blue)", img: "assets/img/mascot_bear_backpack.svg",
      priceUnits: 1300,
      description: "14 tareas para empezar bien cada día de clases, de la mochila al horario.",
      tasks: buildNamedPack(["Preparar la mochila", "Ordenar los útiles escolares", "Dejar la ropa lista", "Preparar el almuerzo",
        "Revisar la tarea", "Guardar los libros", "Limpiar el escritorio", "Cargar la tablet o laptop",
        "Ordenar los zapatos", "Revisar el horario de clases", "Preparar la merienda", "Llenar la botella de agua",
        "Firmar comunicaciones del colegio", "Dejar la mochila junto a la puerta"], 500),
    },
    {
      id: "pack-kids-room", title: "Habitación de niños", color: "var(--pack-orange)", img: "assets/img/mascot_fox_toychest.svg",
      priceUnits: null,
      description: "Seis tareas sencillas para mantener ordenada la habitación de los más pequeños.",
      tasks: buildNamedPack(["Guardar los juguetes", "Tender la cama", "Ordenar los libros", "Doblar la ropa",
        "Ordenar el escritorio", "Pasar un plumero a los muebles"], 400),
    },
    {
      id: "pack-christmas", title: "Temporada navideña", color: "var(--pack-red)", img: "assets/img/mascot_gorilla_gift.svg",
      priceUnits: 2700,
      description: "24 tareas para disfrutar la temporada navideña en familia, de la decoración a las tarjetas.",
      tasks: buildCountedPack("Tarea navideña", 24, 700),
    },
  ];

  function defaultState() {
    const allDays = [true, true, true, true, true, true, true];
    const weekend = [true, false, false, false, false, false, true];
    const mwf = [false, true, false, true, false, true, false];

    // No member identities here - those always come from the household's
    // real logged-in members (synced in via syncMembersFromAuth). These
    // sample jobs are unassigned ("Gratis para todos") so they don't
    // reference any particular member id.
    const seedDefaults = { pendingApprovalDays: [], recurrenceType: "weekly", dueDate: null, dueTime: "", availability: "pronto", photoVerification: false, needsApproval: false, imageDataUrl: null, completionPhoto: null };
    const trabajos = [
      { ...seedDefaults, id: newTaskId(), title: "Sacar la basura", description: "Sacar la basura y los reciclables a la vereda.", assignee: null, days: mwf, priceCents: 1000, doneDays: [] },
      { ...seedDefaults, id: newTaskId(), title: "Lavar el auto", description: "Lavado de auto completo.", assignee: null, days: weekend, priceCents: 2000, doneDays: [] },
      { ...seedDefaults, id: newTaskId(), title: "Cuidar al perro", description: "Dar de comer y sacar a pasear al perro.", assignee: null, days: allDays, priceCents: 500, doneDays: [] },
    ];

    return { members: [], trabajos, responsabilidades: [], chat: [], filterTrabajos: "any", filterResp: "any" };
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) return JSON.parse(raw);
    } catch (e) { /* ignore */ }
    return defaultState();
  }
  function saveLocalStateOnly() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch (e) { /* ignore */ }
  }

  // ---- Task sync (Supabase) ----
  //
  // Trabajos/responsabilidades used to live only in this browser's
  // localStorage, so a task assigned on one device/member never showed up
  // for anyone signed into the same household from a different device.
  // saveState() still writes to localStorage immediately (instant, works
  // offline), then schedules a debounced push of the full task lists to
  // Supabase so every device signed into the household converges on the
  // same tasks.
  let taskSyncTimer = null;
  let tasksSyncedForHousehold = null;

  function taskToRow(item, kind, householdId) {
    return {
      id: item.id, household_id: householdId, kind,
      title: item.title, description: item.description || "",
      assignee: item.assignee || null, price_cents: item.priceCents || 0,
      image_data_url: item.imageDataUrl || null,
      recurrence_type: item.recurrenceType || "weekly",
      days: item.days || [true, true, true, true, true, true, true],
      due_date: item.dueDate || null, due_time: item.dueTime || "",
      availability: item.availability || "pronto",
      photo_verification: !!item.photoVerification, needs_approval: !!item.needsApproval,
      done_days: item.doneDays || [], pending_approval_days: item.pendingApprovalDays || [],
      completion_photo: item.completionPhoto || null,
    };
  }

  function rowToTask(row) {
    return {
      id: row.id, title: row.title, description: row.description || "",
      assignee: row.assignee, priceCents: row.price_cents || 0,
      imageDataUrl: row.image_data_url || null,
      recurrenceType: row.recurrence_type || "weekly",
      days: row.days || [true, true, true, true, true, true, true],
      dueDate: row.due_date, dueTime: row.due_time || "",
      availability: row.availability || "pronto",
      photoVerification: !!row.photo_verification, needsApproval: !!row.needs_approval,
      doneDays: row.done_days || [], pendingApprovalDays: row.pending_approval_days || [],
      completionPhoto: row.completion_photo || null,
    };
  }

  async function pushTasksToSupabase(householdId) {
    const rows = [
      ...state.trabajos.map(t => taskToRow(t, "trabajo", householdId)),
      ...state.responsabilidades.map(t => taskToRow(t, "responsabilidad", householdId)),
    ];
    const localIds = new Set(rows.map(r => r.id));
    const { data: existing } = await supabase.from("tasks").select("id").eq("household_id", householdId);
    const toDelete = (existing || []).map(r => r.id).filter(id => !localIds.has(id));
    if (rows.length > 0) await supabase.from("tasks").upsert(rows);
    if (toDelete.length > 0) await supabase.from("tasks").delete().in("id", toDelete);
  }

  function scheduleTaskSync() {
    const session = getSession();
    if (!session) return;
    clearTimeout(taskSyncTimer);
    taskSyncTimer = setTimeout(() => { pushTasksToSupabase(session.householdId); }, 400);
  }

  /** Pulls this household's tasks from Supabase (source of truth across
   * devices); if it has none yet (brand new household), pushes this
   * browser's current tasks up instead, so the demo seed isn't lost. */
  async function syncTasksFromSupabase(householdId) {
    if (tasksSyncedForHousehold === householdId) return;
    tasksSyncedForHousehold = householdId;
    const { data, error } = await supabase.from("tasks").select("*").eq("household_id", householdId);
    if (error) { tasksSyncedForHousehold = null; return; }
    if (!data || data.length === 0) {
      await pushTasksToSupabase(householdId);
      return;
    }
    state.trabajos = data.filter(r => r.kind === "trabajo").map(rowToTask);
    state.responsabilidades = data.filter(r => r.kind === "responsabilidad").map(rowToTask);
    saveLocalStateOnly();
    renderCurrentView();
  }

  function saveState() {
    saveLocalStateOnly();
    scheduleTaskSync();
  }

  let state = loadState();
  let pendingPack = null; // unused now that packs open pack-detail directly; kept for the generic Conjuntos explainer
  let currentPackDetail = null; // pack shown on view-pack-detail
  let currentJobDetailId = null; // job shown on view-job-detail
  let pendingPhotoTarget = null; // { item, finish } - set while waiting for a completion photo

  function freshWizard() {
    return {
      type: null, title: "", description: "", priceCents: 0, imageDataUrl: null,
      assignee: null, dueDate: todayISO(), dueTime: "",
      recurrenceType: "weekly", days: [true, true, true, true, true, true, true],
      availability: "pronto", photoVerification: false, needsApproval: false,
    };
  }
  let wizard = freshWizard();

  function member(id) { return state.members.find(m => m.id === id); }

  // ---- Roles & permissions ----
  function isParent() { const s = getSession(); return !!s && s.memberRole === "Padre"; }
  function currentMemberId() { const s = getSession(); return s ? s.memberId : null; }
  function canCompleteItem(item) { return isParent() || item.assignee === currentMemberId() || !item.assignee; }

  // A member's paid Trabajos are locked until all of their Responsabilidades
  // due today are finished - Padre is exempt and can always complete.
  function memberHasPendingResponsabilidades(memberId) {
    if (!memberId) return false;
    const key = todayKey();
    return state.responsabilidades.some(r => r.assignee === memberId && isDueToday(r) && !r.doneDays.includes(key));
  }
  function isTrabajoLocked(job) {
    if (isParent()) return false;
    return memberHasPendingResponsabilidades(job.assignee || currentMemberId());
  }

  function finishItemNow(item, isTrabajo) {
    const key = todayKey();
    const creditTo = item.assignee || currentMemberId();
    item.doneDays.push(key);
    if (isTrabajo) { const m = creditTo ? member(creditTo) : null; if (m) m.balanceCents += item.priceCents; }
    saveState();
  }

  function undoItemCompletion(item, isTrabajo) {
    const key = todayKey();
    const idx = item.doneDays.indexOf(key);
    if (idx === -1) return;
    item.doneDays.splice(idx, 1);
    if (isTrabajo) { const creditTo = item.assignee || currentMemberId(); const m = creditTo ? member(creditTo) : null; if (m) m.balanceCents -= item.priceCents; }
    saveState();
  }

  /**
   * Marks `item` done for today (or cancels/undoes it), respecting photo
   * verification and parent-approval settings. Calls `onDone` once the
   * change (and any UI refresh) should happen - may be asynchronous if a
   * photo needs to be picked first.
   */
  function attemptComplete(item, isTrabajo, onDone) {
    const key = todayKey();
    if (item.doneDays.includes(key)) { undoItemCompletion(item, isTrabajo); onDone(); return; }
    if (item.pendingApprovalDays.includes(key)) {
      item.pendingApprovalDays = item.pendingApprovalDays.filter(k => k !== key);
      saveState();
      onDone();
      return;
    }

    const finish = () => {
      if (item.needsApproval && !isParent()) {
        item.pendingApprovalDays.push(key);
        saveState();
        showToast("Enviado para aprobación de un padre.");
      } else {
        finishItemNow(item, isTrabajo);
        showToast(isTrabajo ? "¡Tarea marcada como terminada!" : "¡Responsabilidad completada!");
      }
      onDone();
    };

    if (item.photoVerification && !isParent()) {
      pendingPhotoTarget = { item, finish };
      document.getElementById("completion-photo-input").click();
      return;
    }
    finish();
  }

  function approveItem(item, isTrabajo) {
    const key = todayKey();
    const idx = item.pendingApprovalDays.indexOf(key);
    if (idx === -1) return;
    item.pendingApprovalDays.splice(idx, 1);
    finishItemNow(item, isTrabajo);
    showToast("¡Tarea aprobada!");
  }

  function rejectItem(item) {
    item.pendingApprovalDays = item.pendingApprovalDays.filter(k => k !== todayKey());
    saveState();
    showToast("Tarea rechazada.");
  }

  function newItemDefaults(overrides) {
    return Object.assign({
      id: newTaskId(), description: "", assignee: null,
      recurrenceType: "weekly", days: [true, true, true, true, true, true, true],
      dueDate: todayISO(), dueTime: "", availability: "pronto",
      photoVerification: false, needsApproval: false,
      imageDataUrl: null, doneDays: [], pendingApprovalDays: [], completionPhoto: null,
    }, overrides);
  }

  function addTrabajoCustom(data) {
    state.trabajos.push(newItemDefaults({ title: data.title, description: data.description || "", assignee: data.assignee || null, priceCents: data.priceCents || 0 }));
    saveState();
  }

  function addRespCustom(data) {
    state.responsabilidades.push(newItemDefaults({ title: data.title, description: data.description || "" }));
    saveState();
  }

  function importPack(pack) {
    const assignee = state.filterTrabajos !== "any" ? state.filterTrabajos : null;
    pack.tasks.forEach(t => {
      state.trabajos.push(newItemDefaults({ title: t.title, assignee, priceCents: t.priceCents }));
    });
    saveState();
    return pack.tasks.length;
  }

  function addWizardItem(wizard) {
    const base = newItemDefaults({
      title: wizard.title, description: wizard.description, assignee: wizard.assignee,
      recurrenceType: wizard.recurrenceType, days: wizard.days.slice(),
      dueDate: wizard.dueDate, dueTime: wizard.dueTime, availability: wizard.availability,
      photoVerification: wizard.photoVerification, needsApproval: wizard.needsApproval,
      imageDataUrl: wizard.imageDataUrl,
    });
    if (wizard.type === "trabajo") {
      base.priceCents = wizard.priceCents || 0;
      state.trabajos.push(base);
    } else {
      state.responsabilidades.push(base);
    }
    saveState();
  }

  function nextPaletteColor() {
    const used = new Set(state.members.map(m => m.color));
    return PALETTE.find(c => !used.has(c)) || PALETTE[state.members.length % PALETTE.length];
  }

  async function syncMembersFromAuth(householdId) {
    const authMembers = await listMembers(householdId);
    authMembers.forEach(am => {
      const existing = state.members.find(m => m.id === am.id);
      if (existing) existing.name = am.name;
      else state.members.push({ id: am.id, name: am.name, color: nextPaletteColor(), balanceCents: 0 });
    });
    // Local-only (members are already synced to Supabase by auth.js): must
    // NOT go through saveState(), which would schedule a task push using
    // whatever is in state.trabajos right now - still the local seed, since
    // syncTasksFromSupabase (called right after this) hasn't pulled the
    // household's real tasks yet. That race would push the stale seed and
    // delete every real task the household already had.
    saveLocalStateOnly();
  }

  function sendChatMessage(text) {
    state.chat.push({ id: uid(), from: "Tú", text, me: true });
    saveState();
  }

  // ---- Toast ----
  let toastTimer = null;
  function showToast(msg) {
    const el = document.getElementById("toast");
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(toastTimer);
    const duration = Math.max(2200, Math.min(6000, msg.length * 60));
    toastTimer = setTimeout(() => el.classList.remove("show"), duration);
  }

  // ---- Auth flow ----
  const AUTH_VIEW_IDS = ["auth-welcome", "auth-login", "auth-onboard-1", "auth-onboard-2",
    "auth-registro-personal", "auth-registro-hogar", "auth-member-select", "auth-member-login"];
  let registroDraft = { userName: "", userEmail: "", userPassword: "" };
  let pendingMemberLogin = null; // { id, name, role } chosen on the member-select grid

  function showAuthView(name) {
    AUTH_VIEW_IDS.forEach(v => document.getElementById(v).classList.toggle("hidden", v !== name));
  }

  function resetTaskDataForNewFamily() {
    state = { members: [], trabajos: [], responsabilidades: [], chat: [], filterTrabajos: "any", filterResp: "any" };
    saveState();
  }

  let memberSelectRenderToken = 0;
  async function renderMemberSelect(session) {
    const myToken = ++memberSelectRenderToken;
    const members = await listMembers(session.householdId);
    if (myToken !== memberSelectRenderToken) return; // a newer call already took over
    const grid = document.getElementById("member-select-grid");
    grid.innerHTML = "";
    members.forEach(m => {
      const color = member(m.id)?.color || nextPaletteColor();
      const card = document.createElement("button");
      card.className = "member-select-card";
      card.innerHTML = `
        <div class="member-select-avatar" style="background:${color}">${initials(m.name)}</div>
        <div class="member-select-name">${m.name}</div>
        <div class="member-select-role">${m.role}</div>
      `;
      card.addEventListener("click", () => {
        pendingMemberLogin = m;
        document.getElementById("member-login-avatar").style.background = color;
        document.getElementById("member-login-avatar").textContent = initials(m.name);
        document.getElementById("member-login-name").textContent = m.name;
        document.getElementById("ml-password").value = "";
        showAuthView("auth-member-login");
      });
      grid.appendChild(card);
    });
  }

  async function applySessionVisibility(session) {
    const hasMember = !!(session && session.memberId);
    document.getElementById("app").classList.toggle("hidden", !hasMember);
    document.getElementById("auth").classList.toggle("hidden", hasMember);
    if (!session) {
      showAuthView("auth-welcome");
    } else if (!hasMember) {
      await syncMembersFromAuth(session.householdId);
      await renderMemberSelect(session);
      showAuthView("auth-member-select");
    } else {
      await syncMembersFromAuth(session.householdId);
      await syncTasksFromSupabase(session.householdId);
      showView("trabajos");
    }
  }

  // ---- Navigation ----
  const VIEW_IDS = ["trabajos", "responsabilidades", "chat", "informes", "carteras",
    "add-trabajo", "conjuntos", "type-chooser", "custom-trabajo", "custom-resp", "pack-detail", "job-detail",
    "wizard-detalles", "wizard-para-quien", "wizard-fecha", "wizard-recurrencia", "wizard-disponibilidad",
    "wizard-foto", "wizard-aprobacion", "wizard-resumen", "ajustes", "ayuda"];
  const MAIN_VIEWS = ["trabajos", "responsabilidades", "chat", "informes", "carteras"];
  let currentView = "trabajos";
  let typeChooserOrigin = "trabajos"; // which tab's "+" opened the chooser/suggestion form
  let drawerOrigin = "trabajos"; // which tab the side menu was opened from (Ajustes/Ayuda back target)

  const BACK_MAP = {
    conjuntos: "add-trabajo",
    "pack-detail": "add-trabajo",
    "type-chooser": () => typeChooserOrigin,
    "custom-trabajo": () => typeChooserOrigin,
    "custom-resp": () => typeChooserOrigin,
    "job-detail": "trabajos",
    "wizard-detalles": "type-chooser",
    "wizard-para-quien": "wizard-detalles",
    "wizard-fecha": "wizard-para-quien",
    "wizard-recurrencia": "wizard-fecha",
    "wizard-disponibilidad": "wizard-recurrencia",
    "wizard-foto": "wizard-disponibilidad",
    "wizard-aprobacion": "wizard-foto",
    "wizard-resumen": "wizard-aprobacion",
    "ajustes": () => drawerOrigin,
    "ayuda": () => drawerOrigin,
  };

  const SUB_TITLES = {
    "add-trabajo": "Añadir", "conjuntos": "Añadir",
    "custom-trabajo": "Sugerir un trabajo", "custom-resp": "Sugerir una responsabilidad",
    "type-chooser": "Elegir tipo de tarea", "wizard-detalles": "Añadir detalles",
    "wizard-para-quien": "¿Para quién es esta tarea?", "wizard-fecha": "Fecha de vencimiento",
    "wizard-recurrencia": "Recurrencia", "wizard-disponibilidad": "Disponibilidad",
    "wizard-foto": "Verificación con foto", "wizard-aprobacion": "Confirmar finalización",
    "wizard-resumen": "Ajustes de tareas", "ajustes": "Ajustes", "ayuda": "Ayuda",
  };

  function showView(name) {
    currentView = name;
    VIEW_IDS.forEach(v => document.getElementById("view-" + v).classList.toggle("hidden", v !== name));
    const isMain = MAIN_VIEWS.includes(name);
    document.getElementById("main-header").classList.toggle("hidden", !isMain);
    document.getElementById("sub-header").classList.toggle("hidden", isMain);
    document.getElementById("bottom-nav").classList.toggle("hidden", !isMain);
    document.getElementById("chat-input-bar").classList.toggle("hidden", name !== "chat");
    document.getElementById("sub-header-kebab").classList.toggle("hidden", !(name === "job-detail" && isParent()));

    if (!isMain) document.getElementById("sub-header-title").textContent = SUB_TITLES[name] || "";

    document.querySelectorAll(".nav-btn").forEach(btn => btn.classList.toggle("active", btn.dataset.view === name));
    renderCurrentView();
  }

  function goBackFrom(name) {
    const target = BACK_MAP[name];
    showView(typeof target === "function" ? target() : target || "trabajos");
  }

  function renderCurrentView() {
    if (currentView === "trabajos") renderTrabajos();
    else if (currentView === "responsabilidades") renderResponsabilidades();
    else if (currentView === "chat") renderChat();
    else if (currentView === "carteras") renderCarteras();
    else if (currentView === "add-trabajo") renderPackGrid();
    else if (currentView === "custom-trabajo") renderCustomTrabajoForm();
    else if (currentView === "custom-resp") renderCustomRespForm();
    else if (currentView === "pack-detail") renderPackDetail();
    else if (currentView === "job-detail") renderJobDetail();
    else if (currentView === "wizard-para-quien") renderWizardAssigneeGrid();
    else if (currentView === "wizard-resumen") renderWizardResumen();
    else if (currentView === "ajustes") renderAjustes();
  }

  function renderHeader() {
    const session = getSession();
    document.getElementById("family-title").textContent = session ? session.householdName : "Mi Familia";
    const btn = document.getElementById("profile-btn");
    const first = state.members[0];
    if (first) { btn.style.background = first.color; btn.textContent = ""; }
  }

  function renderFilterAvatars(containerId, filterKey) {
    const el = document.getElementById(containerId);
    el.innerHTML = "";
    state.members.forEach(m => {
      const span = document.createElement("button");
      span.className = "filter-avatar" + (state[filterKey] === m.id ? " active" : "");
      span.style.background = m.color;
      span.textContent = initials(m.name);
      span.title = m.name;
      span.addEventListener("click", () => {
        state[filterKey] = state[filterKey] === m.id ? "any" : m.id;
        saveState();
        renderCurrentView();
      });
      el.appendChild(span);
    });
  }

  function emptyStateHtml(mascotSrc, line1, line2) {
    return `
      <div class="empty-state">
        <div class="empty-bubble">
          <p>${line1}</p>
          <p>${line2}</p>
        </div>
        <img class="empty-mascot" src="${mascotSrc}" alt="">
      </div>`;
  }

  function renderTrabajos() {
    renderHeader();
    renderFilterAvatars("filter-avatars-trabajos", "filterTrabajos");
    const key = todayKey();
    const list = document.getElementById("trabajos-list");

    const filtered = state.trabajos.filter(j => state.filterTrabajos === "any" || j.assignee === state.filterTrabajos);

    if (filtered.length === 0) {
      const names = state.filterTrabajos === "any" ? state.members.map(m => m.name) : [member(state.filterTrabajos)?.name].filter(Boolean);
      list.innerHTML = emptyStateHtml("assets/img/mascot_rabbit_wave.svg",
        "Ningún trabajo corresponde al filtro seleccionado.",
        `${joinNames(names)} no ${names.length === 1 ? "tiene" : "tienen"} trabajos pendientes.`);
      return;
    }

    list.innerHTML = "";
    filtered.forEach(job => {
      const m = job.assignee ? member(job.assignee) : null;
      const dueToday = isDueToday(job);
      const done = job.doneDays.includes(key);
      const pending = job.pendingApprovalDays.includes(key);
      const locked = dueToday && isTrabajoLocked(job);
      const canComplete = dueToday && !locked && !pending && canCompleteItem(job);
      const row = document.createElement("div");
      row.className = "job-card";
      const badges = [
        locked ? `<span class="detail-badge lock">🔒 Bloqueado</span>` : "",
        pending ? `<span class="detail-badge pending">Pendiente de aprobación</span>` : "",
      ].join("");
      const thumb = thumbMarkup(job, m ? m.color : "#B7B2C9");
      row.innerHTML = `
        <div class="job-thumb" style="${thumb.style}">${thumb.inner}</div>
        <div class="job-main">
          <div class="job-title">${job.title}</div>
          <div class="job-meta">${m ? m.name : "Gratis para todos"} · ${scheduleText(job)}</div>
          ${badges}
          <span class="job-price">${formatMoney(job.priceCents)}</span>
        </div>
        <button class="job-check ${done ? "done" : ""}" ${canComplete || pending ? "" : "disabled"}>${done ? "✓" : pending ? "…" : locked ? "🔒" : ""}</button>
        ${isParent() ? `<button class="job-kebab" title="Eliminar">⋮</button>` : ""}
      `;
      row.querySelector(".job-main").addEventListener("click", () => openJobDetail(job.id));
      row.querySelector(".job-thumb").addEventListener("click", () => openJobDetail(job.id));
      row.querySelector(".job-check").addEventListener("click", () => {
        if (locked) { showToast("Termina tus responsabilidades de hoy para desbloquear este trabajo."); return; }
        if (!canComplete && !pending) return;
        attemptComplete(job, true, renderTrabajos);
      });
      const kebab = row.querySelector(".job-kebab");
      if (kebab) kebab.addEventListener("click", () => {
        state.trabajos = state.trabajos.filter(x => x.id !== job.id);
        saveState();
        renderTrabajos();
      });
      list.appendChild(row);
    });
  }

  function openJobDetail(jobId) {
    currentJobDetailId = jobId;
    showView("job-detail");
  }

  function renderResponsabilidades() {
    renderHeader();
    renderFilterAvatars("filter-avatars-resp", "filterResp");
    const key = todayKey();
    const list = document.getElementById("resp-list");

    const filtered = state.responsabilidades.filter(r => state.filterResp === "any" || r.assignee === state.filterResp);

    if (filtered.length === 0) {
      const names = state.filterResp === "any" ? state.members.map(m => m.name) : [member(state.filterResp)?.name].filter(Boolean);
      list.innerHTML = emptyStateHtml("assets/img/mascot_beaver_hero.svg",
        "Ninguna responsabilidad corresponde al filtro seleccionado.",
        `${joinNames(names)} no ${names.length === 1 ? "tiene" : "tienen"} responsabilidades pendientes.`);
      return;
    }

    list.innerHTML = "";
    filtered.forEach(r => {
      const m = r.assignee ? member(r.assignee) : null;
      const dueToday = isDueToday(r);
      const done = r.doneDays.includes(key);
      const pending = r.pendingApprovalDays.includes(key);
      const canComplete = dueToday && !pending && canCompleteItem(r);
      const row = document.createElement("div");
      row.className = "job-card";
      const badge = pending ? `<span class="detail-badge pending">Pendiente de aprobación</span>` : "";
      const thumb = thumbMarkup(r, m ? m.color : "#B7B2C9");
      row.innerHTML = `
        <div class="job-thumb" style="${thumb.style}">${thumb.inner}</div>
        <div class="job-main">
          <div class="job-title">${r.title}</div>
          <div class="job-meta">${m ? m.name : "Sin asignar"} · ${scheduleText(r)}</div>
          ${badge}
        </div>
        ${pending && isParent() ? `
          <button class="btn btn-ghost btn-small" style="padding:6px 10px;">✕</button>
          <button class="btn btn-green btn-small" style="padding:6px 10px;">✓</button>
        ` : `<button class="job-check ${done ? "done" : ""}" ${canComplete || pending ? "" : "disabled"}>${done ? "✓" : pending ? "…" : ""}</button>`}
        ${isParent() ? `<button class="job-kebab" title="Eliminar">⋮</button>` : ""}
      `;
      if (pending && isParent()) {
        const [rejectBtn, approveBtn] = row.querySelectorAll(".btn");
        rejectBtn.addEventListener("click", () => { rejectItem(r); renderResponsabilidades(); });
        approveBtn.addEventListener("click", () => { approveItem(r, false); renderResponsabilidades(); });
      } else {
        row.querySelector(".job-check").addEventListener("click", () => {
          if (!canComplete && !pending) return;
          attemptComplete(r, false, renderResponsabilidades);
        });
      }
      const kebab = row.querySelector(".job-kebab");
      if (kebab) kebab.addEventListener("click", () => {
        state.responsabilidades = state.responsabilidades.filter(x => x.id !== r.id);
        saveState();
        renderResponsabilidades();
      });
      list.appendChild(row);
    });
  }

  function renderChat() {
    renderHeader();
    const list = document.getElementById("chat-list");
    list.innerHTML = "";
    state.chat.forEach(msg => {
      const b = document.createElement("div");
      b.className = "chat-bubble" + (msg.me ? " me" : "");
      b.innerHTML = `<div class="chat-from">${msg.from}</div>${msg.text}`;
      list.appendChild(b);
    });
    document.getElementById("content").scrollTop = document.getElementById("content").scrollHeight;
  }

  function submitChat() {
    const input = document.getElementById("chat-text");
    const text = input.value.trim();
    if (!text) return;
    sendChatMessage(text);
    input.value = "";
    renderChat();
  }

  function renderCarteras() {
    renderHeader();
    const grid = document.getElementById("wallet-grid");
    grid.innerHTML = "";
    state.members.forEach(m => {
      const card = document.createElement("div");
      card.className = "wallet-card";
      card.innerHTML = `
        ${isParent() ? `<button class="wallet-menu-btn" aria-label="Opciones">⋮</button>` : ""}
        <div class="wallet-avatar" style="background:${m.color}">${initials(m.name)}</div>
        <div class="wallet-name">${m.name}</div>
        <div class="wallet-balance">${formatMoney(m.balanceCents)}</div>
      `;
      const menuBtn = card.querySelector(".wallet-menu-btn");
      if (menuBtn) menuBtn.addEventListener("click", () => showToast("Opciones próximamente."));
      grid.appendChild(card);
    });
    if (isParent()) {
      const addCard = document.createElement("button");
      addCard.className = "wallet-add-card";
      addCard.innerHTML = `<span class="wallet-add-plus">+</span><span class="wallet-add-label">AÑADIR OTRO</span>`;
      addCard.addEventListener("click", openMemberModal);
      grid.appendChild(addCard);
    }
  }

  function renderPackGrid() {
    const grid = document.getElementById("pack-grid");
    grid.innerHTML = "";
    PACKS.forEach(pack => {
      const card = document.createElement("button");
      card.className = "pack-card";
      card.innerHTML = `
        <div class="pack-top" style="background:${pack.color}">
          <span class="pack-badge">${formatPackPrice(pack.priceUnits)}</span>
          <img src="${pack.img}" alt="">
        </div>
        <div class="pack-info"><h3>${pack.title}</h3><p>${pack.tasks.length} tareas</p></div>
      `;
      card.addEventListener("click", () => { currentPackDetail = pack; showView("pack-detail"); });
      grid.appendChild(card);
    });
  }

  function renderPackDetail() {
    const pack = currentPackDetail;
    if (!pack) return;
    document.getElementById("pack-detail-photo").style.background = pack.color;
    document.getElementById("pack-detail-photo").innerHTML = `<img src="${pack.img}" alt="">`;
    document.getElementById("pack-detail-count").textContent = `${pack.tasks.length} tareas preestablecidas`;
    document.getElementById("pack-detail-price").textContent = formatPackPrice(pack.priceUnits);
    document.getElementById("pack-detail-description").textContent = pack.description;
    const actionBtn = document.getElementById("pack-detail-action");
    actionBtn.textContent = pack.priceUnits == null ? "ASIGNAR PAQUETE" : "CONSÍGUELO";
  }

  // ---- Task creation wizard (Padre only) ----
  function renderWizardAssigneeGrid() {
    const grid = document.getElementById("wizard-assignee-grid");
    grid.innerHTML = "";
    state.members.forEach(m => {
      const card = document.createElement("button");
      card.className = "member-select-card" + (wizard.assignee === m.id ? " selected" : "");
      card.innerHTML = `
        <div class="member-select-avatar" style="background:${m.color}">${initials(m.name)}</div>
        <div class="member-select-name">${m.name}</div>
        <div class="member-select-meta">${countAssignedItems(m.id)}</div>
      `;
      card.addEventListener("click", () => { wizard.assignee = m.id; renderWizardAssigneeGrid(); });
      grid.appendChild(card);
    });
    const addCard = document.createElement("button");
    addCard.className = "wallet-add-card";
    addCard.innerHTML = `<span class="wallet-add-plus">+</span><span class="wallet-add-label">AÑADIR OTRO</span>`;
    addCard.addEventListener("click", openMemberModal);
    grid.appendChild(addCard);
  }

  function countAssignedItems(memberId) {
    const n = state.trabajos.filter(j => j.assignee === memberId).length + state.responsabilidades.filter(r => r.assignee === memberId).length;
    return n === 0 ? "Aún no hay tareas" : `${n} tarea${n === 1 ? "" : "s"}`;
  }

  function selectOptionRow(containerId, value) {
    document.querySelectorAll(`#${containerId} .option-row`).forEach(btn => {
      btn.classList.toggle("selected", btn.dataset.value === value);
    });
  }

  function renderWizardResumen() {
    document.getElementById("summary-recurrencia").textContent = recurrenceSummaryText(wizard);
    document.getElementById("summary-due").textContent = nextDueLabel(wizard);
    document.getElementById("summary-foto-switch").dataset.on = String(wizard.photoVerification);
    document.getElementById("summary-aprobacion-switch").dataset.on = String(wizard.needsApproval);
  }

  function renderCustomTrabajoForm() { /* Nino suggestion form - just name/description, no setup needed */ }
  function renderCustomRespForm() { /* Nino suggestion form - just name/description, no setup needed */ }

  function renderJobDetail() {
    const job = state.trabajos.find(j => j.id === currentJobDetailId);
    if (!job) return;
    const m = job.assignee ? member(job.assignee) : null;
    document.getElementById("sub-header-title").textContent = job.title;
    const photo = document.getElementById("job-detail-photo");
    if (job.imageDataUrl) {
      photo.className = "detail-photo";
      photo.style.background = `url('${job.imageDataUrl}') center/cover no-repeat`;
      photo.innerHTML = "";
    } else {
      const mascot = mascotFor(job.title) || DEFAULT_JOB_MASCOT;
      photo.className = "detail-photo";
      photo.style.background = m ? m.color : "#B7B2C9";
      photo.innerHTML = `<img src="${mascot}" class="detail-photo-mascot" alt="">`;
    }
    document.getElementById("job-detail-schedule").textContent = `Disponible: ${scheduleText(job)}`;
    document.getElementById("job-detail-price").textContent = formatMoney(job.priceCents);
    document.getElementById("job-detail-assignee").textContent = m ? `Asignado a ${m.name}` : "Gratis para todos";
    document.getElementById("job-detail-description").textContent = job.description || job.title;

    const key = todayKey();
    const done = job.doneDays.includes(key);
    const pending = job.pendingApprovalDays.includes(key);
    const dueToday = isDueToday(job);
    const locked = dueToday && isTrabajoLocked(job);

    const badges = document.getElementById("job-detail-badges");
    badges.innerHTML = [
      locked ? `<span class="detail-badge lock">🔒 Bloqueado hasta terminar responsabilidades</span>` : "",
      pending ? `<span class="detail-badge pending">Pendiente de aprobación</span>` : "",
      job.photoVerification ? `<span class="detail-badge">Requiere foto</span>` : "",
      job.needsApproval ? `<span class="detail-badge">Necesita aprobación</span>` : "",
    ].join("");

    const completionPhoto = document.getElementById("job-detail-completion-photo");
    if (job.completionPhoto) { completionPhoto.src = job.completionPhoto; completionPhoto.classList.remove("hidden"); }
    else completionPhoto.classList.add("hidden");

    const normalActions = document.getElementById("job-detail-normal-actions");
    const approvalActions = document.getElementById("job-detail-approval-actions");
    const showApproval = pending && isParent();
    normalActions.style.display = showApproval ? "none" : "flex";
    approvalActions.style.display = showApproval ? "flex" : "none";

    const canComplete = dueToday && !locked && !pending && canCompleteItem(job);
    const finishBtn = document.getElementById("job-detail-finish");
    finishBtn.classList.toggle("hidden", !(canComplete || pending));
    finishBtn.textContent = done ? "COMPLETADO" : pending ? "CANCELAR ENVÍO" : "MARCAR COMO TERMINADO";
    finishBtn.disabled = done;
  }

  function buildDayToggles(containerId) {
    const wrap = document.getElementById(containerId);
    if (wrap.childElementCount > 0) return;
    WEEKDAY_LABELS.forEach((label, i) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "day-toggle on";
      btn.textContent = label;
      btn.dataset.index = i;
      btn.addEventListener("click", () => btn.classList.toggle("on"));
      wrap.appendChild(btn);
    });
  }

  // ---- Drawer ----
  function openDrawer() {
    document.querySelector('.drawer-item[data-action="eliminar"]').classList.toggle("hidden", !isParent());
    document.getElementById("drawer-overlay").classList.remove("hidden");
  }
  function closeDrawer() { document.getElementById("drawer-overlay").classList.add("hidden"); }

  // ---- Member modal ----
  function openMemberModal() {
    document.getElementById("new-member-name").value = "";
    document.getElementById("new-member-password").value = "";
    document.getElementById("new-member-role").value = "Niño";
    document.getElementById("member-modal-overlay").classList.remove("hidden");
  }
  function closeMemberModal() { document.getElementById("member-modal-overlay").classList.add("hidden"); }

  // ---- Job detail kebab menu ----
  function closeKebabMenu() {
    const existing = document.querySelector(".kebab-menu");
    if (existing) existing.remove();
  }

  // ---- Wire up controls ----
  document.getElementById("menu-btn").addEventListener("click", openDrawer);
  document.getElementById("drawer-overlay").addEventListener("click", (e) => { if (e.target.id === "drawer-overlay") closeDrawer(); });
  document.querySelectorAll(".drawer-item").forEach(btn => {
    btn.addEventListener("click", () => {
      closeDrawer();
      const action = btn.dataset.action;
      if (action === "salir") logOut();
      else if (action === "cuenta") switchMember();
      else if (action === "eliminar") showToast("Acción no disponible en esta vista previa.");
      else if (action === "ajustes") { drawerOrigin = currentView; showView("ajustes"); }
      else if (action === "ayuda") { drawerOrigin = currentView; showView("ayuda"); }
      else if (action === "compartir") {
        const text = "Echa un vistazo a Homey. Una app que ayuda con tareas y pagas.";
        if (navigator.share) navigator.share({ text }).catch(() => {});
        else if (navigator.clipboard) navigator.clipboard.writeText(text).then(() => showToast("Copiado al portapapeles."));
        else showToast(text);
      }
      else showToast("Próximamente disponible.");
    });
  });

  // ---- Ajustes ----
  function renderAjustes() {
    const session = getSession();
    document.getElementById("setting-household-name").textContent = session ? session.householdName : "";
    document.getElementById("setting-member-count").textContent = String(state.members.length);
    document.getElementById("setting-member-name").textContent = session ? session.memberName : "";
  }

  document.querySelectorAll('#view-ajustes .settings-row').forEach(row => {
    row.addEventListener("click", async () => {
      const session = getSession();
      const setting = row.dataset.setting;
      if (setting === "household-name") {
        const name = prompt("Nuevo nombre del hogar:", session.householdName);
        if (name === null) return;
        const { error } = await renameHousehold(session.householdId, name);
        showToast(error || "Nombre actualizado.");
        renderAjustes();
        renderHeader();
      } else if (setting === "household-password") {
        const pass = prompt("Nueva contraseña de familia:");
        if (pass === null) return;
        const { error } = await changeHouseholdPassword(pass);
        showToast(error || "Contraseña actualizada.");
      } else if (setting === "members") {
        showView("carteras");
      } else if (setting === "reset-household") {
        if (!confirm("Esto borrará todos los trabajos y responsabilidades del hogar. ¿Continuar?")) return;
        state.trabajos = [];
        state.responsabilidades = [];
        saveState();
        showToast("Hogar restablecido.");
        showView("trabajos");
      } else if (setting === "clear-chat") {
        if (!confirm("¿Borrar todos los mensajes del chat?")) return;
        state.chat = [];
        saveState();
        showToast("Chat borrado.");
      } else if (setting === "invite") {
        const text = `Únete a nuestro hogar "${session.householdName}" en Homey. Pide la contraseña de familia a quien te invitó.`;
        if (navigator.share) {
          navigator.share({ text }).catch(() => {});
        } else if (navigator.clipboard) {
          navigator.clipboard.writeText(text).then(() => showToast("Invitación copiada al portapapeles."));
        } else {
          showToast(text);
        }
      } else if (setting === "member-name") {
        const name = prompt("Tu nombre:", session.memberName);
        if (name === null) return;
        const { error } = await renameMember(session.memberId, name);
        if (!error) {
          const m = member(session.memberId);
          if (m) m.name = name;
          saveState();
        }
        showToast(error || "Nombre actualizado.");
        renderAjustes();
        renderHeader();
      } else if (setting === "member-password") {
        const pass = prompt("Tu nueva contraseña:");
        if (pass === null) return;
        const { error } = await changeMemberPassword(session.memberId, pass);
        showToast(error || "Contraseña actualizada.");
      } else if (setting === "support") {
        showToast("Soporte no disponible en esta versión de prueba.");
      } else if (setting === "terms") {
        showToast("Términos de servicio no disponibles en esta versión de prueba.");
      }
    });
  });

  const HELP_TEXT = {
    tutorial: "Crea una tarea con el botón \"+\", elige Trabajo o Responsabilidad, y asígnala a un miembro.",
    glosario: "Trabajo: tarea que paga dinero. Responsabilidad: tarea diaria que desbloquea la paga.",
    manual: "Usa los filtros para ver las tareas de cada miembro, y Carteras para ver los saldos.",
    faq: "¿No ves una tarea? Pide a quien la creó que vuelva a entrar para sincronizarla.",
    feedback: "Gracias por probar Homey - cuéntale a quien te compartió la app qué deberíamos mejorar.",
  };
  document.querySelectorAll('#view-ayuda .settings-row').forEach(row => {
    row.addEventListener("click", () => showToast(HELP_TEXT[row.dataset.help] || "Próximamente disponible."));
  });

  document.getElementById("back-btn").addEventListener("click", () => goBackFrom(currentView));

  document.getElementById("open-add-trabajo").addEventListener("click", () => {
    typeChooserOrigin = "trabajos";
    showView(isParent() ? "add-trabajo" : "custom-trabajo");
  });
  document.getElementById("open-add-resp").addEventListener("click", () => {
    typeChooserOrigin = "responsabilidades";
    showView(isParent() ? "type-chooser" : "custom-resp");
  });
  document.getElementById("open-custom-trabajo").addEventListener("click", () => {
    typeChooserOrigin = "add-trabajo";
    showView("type-chooser");
  });
  document.getElementById("open-conjuntos-info").addEventListener("click", () => showView("conjuntos"));

  document.getElementById("conjuntos-siguiente").addEventListener("click", () => showView("add-trabajo"));

  document.getElementById("pack-detail-action").addEventListener("click", () => {
    const pack = currentPackDetail;
    if (!pack || !isParent()) return;
    const n = importPack(pack);
    if (pack.priceUnits == null) {
      showToast(`¡Paquete "${pack.title}" asignado con ${n} tareas!`);
    } else {
      showToast(`¡Compra simulada! "${pack.title}" desbloqueado con ${n} tareas.`);
    }
    showView("trabajos");
  });

  // ---- Task wizard wiring (Padre only) ----
  document.querySelectorAll(".wizard-type-card").forEach(card => {
    card.addEventListener("click", () => {
      wizard.type = card.dataset.type;
      document.querySelectorAll(".wizard-type-card").forEach(c => c.classList.toggle("selected", c === card));
    });
  });
  document.getElementById("type-chooser-next").addEventListener("click", () => {
    if (!wizard.type) { showToast("Elige un tipo de tarea para continuar."); return; }
    document.getElementById("wz-price-row").classList.toggle("hidden", wizard.type !== "trabajo");
    showView("wizard-detalles");
  });

  document.getElementById("wz-take-photo").addEventListener("click", () => document.getElementById("wz-image-input").click());
  document.getElementById("wz-gallery").addEventListener("click", () => document.getElementById("wz-image-input").click());
  document.getElementById("wz-image-input").addEventListener("change", (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      wizard.imageDataUrl = reader.result;
      const preview = document.getElementById("wz-image-preview");
      preview.src = reader.result;
      preview.classList.remove("hidden");
    };
    reader.readAsDataURL(file);
  });
  document.getElementById("wizard-detalles-next").addEventListener("click", () => {
    const title = document.getElementById("wz-title").value.trim();
    if (!title) { showToast("Nombra la tarea para continuar."); return; }
    wizard.title = title;
    wizard.description = document.getElementById("wz-description").value.trim();
    if (wizard.type === "trabajo") wizard.priceCents = Math.round((parseFloat(document.getElementById("wz-price").value) || 0) * 100);
    showView("wizard-para-quien");
  });

  document.getElementById("wizard-para-quien-next").addEventListener("click", () => {
    if (!wizard.assignee) { showToast("Elige para quién es esta tarea."); return; }
    const dueInput = document.getElementById("wz-due-date");
    if (!dueInput.value) dueInput.value = wizard.dueDate;
    showView("wizard-fecha");
  });

  document.getElementById("wizard-fecha-next").addEventListener("click", () => {
    wizard.dueDate = document.getElementById("wz-due-date").value || wizard.dueDate;
    wizard.dueTime = document.getElementById("wz-due-time").value || "";
    selectOptionRow("wizard-recurrencia-options", wizard.recurrenceType);
    document.getElementById("wizard-recurrencia-days").classList.toggle("hidden", wizard.recurrenceType !== "weekly");
    buildDayToggles("wizard-recurrencia-days");
    showView("wizard-recurrencia");
  });

  document.querySelectorAll("#wizard-recurrencia-options .option-row").forEach(btn => {
    btn.addEventListener("click", () => {
      wizard.recurrenceType = btn.dataset.value;
      selectOptionRow("wizard-recurrencia-options", wizard.recurrenceType);
      document.getElementById("wizard-recurrencia-days").classList.toggle("hidden", wizard.recurrenceType !== "weekly");
    });
  });
  document.getElementById("wizard-recurrencia-next").addEventListener("click", () => {
    if (wizard.recurrenceType === "weekly") {
      wizard.days = Array.from(document.querySelectorAll("#wizard-recurrencia-days .day-toggle")).map(b => b.classList.contains("on"));
    }
    selectOptionRow("wizard-disponibilidad-options", wizard.availability);
    showView("wizard-disponibilidad");
  });

  document.querySelectorAll("#wizard-disponibilidad-options .option-row").forEach(btn => {
    btn.addEventListener("click", () => {
      wizard.availability = btn.dataset.value;
      selectOptionRow("wizard-disponibilidad-options", wizard.availability);
    });
  });
  document.getElementById("wizard-disponibilidad-next").addEventListener("click", () => showView("wizard-foto"));

  function wireSwitch(id, onChange) {
    const btn = document.getElementById(id);
    btn.addEventListener("click", () => { const on = btn.dataset.on !== "true"; btn.dataset.on = String(on); onChange(on); });
  }
  wireSwitch("wizard-foto-switch", on => { wizard.photoVerification = on; });
  wireSwitch("wizard-aprobacion-switch", on => { wizard.needsApproval = on; });
  wireSwitch("summary-foto-switch", on => { wizard.photoVerification = on; });
  wireSwitch("summary-aprobacion-switch", on => { wizard.needsApproval = on; });

  document.getElementById("wizard-foto-next").addEventListener("click", () => showView("wizard-aprobacion"));
  document.getElementById("wizard-aprobacion-next").addEventListener("click", () => showView("wizard-resumen"));

  document.getElementById("wizard-terminado").addEventListener("click", () => {
    const targetTab = wizard.type === "trabajo" ? "trabajos" : "responsabilidades";
    addWizardItem(wizard);
    showToast(wizard.type === "trabajo" ? "¡Trabajo creado!" : "¡Responsabilidad creada!");
    wizard = freshWizard();
    document.getElementById("wz-title").value = "";
    document.getElementById("wz-description").value = "";
    document.getElementById("wz-price").value = "";
    document.getElementById("wz-image-preview").classList.add("hidden");
    document.querySelectorAll(".wizard-type-card").forEach(c => c.classList.remove("selected"));
    showView(targetTab);
  });

  // Nino/Adolescente suggestion forms: name + description only, always
  // assigned to themselves, no price/recurrence/approval settings.
  document.getElementById("trabajo-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const title = document.getElementById("tj-title").value.trim();
    if (!title) return;
    const description = document.getElementById("tj-description").value.trim();
    addTrabajoCustom({ title, description, assignee: currentMemberId(), priceCents: 0 });
    document.getElementById("tj-title").value = "";
    document.getElementById("tj-description").value = "";
    showToast("¡Sugerencia guardada!");
    showView("trabajos");
  });

  document.getElementById("resp-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const title = document.getElementById("rp-title").value.trim();
    if (!title) return;
    const description = document.getElementById("rp-description").value.trim();
    addRespCustom({ title, description, assignee: currentMemberId() });
    document.getElementById("rp-title").value = "";
    document.getElementById("rp-description").value = "";
    showToast("¡Sugerencia guardada!");
    showView("responsabilidades");
  });

  document.getElementById("member-modal-cancel").addEventListener("click", closeMemberModal);
  document.getElementById("member-modal-overlay").addEventListener("click", (e) => { if (e.target.id === "member-modal-overlay") closeMemberModal(); });
  document.getElementById("member-modal-save").addEventListener("click", async () => {
    const session = getSession();
    if (!session) return;
    const name = document.getElementById("new-member-name").value.trim();
    const role = document.getElementById("new-member-role").value;
    const password = document.getElementById("new-member-password").value;
    if (!name || !password) { showToast("Completa el nombre y la contraseña."); return; }
    const { member: newMember, error } = await authAddMember(session.householdId, { name, role, password });
    if (error) { showToast(error); return; }
    state.members.push({ id: newMember.id, name: newMember.name, color: nextPaletteColor(), balanceCents: 0 });
    saveState();
    closeMemberModal();
    renderCurrentView();
  });

  document.getElementById("sub-header-kebab").addEventListener("click", (e) => {
    e.stopPropagation();
    if (document.querySelector(".kebab-menu")) { closeKebabMenu(); return; }
    const menu = document.createElement("div");
    menu.className = "kebab-menu";
    menu.style.top = "54px";
    menu.style.right = "16px";
    menu.innerHTML = `<button type="button">Eliminar</button>`;
    menu.querySelector("button").addEventListener("click", () => {
      state.trabajos = state.trabajos.filter(x => x.id !== currentJobDetailId);
      saveState();
      closeKebabMenu();
      showView("trabajos");
    });
    document.getElementById("sub-header").appendChild(menu);
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".kebab-menu") && !e.target.closest("#sub-header-kebab")) closeKebabMenu();
  });

  document.getElementById("job-detail-comment").addEventListener("click", () => {
    showToast("Los comentarios no están disponibles en esta vista previa.");
  });
  document.getElementById("job-detail-finish").addEventListener("click", () => {
    const job = state.trabajos.find(j => j.id === currentJobDetailId);
    if (!job) return;
    attemptComplete(job, true, () => showView("trabajos"));
  });
  document.getElementById("job-detail-approve").addEventListener("click", () => {
    const job = state.trabajos.find(j => j.id === currentJobDetailId);
    if (!job) return;
    approveItem(job, true);
    renderJobDetail();
  });
  document.getElementById("job-detail-reject").addEventListener("click", () => {
    const job = state.trabajos.find(j => j.id === currentJobDetailId);
    if (!job) return;
    rejectItem(job);
    showView("trabajos");
  });

  document.getElementById("completion-photo-input").addEventListener("change", (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file || !pendingPhotoTarget) { pendingPhotoTarget = null; return; }
    const { item, finish } = pendingPhotoTarget;
    pendingPhotoTarget = null;
    const reader = new FileReader();
    reader.onload = () => { item.completionPhoto = reader.result; finish(); };
    reader.readAsDataURL(file);
  });

  document.querySelectorAll(".nav-btn").forEach(btn => btn.addEventListener("click", () => showView(btn.dataset.view)));

  document.getElementById("chat-send-btn").addEventListener("click", submitChat);
  document.getElementById("chat-text").addEventListener("keydown", e => { if (e.key === "Enter") submitChat(); });

  // ---- Auth wiring ----
  document.getElementById("go-create-family").addEventListener("click", () => showAuthView("auth-onboard-1"));
  document.getElementById("go-login").addEventListener("click", () => showAuthView("auth-login"));

  document.querySelectorAll("[data-auth-back]").forEach(btn => {
    btn.addEventListener("click", () => showAuthView(btn.dataset.authBack));
  });
  document.querySelectorAll("[data-auth-next]").forEach(btn => {
    btn.addEventListener("click", () => showAuthView(btn.dataset.authNext));
  });

  document.querySelectorAll(".eye-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      const input = document.getElementById(btn.dataset.toggleFor);
      input.type = input.type === "password" ? "text" : "password";
    });
  });
  document.querySelectorAll(".info-btn").forEach(btn => {
    btn.addEventListener("click", () => showToast(btn.dataset.info));
  });
  document.getElementById("forgot-password").addEventListener("click", () => {
    showToast("Función no disponible en esta vista previa.");
  });
  document.getElementById("member-forgot-password").addEventListener("click", () => {
    showToast("Función no disponible en esta vista previa.");
  });

  document.getElementById("member-select-back").addEventListener("click", () => logOut());

  document.getElementById("member-login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const session = getSession();
    if (!session || !pendingMemberLogin) return;
    const password = document.getElementById("ml-password").value;
    const { error } = await memberLogIn({ householdId: session.householdId, memberId: pendingMemberLogin.id, password });
    if (error) showToast(error);
  });

  document.getElementById("login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const householdName = document.getElementById("li-household").value;
    const householdPassword = document.getElementById("li-password").value;
    const { error } = await logIn({ householdName, householdPassword });
    if (error) showToast(error);
  });

  document.getElementById("registro-personal-form").addEventListener("submit", (e) => {
    e.preventDefault();
    registroDraft.userName = document.getElementById("rg-name").value.trim();
    registroDraft.userEmail = document.getElementById("rg-email").value.trim();
    registroDraft.userPassword = document.getElementById("rg-password").value;
    if (!registroDraft.userName || !registroDraft.userEmail || !registroDraft.userPassword) {
      showToast("Completa todos los campos para continuar.");
      return;
    }
    showAuthView("auth-registro-hogar");
  });

  document.getElementById("registro-hogar-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const householdName = document.getElementById("rh-household").value;
    const householdPassword = document.getElementById("rh-password").value;
    const { error, isNewFamily } = await signUp({
      userName: registroDraft.userName,
      userEmail: registroDraft.userEmail,
      userPassword: registroDraft.userPassword,
      householdName,
      householdPassword,
    });
    if (error) { showToast(error); return; }
    if (isNewFamily) resetTaskDataForNewFamily();
  });

  // ---- Init ----
  onAuthChange(applySessionVisibility);
})();
