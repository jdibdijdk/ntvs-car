// Autenticação por usuário + senha sobre o Firebase Auth (e-mail/senha).
// O Auth só guarda um e-mail interno aleatório por conta; o "usuário" que a pessoa digita fica em logins/{usuario}.
// Perfil e papel (enfermagem/motorista/administração) ficam em uids/{uid} e users/{id}, escritos só pelo administrador.
import { initializeApp } from 'firebase/app';
import {
  initializeAuth, inMemoryPersistence, connectAuthEmulator, signInWithEmailAndPassword, createUserWithEmailAndPassword,
  signOut, reauthenticateWithCredential, EmailAuthProvider, updatePassword,
} from 'firebase/auth';
import { doc, getDoc, updateDoc, writeBatch, serverTimestamp } from 'firebase/firestore';
import { cleanText } from '../../server/util.js';
import { DEFAULT_SETTINGS } from '../../server/db.js';
import { data, getSettings, publicConfig, syncClock, translate } from './context.js';
import { publicUser } from './views.js';

export const LOGIN_RE = /^[a-z0-9][a-z0-9._@+-]{2,59}$/;

export function generateTempPassword() {
  const alphabet = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from(crypto.getRandomValues(new Uint8Array(10)), (b) => alphabet[b % alphabet.length]).join('');
}

/** E-mail interno e aleatório. O domínio é o do próprio projeto (authDomain), que ninguém mais controla. */
export function makeEmail(ctx) {
  const rand = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
  return `u${rand}@${ctx.config.firebase.authDomain || `${ctx.config.firebase.projectId}.firebaseapp.com`}`;
}

/** Cria uma conta no Firebase Auth SEM trocar a sessão atual (usa um segundo app em memória). Devolve o uid. */
export async function createAuthAccount(ctx, email, password) {
  if (!ctx.secondary) {
    const app = initializeApp(ctx.config.firebase, `${ctx.app.name}:secondary`);
    const auth = initializeAuth(app, { persistence: inMemoryPersistence });
    if (ctx.emulators) connectAuthEmulator(auth, ctx.emulators.auth, { disableWarnings: true });
    ctx.secondary = { app, auth };
  }
  const { auth } = ctx.secondary;
  try {
    const cred = await createUserWithEmailAndPassword(auth, email, password);
    const uid = cred.user.uid;
    await signOut(auth);
    return uid;
  } catch (e) {
    if (e?.code === 'auth/operation-not-allowed') {
      throw ctx.fail(500, 'auth_disabled', 'Ative o login por E-mail/Senha no console do Firebase (Authentication › Sign-in method).');
    }
    throw e;
  }
}

const invalid = (ctx) => ctx.fail(401, 'invalid_credentials', 'Usuário ou senha incorretos.');

/** O app já foi instalado (existe o primeiro administrador)? */
export async function setupStatus(ctx) {
  try {
    return { needed: !(await getDoc(doc(ctx.db, 'meta', 'bootstrap'))).exists() };
  } catch (e) {
    if (e?.code === 'permission-denied') {
      throw ctx.fail(500, 'rules_not_deployed', 'As regras do Firestore ainda não foram publicadas. Rode "npm run deploy:fb".');
    }
    throw translate(ctx, e);
  }
}

export async function loadProfile(ctx) {
  const u = ctx.auth.currentUser;
  if (!u) throw ctx.fail(401, 'unauthenticated', 'Entre para continuar.');
  let p = null;
  try { p = data(await getDoc(ctx.ref.uid(u.uid))); } catch (e) { if (e?.code !== 'permission-denied') throw e; }
  let user = null;
  if (p?.active) {
    try { user = data(await getDoc(ctx.ref.user(p.userId))); } catch (e) { if (e?.code !== 'permission-denied') throw e; }
  }
  if (!user || !user.active) {
    await signOut(ctx.auth).catch(() => {});
    ctx.user = null;
    throw ctx.fail(401, 'unauthenticated', 'Entre para continuar.');
  }
  ctx.user = { ...user, id: p.userId, role: p.role, auth_uid: u.uid };
  return ctx.user;
}

export async function login(ctx, body) {
  const key = cleanText(body?.login, 80).toLowerCase();
  const password = typeof body?.password === 'string' ? body.password : '';
  if (!/^[a-z0-9._@+-]{1,80}$/.test(key) || !password) throw invalid(ctx);
  let email = null;
  try { email = data(await getDoc(ctx.ref.login(key)))?.email || null; } catch (e) { throw translate(ctx, e); }
  if (!email) throw invalid(ctx);
  try {
    await signInWithEmailAndPassword(ctx.auth, email, password);
  } catch (e) {
    const c = e?.code || '';
    if (c === 'auth/invalid-credential' || c === 'auth/wrong-password' || c === 'auth/user-not-found' || c === 'auth/invalid-login-credentials' || c === 'auth/user-disabled') throw invalid(ctx);
    throw translate(ctx, e);
  }
  const user = await loadProfile(ctx);
  updateDoc(ctx.ref.user(user.id), { last_login_at: serverTimestamp() }).catch(() => {});
  await syncClock(ctx);
  return { user: publicUser(user), config: publicConfig(ctx, await getSettings(ctx, { fresh: true })) };
}

export async function logout(ctx) {
  try {
    if (ctx.user?.role === 'driver') {
      // Sair do app encerra a disponibilidade: evita ofertas para quem não está mais usando.
      await updateDoc(ctx.ref.driver(ctx.user.id), { available: false, updated_at: serverTimestamp() });
    }
  } catch { /* sai mesmo assim */ }
  await signOut(ctx.auth).catch(() => {});
  ctx.user = null;
  ctx.cache = {};
  return { ok: true };
}

export async function changePassword(ctx, body) {
  const u = ctx.auth.currentUser;
  if (!u || !ctx.user) throw ctx.fail(401, 'unauthenticated', 'Entre para continuar.');
  const current = typeof body?.current === 'string' ? body.current : '';
  const next = typeof body?.next === 'string' ? body.next : '';
  try {
    await reauthenticateWithCredential(u, EmailAuthProvider.credential(u.email, current));
  } catch (e) {
    const c = e?.code || '';
    if (c === 'auth/invalid-credential' || c === 'auth/wrong-password' || c === 'auth/invalid-login-credentials') throw ctx.fail(400, 'wrong_password', 'A senha atual está incorreta.');
    throw translate(ctx, e);
  }
  if (next.length < 8) throw ctx.fail(400, 'weak_password', 'A nova senha precisa ter ao menos 8 caracteres.');
  if (next === current) throw ctx.fail(400, 'same_password', 'Escolha uma senha diferente da atual.');
  try { await updatePassword(u, next); } catch (e) { throw translate(ctx, e); }
  await updateDoc(ctx.ref.user(ctx.user.id), { must_change_password: false });
  ctx.user.must_change_password = false;
  return { ok: true };
}

export async function updateProfile(ctx, body) {
  const phone = cleanText(body?.phone, 30);
  await updateDoc(ctx.ref.user(ctx.user.id), { phone });
  ctx.user.phone = phone;
  return { ok: true, phone };
}

/**
 * Cria o primeiro administrador. Só funciona enquanto meta/bootstrap não existe e com o "código de instalação"
 * que o dono do projeto cadastrou no console (documento config/setup, campo code). As regras conferem tudo no mesmo lote.
 */
export async function setupAdmin(ctx, body) {
  const key = cleanText(body?.login, 60).toLowerCase();
  const name = cleanText(body?.name, 80);
  const password = typeof body?.password === 'string' ? body.password : '';
  const code = typeof body?.code === 'string' ? body.code.trim() : '';
  if (!LOGIN_RE.test(key)) throw ctx.fail(400, 'invalid_login', 'Usuário inválido. Use de 3 a 60 caracteres: letras, números, ponto, hífen ou @.');
  if (name.length < 2) throw ctx.fail(400, 'invalid_name', 'Informe o nome completo.');
  if (password.length < 8) throw ctx.fail(400, 'weak_password', 'A senha precisa ter ao menos 8 caracteres.');
  if (!code) throw ctx.fail(400, 'invalid_code', 'Informe o código de instalação.');
  if (!(await setupStatus(ctx)).needed) throw ctx.fail(409, 'already_setup', 'O NTVS Car já foi configurado. Entre com seu usuário e senha.');

  const email = makeEmail(ctx);
  let cred;
  try { cred = await createUserWithEmailAndPassword(ctx.auth, email, password); } catch (e) {
    if (e?.code === 'auth/operation-not-allowed') throw ctx.fail(500, 'auth_disabled', 'Ative o login por E-mail/Senha no console do Firebase (Authentication › Sign-in method).');
    throw translate(ctx, e);
  }
  const uid = cred.user.uid;
  const batch = writeBatch(ctx.db);
  batch.set(doc(ctx.db, 'setup_claims', uid), { code });
  batch.set(doc(ctx.db, 'meta', 'bootstrap'), { uid, at: serverTimestamp() });
  batch.set(ctx.ref.uid(uid), { userId: 1, role: 'admin', active: true });
  batch.set(ctx.ref.user(1), {
    id: 1, login: key, name, role: 'admin', phone: '', vehicle_model: '', vehicle_plate: '',
    must_change_password: false, active: true, created_at: serverTimestamp(), last_login_at: serverTimestamp(), auth_uid: uid, email,
  });
  batch.set(ctx.ref.login(key), { userId: 1, email });
  batch.set(ctx.ref.counter('users'), { n: 1 });
  batch.set(ctx.ref.settings(), { ...DEFAULT_SETTINGS });
  try {
    await batch.commit();
  } catch (e) {
    await cred.user.delete().catch(() => signOut(ctx.auth).catch(() => {}));
    ctx.user = null;
    if (e?.code === 'permission-denied') throw ctx.fail(403, 'invalid_code', 'Código de instalação incorreto — ou o app já foi configurado.');
    throw translate(ctx, e);
  }
  const user = await loadProfile(ctx);
  await syncClock(ctx);
  return { user: publicUser(user), config: publicConfig(ctx, await getSettings(ctx, { fresh: true })) };
}
