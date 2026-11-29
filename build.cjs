// Publica somente os arquivos do navegador; fontes do backend e testes ficam fora do site.
const fs = require('node:fs');
const path = require('node:path');
const { zipSync } = require('fflate');
const { categories, items } = require('./central-materials.js');

const output = path.join(__dirname, 'dist');
fs.mkdirSync(output, { recursive: true });
for (const name of ['index.html', 'layout.css', 'pilot-guides.js', 'github-library.js', 'central-materials.js']) {
  fs.copyFileSync(path.join(__dirname, name), path.join(output, name));
}
fs.cpSync(path.join(__dirname, 'assets'), path.join(output, 'assets'), { recursive: true });

const categoryNames = new Map(categories);
const folders = Object.fromEntries(categories.map(([, name]) => [name, {}]));
for (const [categoryId, , slug] of items) {
  const category = categoryNames.get(categoryId);
  if (!category) throw new Error('Categoria desconhecida para o material: ' + slug);
  const filename = slug + '.html';
  if (Object.hasOwn(folders[category], filename)) throw new Error('Material duplicado no ZIP: ' + filename);
  folders[category][filename] = fs.readFileSync(path.join(output, 'assets', 'materiais', filename));
}
const archive = zipSync(folders, { mtime: new Date(1980, 0, 1) });
fs.writeFileSync(path.join(output, 'materiais-de-ia.zip'), archive);
