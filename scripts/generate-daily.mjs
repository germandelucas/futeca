import fs from 'node:fs/promises';

const API_KEY = process.env.GEMINI_API_KEY;
const cycleKey = process.env.CYCLE_KEY || new Date().toISOString().slice(0, 10);

const COUNTS = { cielo: 7, abismo: 7, pasado: 7, futuro: 7 };
const MIN_ANSWERS_PER_Q = 12;
const MAX_ANSWERS_PER_Q = 30;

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

async function readJsonSafe(filePath, fallback) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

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
  const minY = years.length ? Math.min(...years) : 2000;
  const maxY = years.length ? Math.max(...years) : 2025;
  const span = Math.max(1, maxY - minY);

  return answers.map((ans) => {
    const y = typeof ans.year === 'number' && !Number.isNaN(ans.year) ? ans.year : minY;
    const norm = modeId === 'pasado' ? (maxY - y) / span : (y - minY) / span;
    const pts = norm >= 0.9 ? 100 : norm >= 0.7 ? 80 : norm >= 0.45 ? 60 : norm >= 0.2 ? 30 : 10;
    const tier = TIER_BY_PTS[pts];
    return { ...ans, pts, tier: tier.id, tierLabel: tier.label };
  });
}

function validateAndScore(parsed, bannedSet, historyPromptsSet) {
  const seenIds = new Set();
  const seenPrompts = new Set();
  const outModes = {};
  const collectedIds = [];
  const collectedPrompts = [];

  for (const modeId of ['cielo', 'abismo', 'pasado', 'futuro']) {
    const list = parsed?.modes?.[modeId];
    if (!Array.isArray(list) || list.length !== COUNTS[modeId]) {
      throw new Error(`Modo ${modeId}: se esperaban ${COUNTS[modeId]} preguntas, llegaron ${list?.length ?? 0}.`);
    }

    outModes[modeId] = list.map((q, idx) => {
      const rawId = (q?.id || `${modeId}_${idx + 1}`).toString().trim();
      const qId = seenIds.has(rawId) ? `${rawId}_${idx + 1}` : rawId;
      seenIds.add(qId);

      const promptText = (q?.prompt || q?.question || q?.title || '').toString().trim();
      const normPrompt = normalize(promptText);
      if (!normPrompt) throw new Error(`Pregunta ${qId}: enunciado vacío.`);
      if (seenPrompts.has(normPrompt)) throw new Error(`Pregunta ${qId}: enunciado repetido en el mismo lote.`);
      if (bannedSet.has(normPrompt)) throw new Error(`Pregunta ${qId}: coincide con data/banned-prompts.json.`);
      const rawAnswers = Array.isArray(q?.answers) ? q.answers : [];
      const seenNorm = new Set();
      const cleanAnswers = [];

      for (const ans of rawAnswers) {
        const candidateName = ans?.c ?? ans?.name ?? ans?.answer ?? ans?.label ?? '';
        const key = normalize(candidateName);
        if (!key || seenNorm.has(key)) continue;
        seenNorm.add(key);

        let yearVal = typeof ans?.year === 'number' ? ans.year : Number(ans?.year);
        if (modeId === 'pasado' || modeId === 'futuro') {
          if (!Number.isFinite(yearVal)) yearVal = 2000;
        } else {
          yearVal = undefined;
        }

        const rawAliases = Array.isArray(ans?.a) ? ans.a : Array.isArray(ans?.aliases) ? ans.aliases : [];
        const aliases = Array.from(new Set([key, ...rawAliases.map(normalize).filter(Boolean)]));
        const rawPop = Number(ans?.pop_pct ?? ans?.popularity ?? 10);

        cleanAnswers.push({
          c: String(candidateName).trim(),
          a: aliases,
          pop_pct: Math.max(0.1, Math.min(100, Number.isFinite(rawPop) ? rawPop : 10)),
          ...(yearVal !== undefined ? { year: Math.round(yearVal) } : {}),
          note: (ans?.note || '').toString().trim()
        });
      }

      if (cleanAnswers.length < MIN_ANSWERS_PER_Q) {
        throw new Error(`Pregunta ${qId}: solo quedaron ${cleanAnswers.length} respuestas válidas (mínimo ${MIN_ANSWERS_PER_Q}).`);
      }

      const trimmedAnswers = cleanAnswers.slice(0, MAX_ANSWERS_PER_Q);
      collectedIds.push(qId);
      collectedPrompts.push(normPrompt);

      return {
        id: qId,
        kicker: (q?.kicker || `${modeId.toUpperCase()}-${idx + 1}`).toString().trim(),
        prompt: promptText,
        answers: scoreAnswersFutecaScale(modeId, trimmedAnswers)
      };
    });
  }

  return {
    payload: { cycleKey, modes: outModes },
    collectedIds,
    collectedPrompts
  };
}

async function generate() {
  if (!API_KEY) throw new Error('Falta GEMINI_API_KEY en el entorno.');

  const bannedRaw = await readJsonSafe('data/banned-prompts.json', []);
  const bannedList = Array.isArray(bannedRaw) ? bannedRaw.map(normalize).filter(Boolean) : [];
  const bannedSet = new Set(bannedList);

  const history = await readJsonSafe('data/history.json', { ids: [], prompts: [] });
  const historyPrompts = Array.isArray(history?.prompts) ? history.prompts.map(normalize).filter(Boolean) : [];
  const historyPromptsSet = new Set(historyPrompts);

  const blockedSample = Array.from(new Set([...bannedList, ...historyPrompts])).slice(0, 80);

    const targetMax = Math.min(MAX_ANSWERS_PER_Q, 30);
  const prompt = `
Genera el paquete diario de preguntas cerradas de fútbol para Futeca (ciclo ${cycleKey}).
Cantidades obligatorias:
- cielo: ${COUNTS.cielo} preguntas (más pts = respuesta más popular).
- abismo: ${COUNTS.abismo} preguntas (más pts = respuesta válida más rara).
- pasado: ${COUNTS.pasado} preguntas (más pts = año más antiguo; incluir "year" numérico).
- futuro: ${COUNTS.futuro} preguntas (más pts = año más reciente; incluir "year" numérico).

Reglas estrictas:
- Incluye la MAYOR cantidad posible de respuestas válidas reales y verificables para cada pregunta, hasta un máximo de ${targetMax} (mínimo duro ${MIN_ANSWERS_PER_Q}, sin inventar ni rellenar si el universo real es menor).
- Si la pregunta tiene un límite natural menor (por ejemplo, 5 o 12 respuestas reales), devuelve SOLO las reales y no te bloquees por no llegar a ${targetMax}.
- No te quedes solo con las 3 o 4 más obvias: cubre todo el espectro de "pop_pct" (en cielo y abismo) o de "year" (en pasado y futuro) para que existan respuestas en los cinco tramos (100, 80, 60, 30 y 10) siempre que haya suficientes candidatos reales.
- Cada respuesta DEBE llevar "c" (nombre canónico), "a" (array de alias), "pop_pct" (número 0.1-100), "note" (texto breve) y en pasado/futuro "year" (año entero).
- NO repitas ni parafrasees ninguno de estos enunciados prohibidos/recientes:
${blockedSample.length ? blockedSample.map((p) => `- ${p}`).join('\n') : '- (ninguno)'}

Devuelve SOLO JSON válido con esta forma exacta:
{
  "cycleKey": "${cycleKey}",
  "modes": {
    "cielo": [
      {
        "id": "cielo_1",
        "kicker": "ASC-01",
        "prompt": "Enunciado",
        "answers": [{ "c": "Nombre", "a": ["nombre"], "pop_pct": 90, "note": "Dato" }]
      }
    ],
    "abismo": [],
    "pasado": [],
    "futuro": []
  }
}
`;

`;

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
  const { payload, collectedIds, collectedPrompts } = validateAndScore(
    JSON.parse(rawText),
    bannedSet,
    historyPromptsSet
  );

  await fs.mkdir('data', { recursive: true });
  await fs.writeFile('data/daily-latest.json', JSON.stringify(payload, null, 2), 'utf8');

  const nextHistory = {
    ids: Array.from(new Set([...(history.ids || []), ...collectedIds])).slice(-400),
    prompts: Array.from(new Set([...historyPrompts, ...collectedPrompts])).slice(-400)
  };
  await fs.writeFile('data/history.json', JSON.stringify(nextHistory, null, 2), 'utf8');

  console.log('Generado y validado data/daily-latest.json para', cycleKey);
}

generate().catch((err) => {
  console.error(err);
  process.exit(1);
});
