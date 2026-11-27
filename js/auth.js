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
// password-protected sub-profile under one account. Member profiles live
// in the `household_members` table (RLS-scoped to household_id =
// auth.uid()), so every device signed into the same household sees the
// same members instead of each browser keeping its own local copy.
const ACTIVE_MEMBER_KEY_PREFIX = "homey-active-member-";

// Not a real cryptographic hash - placeholder scaffolding only.
function weakHash(text) {
  let h = 0;
  for (let i = 0; i < text.length; i++) {
    h = (Math.imul(31, h) + text.charCodeAt(i)) | 0;
  }
  return h.toString(36);
}

function publicMember(m) {
  return { id: m.id, name: m.name, role: m.role };
}

async function loadMembers(householdId) {
  const { data, error } = await supabase
    .from("household_members")
    .select("id, name, role, password_hash")
    .eq("household_id", householdId)
    .order("created_at", { ascending: true });
  if (error || !data) return [];
  return data.map(m => ({ id: m.id, name: m.name, role: m.role, passwordHash: m.password_hash }));
}

/** All members of a household, without password hashes. */
export async function listMembers(householdId) {
  return (await loadMembers(householdId)).map(publicMember);
}

/**
 * Creates the household owner's own member profile if one doesn't exist
 * yet, reusing their registration name/password. Idempotent.
 */
async function ensureOwnerMember(householdId, { name, password }) {
  const members = await loadMembers(householdId);
  if (members.length > 0) return publicMember(members[0]);
  const { data, error } = await supabase
    .from("household_members")
    .insert({ household_id: householdId, name, role: "Padre", password_hash: weakHash(password) })
    .select("id, name, role")
    .single();
  if (error || !data) return null;
  return publicMember(data);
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
  const { data, error } = await supabase
    .from("household_members")
    .insert({ household_id: householdId, name, role: role || "Niño", password_hash: weakHash(password) })
    .select("id, name, role")
    .single();
  if (error || !data) {
    return { member: null, error: "No se pudo añadir el miembro. Intenta de nuevo." };
  }
  return { member: publicMember(data), error: null };
}

function activeMemberKey(householdId) {
  return ACTIVE_MEMBER_KEY_PREFIX + householdId;
}

async function attachActiveMember(household) {
  if (!household) return household;
  let memberId = null;
  try { memberId = localStorage.getItem(activeMemberKey(household.householdId)); } catch (e) { /* ignore */ }
  if (!memberId) return household;
  const member = (await loadMembers(household.householdId)).find(m => m.id === memberId);
  if (!member) return household;
  return { ...household, memberId: member.id, memberName: member.name, memberRole: member.role };
}

/**
 * Signs into one member's profile within the current household. Returns
 * { session, error }.
 */
export async function memberLogIn({ householdId, memberId, password }) {
  const member = (await loadMembers(householdId)).find(m => m.id === memberId);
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
async function notifyHousehold(household) {
  notify(await attachActiveMember(household));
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

/** Renames the household (Ajustes > Cambiar nombre). Returns { error }. */
export async function renameHousehold(householdId, newName) {
  newName = (newName || "").trim();
  if (!newName) return { error: "Ingresa un nombre." };
  const { error } = await supabase.from("households").update({ name: newName }).eq("id", householdId);
  if (error) return { error: "No se pudo cambiar el nombre. Intenta de nuevo." };
  if (currentSession) notify({ ...currentSession, householdName: newName });
  return { error: null };
}

/** Changes the household's shared family password (Ajustes > Contraseña). */
export async function changeHouseholdPassword(newPassword) {
  if (!newPassword) return { error: "Ingresa una contraseña." };
  const { error } = await supabase.auth.updateUser({ password: newPassword });
  if (error) return { error: "No se pudo cambiar la contraseña. Intenta de nuevo." };
  return { error: null };
}

/** Renames a member's own profile (Ajustes > Editar mis datos). */
export async function renameMember(memberId, newName) {
  newName = (newName || "").trim();
  if (!newName) return { error: "Ingresa un nombre." };
  const { error } = await supabase.from("household_members").update({ name: newName }).eq("id", memberId);
  if (error) return { error: "No se pudo cambiar el nombre. Intenta de nuevo." };
  if (currentSession && currentSession.memberId === memberId) notify({ ...currentSession, memberName: newName });
  return { error: null };
}

/** Changes a member's own login password (Ajustes > Contraseña del usuario). */
export async function changeMemberPassword(memberId, newPassword) {
  if (!newPassword) return { error: "Ingresa una contraseña." };
  const { error } = await supabase.from("household_members").update({ password_hash: weakHash(newPassword) }).eq("id", memberId);
  if (error) return { error: "No se pudo cambiar la contraseña. Intenta de nuevo." };
  return { error: null };
}
