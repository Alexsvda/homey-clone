// Real authentication backed by Supabase Auth + Postgres (see
// supabase/schema.sql). A "household" (familia) is itself a Supabase Auth
// user under a synthetic email, so every member who knows the household
// name + family password shares one real, server-verified session.
import { supabase } from "./supabase-client.js";

const listeners = new Set();
let currentSession = null; // { householdId, householdName, loggedInAs, memberId?, memberName?, memberRole? }

// ---- Per-member profiles (name/role/password) ----
//
// The household itself is a real Supabase Auth user (see above), but
// individual family members aren't - Supabase Auth has no notion of a
// password-protected sub-profile under one account. Until that gets a
// real `household_members` table + RPC (same pattern as the household
// lookups below), member profiles are kept locally, keyed by household,
// using the same placeholder hashing as before. Swapping this for a real
// table only means rewriting the functions in this section.
const MEMBERS_KEY_PREFIX = "homey-household-members-";
const ACTIVE_MEMBER_KEY_PREFIX = "homey-active-member-";

function uid() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

// Not a real cryptographic hash - placeholder scaffolding only.
function weakHash(text) {
  let h = 0;
  for (let i = 0; i < text.length; i++) {
    h = (Math.imul(31, h) + text.charCodeAt(i)) | 0;
  }
  return h.toString(36);
}

function loadMembers(householdId) {
  try {
    const raw = localStorage.getItem(MEMBERS_KEY_PREFIX + householdId);
    return raw ? JSON.parse(raw) : [];
  } catch (e) {
    return [];
  }
}

function saveMembers(householdId, members) {
  try { localStorage.setItem(MEMBERS_KEY_PREFIX + householdId, JSON.stringify(members)); } catch (e) { /* ignore */ }
}

function publicMember(m) {
  return { id: m.id, name: m.name, role: m.role };
}

/** All members of a household, without password hashes. */
export function listMembers(householdId) {
  return loadMembers(householdId).map(publicMember);
}

/**
 * Creates the household owner's own member profile if one doesn't exist
 * yet, reusing their registration name/password. Idempotent.
 */
async function ensureOwnerMember(householdId, { name, password }) {
  const members = loadMembers(householdId);
  if (members.length > 0) return publicMember(members[0]);
  const owner = { id: uid(), name, role: "Padre", passwordHash: weakHash(password) };
  saveMembers(householdId, [owner]);
  return publicMember(owner);
}

/**
 * Adds another member to the household (e.g. from the owner's "añadir
 * otro" affordance). Returns { member, error }.
 */
export async function addMember(householdId, { name, role, password }) {
  name = (name || "").trim();
  if (!name || !password) {
    return { member: null, error: "Completa el nombre y la contraseña." };
  }
  const members = loadMembers(householdId);
  const member = { id: uid(), name, role: role || "Niño", passwordHash: weakHash(password) };
  members.push(member);
  saveMembers(householdId, members);
  return { member: publicMember(member), error: null };
}

function activeMemberKey(householdId) {
  return ACTIVE_MEMBER_KEY_PREFIX + householdId;
}

function attachActiveMember(household) {
  if (!household) return household;
  let memberId = null;
  try { memberId = localStorage.getItem(activeMemberKey(household.householdId)); } catch (e) { /* ignore */ }
  if (!memberId) return household;
  const member = loadMembers(household.householdId).find(m => m.id === memberId);
  if (!member) return household;
  return { ...household, memberId: member.id, memberName: member.name, memberRole: member.role };
}

/**
 * Signs into one member's profile within the current household. Returns
 * { session, error }.
 */
export async function memberLogIn({ householdId, memberId, password }) {
  const member = loadMembers(householdId).find(m => m.id === memberId);
  if (!member || member.passwordHash !== weakHash(password)) {
    return { session: null, error: "Contraseña incorrecta." };
  }
  try { localStorage.setItem(activeMemberKey(householdId), member.id); } catch (e) { /* ignore */ }
  const session = { ...currentSession, memberId: member.id, memberName: member.name, memberRole: member.role };
  notify(session);
  return { session, error: null };
}

/** Returns to the member-select screen without leaving the household. */
export function switchMember() {
  if (!currentSession) return;
  try { localStorage.removeItem(activeMemberKey(currentSession.householdId)); } catch (e) { /* ignore */ }
  const { memberId, memberName, memberRole, ...householdOnly } = currentSession;
  notify(householdOnly);
}

function slugify(text) {
  return text
    .toLowerCase()
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

async function loadHousehold(userId) {
  const { data, error } = await supabase
    .from("households")
    .select("id, name, owner_name")
    .eq("id", userId)
    .maybeSingle();
  if (error || !data) return null;
  return { householdId: data.id, householdName: data.name, loggedInAs: data.owner_name };
}

function notify(session) {
  currentSession = session;
  listeners.forEach((cb) => cb(session));
}

// Supabase's own auth listener (below) only knows about the household;
// re-attach whichever member was last logged in for it so a page reload
// (or a token refresh) doesn't silently drop back to the member picker.
function notifyHousehold(household) {
  notify(attachActiveMember(household));
}

// Keep our session in sync with Supabase's own auth state (handles page
// reloads, token refresh, and sign-out from any tab).
//
// IMPORTANT: supabase-js holds an internal lock while this callback runs.
// Calling another supabase.* method synchronously inside it (even
// `.from(...).select()`, which needs the current session) deadlocks
// waiting for that same lock. Deferring with setTimeout(0) lets this
// callback return first and releases the lock before we touch Supabase
// again.
supabase.auth.onAuthStateChange((_event, authSession) => {
  if (!authSession) {
    notify(null);
    return;
  }
  setTimeout(async () => {
    const household = await loadHousehold(authSession.user.id);
    notifyHousehold(household);
  }, 0);
});

/** Current session, or null when nobody is signed in. */
export function getSession() {
  return currentSession;
}

/**
 * Subscribe to session changes. Calls back immediately with the current
 * session (once the initial Supabase check resolves), then again whenever
 * it changes. Returns an unsubscribe function.
 */
export function onAuthChange(callback) {
  listeners.add(callback);
  callback(currentSession);
  return () => listeners.delete(callback);
}

/**
 * Creates a brand new household plus its first (owner) user, and signs in.
 * Returns { session, error, isNewFamily }.
 */
export async function signUp({ userName, userEmail, userPassword, householdName, householdPassword }) {
  userName = (userName || "").trim();
  userEmail = (userEmail || "").trim();
  householdName = (householdName || "").trim();
  if (!userName || !userEmail || !userPassword || !householdName || !householdPassword) {
    return { session: null, error: "Completa todos los campos para continuar.", isNewFamily: false };
  }

  const { data: taken, error: checkError } = await supabase.rpc("household_name_taken", { p_name: householdName });
  if (checkError) {
    return { session: null, error: "No se pudo conectar. Intenta de nuevo.", isNewFamily: false };
  }
  if (taken) {
    return { session: null, error: "Ya existe un hogar registrado con ese nombre.", isNewFamily: false };
  }

  const authEmail = `household-${slugify(householdName)}-${Date.now().toString(36)}@members.homeyclone.app`;

  const { data: signUpData, error: signUpError } = await supabase.auth.signUp({
    email: authEmail,
    password: householdPassword,
  });
  if (signUpError || !signUpData.user) {
    return { session: null, error: "No se pudo crear el hogar. Intenta de nuevo.", isNewFamily: false };
  }

  const { error: insertError } = await supabase.from("households").insert({
    id: signUpData.user.id,
    name: householdName,
    auth_email: authEmail,
    owner_name: userName,
    owner_email: userEmail,
  });
  if (insertError) {
    return { session: null, error: "No se pudo guardar el hogar. Intenta de nuevo.", isNewFamily: false };
  }

  await ensureOwnerMember(signUpData.user.id, { name: userName, password: userPassword });

  const session = { householdId: signUpData.user.id, householdName, loggedInAs: userName };
  notify(session);
  return { session, error: null, isNewFamily: true };
}

/**
 * Signs into an existing household with its shared name + family password.
 * Returns { session, error, isNewFamily: false }.
 */
export async function logIn({ householdName, householdPassword }) {
  householdName = (householdName || "").trim();
  if (!householdName || !householdPassword) {
    return { session: null, error: "Ingresa el nombre del hogar y la contraseña.", isNewFamily: false };
  }

  const { data: authEmail, error: lookupError } = await supabase.rpc("household_email_for_login", { p_name: householdName });
  if (lookupError || !authEmail) {
    return { session: null, error: "Hogar o contraseña incorrectos.", isNewFamily: false };
  }

  const { data: signInData, error: signInError } = await supabase.auth.signInWithPassword({
    email: authEmail,
    password: householdPassword,
  });
  if (signInError || !signInData.user) {
    return { session: null, error: "Hogar o contraseña incorrectos.", isNewFamily: false };
  }

  // Deliberately not notifyHousehold(): an explicit household login should
  // always land on the member picker, even if this browser remembers a
  // previously active member for it. Reload persistence (handled in the
  // Supabase auth listener above) is the only path that skips it.
  const household = await loadHousehold(signInData.user.id);
  notify(household);
  return { session: household, error: null, isNewFamily: false };
}

/** Signs out the current session. */
export async function logOut() {
  if (currentSession) {
    try { localStorage.removeItem(activeMemberKey(currentSession.householdId)); } catch (e) { /* ignore */ }
  }
  await supabase.auth.signOut();
  notify(null);
}
