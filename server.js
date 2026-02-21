const express = require('express');
const cors = require('cors');
// Ensure fetch is available (Native in Node 18+, polyfilled otherwise)
if (!globalThis.fetch) {
    globalThis.fetch = require('node-fetch');
}
const fetch = globalThis.fetch;
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;

// Global Cache for Crop Biology (Ensures consistent results for same crop)
const CROP_BIO_CACHE = {};

// Helper: Deterministic Random for unique signatures (Used for market data)
function getSeededRandom(seed) {
    let hash = 0;
    for (let i = 0; i < seed.length; i++) {
        hash = ((hash << 5) - hash) + seed.charCodeAt(i);
        hash |= 0;
    }
    const x = Math.sin(hash) * 10000;
    return x - Math.floor(x);
}

// Middleware
app.use(cors()); // Allow frontend to talk to backend
app.use(express.json()); // Parse JSON bodies
app.use(express.static('../')); // Serve static files from the root directory (where index.html is)

// Health Check
app.get('/', (req, res) => {
    res.sendFile('index.html', { root: '../' });
});


// --- DATABASE (Moved from Frontend) ---
const MARKET_DATA = {
    'Wheat': {
        'Azadpur (Delhi)': { current: 2150, peak: 2340, trend: [2100, 2150, 2180, 2240, 2300, 2280, 2340] },
        'Vashi (Mumbai)': { current: 2280, peak: 2450, trend: [2220, 2280, 2310, 2370, 2420, 2400, 2450] }
    },
    'Rice': {
        'Azadpur (Delhi)': { current: 3500, peak: 3800, trend: [3400, 3450, 3500, 3600, 3650, 3750, 3800] }
    }
};

const DISEASE_DB = {
    'Wheat': {
        'yellowing': {
            name: 'Yellow Rust',
            cause: 'Fungal Infection',
            chemical: 'Propiconazole 25% EC',
            organic: 'Neem Oil (3%) spray'
        }
    },
    'Rice': {
        'spots': {
            name: 'Brown Spot',
            cause: 'Fungal (Bipolaris oryzae)',
            chemical: 'Mancozeb 75 WP',
            organic: 'Pseudomonas fluorescens'
        }
    }
};

// --- ROUTES ---

// 1. Spoilage Prediction Route (Dynamic Biological Parameters + AI Advice)
app.post('/api/predict-spoilage', async (req, res) => {
    let { cropType, temp, humidity, days } = req.body;
    cropType = cropType.trim();

    try {
        // --- STEP 1: DYNAMIC PARAMETER EXTRACTION (AI-DRIVEN) ---
        let p;

        // Check Cache first for consistency
        if (CROP_BIO_CACHE[cropType]) {
            p = CROP_BIO_CACHE[cropType];
        } else {
            const paramPrompt = `For the crop "${cropType}", provide the following biological storage parameters in JSON format:
            {
              "tIdeal": <ideal_temp_celsius>,
              "hIdeal": <ideal_humidity_percent>,
              "tSens": <temp_sensitivity_coefficient_0.01_to_0.30>,
              "hSens": <humidity_sensitivity_coefficient_0.01_to_0.20>,
              "shelf": <max_shelf_life_days_under_ideal_conditions>
            }
            Return ONLY the JSON.`;

            const paramResponse = await fetch(`https://api.groq.com/openai/v1/chat/completions`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${process.env.GROQ_API_KEY}`
                },
                body: JSON.stringify({
                    model: "llama-3.1-8b-instant",
                    messages: [{ role: "user", content: paramPrompt }],
                    response_format: { type: "json_object" },
                    temperature: 0 // STABILIZATION: Force consistent output
                })
            });

            const paramData = await paramResponse.json();
            const rawContent = paramData.choices[0].message.content;
            let rawObj = typeof rawContent === 'object' ? rawContent : JSON.parse(rawContent);

            // Handle nesting
            if (rawObj[cropType]) {
                p = rawObj[cropType];
            } else if (Object.keys(rawObj).length === 1 && typeof Object.values(rawObj)[0] === 'object') {
                p = Object.values(rawObj)[0];
            } else {
                p = rawObj;
            }

            // Normalize and Cache
            p = {
                tIdeal: parseFloat(p.tIdeal) || 15,
                hIdeal: parseFloat(p.hIdeal) || 50,
                tSens: parseFloat(p.tSens) || 0.1,
                hSens: parseFloat(p.hSens) || 0.05,
                shelf: parseFloat(p.shelf) || 30
            };
            CROP_BIO_CACHE[cropType] = p;
        }

        // --- STEP 2: MATHEMATICAL MODEL (BSI) ---

        // 1. Thermal Stress
        const tempDiff = Math.max(0, parseFloat(temp) - p.tIdeal);
        const thermalStress = Math.exp(tempDiff * p.tSens);

        // 2. Hydraulic Stress
        const humDiff = Math.abs(parseFloat(humidity) - p.hIdeal);
        const hydraulicStress = 1 + (Math.pow(humDiff, 2) * p.hSens * 0.01);

        // 3. Temporal Decay
        const timeFactor = parseFloat(days) / p.shelf;

        // 4. Combine
        let risk = (thermalStress * hydraulicStress) * timeFactor * 50;

        // Cap risk
        risk = Math.min(Math.max(risk, 2), 99);
        const isHighRisk = risk > 50;

        // --- STEP 3: CONTEXTUAL RECOMMENDATION ---
        const advicePrompt = `Calculated Spoilage Risk for ${cropType} is ${risk.toFixed(1)}%. 
        Conditions: Temp ${temp}°C, Humidity ${humidity}%, Duration ${days} days.
        (Biological basis: Ideal Temp ${p.tIdeal}°C, Ideal Humidity ${p.hIdeal}%).
        Provide one sentence of professional agricultural storage advice focusing on risk mitigation.`;

        const adviceResponse = await fetch(`https://api.groq.com/openai/v1/chat/completions`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${process.env.GROQ_API_KEY}`
            },
            body: JSON.stringify({
                model: "llama-3.3-70b-versatile",
                messages: [
                    { role: "system", content: "You are a professional post-harvest technologist. Be concise." },
                    { role: "user", content: advicePrompt }
                ]
            })
        });

        const adviceData = await adviceResponse.json();
        const recommendation = adviceData.choices?.[0]?.message?.content ||
            (isHighRisk ? `Warning: High risk for ${cropType}. Improve storage conditions immediately.` : `Conditions stable.`);

        res.json({
            risk,
            isHighRisk,
            recommendation,
            meta: { tIdeal: p.tIdeal, hIdeal: p.hIdeal }
        });

    } catch (error) {
        console.error("Spoilage Prediction API Error:", error);
        res.status(500).json({ error: "Failed to process prediction" });
    }
});

// In-memory cache to ensure consistent data for the day
const dailyMarketCache = {};

// 2. Market Data Route (Aggregates Real/AI Data with Daily Consistency)
app.get('/api/market', async (req, res) => {
    const { crop, region } = req.query;
    const today = new Date().toISOString().split('T')[0]; // YYYY-MM-DD
    const cacheKey = `${today}-${crop}-${region}`;

    // 1. Check Cache first (Ensures data doesn't change on every click today)
    if (dailyMarketCache[cacheKey]) {
        return res.json(dailyMarketCache[cacheKey]);
    }

    let marketData = null;

    // 2. Check internal "Database" (Simulating Real API Source)
    if (MARKET_DATA[crop] && MARKET_DATA[crop][region]) {
        const baseData = MARKET_DATA[crop][region];
        // Use deterministic variation based on date (not random per request)
        const rand = getSeededRandom(cacheKey);
        const variation = Math.floor((rand * 40) - 20); // +/- 20 daily fluctuation

        marketData = {
            current: baseData.current + variation,
            peak: baseData.peak + variation,
            trend: baseData.trend.map(p => p + variation)
        };
    }

    // 3. If not in DB, use Gemini AI to fetch/estimate real-world data
    if (!marketData) {
        try {
            const prompt = `Get current market price for ${crop} in ${region} India. Return JSON: { "current": number, "peak": number, "trend": [7 numbers representing last 7 days] }. Use real data if available.`;
            const aiResponse = await fetch(`https://api.groq.com/openai/v1/chat/completions`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${process.env.GROQ_API_KEY}`
                },
                body: JSON.stringify({
                    model: "llama-3.3-70b-versatile",
                    messages: [
                        { role: "system", content: "You are a specialized agricultural market analyzer. Always return valid JSON." },
                        { role: "user", content: prompt }
                    ],
                    response_format: { type: "json_object" }
                })
            });

            const data = await aiResponse.json();

            if (data.error) {
                console.error("Groq API Error:", data.error);
                return res.status(500).json({ error: "AI service disabled" });
            }

            const text = data.choices?.[0]?.message?.content;
            if (text) {
                marketData = JSON.parse(text);
            }
        } catch (error) {
            console.error("AI Fetch Error:", error);
        }
    }

    // 4. Cache and Return
    if (marketData) {
        dailyMarketCache[cacheKey] = marketData;
        return res.json(marketData);
    }

    res.status(500).json({ error: "Failed to fetch market data" });
});

// 3. Disease Diagnosis Route
app.get('/api/disease', (req, res) => {
    const { crop, symptom } = req.query;

    if (DISEASE_DB[crop] && DISEASE_DB[crop][symptom]) {
        res.json(DISEASE_DB[crop][symptom]);
    } else {
        res.status(404).json({ error: "Disease not found in database" });
    }
});

// 4. Weather Proxy (Hides API implementation details)
app.get('/api/weather', async (req, res) => {
    const { lat, lng } = req.query;
    try {
        const response = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}&current=temperature_2m,relative_humidity_2m`);
        const data = await response.json();
        res.json(data);
    } catch (error) {
        res.status(500).json({ error: "Weather service unavailable" });
    }
});

// 5. AI Analyze Route (Proxy for Gemini)
app.post('/api/ai/analyze', async (req, res) => {
    const { prompt } = req.body;
    try {
        const aiResponse = await fetch(`https://api.groq.com/openai/v1/chat/completions`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${process.env.GROQ_API_KEY}`
            },
            body: JSON.stringify({
                model: "llama-3.3-70b-versatile",
                messages: [
                    { role: "system", content: "You are a professional agricultural AI assistant. Provide concise, actionable advice." },
                    { role: "user", content: prompt }
                ]
            })
        });
        const data = await aiResponse.json();
        // Handle potential errors from Groq API
        if (data.error) {
            console.error("Groq API Error:", data.error);
            return res.status(500).json({ error: data.error.message || "AI service error" });
        }

        // Transform Groq response to match what the frontend expects (previously Gemini format)
        // Frontend expects data.candidates[0].content.parts[0].text
        const formattedResponse = {
            candidates: [{
                content: {
                    parts: [{
                        text: data.choices?.[0]?.message?.content
                    }]
                }
            }]
        };
        res.json(formattedResponse);
    } catch (error) {
        console.error("AI Analyze Error:", error);
        res.status(500).json({ error: "Failed to analyze with AI" });
    }
});


// Start Server
app.listen(PORT, () => {
    console.log(`✅ Backend running at http://localhost:${PORT}`);
});
