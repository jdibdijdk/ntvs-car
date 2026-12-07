// Roda os testes do backend Firebase contra os emuladores (Firestore + Auth). Precisa de Java 21+ instalado.
// Cada arquivo de teste sobe um emulador NOVO: os testes zeram o estado e um emulador "sujo" por clientes encerrados à
// força pode devolver falhas espúrias (CANCELLED) na primeira gravação seguinte.
//   npm run test:firebase                 # todos
//   npm run test:firebase -- rules        # só os arquivos cujo nome contém "rules"
import { readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const filter = process.argv[2] || '';
const files = readdirSync(join(root, 'test', 'firebase')).filter((f) => f.endsWith('.test.mjs') && f.includes(filter)).sort();
if (!files.length) { console.error('Nenhum teste encontrado.'); process.exit(1); }

let failed = 0;
for (const f of files) {
  console.log(`\n▶ ${f}`);
  const inner = `node --disable-warning=ExperimentalWarning --test --test-force-exit test/firebase/${f}`;
  const r = spawnSync('npx', ['firebase', 'emulators:exec', '--only', 'firestore,auth', '--project', 'demo-ntvs-car', inner], { cwd: root, stdio: 'inherit' });
  if (r.status !== 0) failed++;
}
console.log(failed ? `\n${failed} arquivo(s) com falhas.` : '\nTodos os testes do Firebase passaram.');
process.exit(failed ? 1 : 0);
