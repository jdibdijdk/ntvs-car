// Geolocalização do navegador + Wake Lock (mantém a tela ligada enquanto o motorista está disponível).
export const geoSupported = 'geolocation' in navigator;

export async function permissionState() {
  if (!geoSupported) return 'unsupported';
  try {
    const s = await navigator.permissions.query({ name: 'geolocation' });
    return s.state; // granted | denied | prompt
  } catch { return 'unknown'; } // Safari antigo: só saberemos ao pedir
}

const norm = (p) => ({
  lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy,
  heading: Number.isFinite(p.coords.heading) ? p.coords.heading : null,
  speed: Number.isFinite(p.coords.speed) ? p.coords.speed : null, at: p.timestamp,
});

export function geoErrorMessage(err) {
  if (!err) return 'Não foi possível obter sua localização.';
  if (err.code === 1) return 'A permissão de localização foi negada. Ative-a nos ajustes do navegador ou do aparelho para continuar.';
  if (err.code === 2) return 'Sinal de GPS indisponível. Vá para um local aberto e tente de novo.';
  if (err.code === 3) return 'A localização demorou demais. Tente novamente.';
  return 'Não foi possível obter sua localização.';
}

export function getPosition({ high = true, timeout = 15000, maximumAge = 0 } = {}) {
  return new Promise((resolve, reject) => {
    if (!geoSupported) return reject(Object.assign(new Error('unsupported'), { code: 0 }));
    navigator.geolocation.getCurrentPosition((p) => resolve(norm(p)), reject, { enableHighAccuracy: high, timeout, maximumAge });
  });
}

export function watchPosition(onPos, onErr, { high = true } = {}) {
  if (!geoSupported) return () => {};
  const id = navigator.geolocation.watchPosition((p) => onPos(norm(p)), (e) => onErr?.(e), { enableHighAccuracy: high, maximumAge: 5000, timeout: 20000 });
  return () => navigator.geolocation.clearWatch(id);
}

let lock = null, wantLock = false;
export async function keepAwake(on) {
  wantLock = on;
  if (!('wakeLock' in navigator)) return false;
  try {
    if (on && !lock) {
      lock = await navigator.wakeLock.request('screen');
      lock.addEventListener('release', () => { lock = null; });
    } else if (!on && lock) { await lock.release(); lock = null; }
    return !!lock;
  } catch { return false; }
}
// O sistema libera o wake lock ao esconder a página; pedimos de novo quando ela volta.
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && wantLock && !lock) keepAwake(true); });
