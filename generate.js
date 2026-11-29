// ── Kinda CM Agent — Fase 2: Score + Generación de Copy ─────────────────
// Lee el backlog de ideas, elige la de mayor potencial sin repetir temas
// recientes, y genera el copy completo del carrusel ganador.
// Output: data/carousel_latest.json
//
// Uso: node generate.js

'use strict';
const fs      = require('fs');
const path    = require('path');
const https   = require('https');
const config  = require('./config');
const backlog = require('./backlog');
const { withRetry } = require('./retry');
const insights = require('./insights');

// ── HTTP helper ───────────────────────────────────────────────────────────

function httpPost(url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const opts = {
      hostname: parsed.hostname,
      path:     parsed.pathname + (parsed.search || ''),
      method:   'POST',
      timeout:  30000,
      headers:  {
        'User-Agent':     'KindaCMAgent/1.0',
        'Content-Type':   'application/json',
        'Content-Length': Buffer.byteLength(body),
        ...headers,
      },
    };
    const req = https.request(opts, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });
    req.write(body);
    req.end();
  });
}

async function callGemini(prompt) {
  return withRetry(async () => {
    const model = 'gemini-2.5-flash-lite';
    const url   = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${config.geminiApiKey}`;

    const body = JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json', temperature: 0.7, maxOutputTokens: 8192 },
    });

    const raw  = await httpPost(url, body);
    const data = JSON.parse(raw);
    if (data.error) throw new Error(`Gemini error: ${data.error.message}`);

    const text = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
    return text.replace(/^```json\s*/i, '').replace(/\s*```$/, '').trim();
  // retries/baseDelayMs subidos de los defaults (3 / 2000ms): "high demand" de
  // Gemini se vio en producción durar más que los ~8s totales que daba el default,
  // tumbando el ciclo del día entero por una idea que en realidad era buena
  // (ver commit del 2026-09-14: descartó la idea top-score del día por esto).
  }, { label: 'Gemini (generate)', retries: 5, baseDelayMs: 3000 });
}

// Parsea JSON de Gemini tolerando caracteres de control sin escapar dentro de strings
function safeJsonParse(raw) {
  try {
    return JSON.parse(raw);
  } catch (_) {
    // Escapar caracteres de control que estén dentro de strings JSON
    let inString = false, escaped = false, result = '';
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (escaped)           { result += ch; escaped = false; continue; }
      if (ch === '\\' && inString) { escaped = true; result += ch; continue; }
      if (ch === '"')        { inString = !inString; result += ch; continue; }
      if (inString) {
        if      (ch === '\n') { result += '\\n'; continue; }
        else if (ch === '\r') { result += '\\r'; continue; }
        else if (ch === '\t') { result += '\\t'; continue; }
        else if (ch.charCodeAt(0) < 32) { continue; } // descartar resto de control chars
      }
      result += ch;
    }
    return JSON.parse(result);
  }
}

// ── Fase 2a: Selección del ganador ───────────────────────────────────────
// Las ideas ya vienen puntuadas desde research.js (score.js).
// Solo ordenamos por score y aplicamos las reglas de ratio.

// Experimento de priorización por fuente: se prioriza contenido de TikTok viral
// para ver cómo rinde frente al resto. Cada post guarda `origen_idea` en el
// histórico (ver history.js) y `node insights.js` lo compara contra los demás
// orígenes. Vence solo en `hasta`: después vuelve al orden por score.
// Historial: 1ª ronda 2026-10-10 → 10-24, cortada de hecho el 10-14 porque el
// token de Meta expiró y el bot no publicó hasta el 2026-11-29 (solo salieron 2
// posts de TikTok, sin datos para comparar). 2ª ronda reprogramada el
// 2026-11-29 a pedido de Mirko: 2026-11-30 → 12-14.
const EXPERIMENTO_PRIORIDAD = {
  fuente:   'tiktok_viral',
  minScore: 8,            // piso de calidad: no se prioriza basura por ser viral
  desde:    '2026-11-30',
  hasta:    '2026-12-14',
};

function experimentoActivo(hoy = new Date().toISOString().slice(0, 10)) {
  const e = EXPERIMENTO_PRIORIDAD;
  return hoy >= e.desde && hoy <= e.hasta ? e : null;
}

function selectWinner(pending) {
  // Las ideas promocionales (tema = promocionar Kinda Club) solo tienen sentido
  // en días de CTA directo. En un día de CTA blando el carrusel no puede vender,
  // y un post cuyo tema entero ES Kinda Club sin poder llamar a la acción queda
  // descolgado. getDailyCtaMode es una declaración de función (hoisted), así que
  // se puede llamar aunque esté definida más abajo.
  let candidatas = pending;
  if (getDailyCtaMode() !== 'directo') {
    const sinPromo = pending.filter(i => !i.is_promotional);
    if (sinPromo.length >= 3) {
      const excluidas = pending.length - sinPromo.length;
      if (excluidas > 0) {
        console.log(`[generate] ${excluidas} idea(s) promocional(es) excluida(s) — hoy el CTA es blando`);
      }
      candidatas = sinPromo;
    }
  }

  // Ordenar por score_total desc; ideas sin score van al final (score 0)
  let sorted = [...candidatas].sort((a, b) => (b.score_total || 0) - (a.score_total || 0));

  // EXPERIMENTO (ver EXPERIMENTO_PRIORIDAD): las ideas de la fuente priorizada
  // con score suficiente van primero, ordenadas por score entre ellas. El resto
  // del orden no cambia, así que si no quedan ideas priorizadas elegibles el
  // comportamiento es el de siempre.
  const exp = experimentoActivo();
  if (exp) {
    const prioritarias = sorted.filter(i => i.source === exp.fuente && (i.score_total || 0) >= exp.minScore);
    if (prioritarias.length > 0) {
      const resto = sorted.filter(i => !prioritarias.includes(i));
      sorted = [...prioritarias, ...resto];
      console.log(`[generate] 🧪 Experimento "${exp.fuente}" activo hasta ${exp.hasta}: ${prioritarias.length} idea(s) priorizada(s) (score >= ${exp.minScore})`);
    } else {
      console.log(`[generate] 🧪 Experimento "${exp.fuente}" activo pero sin ideas elegibles hoy — orden normal`);
    }
  }

  // Ratio 80/20: si los últimos 5 publicados no tienen ningún "profesional", forzar uno
  //
  // BUG (encontrado en revisión del 27-08-2026): bl.ideas mantiene el orden de
  // DESCUBRIMIENTO (cuándo se agregó al backlog), no el de publicación. Un
  // .slice(-5) sin ordenar por fecha real tomaba ideas descubiertas hace
  // semanas y publicadas fuera de orden — el sistema creía haber cumplido la
  // cuota de "profesional" cuando en realidad los últimos 5 posts REALES no
  // tenían ninguno. Resultado: 7 de los últimos 8 posts fueron para artistas.
  const bl        = backlog.load();
  const published = bl.ideas
    .filter(i => i.status === 'published')
    .sort((a, b) => (a.published_at || '').localeCompare(b.published_at || ''));
  const lastFive  = published.slice(-5);
  const profCount = lastFive.filter(i => i.audience_type === 'profesional').length;
  const needProf  = profCount === 0 && lastFive.length >= 4;

  let winner;
  if (needProf) {
    winner = sorted.find(s => s.audience_type === 'profesional') || sorted[0];
    console.log('[generate] Turno de contenido para PROFESIONALES (ratio 80/20)');
  } else {
    winner = sorted.find(s => s.audience_type !== 'profesional') || sorted[0];
  }

  return { winner, sorted };
}

// ── Formatos de carrusel (rotación diaria) ────────────────────────────────
// Sin esto, Gemini escribe SIEMPRE un listicle ("N pasos para X"). Revisión
// del 27-08-2026: los 5 posts anteriores tenían estructura idéntica. Rotar el
// formato por día garantiza variedad real en el feed en vez de confiar en que
// el modelo varíe solo.

const CARRUSEL_FORMATS = [
  {
    nombre: 'PASO A PASO',
    etiqueta: 'PASO {n}',
    instruccion: 'Secuencia cronológica de acciones. Cada slide es un paso que depende del anterior. El lector debe poder ejecutarlos en orden hoy mismo.',
  },
  {
    nombre: 'MITO VS REALIDAD',
    etiqueta: 'MITO {n}',
    instruccion: 'Cada slide desarma una creencia común. Estructura del body: la creencia, y por qué es falsa con un dato. El titulo nombra el mito. No uses las palabras "mito" ni "realidad" literalmente en cada slide — se vuelve repetitivo.',
  },
  {
    nombre: 'ERROR Y CONSECUENCIA',
    etiqueta: 'ERROR {n}',
    instruccion: 'Cada slide es un error concreto que comete la audiencia, qué le cuesta (en dinero, tiempo u oportunidad perdida), y el arreglo. El titulo nombra el error, no la solución.',
  },
  {
    nombre: 'DESGLOSE DE UN NÚMERO',
    etiqueta: 'PARTE {n}',
    instruccion: 'Toma una cifra central del tema y descomponla. Cada slide desarma una parte de esa cifra. Ejemplo de armazón: "de cada USD 100 en streams, X se va en esto, Y en esto otro". Requiere cifras en TODOS los slides.',
  },
  {
    nombre: 'ANTES Y DESPUÉS',
    etiqueta: 'CASO {n}',
    instruccion: 'Cada slide contrasta cómo lo hace la mayoría contra cómo se hace bien. Estructura del body: el contraste concreto, no la moraleja. El titulo nombra la decisión en juego.',
  },
  {
    nombre: 'CHECKLIST DE VERIFICACIÓN',
    // Solo el número: "REVISA 1" no funciona porque es un verbo, y los verbos no
    // numeran ("revisa uno" no se dice). Las otras etiquetas son sustantivos
    // ("PASO 1", "MITO 2") y por eso sí leen bien.
    etiqueta: '{n}',
    instruccion: 'Cada slide es algo que el lector debe revisar/confirmar antes de avanzar, con el criterio exacto de qué buscar. No "revisa el contrato" sino qué cláusula y qué número específico mirar.',
  },
];

// Formato dedicado para posts de "caso de artista" (ej. Kidd Voodoo, Akriila)
// — NO forma parte del array CARRUSEL_FORMATS a propósito, así que la
// rotación diaria nunca lo toca. Se usa cada vez que la idea ganadora tiene
// artist_name (ver selección en generateCarousel).
//
// Por qué existe: con el formato rotativo del día, este tipo de contenido
// generó 3 veces seguidas el mismo problema real (2026-09-17) — cuando el
// formato de turno era MITO VS REALIDAD, Gemini forzaba los títulos de cada
// factor a sonar como una creencia falsa a desmentir ("El estilo es solo el
// género", "La producción casera es suficiente"), aunque la portada nunca
// prometió mitos. Cada vez encontraba una frase nueva que las reglas
// anteriores no cubrían — terminé redactando el carrusel a mano las dos
// veces para evitarlo. Un formato fijo, pensado específicamente para esta
// estructura (contexto + N factores en positivo), evita el choque de raíz
// en vez de seguir parchando frases.
const CASO_DE_ARTISTA_FORMATO = {
  nombre: 'CASO DE ARTISTA',
  etiqueta: 'FACTOR {n}',
  instruccion: `Estructura OBLIGATORIA, en este orden exacto — el slide de contexto
NO es opcional, sáltatelo y el post pierde el "por qué importa" antes de leer
los factores:
1. Portada (slide 1): promete "N factores/claves del crecimiento de X" — NO agregues
   "en Spotify"/"en [plataforma]" al título si el slide de contexto (numero 2) ya va a
   dar la cifra completa con la plataforma incluida; es redundante y alarga el título
   sin necesidad. El kicker para este formato es fijo: "CASO DE ARTISTA" — nunca
   nombres la plataforma ahí tampoco.
2. SLIDE DE CONTEXTO (numero 2, campo "tipo" = EXACTAMENTE el string "contenido"
   — nunca "contexto" ni ningún otro valor, aunque describamos su función como
   "de contexto" acá; etiqueta: null — este slide SIEMPRE existe, no es un factor):
   UNA frase directa con la cifra real de
   crecimiento del "material de referencia" de abajo. Ejemplo real de cómo se
   ve (mismos datos, no lo copies literal): titulo "Un salto sin depender de
   un hit viral", body "De 104.700 a 583.300 oyentes mensuales en Spotify
   durante 2024 — un crecimiento de 5,6 veces sin un solo tema explosivo."
3. Slides de factores (numero 3 en adelante): uno por cada factor real que
   venga en el material de referencia, etiquetados "FACTOR 1", "FACTOR 2",
   etc. — usa TODOS los factores que vengan, ni más ni menos.
4. CTA (último slide).
Total de slides = portada + 1 (contexto) + N factores + cta. Verifica antes de
responder que tu array "slides" tiene efectivamente el slide de contexto entre
la portada y "FACTOR 1" — es el error más común en este formato.
CRÍTICO: cada título de factor nombra la ACCIÓN o HECHO POSITIVO directamente
("Un sonido que rompe el molde", "Colaboraciones que abren mercados nuevos")
— NUNCA una creencia falsa o mala práctica a desmentir, en NINGUNA forma
gramatical (ni "es solo X", ni "es suficiente", ni verbos negativos, ni
generalizaciones tipo "sigue sonando igual"). La portada de este tipo de post
promete factores/claves de crecimiento, nunca mitos — así que ningún título
puede sonar a mito bajo ningún formato, sin excepción.`,
};

function getDailyFormat() {
  const dayIndex = Math.floor(Date.now() / 86400000);
  return CARRUSEL_FORMATS[dayIndex % CARRUSEL_FORMATS.length];
}

// El CTA no puede vender todos los días. Revisión del 27-08-2026: 5 de 5 posts
// terminaban empujando a kindaclub.com, lo que hace que la cuenta se lea como
// publicidad. 2 de cada 3 días el cierre es de valor/comunidad, no transaccional.
function getDailyCtaMode() {
  const dayIndex = Math.floor(Date.now() / 86400000);
  return dayIndex % 3 === 0 ? 'directo' : 'blando';
}

// ── Fase 2b: Generación de copy ───────────────────────────────────────────

async function generateCarousel(winner) {
  // Los posts de "caso de artista" (idea con artist_name) usan siempre su
  // propio formato fijo, nunca el rotativo del día — ver comentario en
  // CASO_DE_ARTISTA_FORMATO sobre por qué la rotación normal choca con este
  // tipo de contenido.
  const formato = winner.artist_name ? CASO_DE_ARTISTA_FORMATO : getDailyFormat();
  const ctaMode = getDailyCtaMode();
  // Sustantivo de la etiqueta, para exigir que la portada use la MISMA palabra si
  // promete cantidad. "MITO {n}" -> "MITO"; "{n}" (checklist) -> '' (sin sustantivo fijo).
  const etiquetaNoun = formato.etiqueta.replace('{n}', '').trim();
  console.log(`[generate] Generando carrusel para: "${winner.title}"`);
  console.log(`[generate] Formato de hoy: ${formato.nombre} | CTA: ${ctaMode}`);

  // Cierre del ciclo: lo que el rendimiento real de posts anteriores sugiere.
  // Devuelve '' mientras no haya muestra suficiente, y en ese caso no se inyecta
  // nada — mejor que alimentar el prompt con una conclusión sacada de 1-2 posts.
  // Dos niveles de aprendizaje: el agregado (qué formato/tema/CTA rinde) y el
  // copy real de los mejores y peores posts. El segundo es el que enseña sobre
  // hooks y estructura — cosas que no se pueden promediar pero que el modelo sí
  // puede inferir viendo ejemplos con su resultado al lado.
  const aprendizajesTexto = [insights.aprendizajes(), insights.ejemplosDeCopy()]
    .filter(Boolean)
    .join('\n\n');
  if (aprendizajesTexto) {
    console.log('[generate] Inyectando aprendizajes de rendimiento al prompt');
  }

  const prompt = `Eres el creador de contenido de Kinda Club (kindaclub.com). Tu tono es técnico, minimalista, directo y de colega a colega. Hablas como un productor o creativo independiente experimentado, nunca como una agencia de marketing.

El tema del carrusel es: "${winner.title}"
Ángulo: ${winner.angulo}
Por qué funciona: ${winner.por_que}
Audiencia: ${winner.audience_type === 'profesional' ? 'PROFESIONALES DE LA MÚSICA (productores, mezcladores, managers — cómo conseguir clientes, mostrar portafolio, definir tarifas)' : 'ARTISTAS INDEPENDIENTES (lanzamientos, presupuesto, encontrar equipo, procesos, feedback)'}
${winner.description ? `
Material de referencia sobre este tema (de dónde salió la idea — úsalo para
anclar datos y detalles REALES en el body). Ignora cualquier mención a
likes/vistas/guardados o a la cuenta/plataforma de origen — es metadata
nuestra sobre por qué se guardó la idea, no contenido a repetir. No copies
el texto literal ni menciones la fuente original, solo aprovecha los datos
concretos que trae:
"${winner.description}"
` : ''}

═══ QUÉ ES KINDA CLUB REALMENTE (para no prometer algo que no existe) ═══

Kinda Club (kindaclub.com) es, hoy, exactamente esto — nada más:
- Catálogo de profesionales de la industria (productores, managers, mezcladores) para
  que artistas los encuentren y contacten.
- Perfil de artista o profesional con portafolio.
- Postulación de canciones a playlists.
- Subida de proyectos musicales.
- Muro comunitario y mensajería directa entre usuarios.

PROHIBIDO ABSOLUTAMENTE mencionar cualquier función que Kinda Club NO tiene: calculadoras
(de regalías, de precios, de lo que sea), dashboards, generadores, simuladores,
comparadores, o cualquier "herramienta" que suene útil para el tema pero que no esté en
la lista de arriba. Pasó de verdad: un carrusel sobre cuánto pagan las plataformas
prometía "calcula tus regalías gratis en kindaclub.com" — esa calculadora NO EXISTE. Es
una promesa falsa sobre el producto, no un error de estilo: alguien hace clic esperando
una herramienta y no hay nada. Si el CTA necesita un verbo de acción, usa SOLO los de la
lista de arriba (buscar, postular, subir, crear perfil, contactar) — nunca inventes qué
puede "hacer" el usuario en el sitio más allá de eso.

═══ REGLAS EDITORIALES (OBLIGATORIAS) ═══

${aprendizajesTexto ? aprendizajesTexto + '\n\n' : ''}FORMATO DEL CARRUSEL DE HOY: ${formato.nombre}
${formato.instruccion}
Este formato es obligatorio hoy. Si el tema no encaja perfecto con él, adapta el ángulo del tema al formato — no cambies el formato. La variedad entre publicaciones importa más que el encaje perfecto de un tema puntual.

CANTIDAD DE SLIDES: Entre 3 y 8 slides en total (portada + contenido + cta). Sin relleno. Solo los slides que el tema justifica.

═══ REGLA #1: ESPECIFICIDAD (la más importante) ═══

El problema más grave del contenido genérico es que suena a IA que no sabe nada del rubro. Cada slide debe demostrar conocimiento real de la industria musical latinoamericana.

TEST OBLIGATORIO — aplícalo a cada "body" antes de escribirlo:
"¿Este texto podría aparecer tal cual en un carrusel de CUALQUIER otro rubro (marketing digital, fitness, finanzas) cambiando dos palabras?"
Si la respuesta es sí, está mal. Reescríbelo.

Todo "body" DEBE contener al menos UNO de estos anclajes concretos:
- Un plazo o regla documentada de una plataforma ("Spotify pide el pitch 7 días antes
  del lanzamiento", "el editorial se revisa una vez por semana")
- El nombre exacto de un campo, formato, herramienta o documento ("la pestaña de pitch
  en Spotify for Artists", "cláusula de exclusividad territorial", "WAV 24bit/48kHz")
- Un rango de precio de mercado, presentado COMO RANGO ("una mezcla profesional en LATAM
  va de USD 80 a 250 por canción")
- Una consecuencia contractual o técnica que se deduce del propio hecho ("si el contrato
  dice territorio mundial a perpetuidad, no recuperas el máster nunca")

CASO ESPECIAL — cuando el ángulo CONECTA dos plataformas o herramientas (ej. "TikTok y
Spotify", "Instagram y tu web"): no te quedes en el flujo de uso superficial ("usa TikTok
para promocionar, luego manda tu pitch a Spotify"). Ese flujo lo puede describir cualquiera
sin saber nada del rubro. Lo que hace que el post tenga valor real es el MECANISMO CAUSAL
por el que una plataforma alimenta a la otra — qué señal específica se traspasa y por qué
le importa al algoritmo/curador del otro lado.
Ejemplo MAL (pasó de verdad, conexión superficial): "Usa TikTok para generar buzz sobre tu
lanzamiento, luego dirige a tus seguidores a Spotify."
Ejemplo BIEN (mecanismo real): "El tráfico externo que llega a Spotify desde un link de
TikTok cuenta como señal de descubrimiento activo para el algoritmo de Spotify — no es lo
mismo que un stream desde una playlist. Cuantos más oyentes lleguen así y completen la
canción, más probable que Discover Weekly y Radio la empiecen a recomendar sola."
Si no conoces el mecanismo causal real de la conexión que estás describiendo, cambia el
ángulo a algo que sí puedas anclar con un hecho verificable — no describas solo el flujo.

═══ REGLA #1b: SOLO DATOS VERIFICABLES PÚBLICAMENTE ═══

CRÍTICO. Kinda Club educa sobre contratos, regalías y plataformas: publicar una cifra
inventada destruye la credibilidad de la cuenta. NO tienes fuentes que consultar, así
que solo puedes afirmar lo que es verificable públicamente por cualquiera.

PROHIBIDO ABSOLUTAMENTE — estadísticas de resultado que suenan creíbles pero no puedes
respaldar:
- Porcentajes de mejora o rendimiento: "genera un 30% más", "aumenta tus streams 5x",
  "multiplica tu alcance por 3", "sube un 40% tus reproducciones".
- Porcentajes de población sin fuente: "el 80% de los artistas comete este error",
  "9 de cada 10 independientes fracasan".
- Pagos por stream exactos: "Spotify paga USD 0,004 por reproducción" (varía por país,
  contrato y período — citarlo como dato fijo es falso).
- Cualquier cifra que responda "¿cuánto mejora/crece?" en vez de "¿cuánto cuesta/dura?".

SÍ PERMITIDO — hechos que cualquiera puede confirmar:
- Reglas y plazos publicados por las plataformas.
- Especificaciones técnicas (formatos de archivo, resoluciones, requisitos de subida).
- Rangos de precio de mercado, siempre como rango y no como precio único.
- Mecánicas contractuales y qué implica cada cláusula.
- Aritmética evidente ("un acuerdo a 7 años son 7 años sin poder relicenciar").

SI NO TIENES UN DATO VERIFICABLE, usa una comparación cualitativa honesta en vez de
inventar un número. Es mejor decir menos que decir algo falso.
- MAL:  "Licenciar genera un 30% más que vender el máster."
- BIEN: "Licenciar mantiene el máster a tu nombre; venderlo lo entrega de forma definitiva."

CRÍTICO — no confundas "colaboración" con "producción": un crédito de PRODUCTOR en un
tema no es una "colaboración estratégica" que cruza audiencias — el productor no aporta
sus propios oyentes/seguidores al lanzamiento, solo trabajo técnico/creativo detrás de
cámara. Antes de describir un nombre asociado a un lanzamiento como "colaboración" que
"amplifica alcance" o "abre audiencias", confirma que es un ARTISTA FEATURED (aparece
cantando/rapeando, tiene su propia base de oyentes que se cruza). Si es productor,
compositor o ingeniero de sonido, va en el factor de "equipo", nunca en el de
"colaboraciones" — son mecanismos de crecimiento distintos y no intercambiables.

CRÍTICO — nunca nombres una fuente de datos interna en el copy público (kworb.net,
kworb, Wayback Machine, archive.org, Internet Archive, Serper, o cualquier herramienta
que uses para investigar). Esos nombres son jerga técnica que el público no reconoce y
rompen la lectura. Tradúcelos siempre a lenguaje llano:
- MAL:  "Kuina no figura en Kworb.net"
- BIEN: "Kuina no aparece en los rankings principales de Spotify"
- MAL:  "según datos de Wayback Machine"
- BIEN: "según el historial público de oyentes mensuales de Spotify"

VERBOS PROHIBIDOS como acción principal — son huecos y no dicen nada:
"investiga", "busca", "define tus objetivos", "prepara", "sé claro", "conoce", "organiza", "planifica", "asegúrate de entender", "ten en cuenta".
Solo se permiten si van seguidos de QUÉ exactamente y CON QUÉ criterio.

EJEMPLOS REALES DE LO QUE NO SIRVE (salieron publicados, son el error a evitar):
- MAL: "Busca en plataformas, revisa portafolios y escucha sus trabajos previos."
  BIEN: "Pide 3 referencias en tu mismo género y precio cerrado por canción, nunca por hora."
- MAL: "Define tu género, presupuesto y objetivos antes de buscar."
  BIEN: "Mezcla profesional en LATAM va de USD 80 a 250 por canción. Cotiza 3 antes de decidir."
- MAL: "Asegúrate de entender dónde se distribuirá tu música."
  BIEN: "Si el contrato dice territorio mundial y a perpetuidad, no puedes recuperar el máster nunca."

Si no tienes un dato concreto real para un punto, ELIMINA ese slide. Un carrusel de 3 slides con sustancia vale más que uno de 7 con relleno.

TÍTULOS DE RELLENO PROHIBIDOS — no aportan y gastan un slide:
"El resultado final", "En resumen", "La conclusión", "Lo más importante", "Para terminar",
"El siguiente paso", "Consideraciones finales". Cada título nombra algo concreto o no existe.

FRASES PUBLICITARIAS PROHIBIDAS — suenan a folleto, no a colega:
"calidad de estudio", "sin salir de casa", "resultados profesionales", "lleva tu música al
siguiente nivel", "todo lo que necesitas", "la clave del éxito", "sin complicaciones".

═══ REGLA #1c: NO DISFRAZAR UNA LISTA DE ERRORES ═══

CRÍTICO PARA LA CREDIBILIDAD DE LA CUENTA. Pasó de verdad: un carrusel con portada
"Conecta Spotify y TikTok para crecimiento real" (promesa positiva, sin mencionar
errores) tenía slides tituladas "Ignorar el tráfico externo", "No dar contexto a
Spotify", "Desconectar la audiencia" — es decir, una lista de errores/cosas que NO
hacer, pero la portada nunca avisó que el post trataba de errores. Si esto se publica,
el lector siente que le vendieron una cosa y le dieron otra — pérdida de confianza real.

TEST GENERAL (no una lista de frases, un criterio): lee el "titulo" de un slide de
contenido SOLO — sin leer el body — y pregúntate: "¿esta frase, tal cual, es algo
FALSO o una mala práctica, que el lector tiene que seguir leyendo para descubrir que
en realidad está MAL o es un mito?" Si tu respuesta es sí, no importa qué forma
gramatical usó ("X es solo Y", "X es suficiente", "X son inaccesibles", "X no aporta",
"X suena siempre igual", un verbo negativo, o cualquier otra construcción que aún no
hemos visto) — el título está mal, salvo que la portada haya anunciado explícitamente
que el post trata de errores/mitos. Esto pasó de verdad TRES veces con frases distintas
cada vez ("Ignorar el tráfico externo", "El estilo es solo el género", "La producción
casera es suficiente", "Colaboraciones internacionales son inaccesibles") — no sirve
memorizar patrones de texto, tienes que evaluar el SIGNIFICADO de cada título que
escribas contra este criterio antes de entregarlo.
Si la respuesta es sí y la portada no anunció mitos/errores, reescribe el título
nombrando la ACCIÓN o HECHO CORRECTO directamente — no la creencia falsa que luego
corriges en el body — aunque el FORMATO de hoy sea "MITO VS REALIDAD", la portada
manda: si ella no prometió mitos, ningún título puede sonar a mito, en ninguna forma.
Ejemplo MAL (verbo negativo): titulo "Ignorar el tráfico externo" (portada prometía
"crecimiento real", no "errores").
Ejemplo MAL (forma reductiva "es solo"): titulo "El estilo es solo el género" bajo una
portada "5 factores del crecimiento" (no prometió mitos).
Ejemplo MAL (formas distintas, mismo problema real): "La producción casera es
suficiente", "Colaboraciones internacionales son inaccesibles", "El género urbano sigue
sonando igual", "Lanzar singles sueltos es la única estrategia" — todas leen como una
afirmación falsa que hay que desmentir, bajo una portada que nunca prometió mitos.
Ejemplo BIEN (mismos datos, en positivo): "Un estilo propio te distingue del resto",
"Invertir en producción profesional eleva tu proyecto", "Las colaboraciones
internacionales abren mercados nuevos", "Un álbum cohesivo profundiza tu narrativa" —
nombran el hecho/acción correcta directamente, sin pasar primero por la versión
equivocada.
El "body" sí puede mencionar brevemente qué hace mal la mayoría como contraste (eso es
parte de REGLA #1, especificidad) — lo que no puede pasar es que el "titulo" completo
del slide sea la versión negativa/incorrecta sin que la portada haya anunciado que el
post trata de errores.

═══ REGLA #2: VOZ — nunca en primera persona ═══

El tema de hoy puede venir de un título ajeno escrito en primera persona ("Cómo HICE mi
videoclip", "Así es como GRABAMOS..."). Kinda Club NO vivió esa experiencia: es una
plataforma, no un artista. Apropiarse de la historia de otro es deshonesto y se nota.

PROHIBIDO en slides y caption: "hice", "hicimos", "grabé", "grabamos", "mi videoclip",
"nuestro lanzamiento", "cuando yo empecé", o cualquier relato en primera persona de una
experiencia personal.

Reformula siempre a segunda persona (instrucción al lector) o a tercera (dato del rubro):
- MAL:  "Hice un videoclip animado con el móvil por menos de USD 50."
- BIEN: "Un videoclip animado con celular sale bajo USD 50 en props y dos días de edición."
- BIEN: "Puedes grabar un videoclip animado con tu celular por menos de USD 50."

PORTADA (slide 1) — LA PROMESA:
- Objetivo: que el lector sepa EXACTAMENTE qué se lleva si desliza. Contenido educativo
  para un nicho: la promesa clara convierte mejor que la intriga críptica.
- LA PROMESA DEBE SER ALGO QUE EL CONTENIDO REALMENTE ENTREGA. Pasó de verdad: portada
  "Calcula cuánto pagan Spotify, Apple Music y más" prometía un cálculo/cifra concreta,
  pero el contenido (correctamente, por la REGLA #1b de abajo) nunca da un número fijo
  porque no existe un número verificable — solo explica CÓMO funciona la estructura de
  pago. Resultado: la portada promete un resultado que el carrusel no puede cumplir.
  Si tu contenido va a explicar un CONCEPTO o PROCESO (no a entregar una cifra), la
  portada debe prometer entender/conocer ese proceso, no "calcular" o "saber cuánto".
  Ejemplo MAL: "Calcula cuánto te paga Spotify" (promete una cifra que no vas a dar).
  Ejemplo BIEN: "Así se calcula tu pago real en streaming" (promete entender el cómo,
  que es justo lo que el contenido entrega).
- Estructura obligatoria de la portada, dos partes:
  1. "kicker": la categoría específica, 2-4 palabras, en mayúsculas. Es el sello de sección.
     Ejemplos buenos: "SPOTIFY BÁSICO", "SPOTIFY x META ADS", "ARTISTA EMERGENTE",
     "ARTISTAS INDEPENDIENTES", "CONTRATOS DESDE CERO", "MEZCLA Y MASTER".
     Debe nombrar la plataforma o el subtema real, NO una categoría genérica como
     "MARKETING" o "DISTRIBUCIÓN" a secas.
     NUNCA uses la convención "NOMBRE 101" (ej. "SPOTIFY 101", "CONTRATOS 101") — es
     jerga de cursos en inglés que el público hispanohablante no reconoce como "nivel
     básico/introducción". Usa una palabra en español que comunique lo mismo:
     "BÁSICO", "DESDE CERO", "PASO A PASO".
  2. "titulo": la promesa concreta de lo que el carrusel entrega. 5 a 9 palabras,
     nunca más. Un título largo ocupa toda la portada y pierde impacto visual.
     Si el tema original es una frase larga, RESÚMELO — no lo copies.
     Ejemplo MALO (13 palabras, ocupa 7 líneas): "Derechos de autor y patentes:
     genera ingresos recurrentes fuera del mercado tradicional"
     Ejemplo BIEN (6 palabras): "Cómo cobrar regalías toda tu vida"
     Si el tema trata sobre una o más plataformas/marcas nombradas (Spotify, TikTok,
     Instagram, YouTube, etc.), el NOMBRE de la plataforma va DENTRO del "titulo", no
     solo en el "kicker" — el kicker se ve en un color y tamaño chico, el título es lo
     que la gente realmente lee al pasar. Un post sobre Spotify y TikTok con un título
     genérico como "Dos plataformas: un plan de crecimiento real" pierde el contexto
     apenas el kicker no se nota (compartido, mala conexión, thumbnail chico en redes).
     Ejemplo MAL (nombra la plataforma solo en el kicker): kicker "SPOTIFY X TIKTOK",
     titulo "Dos plataformas: un plan de crecimiento real".
     Ejemplo BIEN: titulo "Cómo conectar Spotify y TikTok de verdad".
- FORMATOS DE TÍTULO que funcionan (todos anuncian el contenido, no lo esconden):
  · Lista numerada: "3 errores que cometen los artistas al lanzar música"
  · Ranking: "Top 3 distribuidoras musicales en 2026"
  · Pregunta directa del tema: "¿Cómo Spotify decide a quién recomendar?"
  · Desglose: "3 pilares de tu identidad artística"
  · Cómo-hacer: "Cómo crecer en Spotify con Meta Ads"
- Si el título usa un número (ej. "5 X"), el sustantivo X DEBE ser el mismo que usa la
  ETIQUETA de hoy (ver ETIQUETAS ESTRUCTURALES abajo), no un sinónimo ni otra palabra.
  Etiqueta de hoy: "${formato.etiqueta}" → sustantivo de la etiqueta: "${etiquetaNoun || '(sin sustantivo fijo — la etiqueta de hoy es solo el número)'}".
  ${etiquetaNoun
    ? `Si prometes una cantidad en el título, debe decir "${etiquetaNoun.toLowerCase()}s" (o su forma natural en plural), y ese número debe coincidir con la cantidad real de slides de contenido.
  Ejemplo MAL (pasó de verdad): título "5 formatos de contenido..." con slides etiquetados MITO 1, MITO 2, MITO 3 — el lector no sabe si son formatos o mitos.
  Ejemplo BIEN: título "5 mitos sobre crecer sin sello" con esos mismos slides MITO 1-5.
  Si "${etiquetaNoun.toLowerCase()}s" no encaja de forma natural en una portada corta, NO
  prometas cantidad — usa una promesa sin número (pregunta directa, cómo-hacer, desglose sin
  numeral) en vez de forzar un sustantivo que no calce.`
    : `Como la etiqueta de hoy es solo el número (sin sustantivo propio), puedes prometer
  cantidad con cualquier sustantivo que calce con el tema (ej. "5 cosas que revisar antes de firmar"), siempre que el número coincida con la cantidad real de slides de contenido.`}
- LÍMITE DURO: máximo 8 slides de contenido, sin excepción — Instagram rechaza
  carruseles de más de 10 fotos en total (portada + contenido + cta), así que 8 de
  contenido es el techo real. Si el tema original sugiere más unidades (ej. "20 pasos",
  "15 errores"), NO los uses todos: elige los 5-8 más importantes y que el título
  refleje ese número real, nunca el original. Ejemplo MAL: título "20 pasos para
  profesionalizarte" con 20 slides — Instagram rechaza la publicación completa.
  Ejemplo BIEN: título "7 pasos clave para profesionalizarte" con 7 slides reales.
- PROHIBIDO: intriga sin promesa ("Tu demo llegó y nadie la escuchó", "El 90% lo hace al
  revés"). Suena a clickbait y no dice qué se lleva el lector. Tampoco frases sueltas sin
  sustantivo del tema.
- PROHIBIDO empezar el título con un verbo sin sujeto explícito cuando ese verbo puede
  leerse como orden. En español, la forma "tú" del imperativo y la 3ª persona del
  presente son IDÉNTICAS ("identifica", "publica", "sube", "paga" sirven para mandar Y
  para afirmar). Sin sujeto, el lector no sabe si le estás dando una instrucción o
  contándole un hecho de la plataforma.
  Ejemplo MAL (pasó de verdad, ambiguo): "Identifica música IA: las nuevas reglas de
  Spotify" — se lee como orden ("tú, identifica") hasta llegar al final de la frase.
  Ejemplo BIEN (sujeto explícito, sin ambigüedad): "Spotify ya identifica música hecha
  con IA" — queda claro desde la primera palabra que es Spotify quien actúa.
  Si el sujeto es una plataforma o empresa nombrada en el tema, ponla PRIMERO en el
  título. Si el título es genuinamente una instrucción al lector, usa un imperativo que
  no sea ambiguo con la 3ª persona (ej. "Revisa esto antes de firmar" es imperativo claro
  porque no hay sujeto plausible en 3ª persona compitiendo).
- La portada NO lleva "body" (queda null).

SLIDE 2 — ENTRADA DIRECTA AL CONTENIDO:
- EXCEPCIÓN — formato "CASO DE ARTISTA": el slide 2 es el contexto cuantificado
  (sin etiqueta), NO el primer factor — ver la instrucción del formato arriba.
  El resto de esta sección no aplica a ese slide en ese formato.
- Como la portada ya dijo de qué trata, el slide 2 NO necesita re-presentar el tema:
  entra directo al primer punto real usando la etiqueta estructural del formato de hoy.
- El "titulo" del slide 2 entra directo al primer punto real (ver ETIQUETAS
  ESTRUCTURALES abajo para qué va en el campo "etiqueta" — NUNCA copies las palabras de
  los ejemplos de esta sección, son solo ilustrativos de otros posts).
- PROHIBIDO que sea una LISTA de sub-puntos separados por comas o dos puntos
  (ej. "Marketing: Marca, Audiencia y Comunidad" — eso es un índice, no un título). El
  titulo del slide 2 es UNA sola idea, no una enumeración de todo lo que
  viene después. Ejemplo MALO (lista): "Marketing: Marca, Audiencia y Comunidad." Ejemplo
  BUENO (frase única): "Así funciona el marketing real."
  viene después.

ETIQUETAS ESTRUCTURALES (campo aparte, NO dentro del título):
- Cada slide de contenido lleva un campo "etiqueta" que marca dónde está el lector dentro
  del carrusel. Se renderiza en otro color y tamaño que el título, así que va SEPARADO.
- La palabra de la etiqueta ("${etiquetaNoun || 'ninguna, solo número'}") SOLO se usa si tu
  portada prometió explícitamente una cantidad de ese sustantivo (ej. portada "5 errores
  al lanzar tu single" → etiqueta "ERROR 1", "ERROR 2"...). Si tu portada NO hizo esa
  promesa numerada (preguntas, "cómo hacer", desgloses sin numeral, comparaciones de
  plataformas, etc.), la palabra NO calza — usa como etiqueta SOLO el número correlativo,
  sin la palabra ("1", "2", "3"...).
  Aprendizaje real (pasó en un post publicado): portada "Spotify y TikTok: impulsa tu
  carrera musical hoy" (sin promesa numerada) con slides etiquetados "CASO 1", "CASO 2"
  — no tenía sentido, porque el título nunca prometió "casos". Debieron ir solo "1", "2".
- Si SÍ usas la palabra, es EXACTA Y ÚNICAMENTE "${formato.etiqueta}" (reemplaza {n} por
  el número correlativo del slide: 1, 2, 3...). PROHIBIDO usar cualquier otra palabra
  aunque encaje semánticamente con el contenido (ej. si el contenido describe errores
  pero la etiqueta de hoy es "${formato.etiqueta}" y no "ERROR {n}", igual usas
  "${formato.etiqueta}" — la palabra de la etiqueta la define el FORMATO DEL DÍA, nunca
  el contenido de cada slide individual).
- PROHIBIDO meter la etiqueta dentro del "titulo". El título NO empieza con "PASO 1:",
  "MITO 2:" ni nada parecido — esa parte va solo en el campo "etiqueta".
  MAL:  etiqueta: "PASO 1", titulo: "PASO 1: Define tu concepto"
  BIEN: etiqueta: "PASO 1", titulo: "Define tu concepto"
- La numeración debe ser correlativa y, si usas la palabra, coincidir con el número
  prometido en la portada.

SLIDES DE CONTENIDO (general):
- 2 niveles de lectura obligatorios:
  1. "etiqueta": la etiqueta estructural del formato de hoy (ver arriba).
  2. "titulo": SOLO el nombre concreto del punto, 2 a 5 palabras. Sin la etiqueta adentro,
     sin punto final.
  3. "body": 18 a 30 palabras. Debe cumplir la REGLA #1 de especificidad.
     Tiene espacio para dar contexto real, no solo una instrucción telegráfica: explica
     el QUÉ y el POR QUÉ, con el dato concreto adentro.
     Ejemplo del largo correcto: "No es el género — es la textura que te hace reconocible
     entre mil canciones. Tu voz, tus instrumentos, tu forma de producir."
- La estructura la define el FORMATO DEL CARRUSEL DE HOY (arriba), no elijas otra.
- PROHIBIDO: explicaciones teóricas densas, frases de relleno, consejos que el lector ya sabe.

SLIDE FINAL / CTA — modo de hoy: ${ctaMode.toUpperCase()}
${ctaMode === 'directo'
  ? `- Llamado directo y transaccional a kindaclub.com.
- Si es para ARTISTAS: subir proyecto, buscar equipo en el catálogo o postular canción a playlists.
- Si es para PROFESIONALES: crear perfil, subir portafolio y definir tarifas.`
  : `- HOY NO SE VENDE. El cierre es de valor, no transaccional. Una cuenta que pide algo en
  cada publicación se lee como publicidad y la gente deja de seguirla.
- Opciones válidas para hoy (elige la que cierre mejor el tema):
  · Cierre con la idea más fuerte del carrusel reformulada como conclusión.
  · Pregunta genuina a la comunidad que invite a comentar su experiencia.
  · Recordatorio de guardar el carrusel para cuando lo necesite.
- Puedes mencionar Kinda Club al pasar, pero NO como llamado a la acción principal.
- PROHIBIDO hoy: "postula", "crea tu perfil", "únete", "conecta en kindaclub.com".`}
- Máximo 10-12 palabras en titulo.
- body del CTA: null (solo el titulo basta).

LISTA NEGRA — NUNCA USAR:
- Palabras: "Descubre", "Potencia", "Revoluciona", "El secreto para", "En el dinámico mundo de la música".
- Signos de exclamación (¡ !). Cero.
- Voseo argentino: "vos/tenés/conectás/hacés". Usar siempre "tú/tienes/conecta/haces".
- Chilenismos ni jerga regional.
- Marcas/distribuidoras/herramientas de terceros (DistroKid, TuneCore, CD Baby, Symphonic
  Distribution, AWAL, etc.): SÍ puedes nombrarlas, pero SOLO como parte de una lista neutral
  de 2 o más opciones existentes en el mercado ("DistroKid, TuneCore o CD Baby son algunas
  opciones"). PROHIBIDO destacar, recomendar o mencionar una sola marca específica de forma
  aislada — eso se lee como publicidad gratuita a un negocio ajeno y Kinda Club no hace eso.
  Si no vas a nombrar 2+ opciones, usa términos genéricos: "tu distribuidora", "una plataforma
  de distribución". Nunca nombres agencias de marketing o consultoras específicas (ej. Sarbide
  Music) bajo ninguna circunstancia — no son "opciones intercambiables" como los distribuidores.

CAPTION DE INSTAGRAM:
- Tono: músico experimentado hablando con un colega. Sin hype.
- Estructura que funciona: una frase que plantea el problema o la pregunta del carrusel,
  cerrando con 👇 para invitar a deslizar. Luego línea en blanco y los hashtags.
  Ejemplos reales que funcionaron:
  · "3 errores que vemos repetirse una y otra vez 👇"
  · "¿Sabías que puedes usar Meta Ads para darle instrucciones a Spotify? 👇"
  · "El algoritmo de Spotify no es magia — son datos. Y si entiendes los 3 números que
     mira, puedes trabajar a tu favor. 👇"
- Máximo 3 líneas + línea en blanco + exactamente 4 hashtags.
- Hashtags: 1 amplio LATAM (#Musicos o #MusicaLatina) + 2 de nicho del tema + #KindaClub.
- Sin exclamaciones. Emojis: máximo 2 (el 👇 del final cuenta como uno).

Responde SOLO con JSON válido:
{
  "tema": "tema del carrusel",
  "angulo": "ángulo elegido",
  "audience_type": "artista",
  "slides": [
    {
      "numero": 1,
      "tipo": "portada",
      "kicker": "SPOTIFY BÁSICO",
      "titulo": "Promesa concreta de lo que entrega el carrusel, 6-12 palabras",
      "subtitulo": null,
      "body": null
    },
    {
      "numero": 2,
      "tipo": "contenido",
      "etiqueta": "ERROR 1",
      "titulo": "NOMBRE DEL PUNTO",
      "subtitulo": null,
      "body": "18 a 30 palabras con el dato concreto adentro, explicando el qué y el por qué."
    },
    {
      "numero": 3,
      "tipo": "contenido",
      "etiqueta": "ERROR 2",
      "titulo": "NOMBRE DEL PUNTO",
      "subtitulo": null,
      "body": "18 a 30 palabras. Mismo nivel de especificidad, sin relleno."
    },
    {
      "numero": 4,
      "tipo": "cta",
      "titulo": "Cierre según el modo de CTA de hoy, max 12 palabras",
      "subtitulo": null,
      "body": null
    }
  ],
  "caption_instagram": "Frase que plantea el problema del carrusel 👇\n\n#HashtagAmplio #NichoTema1 #NichoTema2 #KindaClub",
  "hashtags": ["#HashtagAmplio", "#NichoTema1", "#NichoTema2", "#KindaClub"]
}`;

  const raw      = await callGemini(prompt);
  const carousel = safeJsonParse(raw);
  const clean    = neutralizeSpanish(carousel);
  stripTitlePeriods(clean);
  capContentSlides(clean);
  normalizeEtiquetaWord(clean, etiquetaNoun);
  if (winner.artist_name) fixFactorCountInPortada(clean);
  normalizeAudienceType(clean);
  warnFirstPerson(clean);
  warnUnverifiableStats(clean);
  assertNoBrandMentions(clean);
  return clean;
}

// Detecta estadísticas de resultado que el modelo no puede respaldar ("genera un
// 30% más", "5x más streams", "el 80% de los artistas..."). La regla de
// especificidad empuja a dar cifras y Gemini tiende a inventar las que no sabe —
// para una cuenta que educa sobre contratos y regalías eso es un riesgo real de
// credibilidad. Solo advierte, no bloquea: queda en el log del run y en el email
// de notificación para poder revisar el post publicado.
const UNVERIFIABLE_STAT_PATTERNS = [
  // porcentaje seguido (cerca) de un verbo de mejora/crecimiento
  /\b\d{1,3}\s?%\s+(más|menos|mayor|de aumento|de crecimiento|de mejora)/i,
  /(aumenta|incrementa|mejora|sube|crece|multiplica|reduce)[^.]{0,40}\b\d{1,3}\s?%/i,
  // multiplicadores tipo "3x más", "duplica tus streams"
  /\b\d{1,2}\s?x\s+(más|mayor)/i,
  /\b(duplica|triplica|multiplica)\s+(tus|tu|el|la)\b/i,
  // "N de cada M" y "el N% de los artistas/músicos/independientes"
  /\b\d{1,2}\s+de\s+cada\s+\d{1,2}\b/i,
  /\bel\s+\d{1,3}\s?%\s+de\s+(los|las)\b/i,
  // pago por stream citado como cifra fija
  /(USD|US\$|\$)\s?0[.,]\d{3,}\s*(por|\/)\s*(stream|reproducci)/i,
];

function warnUnverifiableStats(carousel) {
  const text  = JSON.stringify(carousel);
  const found = UNVERIFIABLE_STAT_PATTERNS.filter(re => re.test(text));
  if (found.length > 0) {
    const matches = found.map(re => (text.match(re) || [''])[0].trim()).filter(Boolean);
    console.warn(`[generate] ⚠ Posible estadística no verificable (revisar antes de dar por bueno el post): ${matches.join(' | ')}`);
  }
}

// Detecta relatos en primera persona (Kinda Club apropiándose de la experiencia
// de otro, porque la idea vino de un título ajeno tipo "Cómo HICE mi videoclip").
// Solo advierte, NO bloquea: un caption con voz equivocada es un problema menor
// comparado con quedarse sin publicar ese día.
const FIRST_PERSON_PATTERNS = [
  /\bhice\b/i, /\bhicimos\b/i, /\bgrabé\b/i, /\bgrabamos\b/i, /\blancé\b/i,
  /\blanzamos\b/i, /\bconseguí\b/i, /\bconseguimos\b/i, /\baprendí\b/i,
  /\bmi (primer|primera|videoclip|disco|single|lanzamiento|carrera)\b/i,
  /\bnuestro (videoclip|disco|single|lanzamiento)\b/i,
];

function warnFirstPerson(carousel) {
  const text  = JSON.stringify(carousel);
  const found = FIRST_PERSON_PATTERNS.filter(re => re.test(text));
  if (found.length > 0) {
    console.warn(`[generate] ⚠ Posible relato en primera persona (Kinda Club no vivió esa experiencia): ${found.map(r => r.source).join(', ')}`);
  }
}

// Gemini a veces devuelve variantes del audience_type en vez de los dos valores
// del schema ("artista" / "profesional") — el post del 28-08-2026 quedó guardado
// como "profesional_musica". No rompe la selección (selectWinner lee el valor
// del backlog, que viene del scoring), pero sí ensucia post_history.json, que es
// el dataset que usamos para las retrospectivas de balance 80/20.
function normalizeAudienceType(carousel) {
  const raw = String(carousel.audience_type || '').toLowerCase();
  carousel.audience_type = raw.includes('profesional') ? 'profesional' : 'artista';
}

// Pluraliza un sustantivo en español con la regla simple (vocal final -> +s,
// consonante final -> +es). Cubre los 5 sustantivos reales de CARRUSEL_FORMATS
// (paso, mito, error, parte, caso) sin necesitar un diccionario.
function pluralizeEs(noun) {
  const lower = noun.toLowerCase();
  return /[aeiouáéíóú]$/.test(lower) ? lower + 's' : lower + 'es';
}

// Gemini insiste en usar la palabra de la etiqueta del formato de hoy (ej. "CASO 1")
// aunque la portada nunca haya prometido una cantidad de esa palabra — pasó en
// producción con la portada "Spotify y TikTok: impulsa tu carrera musical hoy"
// seguida de slides "CASO 1", "CASO 2" sin que el título mencionara "casos" en
// ningún lado. Instruirlo en el prompt no bastó (se probó y Gemini lo ignoró en
// 3/3 corridas de prueba), así que se fuerza en código: si la portada no contiene
// el plural de la palabra de la etiqueta, se le quita la palabra a cada etiqueta
// de contenido y queda solo el número.
function normalizeEtiquetaWord(carousel, etiquetaNoun) {
  if (!etiquetaNoun) return; // formato checklist: la etiqueta ya es solo el número
  const portada = carousel.slides.find(s => s.tipo === 'portada');
  const tituloPortada = (portada?.titulo || '').toLowerCase();
  const prometeCantidad = tituloPortada.includes(pluralizeEs(etiquetaNoun));
  if (prometeCantidad) return;

  carousel.slides.forEach(s => {
    if (s.tipo !== 'contenido' || typeof s.etiqueta !== 'string') return;
    const match = s.etiqueta.match(/\d+/);
    if (match) s.etiqueta = match[0];
  });
}

// Límite real y duro: Instagram rechaza cualquier carrusel de más de 10 fotos
// en total (portada + contenido + cta). Pasó de verdad el 2026-10-01: un tema
// sugería "20 pasos", Gemini generó 22 slides, Meta rechazó toda la
// publicación con "too many attachments to qualify as a carousel" y el ciclo
// del día se perdió entero — pasó varios días seguidos con distintos temas.
// El prompt ya pide máximo 8 slides de contenido, pero confiar solo en eso no
// alcanza (un LLM puede ignorarlo). Esta es la red de seguridad en código:
// si igual se pasa, se recorta ANTES de renderizar/publicar, nunca después.
const MAX_CONTENT_SLIDES = 8;

function capContentSlides(carousel, maxContent = MAX_CONTENT_SLIDES) {
  const portada    = carousel.slides.find(s => s.tipo === 'portada');
  const cta        = carousel.slides.find(s => s.tipo === 'cta');
  const contenidos = carousel.slides.filter(s => s.tipo === 'contenido');
  if (contenidos.length <= maxContent) return;

  console.warn(`[generate] ⚠ ${contenidos.length} slides de contenido exceden el máximo de ${maxContent} (límite real de Instagram) — se recortan antes de publicar.`);
  const recortados = contenidos.slice(0, maxContent);

  // Si la portada prometía una cantidad (ej. "20 pasos"), ajustarla al número
  // real que va a quedar — mismo patrón que fixFactorCountInPortada de abajo.
  if (portada && typeof portada.titulo === 'string') {
    const match = portada.titulo.match(/\d+/);
    if (match) portada.titulo = portada.titulo.replace(/\d+/, String(recortados.length));
  }

  const nuevos = [portada, ...recortados, cta].filter(Boolean);
  nuevos.forEach((s, i) => { s.numero = i + 1; });
  carousel.slides = nuevos;
}

// CASO DE ARTISTA: la portada promete "N factores" pero Gemini a veces no
// escribe esa misma cantidad de slides "FACTOR n" (pasó de verdad con Kuina:
// portada decía "7 factores", el carrusel solo traía 5). normalizeEtiquetaWord
// ya valida que la PALABRA calce con la promesa, pero no el NÚMERO — esto
// corrige el número en el titulo de la portada para que sea el real, en vez
// de pedirle a Gemini que lo intente de nuevo (más rápido y siempre exacto).
function fixFactorCountInPortada(carousel) {
  const portada = carousel.slides.find(s => s.tipo === 'portada');
  if (!portada || typeof portada.titulo !== 'string') return;
  const factorCount = carousel.slides.filter(s => typeof s.etiqueta === 'string' && /^FACTOR\s/i.test(s.etiqueta)).length;
  if (factorCount === 0) return;
  const match = portada.titulo.match(/\d+/);
  if (match && Number(match[0]) !== factorCount) {
    portada.titulo = portada.titulo.replace(/\d+/, String(factorCount));
  }
  // El caption también promete la cantidad ("6 factores clave...") y Gemini lo
  // escribe aparte de la portada: pasó con Akriila (2026-11-29), caption "6" y
  // portada "5". Mismo arreglo en código, siempre exacto.
  const cap = carousel.caption_instagram;
  if (typeof cap === 'string') {
    carousel.caption_instagram = cap.replace(/^(\D*)(\d+)(\s+(?:factores|claves))/i, (m, pre, n, rest) => pre + factorCount + rest);
  }
}

// Quita el punto final de los títulos de slide. En display de 82-108px un punto
// colgando al final se ve anticuado y además queda visualmente despegado por el
// letter-spacing negativo. Los "body" SÍ conservan su puntuación normal.
function stripTitlePeriods(carousel) {
  (carousel.slides || []).forEach(s => {
    if (typeof s.titulo === 'string') {
      s.titulo = s.titulo.replace(/\s*\.\s*$/, '').trim();
    }
  });
}

// ── Guardia de marcas de terceros ─────────────────────────────────────────
// Última línea de defensa contra publicidad involuntaria a un solo negocio.
//
// Distribuidoras (DISTRIBUTOR_BRANDS): son "opciones intercambiables" — está
// bien nombrarlas SI aparecen 2 o más juntas como lista neutral. Si aparece
// una sola, se lee como recomendación/promoción de esa marca → se bloquea.
//
// Agencias/consultoras (AGENCY_BRANDS): nunca son una "opción" genérica que
// listar — nombrarlas siempre suena a publicidad de un negocio específico
// (pasó con "Sarbide Music"). Se bloquean sin importar cuántas aparezcan.

const DISTRIBUTOR_BRANDS = [
  'distrokid', 'tunecore', 'cd baby', 'cdbaby', 'symphonic', 'awal',
  'believe digital', 'unitedmasters', 'amuse', 'ditto music',
  'record union', 'imusician', 'routenote',
];

const AGENCY_BRANDS = [
  'sarbide', 'sarbide music', 'soundbetter', 'fiverr', 'upwork',
  'songtradr', 'groover', 'submithub', 'feature.fm', 'linkfire', 'toneden',
];

function assertNoBrandMentions(carousel) {
  const allText = JSON.stringify(carousel).toLowerCase();

  const agencyFound = AGENCY_BRANDS.filter(brand => allText.includes(brand));
  if (agencyFound.length > 0) {
    throw new Error(`Carrusel menciona agencia/consultora de terceros: ${agencyFound.join(', ')} — nunca se permite, sin importar el contexto.`);
  }

  const distributorsFound = DISTRIBUTOR_BRANDS.filter(brand => allText.includes(brand));
  if (distributorsFound.length === 1) {
    throw new Error(`Carrusel menciona una sola distribuidora ("${distributorsFound[0]}") sin presentarla como parte de una lista de opciones — se lee como promoción de esa marca.`);
  }
  // 0 menciones: OK. 2+ menciones: OK, se asume lista neutral de opciones.
}

// ── Post-procesamiento ────────────────────────────────────────────────────

function neutralizeText(text) {
  if (typeof text !== 'string') return text;

  const fixes = [
    [/\bconectás\b/g,  'conectas'],
    [/\btenés\b/g,     'tienes'],
    [/\bpodés\b/g,     'puedes'],
    [/\bhacés\b/g,     'haces'],
    [/\busás\b/g,      'usas'],
    [/\bsabés\b/g,     'sabes'],
    [/\bquerés\b/g,    'quieres'],
    [/\bganás\b/g,     'ganas'],
    [/\bsubís\b/g,     'subes'],
    [/\bvendés\b/g,    'vendes'],
    [/\bcreás\b/g,     'creas'],
    [/\bcompartís\b/g, 'compartes'],
    [/\bgenerás\b/g,   'generas'],
    [/\baprendés\b/g,  'aprendes'],
    [/\bconocés\b/g,   'conoces'],
    [/\bempezás\b/g,   'empiezas'],
    [/\bquedás\b/g,    'quedas'],
    [/\bsos\b/g,       'eres'],
    [/\bVos\b/g,       'Tú'],
    [/\bvos\b/g,       'tú'],
    [/\bChe\b/g,       ''],
    [/\bche\b/g,       ''],
    [/\bla guita\b/gi, 'el dinero'],
    [/\bguita\b/gi,    'dinero'],
    [/\blaburo\b/gi,   'trabajo'],
    [/\bpibe\b/gi,     'músico'],
    [/\bcopado\b/gi,   'genial'],
  ];

  let result = text;
  for (const [pattern, replacement] of fixes) result = result.replace(pattern, replacement);
  // Eliminar signos de exclamación
  result = result.replace(/¡/g, '').replace(/!/g, '.').replace(/\.{2,}/g, '.');
  return result;
}

function neutralizeSpanish(obj) {
  if (typeof obj === 'string') return neutralizeText(obj);
  if (Array.isArray(obj))      return obj.map(neutralizeSpanish);
  if (obj && typeof obj === 'object') {
    const out = {};
    for (const key of Object.keys(obj)) out[key] = neutralizeSpanish(obj[key]);
    return out;
  }
  return obj;
}

// ── Función principal ─────────────────────────────────────────────────────

async function generate({ excludeIds = [], forceId = null } = {}) {
  // Obtener topics publicados recientemente (últimos 5 días → no repetir)
  const recentTopics = backlog.getRecentTopics(5);
  console.log('[generate] Topics recientes (excluidos):', [...recentTopics].join(', ') || 'ninguno');

  // Obtener ideas pendientes del backlog
  // forceId: generar el carrusel de UNA idea específica (casos de artista que se
  // arman a mano, `node generate.js --id <id>`). No aplica la exclusión de temas
  // recientes ni el experimento: la idea se eligió a propósito.
  let pending = backlog.getPendingIdeas(forceId ? new Set() : recentTopics);

  // Ideas ya rechazadas por el supervisor en este mismo ciclo (ver agent.js):
  // se excluyen para que el segundo intento del día pruebe una idea distinta.
  if (excludeIds.length > 0) {
    const excluidas = new Set(excludeIds);
    pending = pending.filter(p => !excluidas.has(backlog.ideaId(p.title)));
    if (pending.length === 0) throw new Error('Sin ideas pendientes distintas a las ya rechazadas hoy');
  }

  if (pending.length === 0) {
    // Si el backlog está vacío, intentar leer research_latest como fallback
    const researchPath = path.join(__dirname, 'data', 'research_latest.json');
    if (fs.existsSync(researchPath)) {
      console.log('[generate] Backlog vacío — usando research_latest.json como fallback');
      const research = JSON.parse(fs.readFileSync(researchPath, 'utf8'));
      backlog.addIdeas(research.ideas || []);
      pending = backlog.getPendingIdeas(recentTopics);
    }
    if (pending.length === 0) {
      console.error('[generate] Sin ideas pendientes. Corre research.js primero.');
      process.exit(1);
    }
  }

  const scoredCount = pending.filter(p => p.score_total !== null).length;
  console.log(`[generate] ${pending.length} ideas pendientes (${scoredCount} con score, ${pending.length - scoredCount} sin score)`);

  // Seleccionar ganador por score (ya calculado en research.js via score.js)
  let winner, sorted;
  if (forceId) {
    winner = pending.find(p => backlog.ideaId(p.title) === forceId);
    if (!winner) throw new Error(`forceId "${forceId}" no está entre las ideas pendientes`);
    sorted = [...pending].sort((a, b) => (b.score_total || 0) - (a.score_total || 0));
    console.log(`[generate] Idea forzada por id: ${forceId}`);
  } else {
    ({ winner, sorted } = selectWinner(pending));
  }

  console.log('\n[generate] Top 5 ideas:');
  sorted.slice(0, 5).forEach((s, i) => {
    console.log(`  ${i + 1}. [${s.score_total ?? 'sin score'}] [${s.audience_type || '?'}] ${s.title}`);
  });

  const winnerId = backlog.ideaId(winner.title);
  console.log(`\n[generate] Ganador: "${winner.title}"`);
  console.log(`  Score: ${winner.score_total} | Audiencia: ${winner.audience_type || 'artista'} | Topic: ${winner.topic_tag || '?'}`);

  // Generar copy del carrusel
  let carousel;
  try {
    carousel = await generateCarousel(winner);
  } catch (err) {
    // Solo descartar la idea si el fallo es del CONTENIDO (guard de marcas, JSON
    // inválido, etc) — reintentar mañana daría el mismo resultado. Si es un fallo
    // transitorio de infraestructura (Gemini caído/con demanda alta, timeout de
    // red), la idea es inocente: dejarla pending para reintentarla el próximo
    // ciclo. Bug real detectado el 2026-09-13: una idea con score 9.25 (la mejor
    // del día) se perdió para siempre porque Gemini estaba con demanda alta.
    // 2026-10-01: mismo bug de fondo, nueva forma — "quota exceeded" / "rate
    // limit" / 429 también es transitorio (se resuelve con el tiempo, sea
    // límite por minuto o por día — Gemini sugiere "retry in Ns" pero eso no
    // garantiza nada sobre cuánto hay que esperar en la práctica) y una idea
    // de score 8.5 se descartó para siempre por eso. Se suma a la lista.
    const msg = (err.message || '').toLowerCase();
    const esFalloTransitorio = msg.includes('high demand') || msg.includes('timeout')
      || msg.includes('econnreset') || msg.includes('503') || msg.includes('overloaded')
      || msg.includes('quota') || msg.includes('rate limit') || msg.includes('429');
    if (esFalloTransitorio) {
      console.error(`[generate] Fallo transitorio generando "${winner.title}" — se deja pending para reintentar: ${err.message}`);
    } else {
      backlog.markSkipped(winnerId, err.message);
      console.error(`[generate] Idea "${winner.title}" descartada del backlog: ${err.message}`);
    }
    throw err;
  }

  // Atribución obligatoria de la licencia CC de Wikimedia Commons (ver
  // artist-photo.js) — se agrega en código, no se le pide a Gemini, para
  // garantizar que el crédito quede exacto y no se pierda en una reescritura.
  if (winner.artist_photo_credit && carousel.caption_instagram) {
    carousel.caption_instagram += `\n\n📷 ${winner.artist_photo_credit}`;
  }

  const today  = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  const output = {
    generated_at: new Date().toISOString(),
    week:         today,
    winner_score: winner.score_total,
    backlog_id:   winnerId,
    // Fuente de la idea (google, tiktok_viral, noticia...) — para comparar
    // rendimiento por origen en el experimento de priorización.
    origen_idea:  winner.source || null,
    topic_tag:    winner.topic_tag || 'general', // para el badge de la portada en render.js
    // artist_photo_url: SOLO se usa si ya fue confirmada por un humano al
    // curar la idea (ver backlog.js) — el cron desatendido nunca busca ni
    // decide esto solo. artist_name queda de referencia, no dispara nada.
    artist_name:         winner.artist_name || null,
    artist_photo_url:    winner.artist_photo_url || null,
    artist_photo_credit: winner.artist_photo_credit || null,
    // Se guardan para el ciclo de aprendizaje: son las dos variables que el
    // sistema controla y rota, así que son las que se pueden correlacionar
    // contra el rendimiento del post. Sin esto el análisis no puede responder
    // "¿qué formato funciona mejor?", que es justamente la pregunta útil.
    formato:      winner.artist_name ? CASO_DE_ARTISTA_FORMATO.nombre : getDailyFormat().nombre,
    cta_mode:     getDailyCtaMode(),
    top_10:       sorted.slice(0, 10), // preview de las candidatas mejor puntuadas, no el backlog completo
    carousel,
  };

  const dataDir = path.join(__dirname, 'data');
  const outPath = path.join(dataDir, 'carousel_latest.json');
  fs.writeFileSync(outPath, JSON.stringify(output, null, 2), 'utf8');

  console.log('\n[generate] Carrusel generado:');
  console.log('  Tema:', carousel.tema);
  carousel.slides.forEach(s => console.log(`    Slide ${s.numero} [${s.tipo}]: ${s.titulo}`));
  console.log('\n  Caption preview:', carousel.caption_instagram?.slice(0, 120) + '...');
  console.log(`\n[generate] ✅ Guardado en ${outPath}`);

  return output;
}

if (require.main === module) {
  const idArg = process.argv.indexOf('--id');
  const forceId = idArg > -1 ? process.argv[idArg + 1] : null;
  generate({ forceId }).catch(e => { console.error('[generate] Error fatal:', e); process.exit(1); });
}

module.exports = { generate, generateCarousel, selectWinner, getDailyFormat, getDailyCtaMode };
