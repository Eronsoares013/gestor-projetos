// Monta mobile/www/ a partir de ../frontend (inalterado) + motor, shim, boot e sql.js.
//   node build_www.mjs
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const aqui = dirname(fileURLToPath(import.meta.url));
const www = join(aqui, 'www');
const frontend = join(aqui, '..', 'frontend');
const sqljs = join(aqui, 'node_modules', 'sql.js', 'dist');

for (const f of ['sql-wasm.js', 'sql-wasm.wasm']) {
  if (!existsSync(join(sqljs, f))) throw new Error(`Falta ${f}: rode "npm i" em mobile/.`);
}

rmSync(www, { recursive: true, force: true });
mkdirSync(join(www, 'vendor'), { recursive: true });
mkdirSync(join(www, 'motor'), { recursive: true });

cpSync(frontend, www, { recursive: true });                                   // index.html, app.js, styles.css…
for (const f of ['sql-wasm.js', 'sql-wasm.wasm']) cpSync(join(sqljs, f), join(www, 'vendor', f));
for (const f of readdirSync(join(aqui, 'src', 'motor'))) cpSync(join(aqui, 'src', 'motor', f), join(www, 'motor', f));
cpSync(join(aqui, 'src', 'shim.js'), join(www, 'shim.js'));
cpSync(join(aqui, 'src', 'boot.js'), join(www, 'boot.js'));
cpSync(join(aqui, 'src', 'sync.js'), join(www, 'sync.js'));

writeFileSync(join(www, 'manifest.webmanifest'), JSON.stringify({
  name: 'Gestor de Projetos e Tarefas', short_name: 'Gestor', start_url: './index.html', scope: './',
  display: 'standalone', orientation: 'any', background_color: '#ffffff', theme_color: '#2a78d6', lang: 'pt-BR',
}, null, 2));

// ordem de carga do motor (cada arquivo registra-se em globalThis.GestorMod)
const MOTOR = ['base', 'calendario', 'cpm', 'eventos', 'banco', 'servico', 'demo', 'gestor'];
const faltando = MOTOR.filter((m) => !existsSync(join(www, 'motor', m + '.js')));
if (faltando.length) throw new Error('Arquivos do motor ausentes: ' + faltando.join(', '));

const tags = [
  '<script src="vendor/sql-wasm.js"></script>',
  ...MOTOR.map((m) => `<script src="motor/${m}.js"></script>`),
  '<script src="sync.js"></script>',
  '<script src="shim.js"></script>',
  '<script src="boot.js"></script>',
].join('\n');

// só depois de GestorPronto o app.js é carregado
const loader = `<script>
(function () {
  function falhou(e) {
    console.error(e);
    var p = document.createElement('pre');
    p.style.cssText = 'margin:16px;padding:12px;border:1px solid #c33;color:#c33;white-space:pre-wrap';
    p.textContent = 'Falha ao iniciar o motor local: ' + (e && e.message || e);
    document.body.insertBefore(p, document.body.firstChild);
  }
  Promise.resolve(window.GestorPronto).then(function () {
    var s = document.createElement('script');
    s.src = 'app.js';
    s.onerror = function () { falhou(new Error('não foi possível carregar app.js')); };
    document.body.appendChild(s);
  }).catch(falhou);
})();
</script>`;

let html = readFileSync(join(frontend, 'index.html'), 'utf8');
html = html.replace(/[ \t]*<script\b[^>]*\bsrc=["'][^"']*app\.js(?:\?[^"']*)?["'][^>]*>\s*<\/script>[ \t]*\r?\n?/gi, '');   // remove a tag original
if (!/<link[^>]+rel=["']manifest["']/i.test(html)) {
  html = /<\/head>/i.test(html) ? html.replace(/<\/head>/i, '<link rel="manifest" href="manifest.webmanifest">\n</head>')
    : '<link rel="manifest" href="manifest.webmanifest">\n' + html;
}
const bloco = tags + '\n' + loader + '\n';
html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, () => bloco + '</body>') : html + '\n' + bloco;
writeFileSync(join(www, 'index.html'), html);

console.log('www/ pronto:', readdirSync(www).join(', '));
