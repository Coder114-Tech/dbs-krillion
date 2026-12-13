// dbs-krillion/netlify/functions/api.js
const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9\s]/g, "").trim();

function parseCSVRow(row) {
  const cols = [];
  let cur = "", inQuotes = false;
  for (let i = 0; i < row.length; i++) {
    const ch = row[i];
    if (ch === '"' && row[i + 1] === '"') {
      cur += '"';
      i++;
    } else if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === "," && !inQuotes) {
      cols.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  cols.push(cur.trim());
  return cols;
}

async function fetchAllPrompts() {
  const csvUrl = process.env.SHEET_CSV_URL;
  if (!csvUrl) throw new Error("Missing SHEET_CSV_URL environment variable");

  const res = await fetch(csvUrl);
  const text = await res.text();
  const lines = text.split(/\r?\n/).slice(1).filter(Boolean);

  return lines.map((line) => {
    const [date, q, gem, p10, p15, p30, p60, p85] = parseCSVRow(line);
    const answers = [];
    const addTier = (str, pts) => {
      if (!str) return;
      str.split(",").map((s) => s.trim()).filter(Boolean).forEach((name) => {
        answers.push({ name, pts });
      });
    };
    addTier(gem, 100);
    addTier(p10, 10);
    addTier(p15, 15);
    addTier(p30, 30);
    addTier(p60, 60);
    addTier(p85, 85);
    return { date: date || "POOL", q, gem: gem || "Unknown", answers };
  });
}

function getHKDate() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Hong_Kong" });
}

function selectDeck(allPrompts, randomMode = false) {
  const today = getHKDate();
  if (!randomMode) {
    const scheduled = allPrompts.filter((p) => p.date === today);
    if (scheduled.length >= 7) return { today, deck: scheduled.slice(0, 7) };
  }

  const copy = [...allPrompts];
  let seed = randomMode ? Math.floor(Math.random() * 999999) : Number(today.replace(/-/g, ""));
  for (let i = copy.length - 1; i > 0; i--) {
    seed = (seed * 9301 + 49297) % 233280;
    const j = Math.floor((seed / 233280) * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return { today, deck: copy.slice(0, 7) };
}

function snapToTier(rawPts) {
  const tiers = [10, 15, 30, 60, 85, 100];
  return tiers.reduce((prev, curr) =>
    Math.abs(curr - rawPts) < Math.abs(prev - rawPts) ? curr : prev
  );
}

async function judgeWithDeepSeek(promptObj, guess) {
  const key = process.env.DEEPSEEK_API_KEY;
  if (!key) return { valid: false, pts: 0, reason: "Not in bank" };

  // 1. Live Web Search
  let webContext = "No live web results found.";
  try {
    const searchRes = await fetch("https://api.deepseek.com/v1/tools/search", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        query: `"Diocesan Boys' School" "${guess}"`.slice(0, 128),
        count: 5
      })
    });
    if (searchRes.ok) {
      const searchData = await searchRes.json();
      const hits = searchData.results || [];
      if (hits.length > 0) {
        webContext = hits.slice(0, 3).map((r) => `- ${r.title}: ${r.snippet}`).join("\n");
      }
    }
  } catch (e) {}

  // 2. Calibrated Tier Ranking (with 1 auto-retry on blank response)
  const anchors = promptObj.answers.map((a) => `${a.name} (${a.pts})`).join(", ");

  for (let attempt = 1; attempt <= 2; attempt++) {
    const res = await fetch("https://api.deepseek.com/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: "deepseek-flash",
        temperature: 0,
        max_tokens: 2048,
        reasoning_effort: "low",
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content: `You are a trivia judge for Diocesan Boys' School (DBS, Hong Kong). Verify if the player's answer is factually valid for the prompt using the web snippets and your knowledge. Assign one of these EXACT point tiers: 10 (Plankton), 15 (Too Clever), 30 (Schooler), 60 (Rare), 85 (Deep Cut), 100 (One in a Krillion). Output compact single-line valid json only, with no extra whitespace: {"valid":true,"canonical_name":"Orienteering","pts":85,"reason":"Confirmed DBS sport."}`
          },
          {
            role: "user",
            content: `Prompt: "${promptObj.q}"\nAnchors: [${anchors}]\nAnswer: "${guess}"\nWeb snippets:\n${webContext}`
          }
        ]
      })
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.error?.message || `HTTP ${res.status}`);

    const raw = data.choices?.[0]?.message?.content?.trim();
    if (raw) return JSON.parse(raw);
  }

  return { valid: false, pts: 0, reason: "Could not verify answer" };
}

exports.handler = async (event) => {
  const json = (status, body) => ({
    statusCode: status,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });

  try {
    const allPrompts = await fetchAllPrompts();

    // GET: Send ONLY the 7 question texts (answers & gems stay hidden on server)
    if (event.httpMethod === "GET") {
      const randomMode = event.queryStringParameters?.mode === "random";
      const { today, deck } = selectDeck(allPrompts, randomMode);
      return json(200, { today, questions: deck.map((p) => p.q) });
    }

    // POST: Grade a guess OR reveal 100pt gems after round 7 finishes
    if (event.httpMethod === "POST") {
      const body = JSON.parse(event.body || "{}");

      if (body.action === "gems") {
        const gems = (body.questions || []).map(
          (q) => allPrompts.find((p) => p.q === q)?.gem || "—"
        );
        return json(200, { gems });
      }

      const promptObj = allPrompts.find((p) => p.q === body.question);
      if (!promptObj) return json(400, { error: "Unknown question" });

      const clean = norm(body.guess);
      const hit = promptObj.answers.find((a) => norm(a.name) === clean);
      if (hit) {
        return json(200, { answer: hit.name, pts: hit.pts, reason: `Sank ${hit.pts * 10}m!` });
      }

      const ai = await judgeWithDeepSeek(promptObj, body.guess);
      if (ai.valid) {
        const pts = snapToTier(Number(ai.pts) || 85);
        return json(200, {
          answer: ai.canonical_name || body.guess,
          pts,
          reason: ai.reason || `Sank ${pts * 10}m!`
        });
      }

      return json(200, { answer: body.guess, pts: 0, reason: ai.reason || "Not verified" });
    }

    return json(405, { error: "Method not allowed" });
  } catch (err) {
    return json(500, { error: err.message });
  }
};