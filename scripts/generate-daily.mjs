import fs from 'node:fs/promises';

const API_KEY = process.env.GEMINI_API_KEY;
const cycleKey = process.env.CYCLE_KEY || new Date().toISOString().slice(0, 10);

const COUNTS = { cielo: 7, abismo: 7, pasado: 7, futuro: 7 };
const MIN_ANSWERS_PER_Q = 8;
const MAX_ANSWERS_PER_Q = 16;

const TIER_BY_PTS = {
  100: { id: 'perfect', label: 'Hay que cerrar el estadio' },
  80: { id: 'excellent', label: 'Pura crema' },
  60: { id: 'good', label: 'Messirve' },
  30: { id: 'regular', label: 'Toca y vete cacahuete' },
  10: { id: 'weak', label: 'Borra la cuenta' },
  0: { id: 'none', label: 'Sin puntos' }
};

const normalize = (s) =>
  (s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

function scoreAnswersFutecaScale(modeId, answers) {
  if (modeId === 'cielo') {
    const maxP = Math.max(...answers.map((a) => a.pop_pct), 1);
    return answers.map((ans) => {
      const ratio = ans.pop_pct / maxP;
      const pts = ratio >= 0.9 ? 100 : ratio >= 0.7 ? 80 : ratio >= 0.45 ? 60 : ratio >= 0.2 ? 30 : 10;
      const tier = TIER_BY_PTS[pts];
      return { ...ans, pts, tier: tier.id, tierLabel: tier.label };
    });
  }

  if (modeId === 'abismo') {
    const minP = Math.max(0.1, Math.min(...answers.map((a) => a.pop_pct)));
    return answers.map((ans) => {
      const p = Math.max(0.1, ans.pop_pct);
      const pts = p <= minP * 1.25 ? 100 : p <= 3 ? 80 : p <= 8 ? 60 : p <= 18 ? 30 : 10;
      const tier = TIER_BY_PTS[pts];
      return { ...ans, pts, tier: tier.id, tierLabel: tier.label };
    });
  }

  const years = answers.map((a) => a.year).filter((y) => typeof y === 'number' && !Number.isNaN(y));
  const minY = Math.min(...years);
  const maxY = Math.max(...years);
  const span = Math.max(1, maxY - minY);

  return answers.map((ans) => {
    const y = typeof ans.year === 'number' ? ans.year : minY;
    const norm = modeId === 'pasado' ? (maxY - y) / span : (y - minY) / span;
    const pts = norm >= 0.9 ? 100 : norm >= 0.7 ? 80 : norm >= 0.45 ? 60 : norm >= 0.2 ? 30 : 10;
    const tier = TIER_BY_PTS[pts];
    return { ...ans, pts, tier: tier.id, tierLabel: tier.label };
  });
}

function validateAndScore(parsed) {
  const seenIds = new Set();
  const outModes = {};

  for (const modeId of ['cielo', 'abismo', 'pasado', 'futuro']) {
    const list = parsed?.modes?.[modeId];
    if (!Array.isArray(list) || list.length !== COUNTS[modeId]) {
      throw new Error(`Modo ${modeId}: se esperaban ${COUNTS[modeId]} preguntas, llegaron ${list?.length ?? 0}.`);
    }

    outModes[modeId] = list.map((q) => {
      if (!q.id || seenIds.has(q.id)) throw new Error(`ID duplicado o vacío: ${q.id}`);
      seenIds.add(q.id);

      if (!Array.isArray(q.answers) || q.answers.length < MIN_ANSWERS_PER_Q || q.answers.length > MAX_ANSWERS_PER_Q) {
        throw new Error(`Pregunta ${q.id}: cantidad de respuestas fuera de rango (${q.answers?.length}).`);
      }

      const seenNorm = new Set();
      const cleanAnswers = q.answers.map((ans) => {
        const key = normalize(ans.c);
        if (!key || seenNorm.has(key)) throw new Error(`Pregunta ${q.id}: respuesta duplicada o vacía (${ans.c}).`);
        seenNorm.add(key);

        if ((modeId === 'pasado' || modeId === 'futuro') && typeof ans.year !== 'number') {
          throw new Error(`Pregunta ${q.id} (${modeId}): falta year numérico en ${ans.c}.`);
        }

        const aliases = Array.from(new Set([key, ...(ans.a || []).map(normalize).filter(Boolean)]));
        return {
          c: ans.c.trim(),
          a: aliases,
          pop_pct: Math.max(0.1, Math.min(100, Number(ans.pop_pct) || 1)),
          year: ans.year,
          note: (ans.note || '').trim()
        };
      });

      return {
        id: q.id.trim(),
        kicker: q.kicker.trim(),
        prompt: q.prompt.trim(),
        answers: scoreAnswersFutecaScale(modeId, cleanAnswers)
      };
    });
  }

  return { cycleKey, modes: outModes };
}

const prompt = `
Genera el paquete diario de preguntas cerradas de fútbol para Futeca (ciclo ${cycleKey}).
Cantidades obligatorias:
- cielo: ${COUNTS.cielo} preguntas (más pts = respuesta más popular).
- abismo: ${COUNTS.abismo} preguntas (más pts = respuesta válida más rara).
- pasado: ${COUNTS.pasado} preguntas (más pts = año más antiguo; incluir "year").
- futuro: ${COUNTS.futuro} preguntas (más pts = año más reciente; incluir "year").

Cada pregunta debe tener entre ${MIN_ANSWERS_PER_Q} y ${MAX_ANSWERS_PER_Q} respuestas reales y sin duplicados.
Devuelve SOLO JSON válido con { "cycleKey": "${cycleKey}", "modes": { "cielo": [], "abismo": [], "pasado": [], "futuro": [] } }.
`;

async function generate() {
  if (!API_KEY) throw new Error('Falta GEMINI_API_KEY en el entorno.');

  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(API_KEY)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json' }
    })
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Error Gemini API: ${res.status} - ${errText}`);
  }
  const data = await res.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  const validated = validateAndScore(JSON.parse(rawText));

  await fs.mkdir('data', { recursive: true });
  await fs.writeFile('data/daily-latest.json', JSON.stringify(validated, null, 2), 'utf8');
  console.log('Generado y validado data/daily-latest.json para', cycleKey);
}

generate().catch((err) => {
  console.error(err);
  process.exit(1);
});
