

import dotenv from "dotenv";
import express from "express";
import cors from "cors";
import { spawn } from "child_process";
import { Chess } from "chess.js";
dotenv.config();

const app = express();
app.use(cors());
app.use(express.json({ limit: "1mb" }));

const STOCKFISH_PATH = "/usr/games/stockfish";

// Configuration
const DEFAULT_DEPTH = parseInt(process.env.DEFAULT_DEPTH || "12", 10);
const ENGINE_TIMEOUT_MS = parseInt(process.env.ENGINE_TIMEOUT_MS || "5000", 10);
const MAX_CONCURRENT_ENGINES = parseInt(process.env.MAX_CONCURRENT_ENGINES || "10", 10);
const CACHE_SIZE = parseInt(process.env.CACHE_SIZE || "1000", 10);

// Engine pool and queue management
let activeEngines = 0;
const requestQueue = [];

// Simple LRU cache
const positionCache = new Map();
const cacheKeys = [];

function addToCache(key, value) {
  if (positionCache.has(key)) {
    const idx = cacheKeys.indexOf(key);
    if (idx > -1) cacheKeys.splice(idx, 1);
    cacheKeys.push(key);
    positionCache.set(key, value);
    return;
  }

  if (cacheKeys.length >= CACHE_SIZE) {
    const oldest = cacheKeys.shift();
    positionCache.delete(oldest);
  }

  cacheKeys.push(key);
  positionCache.set(key, value);
}

function getFromCache(key) {
  if (positionCache.has(key)) {
    const idx = cacheKeys.indexOf(key);
    if (idx > -1) {
      cacheKeys.splice(idx, 1);
      cacheKeys.push(key);
    }
    return positionCache.get(key);
  }
  return null;
}

// Process queue
function processQueue() {
  while (requestQueue.length > 0 && activeEngines < MAX_CONCURRENT_ENGINES) {
    const { resolve, reject, fen, depth } = requestQueue.shift();
    activeEngines++;

    askStockfishOnce(fen, depth)
      .then(result => {
        activeEngines--;
        resolve(result);
        processQueue();
      })
      .catch(err => {
        activeEngines--;
        reject(err);
        processQueue();
      });
  }
}

// Queue wrapper
function queueEngineRequest(fen, depth) {
  const cacheKey = `${fen}:${depth}`;
  const cached = getFromCache(cacheKey);
  if (cached) {
    console.log(`💾 Cache hit (${positionCache.size} cached)`);
    return Promise.resolve({ ...cached, fromCache: true });
  }

  return new Promise((resolve, reject) => {
    requestQueue.push({ resolve, reject, fen, depth });
    console.log(
      `📋 Queued (queue: ${requestQueue.length}, active: ${activeEngines}/${MAX_CONCURRENT_ENGINES})`
    );
    processQueue();
  }).then(result => {
    addToCache(cacheKey, result);
    return result;
  });
}

// Stockfish engine
function askStockfishOnce(fenOrStartpos, depth = DEFAULT_DEPTH) {
  console.log('engine')
  return new Promise((resolve, reject) => {
    const engine = spawn(STOCKFISH_PATH);
    let resolved = false;
    const topMap = {};
    let bestMove = null;
    let evaluation = null;

    const timer = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        console.warn("⚠️ Engine timeout");
        cleanup();
        const top = Object.keys(topMap)
          .sort((a, b) => Number(a) - Number(b))
          .map(k => topMap[k]);
        resolve({ best: bestMove, top, evaluation, timeout: true });
      }
    }, ENGINE_TIMEOUT_MS);

    const cleanup = () => {
      clearTimeout(timer);
      try {
        engine.stdin.end();
        engine.kill();
      } catch (e) {}
    };

    engine.on("error", err => {
      if (!resolved) {
        resolved = true;
        cleanup();
        reject(new Error(`Stockfish spawn error: ${err.message}`));
      }
    });

    engine.stderr.on("data", d => {
      console.error("STOCKFISH STDERR:", d.toString());
    });

    engine.stdout.on("data", data => {
      const lines = data
        .toString()
        .split(/\r?\n/)
        .map(l => l.trim())
        .filter(Boolean);

      for (const line of lines) {
        if (line === "uciok") {
          engine.stdin.write("isready\n");
          continue;
        }

        if (line === "readyok") {
          try {
            engine.stdin.write("setoption name MultiPV value 3\n");
            if (fenOrStartpos === "startpos") {
              engine.stdin.write("position startpos\n");
            } else {
              engine.stdin.write(`position fen ${fenOrStartpos}\n`);
            }
            engine.stdin.write(`go depth ${depth}\n`);
          } catch (e) {
            if (!resolved) {
              resolved = true;
              cleanup();
              reject(e);
            }
          }
          continue;
        }

        if (line.startsWith("info") && /multipv\s+\d+/.test(line) && /\bpv\b/.test(line)) {
          const mpMatch = line.match(/multipv\s+(\d+)/);
          const pvMatch = line.match(/\bpv\s+([a-h][1-8][a-h][1-8][qrbn]?)/);
          const cpMatch = line.match(/score cp (-?\d+)/);
          const mateMatch = line.match(/score mate (-?\d+)/);

          if (mpMatch && pvMatch) {
            const idx = Number(mpMatch[1]);
            const entry = topMap[idx] || { move: null, cp: null, mate: null };
            entry.move = pvMatch[1];
            if (cpMatch) entry.cp = Number(cpMatch[1]);
            if (mateMatch) entry.mate = Number(mateMatch[1]);
            topMap[idx] = entry;

            if (idx === 1) {
              if (mateMatch) {
                evaluation = { type: "mate", value: Number(mateMatch[1]) };
              } else if (cpMatch) {
                evaluation = { type: "cp", value: Number(cpMatch[1]) };
              }
            }
          }
          continue;
        }

        if (line.startsWith("bestmove")) {
          if (resolved) continue;

          const parts = line.split(/\s+/);
          bestMove = parts[1] && parts[1].trim();

          resolved = true;
          cleanup();

          const top = Object.keys(topMap)
            .map(k => ({ idx: Number(k), ...topMap[k] }))
            .sort((a, b) => a.idx - b.idx)
            .map(({ move, cp, mate }) => ({ move, cp: cp ?? null, mate: mate ?? null }));

          return resolve({ best: bestMove || null, top, evaluation });
        }
      }
    });

    engine.on("close", code => {
      if (!resolved) {
        resolved = true;
        cleanup();
        if (code !== 0) {
          reject(new Error(`Stockfish exited with code ${code}`));
        } else {
          const top = Object.keys(topMap)
            .sort((a, b) => Number(a) - Number(b))
            .map(k => topMap[k]);
          resolve({ best: bestMove, top, evaluation, earlyClose: true });
        }
      }
    });

    try {
      engine.stdin.write("uci\n");
    } catch (e) {
      if (!resolved) {
        resolved = true;
        cleanup();
        return reject(e);
      }
    }
  });
}

function randomLegalMoveFromFen(fen) {
  try {
    const chess = new Chess(fen === "startpos" ? undefined : fen);
    const moves = chess.moves({ verbose: true });
    if (!moves || moves.length === 0) return null;
    const mv = moves[Math.floor(Math.random() * moves.length)];
    return mv.from + mv.to + (mv.promotion || "");
  } catch (e) {
    console.error("Error generating random move:", e);
    return null;
  }
}

// POST /move
app.post("/move", async (req, res) => {
  console.time("⏱️  Total Request Time");

  try {
    const { fen, depth } = req.body;
    if (!fen) return res.status(400).json({ error: "Missing 'fen'" });

    const requestedDepth = depth || DEFAULT_DEPTH;
    if (requestedDepth < 1 || requestedDepth > 30) {
      return res.status(400).json({ error: "Depth must be between 1 and 30" });
    }

    console.log(`📊 Move request: depth=${requestedDepth}`);

    console.time("⚙️  Engine Time");
    const result = await queueEngineRequest(fen, requestedDepth);
    console.timeEnd("⚙️  Engine Time");

    if (result.best && result.best !== "(none)" && result.best !== "0000") {
      console.log(`✅ Move: ${result.best}${result.fromCache ? " (cached)" : ""}`);
      console.timeEnd("⏱️  Total Request Time");
      return res.json({ ...result, fallback: false });
    }

    console.warn("⚠️ No move, using random fallback");
    const fallback = randomLegalMoveFromFen(fen);

    if (fallback === null) {
      console.log("🏁 Game over");
      console.timeEnd("⏱️  Total Request Time");
      return res.json({ best: null, top: [], gameOver: true });
    }

    console.timeEnd("⏱️  Total Request Time");
    return res.json({ best: fallback, top: [], fallback: true });
  } catch (err) {
    console.error(`❌ ERROR:`, err);
    console.timeEnd("⏱️  Total Request Time");

    try {
      const { fen } = req.body || {};
      if (fen) {
        const fallback = randomLegalMoveFromFen(fen);
        if (fallback) {
          return res.json({ best: fallback, top: [], fallback: true, error: String(err) });
        }
      }
    } catch (e) {}

    return res.status(500).json({ error: String(err) });
  }
});

// POST /evaluate
app.post("/evaluate", async (req, res) => {
  console.time("⏱️  Eval Time");

  try {
    const { fen, depth } = req.body;
    if (!fen) return res.status(400).json({ error: "Missing 'fen'" });

    const requestedDepth = depth || Math.max(8, DEFAULT_DEPTH - 4);
    if (requestedDepth < 1 || requestedDepth > 30) {
      return res.status(400).json({ error: "Depth must be between 1 and 30" });
    }

    const result = await queueEngineRequest(fen, requestedDepth);

    if (!result.evaluation) {
      console.warn("⚠️ No evaluation");
      console.timeEnd("⏱️  Eval Time");
      return res.json({ evaluation: null });
    }

    console.log(
      `✅ Eval: ${result.evaluation.type} ${result.evaluation.value}${
        result.fromCache ? " (cached)" : ""
      }`
    );
    console.timeEnd("⏱️  Eval Time");

    return res.json({
      evaluation: result.evaluation,
      top: result.top || [],
    });
  } catch (err) {
    console.error(`❌ ERROR:`, err);
    console.timeEnd("⏱️  Eval Time");
    return res.status(500).json({ error: String(err) });
  }
});

// GET /stats
app.get("/stats", (req, res) => {
  res.json({
    activeEngines,
    queuedRequests: requestQueue.length,
    maxConcurrent: MAX_CONCURRENT_ENGINES,
    cacheSize: positionCache.size,
    maxCacheSize: CACHE_SIZE,
  });
});

// GET /health
app.get("/health", async (req, res) => {
  try {
    const testEngine = spawn(STOCKFISH_PATH);
    let responded = false;

    const timeout = setTimeout(() => {
      if (!responded) {
        responded = true;
        testEngine.kill();
        res.status(503).json({ ok: false, error: "Stockfish timeout" });
      }
    }, 2000);

    testEngine.stdout.on("data", data => {
      if (!responded && data.toString().includes("Stockfish")) {
        responded = true;
        clearTimeout(timeout);
        testEngine.kill();
        res.json({ ok: true, stockfish: "available" });
      }
    });

    testEngine.on("error", () => {
      if (!responded) {
        responded = true;
        clearTimeout(timeout);
        res.status(503).json({ ok: false, error: "Stockfish not found" });
      }
    });

    testEngine.stdin.write("uci\n");
  } catch (err) {
    res.status(503).json({ ok: false, error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 Stockfish backend on port ${PORT}`);
  console.log(`⚙️  Depth: ${DEFAULT_DEPTH}, Timeout: ${ENGINE_TIMEOUT_MS}ms`);
  console.log(`🔧 Max engines: ${MAX_CONCURRENT_ENGINES}, Cache: ${CACHE_SIZE}`);
});