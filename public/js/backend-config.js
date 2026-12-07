// Qual "backend" o app usa. Aqui o padrão: o servidor próprio (Node ou Cloudflare), pela API /api.
// O build do Firebase (npm run build:fb) gera este arquivo com BACKEND = 'firebase' e a configuração do projeto.
export const BACKEND = 'rest';
export const FIREBASE = null;
