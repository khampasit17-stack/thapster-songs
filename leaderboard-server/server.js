require("dotenv").config();
const dns = require("dns");
if (process.platform === "win32") {
  dns.setServers(["1.1.1.1", "8.8.8.8"]);
}
const express = require("express");
const cors = require("cors");
const { MongoClient } = require("mongodb");

const app = express();
app.use(cors());
app.use(express.json({ limit: "64kb" }));

const PORT = Number(process.env.PORT || 8765);
const MONGODB_URI = (process.env.MONGODB_URI || "").trim();
const DB_NAME = (process.env.DB_NAME || "thapster").trim();
const COLLECTION_NAME = "scores";

let mongoClient = null;
let scoresCol = null;
let dbConnectPromise = null;

async function getScoresCollection() {
  if (scoresCol) return scoresCol;
  if (!MONGODB_URI) {
    throw new Error("MONGODB_URI is not configured in .env or environment variables");
  }
  if (!dbConnectPromise) {
    dbConnectPromise = (async () => {
      mongoClient = new MongoClient(MONGODB_URI, {
        maxPoolSize: 10,
        serverSelectionTimeoutMS: 8000,
      });
      await mongoClient.connect();
      const db = mongoClient.db(DB_NAME);
      const col = db.collection(COLLECTION_NAME);

      // Unique per player + song + mode + difficulty + thapsterMode (stores each player's personal best)
      await col.createIndex(
        { songId: 1, mode: 1, difficulty: 1, isThapsterMode: 1, playerId: 1 },
        { unique: true, name: "uniq_player_song_chart" }
      );
      // Fast Top 10 leaderboard query index
      await col.createIndex(
        { songId: 1, mode: 1, difficulty: 1, isThapsterMode: 1, score: -1, maxCombo: -1, updatedAt: 1 },
        { name: "idx_leaderboard_top10" }
      );

      scoresCol = col;
      console.log(`[MongoDB] Connected to database "${DB_NAME}" (collection "${COLLECTION_NAME}")`);
      return col;
    })().catch((err) => {
      dbConnectPromise = null;
      throw err;
    });
  }
  return dbConnectPromise;
}

function parseBool(v) {
  if (typeof v === "boolean") return v;
  const s = String(v || "").trim().toLowerCase();
  return s === "1" || s === "true" || s === "yes";
}

function cleanStr(v, maxLen, fallback) {
  const s = String(v == null ? "" : v).trim();
  if (!s) return fallback;
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function cleanInt(v, min, max) {
  const n = Math.floor(Number(v) || 0);
  return Math.max(min, Math.min(max, n));
}

async function queryTop10(col, songId, mode, difficulty, isThapsterMode) {
  const docs = await col
    .find(
      { songId, mode, difficulty, isThapsterMode },
      { projection: { _id: 0, playerId: 1, playerName: 1, score: 1, maxCombo: 1, rank: 1 } }
    )
    .sort({ score: -1, maxCombo: -1, updatedAt: 1 })
    .limit(10)
    .toArray();

  return docs.map((d, idx) => ({
    position: idx + 1,
    playerName: d.playerName || "Player",
    score: d.score || 0,
    maxCombo: d.maxCombo || 0,
    rank: d.rank || "-",
    playerId: d.playerId || "",
  }));
}

// Health check
app.get("/health", async (_req, res) => {
  try {
    const col = await getScoresCollection();
    const totalRecords = await col.estimatedDocumentCount();
    res.json({ ok: true, db: DB_NAME, connected: true, totalRecords });
  } catch (err) {
    res.status(500).json({ ok: false, connected: false, error: err.message });
  }
});

// POST /api/score — Called by Thapster OnlineServerClient.SubmitScore
app.post("/api/score", async (req, res) => {
  try {
    const col = await getScoresCollection();
    const b = req.body || {};

    const songId = cleanStr(b.songId, 80, "");
    const playerId = cleanStr(b.playerId, 80, "");
    if (!songId || !playerId) {
      return res.status(400).json({ ok: false, error: "songId and playerId are required" });
    }

    const playerName = cleanStr(b.playerName, 24, "Player");
    const mode = cleanStr(b.mode, 16, "lane5");
    const difficulty = cleanStr(b.difficulty, 16, "hard");
    const isThapsterMode = parseBool(b.isThapsterMode);

    const score = cleanInt(b.score, 0, 50000000);
    const maxCombo = cleanInt(b.maxCombo, 0, 50000);
    const perfect = cleanInt(b.perfect, 0, 50000);
    const great = cleanInt(b.great, 0, 50000);
    const cool = cleanInt(b.cool, 0, 50000);
    const bad = cleanInt(b.bad, 0, 50000);
    const miss = cleanInt(b.miss, 0, 50000);
    const rank = cleanStr(b.rank, 8, "-");

    const filter = { songId, mode, difficulty, isThapsterMode, playerId };
    const existing = await col.findOne(filter);
    const now = new Date();

    if (!existing) {
      await col.insertOne({
        ...filter,
        playerName,
        score,
        maxCombo,
        perfect,
        great,
        cool,
        bad,
        miss,
        rank,
        playCount: 1,
        createdAt: now,
        updatedAt: now,
      });
    } else if (score > (existing.score || 0)) {
      await col.updateOne(filter, {
        $set: {
          playerName,
          score,
          maxCombo,
          perfect,
          great,
          cool,
          bad,
          miss,
          rank,
          updatedAt: now,
        },
        $inc: { playCount: 1 },
      });
    } else {
      // Keep higher score, but refresh playerName and playCount
      await col.updateOne(filter, {
        $set: { playerName, lastPlayedAt: now },
        $inc: { playCount: 1 },
      });
    }

    const entries = await queryTop10(col, songId, mode, difficulty, isThapsterMode);
    return res.json({ ok: true, songId, entries });
  } catch (err) {
    console.error("[POST /api/score] Error:", err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// GET /api/leaderboard — Called by Thapster OnlineServerClient.FetchLeaderboard
app.get("/api/leaderboard", async (req, res) => {
  try {
    const col = await getScoresCollection();
    const songId = cleanStr(req.query.songId, 80, "");
    if (!songId) {
      return res.status(400).json({ ok: false, error: "songId is required" });
    }
    const mode = cleanStr(req.query.mode, 16, "lane5");
    const difficulty = cleanStr(req.query.difficulty, 16, "hard");
    const isThapsterMode = parseBool(req.query.isThapsterMode);

    const entries = await queryTop10(col, songId, mode, difficulty, isThapsterMode);
    return res.json({ ok: true, songId, entries });
  } catch (err) {
    console.error("[GET /api/leaderboard] Error:", err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// GET /api/songs — List all songs with recorded scores (for web dashboard)
app.get("/api/songs", async (_req, res) => {
  try {
    const col = await getScoresCollection();
    const summary = await col
      .aggregate([
        {
          $group: {
            _id: {
              songId: "$songId",
              mode: "$mode",
              difficulty: "$difficulty",
              isThapsterMode: "$isThapsterMode",
            },
            players: { $sum: 1 },
            topScore: { $max: "$score" },
          },
        },
        { $sort: { "_id.songId": 1, "_id.mode": 1 } },
      ])
      .toArray();

    res.json({
      ok: true,
      charts: summary.map((s) => ({
        songId: s._id.songId,
        mode: s._id.mode,
        difficulty: s._id.difficulty,
        isThapsterMode: s._id.isThapsterMode,
        players: s.players,
        topScore: s.topScore,
      })),
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Sleek built-in Web Dashboard at /
app.get("/", (_req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(`<!DOCTYPE html>
<html lang="th">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Thapster Online Leaderboard (MongoDB)</title>
<style>
  body { margin:0; font-family: "Segoe UI", sans-serif; background:#080c1c; color:#e2e8f0; padding:24px; }
  .wrap { max-width:900px; margin:0 auto; }
  h1 { margin:0 0 8px; color:#38bdf8; letter-spacing:1px; }
  .sub { color:#94a3b8; margin-bottom:20px; font-size:14px; }
  .bar { display:flex; gap:10px; flex-wrap:wrap; margin-bottom:18px; }
  select, button { background:#111a33; color:#f8fafc; border:1px solid #2b3f6b; border-radius:8px; padding:10px 14px; font-size:14px; }
  button { background:linear-gradient(90deg,#0ea5e9,#ec4899); border:none; font-weight:700; cursor:pointer; }
  .card { background:#0f172a; border:1px solid #1e293b; border-radius:14px; overflow:hidden; }
  table { width:100%; border-collapse:collapse; }
  th, td { padding:12px 16px; text-align:left; border-bottom:1px solid #1e293b; }
  th { color:#7dd3fc; font-size:13px; text-transform:uppercase; }
  .num { text-align:right; font-variant-numeric:tabular-nums; font-weight:700; }
  .rank { color:#fbbf24; font-weight:700; }
  .empty { padding:32px; text-align:center; color:#94a3b8; }
</style>
</head>
<body>
<div class="wrap">
  <h1>THAPSTER ONLINE LEADERBOARD</h1>
  <div class="sub">MongoDB Live Top 10 Rankings</div>
  <div class="bar">
    <select id="chartSelect"></select>
    <button onclick="loadAll()">↻ Refresh</button>
  </div>
  <div class="card">
    <table>
      <thead><tr><th>#</th><th>Player</th><th>Rank</th><th class="num">Max Combo</th><th class="num">Score</th></tr></thead>
      <tbody id="rows"><tr><td colspan="5" class="empty">Loading...</td></tr></tbody>
    </table>
  </div>
</div>
<script>
let charts = [];
async function loadAll() {
  const sel = document.getElementById('chartSelect');
  const r = await fetch('/api/songs');
  const d = await r.json();
  charts = (d.ok && d.charts) ? d.charts : [];
  sel.innerHTML = charts.length
    ? charts.map((c,i) => '<option value="'+i+'">'+c.songId+' ('+c.mode+' / '+c.difficulty+(c.isThapsterMode?' / TM':'')+') - '+c.players+' players</option>').join('')
    : '<option value="">No scores yet</option>';
  if (charts.length) loadBoard(0);
  else document.getElementById('rows').innerHTML = '<tr><td colspan="5" class="empty">ยังไม่มีคะแนนในฐานข้อมูล</td></tr>';
}
async function loadBoard(idx) {
  const c = charts[idx];
  if (!c) return;
  const q = new URLSearchParams({ songId: c.songId, mode: c.mode, difficulty: c.difficulty, isThapsterMode: c.isThapsterMode ? '1' : '0' });
  const r = await fetch('/api/leaderboard?' + q.toString());
  const d = await r.json();
  const list = (d.ok && d.entries) ? d.entries : [];
  document.getElementById('rows').innerHTML = list.length
    ? list.map(e => '<tr><td>#'+e.position+'</td><td>'+e.playerName+'</td><td class="rank">'+e.rank+'</td><td class="num">'+e.maxCombo+'</td><td class="num">'+Number(e.score).toLocaleString()+'</td></tr>').join('')
    : '<tr><td colspan="5" class="empty">No scores yet</td></tr>';
}
document.getElementById('chartSelect').addEventListener('change', e => loadBoard(e.target.value));
loadAll();
</script>
</body>
</html>`);
});

if (require.main === module) {
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`[Thapster Leaderboard] Listening on http://0.0.0.0:${PORT}`);
    if (!MONGODB_URI) {
      console.warn("[Thapster Leaderboard] WARNING: MONGODB_URI is not set yet. Create .env from .env.example!");
    } else {
      getScoresCollection().catch((err) => console.error("[MongoDB] Startup connect failed:", err.message));
    }
  });
}

module.exports = app;
