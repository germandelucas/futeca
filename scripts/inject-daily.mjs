import fs from 'node:fs/promises';

const htmlPath = 'index.html';
const dailyPath = 'data/daily-latest.json';

const startMarker = '/*__FUTECA_DAILY_START__*/';
const endMarker = '/*__FUTECA_DAILY_END__*/';

const [html, dailyRaw] = await Promise.all([
  fs.readFile(htmlPath, 'utf8'),
  fs.readFile(dailyPath, 'utf8'),
]);

const daily = JSON.parse(dailyRaw);
const modes = daily?.modes || {};

const i1 = html.indexOf(startMarker);
const i2 = html.indexOf(endMarker);
if (i1 === -1 || i2 === -1 || i2 <= i1) {
  throw new Error('No se encontraron las marcas en index.html');
}

const replacement = [
  startMarker,
  `const MODE_QUESTION_BANKS = ${JSON.stringify(modes, null, 2)};`,
  `const EXTRA_MODE_QUESTION_BANKS = { cielo: [], abismo: [], pasado: [], futuro: [] };`,
  endMarker,
].join('\n');

const updated = html.slice(0, i1) + replacement + html.slice(i2 + endMarker.length);
await fs.writeFile(htmlPath, updated, 'utf8');
console.log('Inyectado data/daily-latest.json en index.html');
