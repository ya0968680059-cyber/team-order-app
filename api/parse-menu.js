// Vercel Serverless Function：POST /api/parse-menu
// 輸入：{ url } 或 { imageBase64, mediaType }
// 輸出：{ storeName, items: [{ name, price, spec, addon, category }] }
// 使用 Google Gemini API（免費額度）。需在 Vercel 設定環境變數 GEMINI_API_KEY（選填：GEMINI_MODEL）

// 依序嘗試：若某個模型不存在(404)或今日免費額度用完(429)，自動換下一個
const MODELS = [process.env.GEMINI_MODEL, 'gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-2.5-flash']
  .filter(Boolean)
  .filter((m, i, a) => a.indexOf(m) === i);

const SYSTEM_PROMPT = `你是菜單數位化助理。請仔細檢視提供的菜單（圖片、PDF 或網頁文字），把所有品項整理成固定的 5 個欄位，並以 JSON 回傳。

欄位規則：
1. name（品項）：只留中文，若有英文、越南文等其他語言一律不要。
2. price（價格）：基準價格，純數字。若同品項有小/大等多種價格，取最小的那個當基準價。
3. spec（規格）：僅單選。多個規格組用半形分號 ; 分隔，同組內的選項用半形斜線 / 分隔；有加減價用半形冒號 : 標示。例如「小/大:10」表示大份加 10 元；「不辣/小辣/中辣/大辣」為另一組規格，兩組合起來是「小/大:10;不辣/小辣/中辣/大辣」。沒有規格就留空字串。
4. addon（加點）：可複選。多個加點組用 ; 分隔，組內選項用 / 分隔，選項與加價用 : 標示，例如「加蛋:15/加高麗菜:15/加肉:30;不加蔥/不加蒜」。沒有就留空字串。
5. category（類別）：只能是「餐點」、「飲料」、「湯品」三者擇一，不可出現其他字眼。

注意事項：
- 仔細檢視所有品項、價格、規格與加點，不要漏掉。
- 同品項不同規格（例如小/大）要放在同一列，不要拆成兩列。
- 若同品項大小價格不同，以最小價格當 price，其餘差額用 spec 的 : 表示（例如小50、大70 → price 50、spec「小/大:20」）。
- 溫度（冰/熱）、甜度、辣度等屬於規格；加料、加蛋、加肉等屬於加點。
- 看不清楚或不確定的內容不要亂猜，寧可留空。
- store_name 填店家名稱，看不出來就填空字串。`;

const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    store_name: { type: 'STRING' },
    items: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING' },
          price: { type: 'NUMBER' },
          spec: { type: 'STRING' },
          addon: { type: 'STRING' },
          category: { type: 'STRING', enum: ['餐點', '飲料', '湯品'] }
        },
        required: ['name', 'price', 'spec', 'addon', 'category']
      }
    }
  },
  required: ['store_name', 'items']
};

// 擋掉內網／本機位址，避免被拿來打內部服務（SSRF）
function isBlockedHost(hostname) {
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (/^\[?(::1|fe80:|fc|fd)/i.test(h)) return true;
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
  }
  return false;
}

function htmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|li|tr|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t\u3000]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

async function buildContentFromUrl(rawUrl) {
  let u;
  try { u = new URL(rawUrl); } catch (_) { throw new Error('網址格式不正確'); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('只支援 http / https 網址');
  if (isBlockedHost(u.hostname)) throw new Error('不允許的網址');

  const resp = await fetch(u.toString(), {
    redirect: 'follow',
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MenuReader/1.0)', 'Accept': '*/*' },
    signal: AbortSignal.timeout(20000)
  });
  if (!resp.ok) throw new Error(`抓取網址失敗（HTTP ${resp.status}），這個網站可能擋住機器讀取，請改用截圖上傳`);
  if (resp.url && isBlockedHost(new URL(resp.url).hostname)) throw new Error('不允許的網址');

  const ctype = (resp.headers.get('content-type') || '').toLowerCase();
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.length > 20 * 1024 * 1024) throw new Error('檔案太大（超過 20MB）');

  if (ctype.startsWith('image/')) {
    const mt = ctype.split(';')[0].trim();
    if (!['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(mt)) throw new Error('不支援的圖片格式：' + mt);
    return [{ inlineData: { mimeType: mt, data: buf.toString('base64') } }];
  }
  if (ctype.includes('application/pdf')) {
    return [{ inlineData: { mimeType: 'application/pdf', data: buf.toString('base64') } }];
  }

  // 一般網頁：取文字；文字太少代表是動態載入或需登入的頁面
  const text = htmlToText(buf.toString('utf-8')).slice(0, 80000);
  if (text.length < 150) {
    throw new Error('這個網頁抓不到足夠的菜單文字（可能需登入或是動態載入），請改用菜單截圖上傳');
  }
  return [{ text: '以下是店家點餐網頁擷取到的文字內容：\n\n' + text }];
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method Not Allowed' });
    return;
  }
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    res.status(500).json({ error: '伺服器尚未設定 GEMINI_API_KEY 環境變數' });
    return;
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    let content;
    if (body.imageBase64) {
      const mt = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(body.mediaType) ? body.mediaType : 'image/jpeg';
      content = [{ inlineData: { mimeType: mt, data: body.imageBase64 } }];
    } else if (body.url) {
      content = await buildContentFromUrl(String(body.url));
    } else {
      res.status(400).json({ error: '請提供 url 或 imageBase64' });
      return;
    }
    content.push({ text: '請辨識這份菜單，並依規定的 JSON 格式回傳完整品項。' });

    let parsed = null;
    let lastErr = '';
    for (const model of MODELS) {
      const apiResp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
            contents: [{ role: 'user', parts: content }],
            generationConfig: {
              responseMimeType: 'application/json',
              responseSchema: RESPONSE_SCHEMA,
              temperature: 0.1,
              maxOutputTokens: 16000
            }
          })
        }
      );
      const data = await apiResp.json().catch(() => ({}));
      if (!apiResp.ok) {
        lastErr = (data && data.error && data.error.message) || ('Gemini API HTTP ' + apiResp.status);
        if (apiResp.status === 404 || apiResp.status === 429 || apiResp.status === 503) continue; // 換下一個模型
        res.status(502).json({ error: lastErr });
        return;
      }
      const txt = (((data.candidates || [])[0] || {}).content || {}).parts;
      const raw = Array.isArray(txt) ? txt.map(p => p.text || '').join('') : '';
      try {
        parsed = JSON.parse(raw.replace(/^```json\s*|```$/g, '').trim());
        break;
      } catch (_) {
        lastErr = 'AI 回傳的內容格式不正確，請換一張更清楚的圖片再試';
      }
    }
    if (!parsed) {
      res.status(502).json({ error: lastErr.includes('quota') || lastErr.includes('exhausted') ? '今日 Gemini 免費額度已用完，請明天再試（或稍候一分鐘再試）。' : (lastErr || 'AI 沒有回傳可用的內容') });
      return;
    }
    const tu = { input: parsed };

    const items = (Array.isArray(tu.input.items) ? tu.input.items : [])
      .map(i => ({
        name: String(i.name || '').trim(),
        price: Math.max(0, Math.round(Number(i.price) || 0)),
        spec: String(i.spec || '').trim(),
        addon: String(i.addon || '').trim(),
        category: ['餐點', '飲料', '湯品'].includes(i.category) ? i.category : '餐點'
      }))
      .filter(i => i.name);

    if (!items.length) {
      res.status(422).json({ error: '沒有辨識出任何品項，請確認圖片是菜單、字跡是否清楚' });
      return;
    }
    res.status(200).json({ storeName: String(tu.input.store_name || '').trim(), items });
  } catch (err) {
    res.status(500).json({ error: err.message || String(err) });
  }
};

module.exports.config = { maxDuration: 60 };
