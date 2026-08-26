const express = require('express');
const cors = require('cors');
const path = require('path');

// ===== FIREBASE INIT (Admin SDK) =====
const { initializeApp, cert, getApps } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');

let serviceAccount;
if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
} else {
    serviceAccount = require('./serviceAccountKey.json');
}

if (!getApps().length) {
    initializeApp({ credential: cert(serviceAccount) });
}
const db = getFirestore();

// Firestore collections (struktur: guru, dispensasi, dev-logs)
const dispensasiCol = db.collection('dispensasi');
const guruCol = db.collection('guru');
const lokasiCol = db.collection('lokasi');
const devLogsCol = db.collection('dev-logs');
const aiHistoryCol = db.collection('ai_chat_history');
const devSettingsCol = db.collection('dev_settings');

// ===== EXPRESS =====
const app = express();
app.use(cors());
app.use(express.json());

// ===== UTILS =====
async function logActivity(aksi, detail = null) {
    try {
        await devLogsCol.add({ aksi, detail, timestamp: new Date().toISOString() });
    } catch (_) { }
}

function generateKode() {
    const year = new Date().getFullYear();
    const rand = Math.floor(Math.random() * 90000) + 10000;
    return `DISP-${year}-${rand}`;
}

function generateToken(prefix, id) {
    return Buffer.from(`${prefix}:${id}:${Date.now()}`).toString('base64');
}

// ===== SPAM DETECTION =====
// Deteksi: nama random (bukan nama asli, bukan "tes") + waktu hampir bersamaan (dalam 30 detik)
const recentSubmissions = []; // { nama, timestamp }
const SPAM_WINDOW_MS = 30000; // 30 detik

function isLikelyRealName(nama) {
    if (!nama) return false;
    const lower = nama.toLowerCase().trim();
    // Allow "tes" / "test" as special case
    if (lower === 'tes' || lower === 'test') return true;
    // Must be at least 4 chars, contain at least one space or be a recognizable word
    if (lower.length < 4) return false;
    // Detect random-looking names: mostly consonants, no vowels, or random chars
    const vowels = (lower.match(/[aiueo]/g) || []).length;
    const total = lower.replace(/\s/g, '').length;
    if (total > 0 && vowels / total < 0.15) return false; // too few vowels = random
    // Detect names with numbers or special chars (except space, dot, apostrophe)
    if (/[0-9!@#$%^&*()+=\[\]{}<>?]/.test(lower)) return false;
    return true;
}

function checkSpam(nama) {
    const now = Date.now();
    // Clean old entries
    const cutoff = now - SPAM_WINDOW_MS;
    while (recentSubmissions.length && recentSubmissions[0].timestamp < cutoff) {
        recentSubmissions.shift();
    }

    const lower = nama.toLowerCase().trim();
    const isTes = lower === 'tes' || lower === 'test';
    const isReal = isLikelyRealName(nama);

    if (!isReal && !isTes) {
        // Random name – check if there are recent submissions in the window
        const recentCount = recentSubmissions.filter(s => !isLikelyRealName(s.nama) && s.nama.toLowerCase() !== 'tes').length;
        if (recentCount >= 1) {
            return true; // spam detected
        }
    }

    recentSubmissions.push({ nama, timestamp: now });
    return false;
}

// ===== GEMINI AI =====
let geminiApiKey = process.env.GEMINI_API_KEY || '';
let geminiModel = 'gemini-2.0-flash';
let geminiSystemPrompt = 'Kamu adalah asisten AI untuk Sistem Dispensasi Siswa SIHEKA. Jawab dalam Bahasa Indonesia yang ramah dan jelas. Maks 3 paragraf.';

// Load AI settings from Firestore on startup
async function loadAISettings() {
    try {
        const doc = await devSettingsCol.doc('ai').get();
        if (doc.exists) {
            const data = doc.data();
            if (data.apiKey) geminiApiKey = data.apiKey;
            if (data.model) geminiModel = data.model;
            if (data.systemPrompt) geminiSystemPrompt = data.systemPrompt;
        }
    } catch (_) { }
}

async function callGemini(message) {
    try {
        const { GoogleGenAI } = require('@google/genai');
        const ai = new GoogleGenAI({ apiKey: geminiApiKey });
        const response = await ai.models.generateContent({
            model: geminiModel,
            contents: [
                { role: 'user', parts: [{ text: geminiSystemPrompt + '\n\nPertanyaan pengguna: ' + message }] }
            ]
        });
        const text = response.candidates?.[0]?.content?.parts?.[0]?.text;
        return text || null;
    } catch (e) {
        console.warn('Gemini error:', e.message);
        return null;
    }
}

// Rule-based fallback
const ruleBasedReplies = [
    { kw: ['dispensasi', 'apa', 'pengertian'], answer: 'Dispensasi adalah izin resmi bagi siswa untuk meninggalkan area sekolah sementara, misalnya untuk keperluan medis, keluarga, atau kegiatan luar sekolah yang telah disetujui.' },
    { kw: ['cara', 'daftar', 'ajukan', 'pengajuan', 'buat', 'isi'], answer: 'Cara mengajukan dispensasi:\n1. Aktifkan GPS di browser Anda\n2. Isi formulir (nama, NIS, kelas, tanggal, jam, alasan)\n3. Klik "Submit Dispensasi"\n4. Kirim notifikasi WhatsApp ke admin (wajib)\n5. Simpan kode dispensasi Anda' },
    { kw: ['gps', 'lokasi', 'location', 'koordinat'], answer: 'GPS wajib diaktifkan karena koordinat Anda dicatat saat pengajuan untuk verifikasi bahwa Anda benar-benar berada di area sekolah. Jika GPS tidak diizinkan, tombol Submit tidak akan aktif.' },
    { kw: ['whatsapp', 'wa', 'notif'], answer: 'Setelah submit, Anda WAJIB mengirim notifikasi WhatsApp ke admin di +62 858-6990-8475. Sistem akan menyediakan pesan yang sudah terformat, Anda tinggal klik kirim.' },
    { kw: ['status', 'cek', 'tracking', 'kode'], answer: 'Cek status dispensasi Anda di bagian "Cek Status Dispensasi" di halaman utama. Masukkan kode DISP-XXXX-XXXXX yang Anda terima setelah submit.' },
    { kw: ['berapa lama', 'proses', 'lama', 'durasi'], answer: 'Proses verifikasi biasanya berlangsung 15–30 menit tergantung ketersediaan guru.' },
    { kw: ['guru', 'teacher', 'siapa', 'admin'], answer: 'Dispensasi diverifikasi oleh guru yang sedang bertugas. Admin WhatsApp: +62 858-6990-8475.' },
    { kw: ['kelas', 'class', 'pilihan'], answer: 'Sistem mendukung semua kelas: 7A–7H, 8A–8H, dan 9A–9I (total 25 kelas).' },
    { kw: ['halo', 'hai', 'hello', 'hi', 'selamat'], answer: 'Halo! 👋 Saya AI Asisten Dispensasi SIHEKA. Ada pertanyaan tentang dispensasi?' },
    { kw: ['terima kasih', 'makasih', 'thanks'], answer: 'Sama-sama! 😊 Semoga proses dispensasi Anda berjalan lancar.' },
];

// ===================================================================
// DISPENSASI ROUTES
// ===================================================================

// GET /api/dispensations
app.get('/api/dispensations', async (req, res) => {
    try {
        const { status, kode } = req.query;
        let query = dispensasiCol.orderBy('created_at', 'desc');
        if (status) query = dispensasiCol.where('status', '==', status).orderBy('created_at', 'desc');

        const snap = await query.get();
        let results = snap.docs.map(d => ({ id: d.id, ...d.data() }));

        if (kode) {
            results = results.filter(d =>
                d.kode_dispensasi && d.kode_dispensasi.toUpperCase().includes(kode.toUpperCase())
            );
        }
        res.json(results);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// POST /api/dispensations
app.post('/api/dispensations', async (req, res) => {
    const { nama, nis, kelas, tanggal, jam_mulai, jam_selesai, alasan, keterangan, latitude, longitude, accuracy } = req.body;

    if (!nama || !nis || !kelas || !tanggal || !jam_mulai || !jam_selesai || !alasan) {
        return res.status(400).json({ error: 'Field wajib tidak lengkap' });
    }

    // Spam detection
    if (checkSpam(nama)) {
        await logActivity('Dispensasi ditolak (spam terdeteksi)', { nama, nis, kelas });
        return res.status(429).json({ error: 'Pengajuan ditolak: terdeteksi sebagai spam. Nama tidak valid atau terlalu banyak pengajuan dalam waktu singkat.' });
    }

    const kode_dispensasi = generateKode();
    const now = new Date().toISOString();

    const dispData = {
        kode_dispensasi,
        nama_siswa: nama,
        nis,
        kelas,
        tanggal_dispensasi: tanggal,
        jam_mulai,
        jam_selesai,
        alasan,
        keterangan: keterangan || '',
        status: 'menunggu',
        wa_sent: false,
        catatan_guru: '',
        created_at: now,
        updated_at: now
    };

    const docRef = await dispensasiCol.add(dispData);

    if (latitude && longitude) {
        await lokasiCol.add({
            dispensasi_id: docRef.id,
            nis,
            latitude: parseFloat(latitude),
            longitude: parseFloat(longitude),
            accuracy_meter: accuracy ? parseFloat(accuracy) : null,
            tipe: 'submit',
            timestamp: now
        });
    }

    await logActivity('Dispensasi baru dibuat', { kode: kode_dispensasi, nama, kelas });
    res.status(201).json({ id: docRef.id, kode_dispensasi, ...dispData });
});

// PATCH /api/dispensations/:id/status
app.patch('/api/dispensations/:id/status', async (req, res) => {
    const { id } = req.params;
    const { status, catatan_guru, guru_name } = req.body;

    const validStatus = ['menunggu', 'disetujui', 'ditolak', 'ditunda'];
    if (!validStatus.includes(status)) return res.status(400).json({ error: 'Status tidak valid' });

    await dispensasiCol.doc(id).update({
        status,
        catatan_guru: catatan_guru || '',
        updated_at: new Date().toISOString()
    });

    await logActivity('Status dispensasi diubah', { dispensasi_id: id, status, oleh: guru_name });
    res.json({ success: true, status });
});

// PATCH /api/dispensations/:id/wa-sent
app.patch('/api/dispensations/:id/wa-sent', async (req, res) => {
    const { id } = req.params;
    await dispensasiCol.doc(id).update({ wa_sent: true, updated_at: new Date().toISOString() });
    res.json({ success: true });
});

// ===================================================================
// LOKASI ROUTES
// ===================================================================
app.get('/api/locations/:dispensasiId', async (req, res) => {
    try {
        const snap = await lokasiCol
            .where('dispensasi_id', '==', req.params.dispensasiId)
            .get();
        // Sort in memory to avoid Firestore composite index requirement
        const docs = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        docs.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
        res.json(docs);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ===================================================================
// AUTH ROUTES
// ===================================================================
app.post('/api/auth/teacher', async (req, res) => {
    const { username, password } = req.body;
    try {
        const snap = await guruCol
            .where('username', '==', username)
            .where('password', '==', password)
            .limit(1)
            .get();

        if (snap.empty) return res.status(401).json({ error: 'Credentials invalid' });

        const guru = { id: snap.docs[0].id, ...snap.docs[0].data() };
        const token = generateToken('teacher', guru.id);
        delete guru.password;

        await logActivity('Login guru', { username });
        res.json({ teacher: { ...guru, name: guru.nama || guru.username }, token });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/auth/developer', async (req, res) => {
    const { username, password } = req.body;
    if (username === 'fawwaw' && password === 'whenya') {
        const token = generateToken('dev', Date.now());
        await logActivity('Login developer', { username });
        res.json({ success: true, token });
    } else {
        res.status(401).json({ success: false, error: 'Invalid credentials' });
    }
});

// ===================================================================
// DEVELOPER ROUTES
// ===================================================================
function devAuth(req, res, next) {
    const token = req.headers['x-dev-token'];
    if (!token) return res.status(401).json({ error: 'No token' });
    try {
        const decoded = Buffer.from(token, 'base64').toString();
        if (!decoded.startsWith('dev:')) return res.status(401).json({ error: 'Invalid token' });
        next();
    } catch {
        res.status(401).json({ error: 'Invalid token' });
    }
}

app.get('/api/developer/stats', devAuth, async (req, res) => {
    try {
        const [dispSnap, locSnap] = await Promise.all([
            dispensasiCol.get(),
            lokasiCol.get()
        ]);
        const disps = dispSnap.docs.map(d => d.data());
        res.json({
            total_dispensasi: disps.length,
            menunggu: disps.filter(d => d.status === 'menunggu').length,
            disetujui: disps.filter(d => d.status === 'disetujui').length,
            ditolak: disps.filter(d => d.status === 'ditolak').length,
            ditunda: disps.filter(d => d.status === 'ditunda').length,
            wa_sent: disps.filter(d => d.wa_sent).length,
            total_lokasi: locSnap.size,
            active_connections: 0,
            timestamp: new Date().toISOString()
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/developer/dispensations', devAuth, async (req, res) => {
    try {
        const snap = await dispensasiCol.orderBy('created_at', 'desc').get();
        res.json(snap.docs.map(d => ({ id: d.id, ...d.data() })));
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/developer/dispensations/:id', devAuth, async (req, res) => {
    await dispensasiCol.doc(req.params.id).delete();
    await logActivity('Dispensasi dihapus oleh developer', { id: req.params.id });
    res.json({ success: true });
});

app.get('/api/developer/locations', devAuth, async (req, res) => {
    try {
        const snap = await lokasiCol.orderBy('timestamp', 'desc').get();
        res.json(snap.docs.map(d => ({ id: d.id, ...d.data() })));
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/developer/logs', devAuth, async (req, res) => {
    try {
        const snap = await devLogsCol.orderBy('timestamp', 'desc').limit(100).get();
        res.json(snap.docs.map(d => ({ id: d.id, ...d.data() })));
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// AI Settings
app.get('/api/developer/ai-settings', devAuth, async (req, res) => {
    res.json({
        apiKey: geminiApiKey,
        model: geminiModel,
        systemPrompt: geminiSystemPrompt
    });
});

app.post('/api/developer/ai-settings', devAuth, async (req, res) => {
    const { apiKey, model, systemPrompt } = req.body;
    if (apiKey) geminiApiKey = apiKey;
    if (model) geminiModel = model;
    if (systemPrompt) geminiSystemPrompt = systemPrompt;

    try {
        await devSettingsCol.doc('ai').set({ apiKey: geminiApiKey, model: geminiModel, systemPrompt: geminiSystemPrompt, updated_at: new Date().toISOString() });
    } catch (_) { }
    await logActivity('AI settings diubah oleh developer', { model: geminiModel });
    res.json({ success: true, apiKey: geminiApiKey, model: geminiModel, systemPrompt: geminiSystemPrompt });
});

// ===================================================================
// AI CHATBOT
// ===================================================================
app.post('/api/ai/chat', async (req, res) => {
    const { message, session_id } = req.body;
    if (!message) return res.status(400).json({ error: 'Message is required' });

    const lowerMsg = message.toLowerCase();
    let reply = null;

    // Try Gemini first
    reply = await callGemini(message);

    // Fallback to rule-based
    if (!reply) {
        for (const rule of ruleBasedReplies) {
            if (rule.kw.some(k => lowerMsg.includes(k))) { reply = rule.answer; break; }
        }
        if (!reply) reply = 'Maaf, saya belum memahami pertanyaan itu. Coba tanyakan tentang: cara pengajuan, GPS, WhatsApp, atau cek status.';
    }

    try {
        await aiHistoryCol.add({ session_id, user: message, bot: reply, timestamp: new Date().toISOString() });
    } catch (_) { }

    res.json({ reply });
});

// ===================================================================
// FIREBASE CONFIG untuk Frontend
// ===================================================================
app.get('/api/firebase-config', (req, res) => {
    res.json({
        projectId: serviceAccount.project_id,
        clientEmail: serviceAccount.client_email
    });
});

// ===================================================================
// STATIC ROUTES
// ===================================================================
app.use(express.static(__dirname, { index: false }));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.use((req, res) => res.status(404).json({ error: 'Endpoint tidak ditemukan' }));

// ===================================================================
// LOCAL DEV SERVER
// ===================================================================
if (require.main === module) {
    const PORT = process.env.PORT || 3000;

    async function seedGuru() {
        const snap = await guruCol.limit(1).get();
        if (snap.empty) {
            await guruCol.add({ username: 'SIHEKAADM', password: 'hbtberkarakter', nama: 'Admin SIHEKA', role: 'admin' });
            console.log('✅ Data guru default ditambahkan ke Firestore');
        }
    }

    app.listen(PORT, async () => {
        await loadAISettings();
        await seedGuru();
        console.log(`\n🚀 Dispensasi V2 (local) → http://localhost:${PORT}`);
        console.log(`📁 Firebase project : ${serviceAccount.project_id}`);
        console.log(`🤖 AI Mode          : Gemini (${geminiModel}) + Rule-based fallback`);
        console.log(`\n✅ Siap! Buka http://localhost:${PORT}\n`);
    });
}

// Export untuk Vercel serverless
module.exports = app;
