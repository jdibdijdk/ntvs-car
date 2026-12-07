export class ApiError extends Error {
  constructor(status, code, message, data) { super(message); this.status = status; this.code = code; this.data = data; }
}
let unauthorizedHandler = () => {};
export const onUnauthorized = (fn) => { unauthorizedHandler = fn; };

// Transporte alternativo: no modo Firebase não há servidor próprio, então as chamadas vão para um "backend" que roda
// no próprio navegador e responde com os mesmos JSON (ver firebase/client/router.js).
let transport = null, downloader = null;
export const setTransport = (request, download) => { transport = request; downloader = download; };

async function request(method, path, body, { signal } = {}) {
  if (transport) {
    try { return await transport(method, path, body); } catch (e) {
      if (e?.status === 401 && path !== '/auth/login') unauthorizedHandler(e);
      throw e;
    }
  }
  let res;
  try {
    res = await fetch(`/api${path}`, {
      method, signal, credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'ntvs' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new ApiError(0, 'network', 'Sem conexão com o servidor. Verifique sua internet e tente de novo.');
  }
  let data = null;
  if ((res.headers.get('content-type') || '').includes('json')) data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new ApiError(res.status, data?.error || 'error', data?.message || 'Algo deu errado. Tente novamente.', data);
    if (res.status === 401 && path !== '/auth/login') unauthorizedHandler(err);
    throw err;
  }
  return data;
}
/** Baixa um arquivo gerado pela API (relatório CSV): devolve { blob, filename }. */
async function download(path) {
  if (downloader) return downloader(path);
  let res;
  try { res = await fetch(`/api${path}`, { credentials: 'same-origin', headers: { 'X-Requested-With': 'ntvs' } }); } catch {
    throw new ApiError(0, 'network', 'Sem conexão com o servidor. Verifique sua internet e tente de novo.');
  }
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    if (res.status === 401) unauthorizedHandler(new ApiError(401, 'unauthenticated', 'Entre para continuar.'));
    throw new ApiError(res.status, data?.error || 'error', data?.message || 'Algo deu errado. Tente novamente.', data);
  }
  const name = /filename="?([^";]+)"?/i.exec(res.headers.get('content-disposition') || '')?.[1];
  return { blob: await res.blob(), filename: name || 'corridas.csv' };
}
export const api = {
  download,
  get: (p, o) => request('GET', p, undefined, o),
  post: (p, b = {}, o) => request('POST', p, b, o),
  put: (p, b = {}, o) => request('PUT', p, b, o),
  patch: (p, b = {}, o) => request('PATCH', p, b, o),
};
