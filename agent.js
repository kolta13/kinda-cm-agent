// ── Kinda CM Agent — Orquestador (Fase 5) ───────────────────────────────
// Encadena todas las fases en secuencia:
//   research → generate → render → publish
//
// Incluye file lock para evitar ejecuciones simultáneas y log persistente.
//
// Uso manual:     node agent.js
// Task Scheduler: node "C:\Proyectos Claude Code\cm-agent\agent.js"

'use strict';
const fs   = require('fs');
const path = require('path');

const { research }     = require('./research');
const { generate }     = require('./generate');
const { render }       = require('./render');
const { publish }      = require('./publish');
const { publishTikTok } = require('./publish-tiktok');
const supervisor       = require('./supervisor');
const { fetchAndUpdate: fetchInstagramInsights } = require('./insights-fetch');
const backlog          = require('./backlog');
const config           = require('./config');
const { notifyFailure, notifySuccess } = require('./notify');

const DATA_DIR  = path.join(__dirname, 'data');
const LOCK_FILE = path.join(DATA_DIR, 'agent.lock');
const LOG_FILE  = path.join(DATA_DIR, 'agent.log');

// ── Logger ────────────────────────────────────────────────────────────────

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  fs.appendFileSync(LOG_FILE, line + '\n', 'utf8');
}

// ── File lock ─────────────────────────────────────────────────────────────

function acquireLock() {
  if (fs.existsSync(LOCK_FILE)) {
    const content = fs.readFileSync(LOCK_FILE, 'utf8').trim();
    const lockedAt = parseInt(content, 10);
    const ageMs = Date.now() - lockedAt;

    // Lock viejo de más de 2 horas → asumir proceso muerto, limpiar
    if (ageMs > 2 * 60 * 60 * 1000) {
      log(`[agent] Lock stale (${Math.round(ageMs / 60000)} min). Limpiando.`);
      fs.unlinkSync(LOCK_FILE);
    } else {
      log(`[agent] Ya hay una ejecución en curso (lock ${Math.round(ageMs / 60000)} min). Abortando.`);
      process.exit(0);
    }
  }
  fs.writeFileSync(LOCK_FILE, String(Date.now()), 'utf8');
}

function releaseLock() {
  if (fs.existsSync(LOCK_FILE)) fs.unlinkSync(LOCK_FILE);
}

// ── Orquestador ───────────────────────────────────────────────────────────

// ── Post programado ───────────────────────────────────────────────────────
// Un post ya revisado y aprobado a mano (ej. un caso de artista) se guarda en
// data/scheduled/YYYY-MM-DD.json (fecha en hora de Chile). Si existe uno para
// hoy, el ciclo lo usa TAL CUAL: no hace research, ni generate, ni supervisor
// (regenerarlo con Gemini perdería las correcciones hechas a mano). Después
// sigue el flujo normal: render → publish Instagram → borrador TikTok.
// Si la idea ya figura como publicada (reintento del mismo día) o el archivo
// es inválido, se ignora y se sigue con el flujo normal.
function chileDate() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Santiago' });
}

function loadScheduledPost() {
  const file = path.join(DATA_DIR, 'scheduled', `${chileDate()}.json`);
  if (!fs.existsSync(file)) return null;
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!d.carousel || !Array.isArray(d.carousel.slides) || !d.backlog_id) throw new Error('estructura inválida');
    const idea = backlog.load().ideas.find(i => i.id === d.backlog_id);
    if (idea && idea.status === 'published') {
      log(`[agent] Post programado ${path.basename(file)} ya figura publicado — se sigue con el flujo normal.`);
      return null;
    }
    d.week         = new Date().toISOString().slice(0, 10);
    d.generated_at = new Date().toISOString();
    return d;
  } catch (e) {
    log(`[agent] ⚠ Post programado inválido (${e.message}) — se sigue con el flujo normal.`);
    return null;
  }
}

async function run() {
  // Asegurar que existe el directorio de datos
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

  acquireLock();
  const startTime = Date.now();
  let currentPhase = 'Inicio';

  try {
    log('[agent] ════════════════════════════════════════');
    log('[agent] Kinda CM Agent — inicio de ciclo');
    const st = backlog.stats();
    log(`[agent] Backlog: ${st.pending} ideas pendientes / ${st.published} publicadas`);
    log('[agent] ════════════════════════════════════════');

    // ── Fase 0: Ingesta de métricas de Instagram ─────────────────────────
    // Cierra el loop de aprendizaje ANTES de puntuar/elegir el tema de hoy —
    // así insights.ajustePorTopic() (usado dentro de research→score) ya ve
    // las métricas frescas de posts con +24h. Soft-fail: si el token no
    // tiene el scope instagram_manage_insights (ver insights-fetch.js), esto
    // no debe tumbar el ciclo del día.
    currentPhase = 'Fase 0: Ingesta de métricas';
    log('[agent] Fase 0: Ingesta de métricas de Instagram...');
    try {
      const insightsResult = await fetchInstagramInsights();
      log(`[agent] ✓ Métricas: ${insightsResult.actualizados} actualizados, ${insightsResult.fallidos} fallidos`);
    } catch (insightsErr) {
      log(`[agent] ⚠ Ingesta de métricas falló (no crítico, continuando): ${insightsErr.message}`);
    }

    const scheduled = loadScheduledPost();
    let generateResult;
    if (scheduled) {
      currentPhase = 'Post programado';
      generateResult = scheduled;
      fs.writeFileSync(path.join(DATA_DIR, 'carousel_latest.json'), JSON.stringify(scheduled, null, 2), 'utf8');
      log(`[agent] 📌 Post programado para hoy (${scheduled.scheduled_for || chileDate()}): "${scheduled.carousel.tema}" — se salta research/generate/supervisor (ya aprobado a mano).`);
    } else {
    // ── Fase 1: Research ────────────────────────────────────────────────
    currentPhase = 'Fase 1: Research';
    log('[agent] Fase 1: Research...');
    const researchResult = await research();
    log(`[agent] ✓ Research: ${researchResult.ideas.length} ideas encontradas (semana ${researchResult.week})`);

    // ── Fase 2: Generate ────────────────────────────────────────────────
    currentPhase = 'Fase 2: Generate';
    log('[agent] Fase 2: Generate...');
    generateResult = await generate();
    log(`[agent] ✓ Generate: "${generateResult.carousel.tema}" (score ${generateResult.winner_score})`);

    // ── Fase 2.5: Supervisor de calidad ──────────────────────────────────
    // Segunda pasada de Gemini enfocada solo en detectar fallas (ver
    // supervisor.js) — confiar en que la generación se autocorrija con el
    // prompt no bastó: en la sesión del 2026-09-14 el generador ignoró
    // reglas explícitas varias veces seguidas.
    // Por idea: si rechaza, se regenera UNA vez (misma idea, redacción nueva).
    // Si rechaza de nuevo, esa idea suma un strike (se descarta al 2do día de
    // rechazo, porque el supervisor puede fallar) y se prueba con la SIGUIENTE mejor
    // idea, hasta MAX_IDEAS_POR_DIA. Antes (hasta 2026-10-05) se abortaba el
    // día entero tras la primera idea y ~1 de cada 2 días quedaba sin post.
    // Nunca se publica nada que el supervisor haya rechazado.
    currentPhase = 'Fase 2.5: Supervisor';
    const MAX_IDEAS_POR_DIA = 2;
    const rechazadas = [];
    const resumenProblemas = (r) => r.problemas.map(p => `[Regla ${p.regla}] ${p.detalle}`).join(' | ');
    let aprobado = false;
    let ultimoRechazo = '';

    for (let idea = 1; idea <= MAX_IDEAS_POR_DIA && !aprobado; idea++) {
      if (idea > 1) {
        log(`[agent] Probando una idea distinta (${idea}/${MAX_IDEAS_POR_DIA})...`);
        currentPhase = 'Fase 2: Generate';
        generateResult = await generate({ excludeIds: rechazadas });
        log(`[agent] ✓ Generate (idea ${idea}): "${generateResult.carousel.tema}" (score ${generateResult.winner_score})`);
        currentPhase = 'Fase 2.5: Supervisor';
      }
      log('[agent] Fase 2.5: Supervisor de calidad...');
      let review = await supervisor.reviewCarousel(generateResult.carousel);
      if (!review.aprobado) {
        log(`[agent] ⚠ Supervisor rechazó la primera versión (${review.problemas.length} problema(s)):`);
        review.problemas.forEach(p => log(`[agent]    - [Regla ${p.regla}] ${p.slide}: ${p.detalle}`));
        log('[agent] Regenerando una vez...');
        generateResult = await generate({ excludeIds: rechazadas });
        log(`[agent] ✓ Generate (2do intento): "${generateResult.carousel.tema}"`);
        review = await supervisor.reviewCarousel(generateResult.carousel);
      }
      if (review.aprobado) { aprobado = true; break; }

      log(`[agent] ❌ Supervisor rechazó la segunda versión también:`);
      review.problemas.forEach(p => log(`[agent]    - [Regla ${p.regla}] ${p.slide}: ${p.detalle}`));
      ultimoRechazo = resumenProblemas(review);
      if (generateResult.backlog_id) {
        rechazadas.push(generateResult.backlog_id);
        const descartada = backlog.recordSupervisorRejection(generateResult.backlog_id, ultimoRechazo);
        log(`[agent]    Idea ${descartada ? 'descartada del backlog (2do día de rechazo)' : 'queda pendiente (1er día de rechazo; se descarta si se repite)'}.`);
      }
    }
    if (!aprobado) {
      throw new Error(`Supervisor rechazó ${MAX_IDEAS_POR_DIA} ideas distintas (2 intentos cada una), no se publica nada hoy. Último rechazo: ${ultimoRechazo}`);
    }
    log('[agent] ✓ Supervisor aprobó el contenido.');
    }

    // ── Fase 3: Render ──────────────────────────────────────────────────
    currentPhase = 'Fase 3: Render';
    log('[agent] Fase 3: Render...');
    const renderResult = await render();
    log(`[agent] ✓ Render: ${renderResult.slides.length} slides generados`);

    // ── Fase 4: Publish (Instagram) ─────────────────────────────────────
    currentPhase = 'Fase 4: Publish Instagram';
    log('[agent] Fase 4: Publish (Instagram)...');
    const publishResult = await publish();
    log(`[agent] ✓ Publish Instagram: Post ID ${publishResult.post_id}`);

    // ── Fase 4b: Publish (TikTok) — soft-fail ───────────────────────────
    let tiktokPostId = null;
    if (config.tiktokRefreshToken) {
      log('[agent] Fase 4b: Publish (TikTok)...');
      try {
        const tiktokResult = await publishTikTok();
        if (tiktokResult) {
          tiktokPostId = tiktokResult.publish_id;
          log(`[agent] ✓ TikTok: borrador enviado a la bandeja (publish_id ${tiktokPostId})`);
        }
      } catch (tiktokErr) {
        log(`[agent] ⚠ TikTok falló (Instagram ya publicado): ${tiktokErr.message}`);
      }
    } else {
      log('[agent] Fase 4b: TikTok no configurado — saltando');
    }

    // ── Resumen ──────────────────────────────────────────────────────────
    const elapsed = Math.round((Date.now() - startTime) / 1000);
    log('[agent] ════════════════════════════════════════');
    log(`[agent] ✅ Ciclo completo en ${elapsed}s`);
    log(`[agent]    Tema:         ${generateResult.carousel.tema}`);
    log(`[agent]    Instagram ID: ${publishResult.post_id}`);
    if (tiktokPostId) log(`[agent]    TikTok ID:    ${tiktokPostId}`);
    log('[agent] ════════════════════════════════════════');

    // Guardar resumen del último ciclo
    fs.writeFileSync(
      path.join(DATA_DIR, 'agent_latest.json'),
      JSON.stringify({
        completed_at:   new Date().toISOString(),
        elapsed_sec:    elapsed,
        week:           publishResult.week,
        tema:           generateResult.carousel.tema,
        winner_score:   generateResult.winner_score,
        slides:         renderResult.slides.length,
        post_id:        publishResult.post_id,
        tiktok_post_id: tiktokPostId || null,
      }, null, 2),
      'utf8'
    );

    await notifySuccess({
      tema:           generateResult.carousel.tema,
      postId:         publishResult.post_id,
      tiktokPostId,
      elapsedSec:     elapsed,
      backlogPending: backlog.stats().pending,
    });

  } catch (err) {
    const elapsed = Math.round((Date.now() - startTime) / 1000);
    log(`[agent] ❌ Error en ciclo (${elapsed}s) durante ${currentPhase}: ${err.message}`);
    log(`[agent]    Stack: ${err.stack?.split('\n')[1]?.trim() || '—'}`);
    await notifyFailure(currentPhase, err, elapsed);
    releaseLock();
    process.exit(1);
  }

  releaseLock();
}

// ── Ejecución directa ─────────────────────────────────────────────────────
if (require.main === module) {
  run().catch(e => {
    console.error('[agent] Error fatal:', e.message);
    releaseLock();
    process.exit(1);
  });
}

module.exports = { run };
